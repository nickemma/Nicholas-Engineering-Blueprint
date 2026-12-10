# 10 Enforce the deployment boundary

> Shared unit: Kubernetes and delivery · Time: ~5 h · Builds on: 09

## The problem

Inside the `delivery-steps` namespace, every Pod can open a connection to every other Pod. The entry proxy is meant to be the only way in, but a test Pod, a debugging shell, or a compromised dependency in *any* container can call the jobs API directly, skipping the frontends, their routing, their counters and their traces. It can also try PostgreSQL's port, or the Raft port.

And nothing stops a Pod from running as root. Every Pod this chart defines carries lesson 01's security settings, but that's a convention. The next chart someone installs in this namespace might not.

Lesson 09 narrowed what one controller may *ask the API server* to do. This lesson adds the two other boundaries: what a Pod may **be** when it's admitted, and whom it may **talk to** on the network.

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

<details>
<summary>Answers</summary>

1. A selected Pod accepts only the connections some policy allows; everything else is dropped. A Pod no policy selects accepts everything, as before.
2. The API server stores any valid object, whether or not the network plugin enforces it. A connection that should be refused actually timing out, next to one that should work actually working, proves enforcement.
3. The design sends every client request through a frontend, where releases are routed and counted. A direct path from the entry would let requests bypass the stable and canary tracks.
4. Running as user 0. Admission, when the Pod was submitted: it was never created, so it never ran.
5. Permission to create Pods (with arbitrary labels) in the namespace. Only the release process and a few operators should have it; a namespace where anyone can create Pods can't rely on label-based network policy.

</details>

This proves that the lab namespace admits only Pods that meet the restricted profile, and that its network allows the connections the design needs and drops the ones it doesn't, shown with a request that must work next to one that must fail. It also shows the limit: a policy that trusts labels is only as strong as the permission to set them. [Lesson 11](11-lose-the-cluster-and-restore-it-in-another.md) loses the whole cluster and runs the unit's gate.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| The direct request to `jobs` succeeds after the policy | The network plugin doesn't enforce NetworkPolicy | Use kind v0.24 or later with its default network (kindnet), or a plugin such as Calico |
| The entry request fails after the policy | A policy selects the entry, or the frontends lost their allowed path | `kubectl -n delivery-steps describe networkpolicy`; the entry must stay unselected |
| `pods "policy-client" is forbidden: violates PodSecurity "restricted:latest"` | The client manifest lost one of its security settings | Compare with step 2: non-root, seccomp, no escalation, all capabilities dropped |
| `kubectl label` warns that existing Pods violate `restricted` | Pods created before the label that wouldn't be admitted now | The warning doesn't stop them; fix their templates before they're next replaced |

Read more: Kubernetes documentation, [Network Policies](https://kubernetes.io/docs/concepts/services-networking/network-policies/) and [Pod Security Standards](https://kubernetes.io/docs/concepts/security/pod-security-standards/).
