# 01 Run Switchyard on kind

> Shared unit: Kubernetes and delivery · Time: ~5 h · Builds on: 00

## The problem

Under Compose, starting the jobs API meant one command and one process. If it crashed, nothing brought it back. If you rebuilt it, Compose stopped the old container and started the new one, and anyone calling it in between got a connection error. And "it started" was the only signal anyone had.

"It started" isn't one fact; it's three different questions, and they have different answers at different times:

1. **Has it finished starting up?** A service that loads a large cache or waits for a database might need 30 seconds. Checking it for health before then would conclude it's broken.
2. **Should it receive requests right now?** A running service can be temporarily unable to serve: still warming up, or overloaded, or cut off from a dependency. Requests should go elsewhere for a while, but nothing needs restarting.
3. **Is it still alive?** A process can deadlock: still running, using no CPU, answering nothing. Only a restart will fix that.

Kubernetes asks each question separately, with a **probe** for each. This lesson builds Switchyard's jobs API and worker into an image, runs them on the cluster, and watches the probes, a Pod replacement, and a probe that restarts a perfectly healthy container because it asked the wrong question.

## The mental model

~~~text
you: helm install ──▶ API server stores the Deployment ("1 jobs Pod, this template")
                          │
          Deployment controller ──▶ ReplicaSet ──▶ Pod jobs-…-xxxxx
                                                     │ scheduled onto the node
                                     kubelet starts the container, then probes it:
                                       startup   until it passes once (then the others begin)
                                       readiness every 2 s  → in or out of the Service
                                       liveness  every 10 s → restart the container if it fails 3 times
Service "jobs" ──▶ the ready Pods with label app=jobs
~~~

You never start a container yourself. You declare a **Deployment**, and a chain of controllers turns it into a running Pod. A **Service** gives the Pod a stable name and address, and sends traffic only to Pods whose readiness probe passes.

## The pattern

**Declare the desired state and let the cluster converge on it.** Give every container three probes that answer the three questions, and make each one cheap and specific. Run as a non-root user from an image that holds only what the process needs.

## Build it

### Step 1: Build the binaries into an image

Kubernetes runs container images, so the first job is an image. The build script compiles the Go programs on your machine and copies only the finished binaries into a small runtime image.

Create `ops/build-image.sh`:

<!-- file: ops/build-image.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
image=$1
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/context/bin"
mode=${2:-full}
entries=(jobs:switchyard jobs:worker)
case "$mode" in
  jobs) ;;
  frontend) entries+=(delivery:frontend) ;;
  metadata) entries+=(delivery:frontend core:metad core:ship-gateway delivery:peer-bridge) ;;
  full) entries+=(delivery:frontend core:metad core:ship-gateway delivery:peer-bridge delivery:scale-worker) ;;
  *) echo "expected stage jobs, frontend, metadata, or full" >&2; exit 2 ;;
esac
for entry in "${entries[@]}"; do
  dir=${entry%:*}
  cmd=${entry#*:}
  (cd "$dir" && CGO_ENABLED=0 go build -buildvcs=false -trimpath -o "$work/context/bin/$cmd" "./cmd/$cmd")
done
if [[ "$mode" == metadata || "$mode" == full ]]; then
  cargo build --manifest-path core/klog/Cargo.toml --offline --release --target-dir "$work/rust" --bin metad-wal
  cp "$work/rust/release/metad-wal" "$work/context/bin/"
fi
cp ops/runtime.Dockerfile "$work/context/Dockerfile"
docker build --provenance=false -t "$image" "$work/context"
~~~

- `image=$1` is the tag to build, such as `switchyard-delivery:lab`.
- `work=$(mktemp -d)` and the `trap` make a temporary build directory that's deleted however the script exits.
- The second argument picks a **stage**. Lessons add programs as you write them: `jobs` is the Core 03 API (`switchyard`) and `worker`; `frontend` adds lesson 02's proxy; `metadata` adds Core 08's peer (`metad`), its gateway and lesson 04's bridge; `full` adds lesson 09's scaler. Each `dir:cmd` entry means "build `./cmd/cmd` in directory `dir`".
- `CGO_ENABLED=0` builds pure-Go binaries that don't depend on the C library of the machine they were built on, so they run in any Linux image. `-trimpath` keeps your directory paths out of the binary.
- The `metadata` and `full` stages also build Core 07's Rust write-ahead log, `metad-wal`, with Cargo in `--offline` mode (Core 07 already fetched its dependencies).
- Only `bin/` and the Dockerfile go into the **build context**, the files Docker can see. Source code, `.git` and the `.lab/` secrets never reach the image.
- `--provenance=false` stops Docker attaching an extra provenance record to the image; lesson 06 makes its own, deliberate record instead.

Create `ops/runtime.Dockerfile`:

<!-- file: ops/runtime.Dockerfile -->
~~~text
FROM ubuntu:24.04
COPY bin/ /app/
USER 65532:65532
ENTRYPOINT ["/app/switchyard"]
~~~

Three lines. The binaries go to `/app/`. `USER 65532:65532` makes every process in the image run as an unprivileged user and group, never as root: if one were compromised, it couldn't change anything else in the container. (65532 is the conventional "nonroot" ID used by minimal images.) The default command is the API; the chart chooses the command for each container explicitly.

Build the jobs stage:

~~~bash
bash ops/build-image.sh switchyard-delivery:lab jobs
docker run --rm --entrypoint ls switchyard-delivery:lab /app
docker run --rm --entrypoint id switchyard-delivery:lab
~~~

~~~text
$ bash ops/build-image.sh switchyard-delivery:lab jobs 2>&1 | tail -3
#7 naming to docker.io/library/switchyard-delivery:lab done
#7 unpacking to docker.io/library/switchyard-delivery:lab 0.0s done
#7 DONE 0.1s
$ docker run --rm --entrypoint ls switchyard-delivery:lab /app
switchyard
worker
$ docker run --rm --entrypoint id switchyard-delivery:lab
uid=65532 gid=65532 groups=65532
~~~

(The first command prints Docker's whole build log; these are its last lines.) Two binaries, and the image runs as user 65532.

<details>
<summary>Hint: <code>go: cannot find main module</code> or <code>directory jobs/cmd/switchyard does not exist</code></summary>

Run the script from `~/blueprint/delivery`, with your Core 03 code directly in `jobs/` (so `jobs/go.mod` exists), as set up in lesson 00.

</details>

### Step 2: Start a Helm chart

You could write Kubernetes manifests as plain YAML files. **Helm** adds two things: settings you can change at install time (`--set database.enabled=false`), and a **release**, a named, versioned installation you can upgrade and roll back as one unit. A chart is a directory with a description, default settings and templates.

Create `chart/Chart.yaml`:

<!-- file: chart/Chart.yaml -->
~~~yaml
apiVersion: v2
name: switchyard-delivery
description: Local Switchyard delivery lab
type: application
version: 0.1.0
~~~

`apiVersion: v2` is the Helm 3+ chart format; `version` is the chart's own version.

Create `chart/values.yaml`, the default settings:

<!-- file: chart/values.yaml -->
~~~yaml
image: switchyard-delivery:lab
stableImage: ""
canaryImage: ""
canaryFault: false
frontendStartupDelay: 0s
database:
  enabled: true
  image: postgres:17
  secret: switchyard-db
metadata:
  enabled: false
  domain: cluster.local
  peerSecret: switchyard-peers
  gatewaySecret: switchyard-gateway
observability:
  enabled: false
  collectorImage: otel/opentelemetry-collector:0.162.0
  prometheusImage: prom/prometheus:v3.15.0
  grafanaImage: grafana/grafana:13.2.3
scaler:
  enabled: false
networkPolicy: false
~~~

Every setting the chart will ever read is here, so you can see the whole surface in one place. This lesson uses only `image` and `database.enabled`. The rest switch on later parts: lesson 02's canary images and startup delay, lesson 03's database, lesson 04's metadata peers, lessons 07–08's observability, lesson 09's scaler, lesson 10's network policy. Each defaults to off, or to a fixed, pinned image version.

### Step 3: Shared security settings

Two snippets every Pod in the chart will use. Create `chart/templates/_helpers.tpl`:

<!-- file: chart/templates/_helpers.tpl -->
~~~text
{{- define "delivery.security" -}}
allowPrivilegeEscalation: false
capabilities: {drop: [ALL]}
{{- end -}}
{{- define "delivery.podSecurity" -}}
runAsNonRoot: true
runAsUser: 65532
runAsGroup: 65532
fsGroup: 65532
seccompProfile: {type: RuntimeDefault}
{{- end -}}
~~~

Files starting with `_` are helpers: Helm doesn't render them as objects. `define` names a snippet that templates include.

- `delivery.security`, per container: no gaining privileges through set-user-ID programs, and **all** Linux capabilities dropped. The services need none of them.
- `delivery.podSecurity`, per Pod: refuse to start any container as root, run as 65532 (matching the Dockerfile), make mounted volumes writable by group 65532 (`fsGroup`), and apply the container runtime's default system-call filter (`seccompProfile`).

Lesson 10 turns on a namespace rule that rejects any Pod without settings like these. Writing them now means nothing breaks then.

### Step 4: The jobs API, its Service, and the worker

Create `chart/templates/jobs.yaml`:

<!-- file: chart/templates/jobs.yaml -->
~~~yaml
apiVersion: apps/v1
kind: Deployment
metadata: {name: jobs}
spec:
  replicas: 1
  strategy: {type: Recreate}
  selector: {matchLabels: {app: jobs}}
  template:
    metadata: {labels: {app: jobs}}
    spec:
      automountServiceAccountToken: false
      securityContext: {{- include "delivery.podSecurity" . | nindent 8 }}
      containers:
      - name: jobs
        image: {{ .Values.image | quote }}
        imagePullPolicy: IfNotPresent
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/app/switchyard]
        env:
        - {name: LISTEN_ADDR, value: "0.0.0.0:8080"}
        - {name: GRPC_ADDR, value: "0.0.0.0:9090"}
        - {name: QUEUE_CAPACITY, value: "100"}
        {{- if .Values.database.enabled }}
        - name: SWITCHYARD_DATABASE_URL
          valueFrom:
            secretKeyRef: {name: {{ .Values.database.secret }}, key: url}
        {{- end }}
        ports:
        - {name: http, containerPort: 8080}
        - {name: worker, containerPort: 9090}
        startupProbe:
          httpGet: {path: /health, port: http}
          failureThreshold: 25
          periodSeconds: 2
        readinessProbe:
          httpGet: {path: /health, port: http}
          periodSeconds: 2
        livenessProbe:
          httpGet: {path: /health, port: http}
          periodSeconds: 10
        resources:
          requests: {cpu: 40m, memory: 48Mi}
          limits: {memory: 256Mi}
---
apiVersion: v1
kind: Service
metadata: {name: jobs}
spec:
  selector: {app: jobs}
  ports:
  - {name: http, port: 8080, targetPort: http}
  - {name: worker, port: 9090, targetPort: worker}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: worker}
spec:
  {{- if not .Values.scaler.enabled }}
  replicas: 1
  {{- end }}
  selector: {matchLabels: {app: worker}}
  template:
    metadata: {labels: {app: worker}}
    spec:
      automountServiceAccountToken: false
      securityContext: {{- include "delivery.podSecurity" . | nindent 8 }}
      containers:
      - name: worker
        image: {{ .Values.image | quote }}
        imagePullPolicy: IfNotPresent
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/app/worker]
        env:
        - {name: CONTROL_PLANE, value: "jobs:9090"}
        resources:
          requests: {cpu: 25m, memory: 32Mi}
          limits: {memory: 256Mi}
~~~

Three objects, separated by `---`.

**The jobs Deployment:**

- `replicas: 1` and `strategy: {type: Recreate}`. Core 03's API recovers interrupted jobs when it starts, so two copies must never run at once. `Recreate` stops the old Pod completely before starting a new one during an upgrade. (The default, `RollingUpdate`, starts the new one first.)
- `selector.matchLabels` must match the Pod template's `labels`: that's how the Deployment knows which Pods are its own.
- `automountServiceAccountToken: false`: the API doesn't talk to Kubernetes, so it doesn't get credentials for it.
- `securityContext` pulls in the two helpers. `nindent 8` indents the snippet to the right depth for YAML.
- `image` comes from values. `imagePullPolicy: IfNotPresent` uses the image already on the node, which matters because the lab loads images directly instead of pulling them.
- `env` sets the HTTP and gRPC addresses, and, only `if .Values.database.enabled`, reads the database URL from a Secret (lesson 03).
- **The three probes**, all `GET /health` on the `http` port:
  - `startupProbe` every 2 s, allowing 25 failures: up to 50 s to start. Until it passes once, the other two probes don't run, so a slow start isn't mistaken for a dead process.
  - `readinessProbe` every 2 s: failing takes the Pod out of the Service; passing puts it back.
  - `livenessProbe` every 10 s: three failures in a row (the default threshold) and the kubelet **restarts the container**.
- `resources.requests` is what the scheduler reserves on a node for this container (40 thousandths of a CPU, 48 MiB). `limits.memory` is a hard cap: above 256 MiB the container is killed.

**The jobs Service** selects Pods labelled `app: jobs` and gives them one stable name, `jobs`, on two ports: 8080 for HTTP and 9090 for the workers' gRPC connection.

**The worker Deployment** runs `/app/worker`, which connects to `jobs:9090`, the Service's name. It has one replica unless lesson 09's scaler is enabled; then the `replicas` line disappears from the template, so the scaler owns the count.

### Step 5: Check the chart

~~~bash
helm lint chart --set database.enabled=false
helm template delivery chart --set database.enabled=false | grep -E "^kind|^metadata|Probe:"
~~~

<!-- run: helm lint chart --set database.enabled=false && helm template delivery chart --set database.enabled=false >/dev/null -->

~~~text
$ helm lint chart --set database.enabled=false
==> Linting chart
[INFO] Chart.yaml: icon is recommended

1 chart(s) linted, 0 chart(s) failed
$ helm template delivery chart --set database.enabled=false | grep -E "^kind|^metadata|Probe:"
kind: Service
metadata: {name: jobs}
kind: Deployment
metadata: {name: jobs}
        startupProbe:
        readinessProbe:
        livenessProbe:
kind: Deployment
metadata: {name: worker}
~~~

`helm lint` checks the chart's structure (an icon is only a suggestion). `helm template` renders the YAML Kubernetes would receive, without touching any cluster: a Service and two Deployments, with three probes on the API.

### Step 6: Install it

A kind node can't see your Docker images; `kind load` copies one into the node. Then create a namespace for the lessons and install the chart as a release called `delivery`:

~~~bash
kind load docker-image --name blueprint-delivery switchyard-delivery:lab
kubectl create namespace delivery-steps
helm upgrade --install delivery chart -n delivery-steps --set database.enabled=false
kubectl -n delivery-steps rollout status deploy/jobs --timeout=120s
kubectl -n delivery-steps get deploy,rs,pods,svc
~~~

~~~text
$ kind load docker-image --name blueprint-delivery switchyard-delivery:lab
Image: "switchyard-delivery:lab" with ID "sha256:93e8d73e2dc41285438f5ac30b86aa438e9c019def95a43420826d294be05500" not yet present on node "blueprint-delivery-control-plane", loading...
$ kubectl create namespace delivery-steps
namespace/delivery-steps created
$ helm upgrade --install delivery chart -n delivery-steps --set database.enabled=false
Release "delivery" does not exist. Installing it now.
NAME: delivery
LAST DEPLOYED: Tue Dec  1 14:37:08 2026
NAMESPACE: delivery-steps
STATUS: deployed
REVISION: 1
DESCRIPTION: Install complete
TEST SUITE: None
$ kubectl -n delivery-steps rollout status deploy/jobs --timeout=120s
Waiting for deployment "jobs" rollout to finish: 0 of 1 updated replicas are available...
deployment "jobs" successfully rolled out
$ kubectl -n delivery-steps get deploy,rs,pods,svc
NAME                     READY   UP-TO-DATE   AVAILABLE   AGE
deployment.apps/jobs     1/1     1            1           3s
deployment.apps/worker   1/1     1            1           3s

NAME                                DESIRED   CURRENT   READY   AGE
replicaset.apps/jobs-79cfdd8467     1         1         1       3s
replicaset.apps/worker-65f5f588c5   1         1         1       3s

NAME                          READY   STATUS    RESTARTS   AGE
pod/jobs-79cfdd8467-bgwxl     1/1     Running   0          3s
pod/worker-65f5f588c5-gkxwv   1/1     Running   0          3s

NAME           TYPE        CLUSTER-IP      EXTERNAL-IP   PORT(S)             AGE
service/jobs   ClusterIP   10.96.246.180   <none>        8080/TCP,9090/TCP   3s
~~~

- `helm upgrade --install` installs the release if it doesn't exist and upgrades it if it does, so the same command works every time.
- `rollout status` waits until the new Pod is **available**: started, and ready.
- Then the chain from the mental model, one object per level: each Deployment made a ReplicaSet (named after the template's hash), each ReplicaSet made a Pod, and the Service got a cluster IP address.

### Step 7: Watch the probes, and use the API

~~~bash
kubectl -n delivery-steps describe pod -l app=jobs | grep -E "Liveness|Readiness|Startup"
kubectl -n delivery-steps logs deploy/jobs --tail=3
kubectl -n delivery-steps logs deploy/worker
~~~

~~~text
$ kubectl -n delivery-steps describe pod -l app=jobs | grep -E "Liveness|Readiness|Startup"
    Liveness:   http-get http://:http/health delay=0s timeout=1s period=10s successThreshold=1 failureThreshold=3
    Readiness:  http-get http://:http/health delay=0s timeout=1s period=2s successThreshold=1 failureThreshold=3
    Startup:    http-get http://:http/health delay=0s timeout=1s period=2s successThreshold=1 failureThreshold=25
$ kubectl -n delivery-steps logs deploy/jobs --tail=3
{"time":"2026-12-01T22:37:11.439575883Z","level":"INFO","msg":"request","method":"GET","route":"GET /health","status":200,"duration_ms":0}
{"time":"2026-12-01T22:37:13.439928262Z","level":"INFO","msg":"request","method":"GET","route":"GET /health","status":200,"duration_ms":0}
{"time":"2026-12-01T22:37:15.439277941Z","level":"INFO","msg":"request","method":"GET","route":"GET /health","status":200,"duration_ms":0}
$ kubectl -n delivery-steps logs deploy/worker
{"time":"2026-12-01T22:37:12.953591259Z","level":"INFO","msg":"registered","worker":"worker-1","heartbeat":"1s"}
~~~

The probes as the kubelet sees them, then the API's own request log: a `GET /health` every two seconds, the readiness probe at work. The worker registered with the API through the `jobs` Service name.

Now be a client. `kubectl port-forward` opens a tunnel from a port on your machine to the Service, for as long as it runs:

~~~bash
kubectl -n delivery-steps port-forward svc/jobs 18080:8080 >/dev/null &
curl -s -H 'Content-Type: application/json' localhost:18080/jobs -d '{"description":"delivery","duration_ms":0}'
curl -s localhost:18080/jobs/1
kill %1
~~~

~~~text
$ kubectl -n delivery-steps port-forward svc/jobs 18080:8080 >/dev/null &
$ curl -s -H 'Content-Type: application/json' localhost:18080/jobs -d '{"description":"delivery","duration_ms":0}'
{"id":1,"state":"queued","description":"delivery","duration_ms":0,"created_at":"2026-12-01T22:37:18.196402553Z","updated_at":"2026-12-01T22:37:18.196402553Z"}
$ curl -s localhost:18080/jobs/1
{"id":1,"state":"completed","description":"delivery","duration_ms":0,"created_at":"2026-12-01T22:37:18.196402553Z","updated_at":"2026-12-01T22:37:18.197514905Z"}
~~~

Queued, then completed by the worker a moment later: the whole Core 03 path, on Kubernetes.

Now delete the Pod, as a node failure would:

~~~bash
kubectl -n delivery-steps delete pod -l app=jobs
kubectl -n delivery-steps rollout status deploy/jobs --timeout=60s
kubectl -n delivery-steps get pods
kubectl -n delivery-steps port-forward svc/jobs 18080:8080 >/dev/null &
curl -s localhost:18080/jobs/1
kill %1
~~~

~~~text
$ kubectl -n delivery-steps delete pod -l app=jobs
pod "jobs-79cfdd8467-bgwxl" deleted from delivery-steps namespace
$ kubectl -n delivery-steps rollout status deploy/jobs --timeout=60s
Waiting for deployment "jobs" rollout to finish: 0 of 1 updated replicas are available...
deployment "jobs" successfully rolled out
$ kubectl -n delivery-steps get pods
NAME                      READY   STATUS    RESTARTS   AGE
jobs-79cfdd8467-b4g5j     1/1     Running   0          3s
worker-65f5f588c5-gkxwv   1/1     Running   0          14s
$ kubectl -n delivery-steps port-forward svc/jobs 18080:8080 >/dev/null &
$ curl -s localhost:18080/jobs/1
{"error":"job not found"}
~~~

The ReplicaSet noticed it had zero Pods instead of one and made a new one, with a new name, in about three seconds. Nobody typed a start command. But job 1 is gone: without `database.enabled`, Core 03's API keeps jobs in memory, and the new Pod is a new process with empty memory. Kubernetes replaced the *process* perfectly; it can't replace *state* it doesn't know about. That's lesson 03's problem.

## Break it

Make the liveness probe ask the wrong question. Point it at a path the API doesn't serve, `/healthz`, without touching the other two probes, then wait a little over a minute:

~~~bash
kubectl -n delivery-steps patch deployment jobs --type=json \
  -p '[{"op":"replace","path":"/spec/template/spec/containers/0/livenessProbe/httpGet/path","value":"/healthz"}]'
sleep 75
kubectl -n delivery-steps get pods -l app=jobs
kubectl -n delivery-steps describe pod -l app=jobs | sed -n '/^Events:/,$p'
~~~

~~~text
$ kubectl -n delivery-steps patch deployment jobs --type=json -p '[{"op":"replace","path":"/spec/template/spec/containers/0/livenessProbe/httpGet/path","value":"/healthz"}]'
deployment.apps/jobs patched
$ kubectl -n delivery-steps get pods -l app=jobs
NAME                    READY   STATUS    RESTARTS      AGE
jobs-76d888cf77-fs74x   1/1     Running   2 (14s ago)   75s
$ kubectl -n delivery-steps describe pod -l app=jobs | sed -n '/^Events:/,$p'
Events:
  Type     Reason     Age                From               Message
  ----     ------     ----               ----               -------
  Normal   Scheduled  74s                default-scheduler  Successfully assigned delivery-steps/jobs-76d888cf77-fs74x to blueprint-delivery-control-plane
  Warning  Unhealthy  44s                kubelet            spec.containers{jobs}: Readiness probe failed: Get "http://10.244.0.21:8080/health": dial tcp 10.244.0.21:8080: connect: connection refused
  Normal   Pulled     14s (x3 over 74s)  kubelet            spec.containers{jobs}: Container image "switchyard-delivery:lab" already present on machine and can be accessed by the pod
  Normal   Created    14s (x3 over 74s)  kubelet            spec.containers{jobs}: Container created
  Normal   Started    14s (x3 over 74s)  kubelet            spec.containers{jobs}: Container started
  Normal   Killing    14s (x2 over 44s)  kubelet            spec.containers{jobs}: Container jobs failed liveness probe, will be restarted
  Warning  Unhealthy  4s (x7 over 64s)   kubelet            spec.containers{jobs}: Liveness probe failed: HTTP probe failed with statuscode: 404
~~~

The API was healthy the whole time, and it was restarted twice in 75 seconds. Read the events from the bottom: the liveness probe got `404` seven times; every third failure, the kubelet killed the container (`failed liveness probe, will be restarted`) and started it again. While it restarted, the readiness probe found nothing listening (`connection refused`), so the Pod briefly left the Service. In production, that's every in-flight request to this Pod failing, every 30 seconds, for ever, from a typo in a health check.

A liveness probe is the only one of the three that *acts* on its own. Make it check only that the process can answer at all, never a dependency like the database: if the database went down, restarting every API Pod wouldn't bring it back, and would add a restart storm to the outage.

Undo the patch:

~~~bash
kubectl -n delivery-steps rollout undo deployment/jobs
kubectl -n delivery-steps rollout status deploy/jobs --timeout=60s
~~~

`rollout undo` returns the Deployment to its previous template, the one Helm installed.

## Check it

1. A service needs 40 seconds to load before it can answer. Which probe protects it from being restarted while it loads, and what would happen without it?
2. What's the difference between what a failing readiness probe and a failing liveness probe cause?
3. Why does the jobs Deployment use `Recreate` rather than the default rolling update?
4. You deleted the jobs Pod. Which object noticed, and what did it do? Why was job 1 gone afterwards?
5. Why does the image run as user 65532, and where else in the chart is that enforced?

<details>
<summary>Answers</summary>

1. The startup probe. Until it passes, readiness and liveness don't run. Without it, the liveness probe would start failing during the load and restart the container before it ever finished, in a loop.
2. Readiness failing removes the Pod from its Services' endpoints; the container keeps running and rejoins when the probe passes. Liveness failing (three times here) makes the kubelet kill and restart the container.
3. Core 03's API recovers interrupted jobs at startup and expects to be the only coordinator. A rolling update would start the new Pod while the old one still runs, briefly giving two coordinators. `Recreate` stops the old one first, at the cost of a short gap.
4. The ReplicaSet, whose job is "keep one Pod matching this template"; it created a replacement within seconds. Job 1 lived only in the old process's memory, and the new Pod is a new process.
5. So that a compromised process has no root privileges in its container. The Pod's `securityContext` also requires it (`runAsNonRoot: true`, `runAsUser: 65532`), so even an image that forgot the `USER` line couldn't start as root.

</details>

This proves the jobs path runs on Kubernetes, that each probe does its own job, and that a lost Pod is replaced automatically. It doesn't prove a client can find **the right** Pod among several, or be kept away from one that isn't ready yet. That's lesson 02.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Pod `ErrImageNeverPull` or `ErrImagePull` | The image wasn't loaded into the kind node, or the tag differs | `kind load docker-image --name blueprint-delivery switchyard-delivery:lab`, same tag as in values |
| `rollout status` waits, Pod `0/1 Running` | The startup or readiness probe isn't passing | `kubectl -n delivery-steps describe pod -l app=jobs` and read the Events |
| `CreateContainerConfigError` mentioning a Secret | Installed without `--set database.enabled=false`, and lesson 03's Secret doesn't exist yet | Reinstall with the flag |
| `Error: INSTALLATION FAILED: … namespaces "delivery-steps" not found` | The namespace wasn't created | `kubectl create namespace delivery-steps` |
| `{"error":"Content-Type must be application/json"}` | The `-H 'Content-Type: application/json'` was left off | Add it |
| `unable to listen on port 18080` | An earlier port-forward is still running | `kill %1`, or pick another local port |
| `The connection to the server localhost:8080 was refused` | `KUBECONFIG` isn't set in this terminal | `export KUBECONFIG="$PWD/.lab/kubeconfig"` |

Read more: Kubernetes documentation, [Liveness, Readiness, and Startup Probes](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/).
