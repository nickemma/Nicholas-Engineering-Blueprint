# Kubernetes and delivery · Exercises

This page has three parts, and none of them has solution code.

- **Extend what you built.** You add two features to the delivery path you built in lessons 01–10, without step-by-step help.
- **A new exercise:** ship a second service of your own through the same path.
- **Platform practice:** longer builds for the kind of platform work you expect to do.

All of it is optional. The unit is done when [the gate](gate/README.md) passes. Do the extensions on a branch (`git switch -c extend/delivery`), so your lesson code stays as the gate expects it.

## Extend what you built

**Time:** about 3 hours for each extension.

Each extension says what the finished result must do, not how to build it. Everything it needs was taught in lessons 01–10. The hints are folded away: open one only when you're stuck. There's no checker script for this unit: you prove it works with your own tests and a captured session. Both parts of the gate (lesson 10, steps 5 and 6) must still pass on your branch.

The sample sessions run in the `delivery-steps` namespace as lesson 10 left it, with `KUBECONFIG` and `blueprint` exported as in lesson 00.

### Extension 1: scaling bounds you can set

1. **What you're adding:** lesson 09's scaler has its numbers built in: at least 1 worker, at most 4, one more for every 3 queued jobs. A team with a bigger node, or longer jobs, can't change them without editing Go. You'll make them settings, refuse settings that make no sense, and correct a worker count that's outside them.
2. **The finished result:**
   - `scale-worker` takes `-min`, `-max` and `-jobs-per-worker`. Their defaults are 1, 4 and 3, so with no flags it behaves exactly as in lesson 09.
   - The recommendation is `min` plus one for every `jobs-per-worker` queued jobs, capped at `max`. Scale-up is still immediate, and scale-down still waits for three quiet readings.
   - Settings are valid when `min` is at least 1, `max` is at least `min` and at most 20, and `jobs-per-worker` is at least 1. Invalid settings stop the scaler **at start-up**, before it reads a metric or calls the API server, with a log line starting `invalid scaling bounds:` that names the setting and its value. A value that isn't a number is refused too.
   - At start-up, valid settings are logged in one line, so you can check what the scaler is running with.
   - If the worker is **outside** the bounds (someone scaled it by hand, or you just lowered `max`), the scaler corrects it at the next reading, without waiting for quiet readings.
   - The chart sets the flags from `scaler.min`, `scaler.max` and `scaler.jobsPerWorker`, with defaults 1, 4 and 3.
3. **A sample session:** build and publish an image with your change as in lesson 09, step 6, with your own tag, and deploy its digest. The first upgrade uses `--reset-then-reuse-values`: plain `--reuse-values` keeps the previous release's values and skips defaults the chart has gained since, so `scaler.min` and the others would arrive empty.

   ~~~text
   $ bash ops/build-image.sh switchyard-delivery:bounds full 2>&1 | tail -1
   #7 DONE 0.1s
   $ bash ops/publish.sh switchyard-delivery:bounds localhost:15119/delivery:bounds | tee .lab/bounds.ref
   The push refers to repository [localhost:15119/delivery]
   26538842dfbf: Layer already exists
   ba517abf2ff8: Layer already exists
   bounds: digest: sha256:dea22c794a407521789082b1b63669061efa326f7170f77d7b44624123273d19 size: 675
   localhost:15119/delivery@sha256:dea22c794a407521789082b1b63669061efa326f7170f77d7b44624123273d19
   $ helm upgrade delivery chart -n delivery-steps --reset-then-reuse-values --set image="$(cat .lab/bounds.ref)" --set scaler.max=2 | grep -E "STATUS|REVISION"
   STATUS: deployed
   REVISION: 28
   $ kubectl -n delivery-steps rollout status deployment/worker-scaler --timeout=120s | tail -1; kubectl -n delivery-steps rollout status deployment/jobs --timeout=180s | tail -1
   deployment "worker-scaler" successfully rolled out
   deployment "jobs" successfully rolled out
   $ kubectl -n delivery-steps logs deployment/worker-scaler | head -1
   2026/12/06 14:12:12 scaling worker between 1 and 2 replicas, one more per 3 queued jobs
   $ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
   $ for n in $(seq 30); do curl -s -o /dev/null -H 'Content-Type: application/json' localhost:18080/jobs -d '{"description":"burst","duration_ms":5000}'; done
   $ for t in 0 10 20 30; do printf "%3ss replicas=%s\n" $t "$(kubectl -n delivery-steps get deploy worker -o jsonpath={.spec.replicas})"; sleep 10; done
     0s replicas=2
    10s replicas=2
    20s replicas=2
    30s replicas=2
   $ kubectl -n delivery-steps scale deployment/worker --replicas=6
   deployment.apps/worker scaled
   $ kubectl -n delivery-steps get deploy worker -o jsonpath="{.spec.replicas}{\"\\n\"}"; kubectl -n delivery-steps logs deployment/worker-scaler --tail=2
   2
   2026/12/06 14:12:18 worker replicas 1 -> 2 (backlog=17)
   2026/12/06 14:13:00 worker replicas 6 -> 2 (backlog=12)
   $ helm upgrade delivery chart -n delivery-steps --reuse-values --set scaler.max=21 | grep -E "STATUS|REVISION"
   STATUS: deployed
   REVISION: 29
   $ kubectl -n delivery-steps get pods -l app=worker-scaler
   NAME                          READY   STATUS   RESTARTS     AGE
   worker-scaler-9b59ff6-4h9wf   0/1     Error    1 (5s ago)   6s
   $ kubectl -n delivery-steps logs -l app=worker-scaler
   2026/12/06 14:13:09 invalid scaling bounds: max 21 must be at most 20
   $ helm upgrade delivery chart -n delivery-steps --reuse-values --set scaler.max=4 | grep -E "STATUS|REVISION"
   STATUS: deployed
   REVISION: 30
   $ kubectl -n delivery-steps rollout status deployment/worker-scaler --timeout=120s | tail -1
   deployment "worker-scaler" successfully rolled out

   ~~~

4. **Tests you write:**
   - A table test for the bounds check: the defaults, `min` = `max`, `max` = 20, and each invalid case (`min` 0 and -1, `max` below `min`, `max` 21, `jobs-per-worker` 0), checking the message names the setting.
   - A test that walks one policy through a sequence of readings with bounds you choose (not the defaults): idle at `min`, a burst, the cap, three quiet readings down to `min`, then a count above `max` and one below `min`, each corrected at once.
   - Lesson 09's `TestPolicy` must still pass unchanged, or with only its setup changed.
5. **Done when:** the tests pass with `go test -race`, your session shows the scaler stopping at your `max`, an invalid setting refused in the scaler's log, and a hand-scaled worker brought back inside the bounds, and both parts of the gate pass on your branch.
6. **Stretch goal:** allow `min` to be 0, so an idle queue runs no workers at all. What must still be true for a job submitted to an empty queue to be picked up, and how long does it wait?

<details>
<summary>Hint 1: where to look</summary>

Lesson 09's `Policy` holds the numbers, inside `Recommend`. `main` in `cmd/scale-worker` already reads one flag, `-metrics`. The chart's `scaler.yaml` runs the command with no arguments, and lesson 02's `frontend.yaml` shows a container's `args` built from values.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Group the three numbers in a small struct with a method that returns an error describing the first thing wrong. Go's `flag` package has `IntVar`, which writes into a field you pass, and it already refuses a value that isn't a number. If a `Policy` with no bounds set uses the defaults, every existing caller keeps working: the zero value of a struct can be compared with `==`. A Pod whose process exits at start-up goes into `CrashLoopBackOff`. While it's waiting to restart, plain `kubectl logs` shows what the last attempt printed. (`--previous` often finds nothing here: the kubelet keeps only one stopped container per Pod, and that's the one plain `logs` already shows.)

</details>

### Extension 2: promote only a quiet canary

1. **What you're adding:** `promote.sh` checks that the candidate is signed, is the image the canary runs, and is **ready**. Readiness is the Pod's own opinion of itself. Lesson 08's alert is the clients' opinion, and the two can disagree: a canary can pass its readiness probe while every request through it fails. You'll write the check that asks Prometheus, so a release runs `canary-quiet.sh` and then `promote.sh`.
2. **The finished result:**
   - `ops/canary-quiet.sh NAMESPACE` reaches that namespace's Prometheus by itself (it doesn't depend on a port-forward you left running) and prints one line.
   - Exit `0`: the `DeliveryBudgetBurn` rule is loaded, and no alert from it is pending or firing for the canary track. An alert for **stable** doesn't count: it's not the candidate's fault.
   - Exit `3`: the canary's alert is pending or firing. The line says which.
   - Exit `4`, with a line starting `cannot confirm the canary is quiet:`, when it can't tell: Prometheus doesn't answer, the rule isn't loaded, or an answer isn't the JSON expected. "I couldn't check" must never look like "all clear".
   - Whatever the outcome, it leaves no process running behind it.
   - `promote.sh` doesn't change. (Lesson 10's gate breaks `promote.sh` on purpose and expects a particular failure; a new check inside it would get in the way of that test.)
3. **A sample session:** make the canary ready but broken by pointing it at a Service that doesn't exist, keep traffic going for a minute, then check; then restore it and check again:

   ~~~text
   $ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
   $ bash ops/canary-quiet.sh delivery-steps; echo "exit $?"
   canary quiet: DeliveryBudgetBurn is loaded and not active for the canary
   exit 0
   $ kubectl -n delivery-steps get deployment frontend-canary -o jsonpath="{.spec.template.spec.containers[0].args}{\"\\n\"}"
   ["-name=frontend-canary","-upstream=http://jobs:8080","-startup-delay=0s","-otlp=http://collector:4318/v1/traces"]
   $ kubectl -n delivery-steps patch deployment frontend-canary --type=json -p "[{\"op\":\"replace\",\"path\":\"/spec/template/spec/containers/0/args/1\",\"value\":\"-upstream=http://nowhere:8080\"}]"
   deployment.apps/frontend-canary patched
   $ kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s | tail -1
   deployment "frontend-canary" successfully rolled out
   $ traffic for 60 s: both routes every 0.5 s
   $ curl -s -o /dev/null -w "%{http_code}\n" localhost:18080/candidate/health
   503
   $ bash ops/canary-quiet.sh delivery-steps; echo "exit $?"
   canary is burning its error budget: DeliveryBudgetBurn is firing
   exit 3
   $ kubectl -n delivery-steps rollout undo deployment/frontend-canary && kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s | tail -1
   deployment.apps/frontend-canary rolled back
   deployment "frontend-canary" successfully rolled out
   $ traffic for 60 s
   $ bash ops/canary-quiet.sh delivery-steps; echo "exit $?"
   canary quiet: DeliveryBudgetBurn is loaded and not active for the canary
   exit 0
   $ canary=$(kubectl -n delivery-steps get deployment frontend-canary -o jsonpath="{.spec.template.spec.containers[0].image}"); bash ops/canary-quiet.sh delivery-steps && bash ops/promote.sh delivery-steps "$canary" .lab/signing/lab.pub 2>&1 | grep -v "^WARNING\|^$\|^Verification\|^The following\|^  -\|^Waiting"; echo "exit ${PIPESTATUS[0]}"
   canary quiet: DeliveryBudgetBurn is loaded and not active for the canary
   signature and SPDX attestation verified for localhost:15119/delivery@sha256:1777cbdfe0ebd3eb735918fbf854530c7c08cc699878bc1c5dbcd2b1597eb317
   deployment "frontend-canary" successfully rolled out
   deployment "frontend-stable" successfully rolled out
   exit 0
   $ ps -eo args | grep "^kubectl .*port-forward service/prometheus" || echo "no port-forward left behind"
   no port-forward left behind

   ~~~

4. **Tests you write:** a script, `ops/canary-quiet-test.sh`, that runs `canary-quiet.sh` with a fake `kubectl` and a fake `curl` placed first on `PATH`, the way lesson 10's gate fakes `kubectl` for `promote.sh`. One case for each row:

   | Prometheus answers | Expected exit |
   |---|---|
   | Rule loaded, no alerts | `0` |
   | Canary alert firing; canary alert pending | `3`; `3` |
   | Only a stable alert firing | `0` |
   | Stable and canary both firing | `3` |
   | Rule not loaded | `4` |
   | Nothing (connection refused) | `4` |
   | Text that isn't JSON | `4` |

   Each case also checks that the fake port-forward is no longer running when the script has finished.
5. **Done when:** every row passes, your session shows `3` for the broken-but-ready canary, `0` after recovery, and a promotion that follows the `0`, and both parts of the gate pass on your branch. Write two or three sentences: if this check were inside `promote.sh`, what exactly would lesson 10's negative control see, and how would you change that test so it still proves what it was written to prove?
6. **Stretch goal:** with lesson 08's windows, how long after the canary is fixed does `canary-quiet.sh` keep saying `3`? Measure it, and explain the number from the rule.

<details>
<summary>Hint 1: where to look</summary>

Lesson 08, step 5, asks Prometheus for its rules and its alerts with `curl` and a line of Python, through a port-forward. Lesson 10, step 5, describes how the gate tests `promote.sh` with a fake `kubectl`; `gate/run.sh` is short, and its fixture is worth reading. Lesson 01's patch changed a probe path with a JSON patch; the canary's `-upstream` is one of its container's `args`.

</details>

<details>
<summary>Hint 2: the ideas</summary>

A command started with `&` runs in the background, `$!` is its process ID, and `trap '…' EXIT` runs a command however the script ends (Foundations 02). A port-forward takes a moment to start listening, so try the first request a few times before deciding Prometheus is down. A fake command can be a short script that decides what to print from its last argument, which for `curl` is the URL. Python's `json.loads` raises an error on text that isn't JSON, and a missing key raises one too: a non-zero exit you can turn into `4`.

</details>

## Exercise 1: ship a second service (about 12 hours)

1. **What you're building:** a small service of your choice with a durable dependency (a database, or a file on a volume), delivered through this unit's whole path, in its own namespace. Choose one read that proves your stored data is intact, and one client result that should stop a promotion.
2. **The finished result:**
   - An image built once, published, with its digest recorded, signed, with an SBOM attached; only the verified digest is deployed.
   - A stable and a canary Deployment, with the canary reached only on an explicit route, as in lesson 05.
   - Probes that tell starting, ready and broken apart, and a stateful part whose claim outlives its Pod, with a disruption budget, as in lesson 04.
   - One controller or job with its own service account and the least permissions it needs.
   - Ingress policies, and the namespace at Pod Security's `restricted` level.
3. **What your evidence must show:**

   | Case | Expected |
   |---|---|
   | Verify, then deploy by digest | The running image's digest equals the verified one |
   | An unsigned image of the same service | Refused before anything changes |
   | Candidate started with failing readiness | Its route fails; stable's route still returns your seeded record; promotion is refused |
   | Restore the last known good digest | Both routes answer; the seeded record is unchanged |
   | Replace the stateful Pod | The record survives; the claim's UID is unchanged |
   | Your service account: the allowed action and one it must not do | `can-i` says `yes`, then `no` |
   | A client Pod: through the front door, and directly to the database | Allowed; times out |
   | A root Pod in the namespace | Rejected at admission |

4. **Done when:** every row has a captured command and its output, and you've written a one-page handoff: what's deployed, how to promote, how to roll back, and what you would check first at 3 a.m.
5. **Stretch goal:** add a burn-rate alert for your service, tested with promtool, that fires for the failing candidate and stays quiet for a four-second blip.
6. **Hints:** lessons 01–03 are the shape of a first deployment, lesson 06 is the release path, unchanged apart from names, and lesson 10's client function is your test Pod. Keep the same order the unit used: get it running, then reachable, then durable, then released, then bounded. Each step is easier to debug when the one before it is known to work.

## Kubernetes platform extensions

These are longer, open-ended builds. Start with the [Kubernetes workload build](deep-dives/workloads-and-rollouts.md) in a disposable cluster, then pick the drills that match the platform work you expect to do.

### Cluster and workload fundamentals

On kind, follow a YAML Deployment from the API server to its ReplicaSet and Pods. Identify the scheduler, kubelet, worker nodes and the namespace boundary. Change replica count imperatively, then reconcile it from the declared manifest. Identify which labels and selectors assign traffic and which annotations carry metadata. Use rollout history, events, and current and previous logs to explain a failed health check. Compare the Deployment with a DaemonSet on eligible nodes and a finite batch Job. [Cluster architecture](https://kubernetes.io/docs/concepts/architecture/)

Trace traffic from a second Pod through DNS, a Service and its endpoints to the selected Pod. Compare ClusterIP, NodePort, LoadBalancer, and a headless Service. Exercise HTTP routing through an Ingress resource with a matching controller. Confirm the selected backend after its readiness changes.

### Development and cluster provisioning

Follow [Tilt and remote cluster provisioning](deep-dives/development-and-provisioning.md) before adapting the plan to your own environment.

Use Tilt to rebuild one service after a source edit and verify that the change reaches the local cluster. Use a clearly named kubeconfig context for an authorized remote sandbox and check the namespace and permissions before applying. With Terraform or OpenTofu, plan a sandbox cluster for one approved provider. If an account and budget are available, provision it, verify access and one workload, then tear it down and check for leftover network and storage resources. Portability practice is to identify each provider-specific cluster, identity and storage dependency in the plan.

### Access, configuration and secrets

Follow [the Sealed Secret build](deep-dives/rotate-a-sealed-secret.md) to check the rotation in a running Pod.

Mount configuration and a Secret separately. Use a namespace-scoped Sealed Secret for a disposable credential, rotate the credential, and prove that the workload picks up the new value. Check access through RBAC and test both permitted and denied routes with NetworkPolicy. Exercise Pod Security Standards through Pod Security Admission and capture one workload rejection and the smallest manifest change that permits it.

### Scheduling and autoscaling

Follow [the resource and priority build](deep-dives/requests-limits-and-priority.md) to reproduce throttling, an OOM kill and scheduler preemption.

Vary CPU and memory requests and limits. CPU time is compressible because competing tasks can receive less CPU time. Memory is incompressible in the sense that some allocations need capacity immediately. Compare CPU throttling with a memory-limit kill, kubelet node-pressure eviction, and scheduler preemption through PriorityClasses. Capture Pod and node conditions so you can distinguish all four outcomes. Compare horizontal autoscaling (replicas), vertical autoscaling (workload resources), and cluster autoscaling (nodes). Drive an HPA with queue backlog or another custom metric, then verify scale-up, scale-down, and a pending-Pod case where adding replicas alone cannot help. [Autoscaling workloads](https://kubernetes.io/docs/concepts/workloads/autoscaling/) · [Node autoscaling](https://kubernetes.io/docs/concepts/cluster-administration/node-autoscaling/) · [Node-pressure eviction](https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/) · [Pod priority and preemption](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/)

### Git and other teams

Follow [Let the cluster follow Git](deep-dives/let-the-cluster-follow-git.md), then [Let other teams ship by themselves](deep-dives/let-other-teams-ship.md). Then join them: put what the second one writes into the repository that the first one follows, so that a team ships with a pull request of four lines. Decide who has to agree to a change of the template, of the cluster's rules and of a team's own file, and show that nobody can agree to their own.

### API extensions and operators

Follow [the Report operator build](deep-dives/report-operator.md) for the scaffolding, reconciler and cleanup check.

Compare CRDs, admission webhooks, and API aggregation by identifying where each handles a request. Study reconciliation in cert-manager or policy admission in Kyverno. Use Kubebuilder to write a small operator whose CRD owns a batch Job. Reconcile the same object twice and verify there is one Job. Record a useful status condition and event. Use owner references for dependents and a finalizer for a simulated external allocation. Test deletion while cleanup fails, then let it succeed and verify cleanup completes. Add a validating admission rule and test behavior during a webhook outage. [Extending Kubernetes](https://kubernetes.io/docs/concepts/extend-kubernetes/) · [API aggregation](https://kubernetes.io/docs/concepts/extend-kubernetes/api-extension/apiserver-aggregation/)

### Stateful workloads and failover

Follow [the Consul and PostgreSQL recovery build](deep-dives/stateful-recovery.md) to exercise a live failover.

Deploy a Consul quorum with stable StatefulSet identities and dynamically provisioned PVCs. Map each PVC to its PV and StorageClass and document its reclaim policy. Replace a Pod and verify that it rejoins with its original claim. For a separate exercise, run a disposable replicated database, write a marker, stop the active primary, and verify which writes survive promotion. Show that the old primary cannot accept writes after it returns. Record actual client recovery time and any lost writes so the failover claim has evidence.

