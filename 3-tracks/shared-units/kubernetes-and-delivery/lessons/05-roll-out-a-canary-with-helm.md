# 05 Roll out a canary with Helm

> Shared unit: Kubernetes and delivery · Time: ~4 h · Builds on: 04

## The problem

Every upgrade so far replaced a version everywhere at once. If the new version had been broken, everyone would have found out together.

Most broken releases aren't broken in a way that stops them starting. The process runs. Its liveness check passes. It might even pass its readiness check, and still fail every real request because of a bad configuration value or a changed dependency. A check that only asks "did it start?" says yes to all of these.

A **canary** release limits who finds out. The new version, the **candidate**, runs alongside the current one, the **stable** release, and gets a small, deliberate share of traffic: test requests, or a few percent of users. You compare what those requests experienced with what stable's requests experienced. Only if the candidate does as well do you **promote** it to stable. If not, you **roll back** the candidate, and almost nobody noticed.

Lesson 02 built everything a canary needs: separate stable and canary Deployments, separate Services, and an entry proxy that sends `/candidate/…` to the canary and counts results per track. This lesson ships a candidate that starts but is never ready, and checks that every signal tells the truth about it.

## The mental model

~~~text
                      ┌─ /jobs/1 ──────────▶ frontend-stable (old version, 2 Pods) ─┐
client ─▶ entry ──────┤                                                            ├─▶ jobs
                      └─ /candidate/jobs/1 ▶ frontend-canary (candidate, 1 Pod) ───┘
                                                     │
 signals:  1. what is deployed?        helm get values, the Deployment's image
           2. is the candidate ready?  rollout status, the EndpointSlice
           3. what did clients get?    status codes per route, entry's counters per track
 decision: all three good ──▶ promote (lesson 06)      any bad ──▶ roll back the candidate
~~~

## The pattern

**Change only the canary, judge it by what clients experienced on its own route, and make promotion a separate, deliberate step.** Render the change before applying it. Keep stable's Deployment untouched while the candidate is evaluated. Use more than one signal, because each one can be fooled on its own, as the "Break it" shows.

## Build it

There's no new code in this lesson: the chart already has the switch. The canary's container gets `-fail-ready` only when `canaryFault` is set:

~~~yaml
        {{- if and (eq $name "canary") $.Values.canaryFault }}
        - "-fail-ready"
        {{- end }}
~~~

and lesson 02's frontend then answers `/live` with `200` and `/ready` with `503` for ever: a release that starts and is never ready. Real faults look different, but this one is predictable, which is what a lab needs.

### Step 1: Render before you apply

`helm template` shows exactly what would be sent to the cluster, without sending it. `--show-only` limits it to one template file:

~~~bash
helm template delivery chart --set canaryFault=true --show-only templates/frontend.yaml \
  | grep -E "name: frontend-|-fail-ready|image:"
helm template delivery chart --set canaryFault=true --show-only templates/frontend.yaml | grep -c -- "-fail-ready"
~~~

<!-- run: helm lint chart && helm template delivery chart --set canaryFault=true --show-only templates/frontend.yaml >/dev/null -->

~~~text
$ helm template delivery chart --set canaryFault=true --show-only templates/frontend.yaml | grep -E "name: frontend-|-fail-ready|image:"
metadata: {name: frontend-stable}
metadata: {name: frontend-canary}
metadata: {name: frontend-entry}
metadata: {name: frontend-stable}
        image: "switchyard-delivery:lab"
metadata: {name: frontend-canary}
        image: "switchyard-delivery:lab"
        - "-fail-ready"
metadata: {name: frontend-entry}
        image: "switchyard-delivery:lab"
$ helm template delivery chart --set canaryFault=true --show-only templates/frontend.yaml | grep -c -- "-fail-ready"
1
~~~

Exactly one `-fail-ready`, on the canary's container, and stable's and the entry's templates unchanged. (The image is the chart's default here because no image was set; on the cluster, `--reuse-values` keeps the one you installed.) Rendering first is cheap, and it's the last moment a mistake costs nothing: a typo that put `-fail-ready` on *stable* would show up here, not in production.

### Step 2: Record the baseline

Through the entry, read the job from lesson 03 on both routes. A small function makes the two-route check repeatable:

~~~bash
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
probe() { for p in /jobs/1 /candidate/jobs/1; do curl -s -o /dev/null -w "$p → %{http_code}\n" localhost:18080$p; done; }
curl -s localhost:18080/jobs/1; echo
probe
~~~

~~~text
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
$ curl -s localhost:18080/jobs/1; echo
{"id":1,"state":"completed","description":"delivery","duration_ms":0,"created_at":"2026-12-01T22:56:01.924536Z","updated_at":"2026-12-01T22:56:07.613423Z"}

$ probe
/jobs/1 → 200
/candidate/jobs/1 → 200
~~~

Job 1 from lesson 03, and both routes healthy. This is what "no change" looks like; everything after is compared with it.

### Step 3: Ship the broken candidate

`--reuse-values` keeps every setting from the current release and changes only the one you name:

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryFault=true
kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=15s
kubectl -n delivery-steps get pods -l "app in (frontend-canary,frontend-stable)"
kubectl -n delivery-steps get endpointslice -l kubernetes.io/service-name=frontend-canary \
  -o jsonpath="{range .items[*].endpoints[*]}{.targetRef.name} ready={.conditions.ready}{\"\n\"}{end}"
probe
curl -s localhost:18080/candidate/jobs/1; echo
curl -s localhost:18080/metrics
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryFault=true | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 8
$ kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=15s
Waiting for deployment "frontend-canary" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "frontend-canary" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "frontend-canary" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "frontend-canary" rollout to finish: 0 of 1 updated replicas are available...
error: timed out waiting for the condition
$ kubectl -n delivery-steps get pods -l "app in (frontend-canary,frontend-stable)"
NAME                               READY   STATUS    RESTARTS   AGE
frontend-canary-bf4dfd69d-kh4mv    0/1     Running   0          15s
frontend-stable-5f75744d87-5v5r7   1/1     Running   0          6m55s
frontend-stable-5f75744d87-9ctll   1/1     Running   0          6m58s
$ kubectl -n delivery-steps get endpointslice -l kubernetes.io/service-name=frontend-canary -o jsonpath="{range .items[*].endpoints[*]}{.targetRef.name} ready={.conditions.ready}{\"\\n\"}{end}"
frontend-canary-bf4dfd69d-kh4mv ready=false
$ probe
/jobs/1 → 200
/candidate/jobs/1 → 503
$ curl -s localhost:18080/candidate/jobs/1; echo
upstream unavailable

$ curl -s localhost:18080/metrics
# TYPE delivery_attempts_total counter
delivery_attempts_total{track="stable",result="good"} 3
delivery_attempts_total{track="stable",result="bad"} 0
delivery_attempts_total{track="canary",result="good"} 1
delivery_attempts_total{track="canary",result="bad"} 2
~~~

Go through the three signals:

1. **What's deployed:** the canary has a new Pod (`bf4dfd69d` is a new template hash); stable's Pods are the same ones as before, minutes old. Only the canary changed.
2. **Is it ready:** no. The Pod is `Running` but `0/1`, `rollout status` gave up after 15 seconds with an error (and a non-zero exit status a script can act on), and the canary's EndpointSlice lists the Pod as `ready=false`.
3. **What clients got:** `/jobs/1` still `200`, from stable. `/candidate/jobs/1` is `503 upstream unavailable`: the canary Service has no ready endpoint. The entry's counters agree: stable has only good results; the canary has two bad ones next to the good one from step 2.

The canary was down and the stable path never noticed. That's the whole point: the blast radius of this release was one route that only test traffic uses.

The `Recreate` strategy from lesson 02 is doing quiet but essential work here: the old, healthy canary Pod was stopped *before* the candidate started, so nothing could answer `/candidate/` on the candidate's behalf.

### Step 4: Roll back the candidate

The decision is rollback. Turn the fault off, and check the same signals:

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryFault=false
kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s
probe
helm history delivery -n delivery-steps --max 3
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryFault=false | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 9
$ kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s
Waiting for deployment "frontend-canary" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "frontend-canary" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "frontend-canary" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "frontend-canary" rollout to finish: 0 of 1 updated replicas are available...
Waiting for deployment "frontend-canary" rollout to finish: 0 of 1 updated replicas are available...
deployment "frontend-canary" successfully rolled out
$ probe
/jobs/1 → 200
/candidate/jobs/1 → 200
$ helm history delivery -n delivery-steps --max 3
REVISION	UPDATED                 	STATUS    	CHART                    	APP VERSION	DESCRIPTION
7       	Tue Dec  1 15:04:18 2026	superseded	switchyard-delivery-0.1.0	           	Upgrade complete
8       	Tue Dec  1 15:05:47 2026	superseded	switchyard-delivery-0.1.0	           	Upgrade complete
9       	Tue Dec  1 15:06:04 2026	deployed  	switchyard-delivery-0.1.0	           	Upgrade complete
~~~

The canary is ready and both routes answer again. `helm history` shows each release as a numbered revision: 8 shipped the fault and 9 removed it. Helm keeps those revisions as Secrets in the namespace (you saw them in lesson 03), and `helm rollback delivery 7 -n delivery-steps` would have returned to the revision before the fault just as well. Either way, the rollback is itself a recorded release.

What would **promotion** have looked like? Setting stable's image to the candidate's. But nothing so far stops someone from doing that with a candidate that's failing, or from promoting a *different* image than the one that was tested. Lesson 06 makes promotion a script that refuses both.

## Break it

Give the canary the strategy you'd use for any ordinary service, a rolling update, and ship the same fault. Two edits straight to the Deployment, without Helm:

~~~bash
kubectl -n delivery-steps patch deployment frontend-canary --type=json -p '[
  {"op":"replace","path":"/spec/strategy","value":{"type":"RollingUpdate"}},
  {"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"-fail-ready"}]'
kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=15s
kubectl -n delivery-steps get pods -l app=frontend-canary
probe
~~~

~~~text
$ kubectl -n delivery-steps patch deployment frontend-canary --type=json -p '[{"op":"replace","path":"/spec/strategy","value":{"type":"RollingUpdate"}},{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"-fail-ready"}]'
deployment.apps/frontend-canary patched
$ kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=15s
Waiting for deployment "frontend-canary" rollout to finish: 1 old replicas are pending termination...
error: timed out waiting for the condition
$ kubectl -n delivery-steps get pods -l app=frontend-canary
NAME                              READY   STATUS    RESTARTS   AGE
frontend-canary-66f9f6455-mwqv6   1/1     Running   0          21s
frontend-canary-bf4dfd69d-lzz92   0/1     Running   0          16s
$ probe
/jobs/1 → 200
/candidate/jobs/1 → 200
~~~

The candidate is just as broken (`0/1`), and `rollout status` still times out. But **`/candidate/jobs/1` now answers `200`**. A rolling update keeps the old Pod serving until the new one is ready, which for a normal service is exactly right: no gap. For a canary, it means the old version answers the canary route on the candidate's behalf, for as long as the candidate stays unready. Anyone judging the release by its canary route's results would see a perfect record and promote a version that never served a single request.

Two lessons. A canary must be the candidate and only the candidate. And no single signal is enough: here the client signal lied and the rollout signal told the truth; in lesson 03's "Break it" it was the other way round.

Undo it in two moves: put the strategy back by hand, then let Helm put its own template back:

~~~bash
kubectl -n delivery-steps patch deployment frontend-canary --type=json \
  -p '[{"op":"replace","path":"/spec/strategy","value":{"type":"Recreate"}}]'
helm upgrade delivery chart -n delivery-steps --reuse-values --force-conflicts
kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s
kubectl -n delivery-steps get deployment frontend-canary \
  -o jsonpath="{.spec.strategy.type} {.spec.template.spec.containers[0].args}{\"\n\"}"
kill %1
~~~

~~~text
$ kubectl -n delivery-steps patch deployment frontend-canary --type=json -p '[{"op":"replace","path":"/spec/strategy","value":{"type":"Recreate"}}]'
deployment.apps/frontend-canary patched
$ helm upgrade delivery chart -n delivery-steps --reuse-values --force-conflicts | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 7
$ kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s
Waiting for deployment "frontend-canary" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "frontend-canary" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "frontend-canary" rollout to finish: 0 out of 1 new replicas have been updated...
Waiting for deployment "frontend-canary" rollout to finish: 0 of 1 updated replicas are available...
Waiting for deployment "frontend-canary" rollout to finish: 0 of 1 updated replicas are available...
deployment "frontend-canary" successfully rolled out
$ kubectl -n delivery-steps get deployment frontend-canary -o jsonpath="{.spec.strategy.type} {.spec.template.spec.containers[0].args}{\"\\n\"}"
Recreate ["-name=frontend-canary","-upstream=http://jobs:8080","-startup-delay=0s"]
~~~

Back to `Recreate`, and no `-fail-ready`. The `Waiting` lines show `Recreate` at work: the old Pod stopped before the new one started, so for a few seconds no canary was available at all.

Why not Helm alone? When your patch set the type to `RollingUpdate`, the API server filled in that strategy's settings with their **defaults**, `rollingUpdate: {maxSurge: 25%, maxUnavailable: 25%}`, as it does for any field you leave out. Helm's chart says `type: Recreate` and says nothing about `rollingUpdate`, so Helm leaves those defaults where they are, and the result, `Recreate` with rolling-update settings, is invalid. Run the `helm upgrade` first and it fails with `spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy type is 'Recreate'`. Replacing the whole `strategy` object by hand removes the defaults with it.

Why `--force-conflicts`? Helm 4 sends charts with **server-side apply**: the API server records which tool "owns" each field of an object (its **field manager**). Your `kubectl patch` made `kubectl` the owner of the canary's strategy and arguments. A normal `helm upgrade` that wants to change those fields stops with `conflict with "kubectl" … .spec.template.spec.containers[name="frontend"].args` rather than silently overwriting someone else's change. `--force-conflicts` says "I know; take them back". Use it deliberately, after a hand-made change you mean to undo, and expect it again in lesson 06, where a promotion script changes an image by hand.

## Check it

1. Name the three signals used to judge the candidate, and what each one would show for a candidate that's ready but returns `500` to every request.
2. Why did the stable route stay healthy while the canary was down?
3. Why does `rollout status` use a short timeout here, and what does its exit status give a script?
4. In the "Break it", which signal caught the bad candidate, and which was fooled?
5. Why is promotion a separate step from shipping the canary?

<details>
<summary>Answers</summary>

1. What's deployed (the canary's template and image changed, stable's didn't); readiness (`rollout status` succeeds, the endpoint is ready, because the candidate *is* ready); client results (`500` on `/candidate/…`, and bad counts on the canary track). Only the client signal catches that one, which is why lesson 08 alerts on it.
2. Stable's Deployment wasn't changed at all: same template, same Pods. The fault was only in the canary's template, and the entry sends only `/candidate/` there.
3. A candidate that will become ready usually does within seconds; waiting long only delays the decision. A non-zero exit status lets a script stop before doing anything else, which is how lesson 06's promotion refuses an unready candidate.
4. `rollout status` (readiness) caught it: the new Pod never became ready. The client results on `/candidate/` were fooled, because the old canary Pod answered them.
5. So that what was tested is what gets promoted, and only after the evidence is in. Shipping a candidate should be safe to do at any time; promoting one changes what everyone gets, and deserves its own checks.

</details>

This proves a failed candidate stays contained on its own route, that the signals disagree in instructive ways, and that a rollback is one recorded upgrade. It doesn't prove the candidate being judged is the image you think it is, or stop someone from promoting it anyway. That's lesson 06.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `/candidate/…` returns `200` while the canary is `0/1` | The canary isn't using `Recreate`, so an old Pod is still serving | Check `kubectl -n delivery-steps get deploy frontend-canary -o jsonpath='{.spec.strategy}'` |
| `-fail-ready` appears on stable in the rendered output | The `if` in the template lost its `eq $name "canary"` | Fix the template; this is why you render first |
| `Error: UPGRADE FAILED: … has no deployed releases` | The release isn't installed in this namespace | Check `helm list -n delivery-steps` |
| `--reuse-values` brought back an old setting you didn't expect | It reuses *all* previous values | `helm get values delivery -n delivery-steps` shows what's in effect |
| `probe: command not found` | The function was defined in another terminal | Define it again |
| `UPGRADE FAILED: … spec.strategy.rollingUpdate: Forbidden` | The canary was switched to `RollingUpdate` by hand, and its defaults stayed | Replace `/spec/strategy` with `{"type":"Recreate"}` as in the "Break it", then upgrade again |
| `UPGRADE FAILED: conflict occurred … conflict with "kubectl"` | A field was changed by hand with `kubectl` since Helm last applied it | Check what changed; `helm upgrade … --force-conflicts` to hand it back to Helm |

Read more: Helm documentation, [`helm upgrade`](https://helm.sh/docs/helm/helm_upgrade/) and [`helm rollback`](https://helm.sh/docs/helm/helm_rollback/); and Google's SRE workbook, [Canarying Releases](https://sre.google/workbook/canarying-releases/).
