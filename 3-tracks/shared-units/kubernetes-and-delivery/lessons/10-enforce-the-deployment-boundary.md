# 10 Enforce the deployment boundary

> Shared unit: Kubernetes and delivery · Time: ~6 h · Builds on: 09

## The problem

Inside the `delivery-steps` namespace, every Pod can open a connection to every other Pod. The entry proxy is meant to be the only way in, but a test Pod, a debugging shell, or a compromised dependency in *any* container can call the jobs API directly, skipping the frontends, their routing, their counters and their traces. It can also try PostgreSQL's port, or the Raft port.

And nothing stops a Pod from running as root. Every Pod this chart defines carries lesson 01's security settings, but that's a convention. The next chart someone installs in this namespace might not.

Lesson 09 narrowed what one controller may *ask the API server* to do. This lesson adds the two other boundaries: what a Pod may **be** when it's admitted, and whom it may **talk to** on the network. Then it runs the whole release and recovery as the unit's gate.

## The mental model

~~~text
                      admission                    identity                  network
kubectl apply ──▶ Pod Security (restricted) ──▶ RBAC (lesson 09) ──▶ running Pod ──▶ NetworkPolicy
                  root Pod? rejected here         may this account          may this Pod connect
                                                  do this action?           to that one, on that port?

allowed ingress once policies apply:
  anyone            ──▶ frontend-entry :8080          (no policy: the front door)
  frontend-entry    ──▶ frontend-stable/canary :8080
  frontends, scaler ──▶ jobs :8080        worker ──▶ jobs :9090
  jobs, migrate     ──▶ postgres :5432
  metadata voters   ──▶ metadata :9443
~~~

- **Pod Security Admission** checks every Pod when it's created, against a standard profile. The **restricted** profile requires running as non-root, dropping all capabilities, no privilege escalation, and the runtime's default system-call filter. A namespace opts in with a label.
- A **NetworkPolicy** selects Pods by label. Once any policy selects a Pod for ingress, only connections that some policy **allows** reach it; everything else is dropped. Pods no policy selects stay open. Policies are enforced by the cluster's network plugin: kind's default plugin, kindnet, implements them.

## The pattern

**Admit only Pods that meet the restricted profile, allow only the connections the design needs, and prove each boundary with a request that must succeed and one that must fail.** The API accepting a NetworkPolicy only proves the object exists; a real connection timing out proves the network enforces it.

## Build it

### Step 1: The ingress rules

Create `chart/templates/policy.yaml`:

<!-- file: chart/templates/policy.yaml -->
~~~yaml
{{- if .Values.networkPolicy }}
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: jobs-ingress}
spec:
  podSelector: {matchLabels: {app: jobs}}
  policyTypes: [Ingress]
  ingress:
  - from:
    - podSelector:
        matchExpressions: [{key: app, operator: In, values: [frontend-stable, frontend-canary, worker-scaler]}]
    ports: [{protocol: TCP, port: 8080}]
  - from:
    - podSelector: {matchLabels: {app: worker}}
    ports: [{protocol: TCP, port: 9090}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: frontend-ingress}
spec:
  podSelector:
    matchExpressions: [{key: app, operator: In, values: [frontend-stable, frontend-canary]}]
  policyTypes: [Ingress]
  ingress:
  - from:
    - podSelector: {matchLabels: {app: frontend-entry}}
    ports: [{protocol: TCP, port: 8080}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: postgres-ingress}
spec:
  podSelector: {matchLabels: {app: postgres}}
  policyTypes: [Ingress]
  ingress:
  - from:
    - podSelector:
        matchExpressions: [{key: app, operator: In, values: [jobs, migrate]}]
    ports: [{protocol: TCP, port: 5432}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: metadata-peer-ingress}
spec:
  podSelector: {matchLabels: {app: metadata}}
  policyTypes: [Ingress]
  ingress:
  - from:
    - podSelector: {matchLabels: {app: metadata}}
    ports: [{protocol: TCP, port: 9443}]
{{- end }}
~~~

Four policies, only when `networkPolicy` is set. Each one names the Pods it protects (`podSelector`), says it's about incoming traffic (`policyTypes: [Ingress]`), and lists who may connect, on which port:

- **`jobs-ingress`**: the jobs API accepts HTTP (8080) from the two frontends and the scaler (which reads `/metrics`), and gRPC (9090) from workers. Not from the entry: the entry talks only to frontends.
- **`frontend-ingress`**: stable and canary accept 8080 from the entry only.
- **`postgres-ingress`**: the database accepts 5432 from the jobs API and the migration Job only.
- **`metadata-peer-ingress`**: voters accept the Raft port, 9443, only from other voters. The gateway port, 8443, isn't listed, so no Pod in the cluster can reach it; clients reach it the way you did in lesson 04, through `kubectl port-forward`, which enters the Pod's network from the node rather than from another Pod.

No policy selects the entry, Prometheus, Grafana or the Collector, so they stay reachable: the entry because it's the front door, the others because the frontends and Prometheus must reach them.

~~~bash
helm lint chart --set networkPolicy=true
helm template delivery chart --set networkPolicy=true --show-only templates/policy.yaml | grep -E "name: [a-z-]+-ingress"
~~~

<!-- run: helm lint chart --set networkPolicy=true && helm template delivery chart --set networkPolicy=true --show-only templates/policy.yaml >/dev/null -->

~~~text
$ helm lint chart --set networkPolicy=true | tail -1
1 chart(s) linted, 0 chart(s) failed
$ helm template delivery chart --set networkPolicy=true --show-only templates/policy.yaml | grep -E "^  name:|name: [a-z-]+-ingress"
metadata: {name: jobs-ingress}
metadata: {name: frontend-ingress}
metadata: {name: postgres-ingress}
metadata: {name: metadata-peer-ingress}
~~~

### Step 2: A test client

To prove a boundary you need a client on the inside. This shell function prints a Pod manifest: a `curl` container that tries the entry, the jobs API directly, and PostgreSQL's port, each with a short timeout. Its arguments are the Pod's name, its `app` label and its user ID:

~~~bash
client() {
cat <<YAML
apiVersion: v1
kind: Pod
metadata: {name: $1, labels: {app: $2}}
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: $3, seccompProfile: {type: RuntimeDefault}}
  containers:
  - name: check
    image: curlimages/curl:8.18.0
    securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
    command: [sh, -c]
    args:
    - |
      curl -sS -o /dev/null -w "entry  → %{http_code}\n" --max-time 5 http://frontend-entry:8080/health
      curl -sS -o /dev/null -w "jobs   → %{http_code}\n" --max-time 4 http://jobs:8080/health
      curl -sS -o /dev/null --max-time 4 telnet://postgres:5432 2>&1 | sed -E 's/^curl: \([0-9]+\) /postgres → /'
YAML
}
~~~

(`telnet://` makes `curl` just open a TCP connection. PostgreSQL waits for the client to speak first, so the probe always ends in a timeout, and `sed` turns curl's message into the result: `Time-out` means it **connected** and then gave up waiting; `Connection timed out after … milliseconds` means it never connected at all.)

Run it before any policy exists:

~~~bash
client policy-client policy-client 65532 | kubectl -n delivery-steps apply -f -
kubectl -n delivery-steps wait --for=jsonpath="{.status.phase}"=Succeeded pod/policy-client --timeout=60s
kubectl -n delivery-steps logs policy-client
kubectl -n delivery-steps delete pod policy-client
~~~

~~~text
$ client policy-client policy-client 65532 | kubectl -n delivery-steps apply -f - && kubectl -n delivery-steps wait --for=jsonpath="{.status.phase}"=Succeeded pod/policy-client --timeout=60s && kubectl -n delivery-steps logs policy-client; kubectl -n delivery-steps delete pod policy-client >/dev/null
pod/policy-client created
pod/policy-client condition met
entry  → 200
jobs   → 200
postgres → Time-out
~~~

With no policy, everything is open:

- `entry → 200` and `jobs → 200`: the client reached the front door **and** went round it to the jobs API. That second line is the problem this lesson fixes.
- `postgres → Time-out`: curl **connected** to PostgreSQL's port and then waited for a greeting that never comes. Any Pod in the namespace can reach the database's port today.

### Step 3: Admission

Turn on the restricted profile for the namespace, then ask the API server, without creating anything (`--dry-run=server`), whether a root version of the client would be admitted:

~~~bash
kubectl label namespace delivery-steps pod-security.kubernetes.io/enforce=restricted
client root-client root-client 0 | kubectl -n delivery-steps apply --dry-run=server -f -
~~~

~~~text
$ kubectl label namespace delivery-steps pod-security.kubernetes.io/enforce=restricted
namespace/delivery-steps labeled
$ client root-client root-client 0 | kubectl -n delivery-steps apply --dry-run=server -f -
Error from server (Forbidden): error when creating "STDIN": pods "root-client" is forbidden: violates PodSecurity "restricted:latest": runAsUser=0 (pod must not set runAsUser=0)
~~~

- The label applied without a warning. `kubectl label` checks the Pods already running against the new profile, and every Pod this chart creates already meets it, thanks to lesson 01's security settings.
- The root client was **refused at admission**, with the exact rule it broke: `runAsUser=0`. `--dry-run=server` ran the full admission chain but stored nothing, so there's nothing to clean up. Without `--dry-run`, it would have been the same error and still no Pod.
- Admission checks Pods when they're **created**. A Pod admitted before the label keeps running until it's replaced, which is why `kubectl label` warns about non-compliant ones instead of evicting them.

### Step 4: The network

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values --set networkPolicy=true
kubectl -n delivery-steps get networkpolicy
client policy-client policy-client 65532 | kubectl -n delivery-steps apply -f -
kubectl -n delivery-steps wait --for=jsonpath="{.status.phase}"=Succeeded pod/policy-client --timeout=60s
kubectl -n delivery-steps logs policy-client
kubectl -n delivery-steps delete pod policy-client
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
curl -s localhost:18080/jobs/1; echo
kill %1
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set networkPolicy=true | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 19
$ kubectl -n delivery-steps get networkpolicy
NAME                    POD-SELECTOR                               AGE
frontend-ingress        app in (frontend-canary,frontend-stable)   1s
jobs-ingress            app=jobs                                   1s
metadata-peer-ingress   app=metadata                               1s
postgres-ingress        app=postgres                               1s
$ client policy-client policy-client 65532 | kubectl -n delivery-steps apply -f - && kubectl -n delivery-steps wait --for=jsonpath="{.status.phase}"=Succeeded pod/policy-client --timeout=60s && kubectl -n delivery-steps logs policy-client; kubectl -n delivery-steps delete pod policy-client >/dev/null
pod/policy-client created
pod/policy-client condition met
entry  → 200
curl: (28) Connection timed out after 4002 milliseconds
jobs   → 000
postgres → Connection timed out after 4001 milliseconds
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
$ curl -s localhost:18080/jobs/1; echo
{"id":1,"state":"completed","description":"delivery","duration_ms":0,"created_at":"2026-12-06T13:42:32.54961Z","updated_at":"2026-12-06T13:42:32.563137Z"}
~~~

Read each line against the allowed-ingress map in the mental model:

- Four policies, one per protected group. The entry has none: it's the front door.
- `entry → 200`: the client still gets in the way a real client should.
- `jobs → 000`, after `Connection timed out after 4002 milliseconds`: no HTTP response at all. The network dropped the connection attempt, so curl waited out its 4-second limit. (curl prints its error to stderr before the `-w` line, which is why the error comes first.) A **refusal** would have been immediate; a timeout is what a dropped packet looks like.
- `postgres → Connection timed out after … milliseconds`: compare with step 2's `Time-out`. Before, curl connected and then waited; now it never connects.
- The request through the entry still returns job 1. Entry → stable frontend → jobs API → PostgreSQL: every hop is on the allowed list, so the real path works end to end.

The pair is the proof: a request that must work, working, next to one that must fail, failing.

### Step 5: The offline gate

The gate runs in two parts. The offline part needs no cluster: it tests the Go packages, renders the full chart and checks the pieces the live part relies on, and runs `promote.sh` against a fake `kubectl` with an unready candidate. Then it deletes the readiness check from a copy of `promote.sh` and requires the same test to **fail**:

~~~bash
SWITCHYARD_DELIVERY_PROMTOOL=1 bash "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/shared-units/kubernetes-and-delivery/gate/run.sh" "$PWD" -->

~~~text
$ SWITCHYARD_DELIVERY_PROMTOOL=1 bash "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/run.sh" "$PWD" 2>&1 | grep -vE "^(=== RUN|--- PASS|PASS|ok |\?)"
==> Linting chart
[INFO] Chart.yaml: icon is recommended

1 chart(s) linted, 0 chart(s) failed
chart rendered durable storage, peer discovery, observability, and scoped worker scaling
promotion check kept stable unchanged when candidate readiness failed
FAIL unready candidate changed stable
negative control: caught a promotion script that bypassed readiness
  SUCCESS
~~~

- `[INFO] Chart.yaml: icon is recommended` is Helm's lint being thorough about chart metadata; it isn't a failure.
- `promotion check kept stable unchanged when candidate readiness failed` is the real `promote.sh`, run against a fake `kubectl` whose candidate never becomes ready.
- `FAIL unready candidate changed stable` **is supposed to appear**. It's the same test run against a copy of `promote.sh` with the readiness wait deleted, and the next line, `negative control: caught a promotion script that bypassed readiness`, confirms the gate saw it fail. A check that can't fail proves nothing.
- `SUCCESS` at the end is promtool passing the alert rule tests from lesson 08.

### Step 6: The live gate

The live gate replays the whole unit in a fresh namespace of your cluster, against a release built by `ops/ci-release.sh`. First the release: test, build the `full` image, publish, sign, verify; then a candidate and an unsigned impostor derived from it, as in lesson 06:

~~~bash
export COSIGN_PASSWORD="$(cat .lab/signing/password)"
bash ops/ci-release.sh switchyard-delivery:release localhost:15119/delivery:release \
  .lab/signing/lab.key .lab/signing/lab.pub .lab/release.ref
for variant in candidate unsigned; do
  printf "FROM switchyard-delivery:release\nLABEL io.switchyard.lab.fixture=%s\n" "$variant" |
    docker build -q --provenance=false -t "switchyard-delivery:$variant" - >/dev/null
  bash ops/publish.sh "switchyard-delivery:$variant" "localhost:15119/delivery:$variant" 2>/dev/null > ".lab/$variant.ref"
done
bash ops/sign.sh "$(cat .lab/candidate.ref)" .lab/signing/lab.key 2>/dev/null
~~~

~~~text
$ bash ops/ci-release.sh switchyard-delivery:release localhost:15119/delivery:release .lab/signing/lab.key .lab/signing/lab.pub .lab/release.ref 2>&1 | grep -E "^ok|^signature|naming to" ; cat .lab/release.ref
ok  	switchyard/delivery/cmd/frontend	1.037s
ok  	switchyard/delivery/cmd/peer-bridge	1.035s
ok  	switchyard/delivery/internal/scaling	1.033s
ok  	switchyard/delivery/internal/telemetry	1.039s
#7 naming to docker.io/library/switchyard-delivery:release 0.0s done
signature and SPDX attestation verified for localhost:15119/delivery@sha256:9299a5a89cb17449d4b34c9e06717ee5a28892a2cec293d45c50b9a1895d0bfb
localhost:15119/delivery@sha256:9299a5a89cb17449d4b34c9e06717ee5a28892a2cec293d45c50b9a1895d0bfb
$ for variant in candidate unsigned; do printf "FROM switchyard-delivery:release\nLABEL io.switchyard.lab.fixture=%s\n" "$variant" | docker build -q --provenance=false -t "switchyard-delivery:$variant" - >/dev/null; bash ops/publish.sh "switchyard-delivery:$variant" "localhost:15119/delivery:$variant" 2>/dev/null > ".lab/$variant.ref"; done; bash ops/sign.sh "$(cat .lab/candidate.ref)" .lab/signing/lab.key 2>/dev/null; cat .lab/candidate.ref .lab/unsigned.ref
localhost:15119/delivery@sha256:891f1afeffc13be373a46710f789f85560bde7ce19454fdb61ed105631dc8945
localhost:15119/delivery@sha256:02a58a959d48b6ae54839dcc288997ecd569844efbb150b469e01234fc412929
~~~

Then the gate itself:

~~~bash
python3 "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/live.py" \
  --stable "$(cat .lab/release.ref)" --candidate "$(cat .lab/candidate.ref)" \
  --unsigned "$(cat .lab/unsigned.ref)" --public-key .lab/signing/lab.pub
~~~

~~~text
$ time python3 "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/live.py" --stable "$(cat .lab/release.ref)" --candidate "$(cat .lab/candidate.ref)" --unsigned "$(cat .lab/unsigned.ref)" --public-key .lab/signing/lab.pub
release: verified signature and SPDX attestation; unsigned digest refused
identity: both stable Pods reported the verified manifest digest
Grafana: the provisioned delivery dashboard was readable
baseline: jobs and metadata clients saw committed state
controller: durable backlog drove scale-up; RBAC denied Deployment edits
tracing: Collector received the stable frontend span as a child of the entry span
canary: candidate was running and unready; promotion stopped and stable served the original job
alert: canary fired while stable stayed healthy
rollback: restored the known digest and cleared the canary alert
durability: replacement voter reused its claim and applied the committed prefix
Pod Security: rejected a root-user fixture at admission
entry path allowed
curl: (28) Connection timed out after 4002 milliseconds
direct access timed out

real	1m56.818s
user	0m15.116s
sys	0m7.542s
~~~

- The release digest is `9299…`, the **same** digest lesson 09's `full` image got. The release job built the same source with the same base image, so it produced byte-identical layers: a reproducible build. That's also why lesson 09 deployed `full` from the registry instead of `kind load`. A node that already holds this image under a loaded name reports *that* name, and the gate's identity check would fail.
- Each line is one claim from this unit, checked live in a fresh namespace: the signed release and the refused unsigned one (06), digests on the running Pods (06), the dashboard (08), committed state (03, 04), the scaler and its RBAC (09), the trace (07), the contained canary, its alert and the rollback (05, 06, 08), the voter's claim (04), and admission and network policy (this lesson).
- `curl: (28) Connection timed out` followed by `direct access timed out` is the gate's own client being blocked from the jobs API: the second, failing half of step 4's proof.
- It took about two minutes. The gate deleted its namespace when it finished; `delivery-steps` is untouched.

## Break it

NetworkPolicy trusts **labels**. Run the same client, but label it as if it were a stable frontend:

~~~bash
client impostor frontend-stable 65532 | kubectl -n delivery-steps apply -f -
kubectl -n delivery-steps wait --for=jsonpath="{.status.phase}"=Succeeded pod/impostor --timeout=60s
kubectl -n delivery-steps logs impostor
kubectl -n delivery-steps delete pod impostor
~~~

~~~text
$ client impostor frontend-stable 65532 | kubectl -n delivery-steps apply -f - && kubectl -n delivery-steps wait --for=jsonpath="{.status.phase}"=Succeeded pod/impostor --timeout=60s && kubectl -n delivery-steps logs impostor; kubectl -n delivery-steps delete pod impostor >/dev/null
pod/impostor created
pod/impostor condition met
entry  → 200
jobs   → 200
postgres → Connection timed out after 4002 milliseconds
~~~

The impostor got straight through to the jobs API: `jobs → 200`. NetworkPolicy doesn't know *which* program sent a packet; it knows the sending Pod's labels, and anyone who can create a Pod in the namespace can choose them. PostgreSQL still timed out, because its policy admits only `app=jobs` and `app=migrate`; a different false label would have opened that too.

Labels are only as trustworthy as the permission to set them. That's why lesson 09 gave the scaler no right to create Pods, and why a real cluster pairs network policy with RBAC that limits who may create Pods at all, and often with a network plugin that can check a workload's identity (a service account or a certificate) instead of a label. The Tenancy and abuse control unit's [lesson 09](../../tenancy-and-abuse-control/lessons/09-get-workload-identities-from-the-platform.md) gives this lab's metadata path identities like that.

## Check it

1. What does a NetworkPolicy change for a Pod it selects, and for a Pod no policy selects?
2. Why does the API server accepting a NetworkPolicy prove so little, and what does prove it works?
3. Why isn't `frontend-entry` allowed to reach the jobs API directly?
4. What did Pod Security reject in the root client, and at what point?
5. In the "Break it", which permission would have stopped the impostor, and who should hold it?
6. The gate requires a deliberately broken `promote.sh` to fail. Why?

<details>
<summary>Answers</summary>

1. A selected Pod accepts only the connections some policy allows; everything else is dropped. A Pod no policy selects accepts everything, as before.
2. The API server stores any valid object, whether or not the network plugin enforces it. A connection that should be refused actually timing out, next to one that should work actually working, proves enforcement.
3. The design sends every client request through a frontend, where releases are routed and counted. A direct path from the entry would let requests bypass the stable and canary tracks.
4. Running as user 0. Admission, when the Pod was submitted: it was never created, so it never ran.
5. Permission to create Pods (with arbitrary labels) in the namespace. Only the release process and a few operators should have it; a namespace where anyone can create Pods can't rely on label-based network policy.
6. To prove the test can fail. A check that passes whether or not `promote.sh` waits for readiness isn't checking readiness.

</details>

This proves the unit's claims end to end, in a fresh namespace: a verified release, a contained failed canary with its own alert, a rollback, a voter that comes back with its own claim and log, a controller with one narrow permission, and admission and network boundaries that refuse what they should and allow what they must. Taken together, that's a delivery path you can defend.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| The direct request to `jobs` succeeds after the policy | The network plugin doesn't enforce NetworkPolicy | Use kind v0.24 or later with its default network (kindnet), or a plugin such as Calico |
| The entry request fails after the policy | A policy selects the entry, or the frontends lost their allowed path | `kubectl -n delivery-steps describe networkpolicy`; the entry must stay unselected |
| `pods "policy-client" is forbidden: violates PodSecurity "restricted:latest"` | The client manifest lost one of its security settings | Compare with step 2: non-root, seccomp, no escalation, all capabilities dropped |
| `kubectl label` warns that existing Pods violate `restricted` | Pods created before the label that wouldn't be admitted now | The warning doesn't stop them; fix their templates before they're next replaced |
| The gate's identity check fails | The node already holds the same image under a name you gave it with `kind load` (for example `switchyard-delivery:full`), so it reports that name instead of the registry digest | Deploy lesson 09's image from the registry, as shown there. If you did `kind load` it, recreate the cluster (lesson 00, then `ops/registry.sh` again) before the gate. Don't remove the image with `crictl rmi`: the node then can't start it at all |
| The gate fails with `select a disposable kind context` | `KUBECONFIG` points at another cluster | `export KUBECONFIG="$PWD/.lab/kubeconfig"` |

Read more: Kubernetes documentation, [Network Policies](https://kubernetes.io/docs/concepts/services-networking/network-policies/) and [Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/).
