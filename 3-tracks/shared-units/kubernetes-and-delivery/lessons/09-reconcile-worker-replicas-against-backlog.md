# 09 Reconcile worker replicas against backlog

> Shared unit: Kubernetes and delivery · Time: ~6 h · Builds on: 08

## The problem

One worker runs one job at a time. When a burst of 30 jobs arrives, they wait in Core 03's durable queue, and the last one waits for all the others. More workers would clear the queue faster, and when it's empty, extra workers are just idle Pods holding reserved CPU and memory.

You could change the worker count by hand. Better: a small program that watches the queue and sets the count. That raises two questions this lesson is mostly about.

- **What should it believe?** The queue depth comes over the network from the jobs API. It might be missing, garbage, or briefly zero between two bursts. A controller that scales down the moment the queue looks empty, then up again a second later, **flaps**, and every flap starts or stops Pods.
- **What may it do?** A controller that can edit Deployments can edit *any* field: the image, the command, the jobs API's replica count. Core 03 says the jobs coordinator must never run twice. The scaler needs permission to change one number on one object, and nothing else.

## The mental model

Kubernetes is built from **controllers**, and this lesson writes one. Every controller is the same loop:

~~~text
every 2 s:
  observe   backlog  = jobs_queue_depth from http://jobs:8080/metrics   (refuse bad samples)
            current  = GET  …/deployments/worker/scale                    (replicas + resourceVersion)
  decide    desired  = min(4, 1 + backlog/3), but go DOWN only after 3 quiet readings in a row
  act       if desired ≠ current:
              PUT …/deployments/worker/scale {replicas: desired, resourceVersion: as read}
              409 Conflict → someone else changed it; recompute next time
~~~

The **scale subresource** is a tiny view of a Deployment: just its replica count. Kubernetes lets you grant permission on that view alone, so a controller can resize a Deployment without being able to touch its Pod template.

The `resourceVersion` makes the write safe: the API server accepts the update only if the object hasn't changed since it was read. That's **optimistic concurrency**: no locks, just "if someone got there first, you lose, read again".

## The pattern

**Reconcile from observations, bound every decision, scale up fast and down slowly, and grant the controller exactly the one subresource it writes.** Treat a missing or invalid reading as "don't know", never as zero. And give the replica count one owner: once the controller manages it, the chart must stop setting it.

## Build it

### Step 1: The policy, without a cluster

The decision logic is pure functions, so it can be tested in milliseconds. Create `delivery/internal/scaling/policy.go`:

<!-- file: delivery/internal/scaling/policy.go -->
~~~go
package scaling

import (
	"bufio"
	"errors"
	"io"
	"math"
	"strconv"
	"strings"
)

func Backlog(r io.Reader) (int, error) {
	s := bufio.NewScanner(r)
	for s.Scan() {
		raw, ok := strings.CutPrefix(s.Text(), "jobs_queue_depth ")
		if !ok {
			continue
		}
		n, err := strconv.ParseFloat(raw, 64)
		if err != nil || math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || n > 1e6 || math.Trunc(n) != n {
			return 0, errors.New("queue depth is missing a usable sample")
		}
		return int(n), nil
	}
	if err := s.Err(); err != nil {
		return 0, err
	}
	return 0, errors.New("queue depth was absent")
}

type Policy struct{ quiet int }

func (p *Policy) Recommend(current, backlog int) int {
	desired := min(4, 1+backlog/3)
	if desired >= current {
		p.quiet = 0
		return desired
	}
	p.quiet++
	if p.quiet < 3 {
		return current
	}
	p.quiet = 0
	return desired
}

func (p *Policy) Reset() { p.quiet = 0 }
~~~

`Backlog` reads Prometheus text format and finds the line starting `jobs_queue_depth `, the Core 03 gauge that counts jobs waiting in PostgreSQL. It refuses anything that isn't a plain whole number from 0 to a million: `NaN`, infinity, negatives, fractions (a count of jobs can't be 1.5) and absurdly large values. A missing line is an error too. Every refusal says "I don't know", which is different from "the queue is empty".

`Policy.Recommend`:

- `desired = min(4, 1 + backlog/3)`: one worker, plus one for every three waiting jobs, never more than four. The ceiling is the safety bound: a bug or a flood can't scale the workers to a thousand.
- If `desired` is at least the current count, return it at once and reset the quiet counter: **scale up immediately**.
- If it's lower, count a quiet reading, and only after **three in a row** return the lower number: **scale down slowly**. One empty reading between two bursts changes nothing.
- `Reset` clears the count; the controller calls it after a bad reading, so "quiet" has to be three *good* readings in a row.

Create `delivery/internal/scaling/policy_test.go`:

<!-- file: delivery/internal/scaling/policy_test.go -->
~~~go
package scaling

import (
	"strings"
	"testing"
)

func TestPolicy(t *testing.T) {
	var p Policy
	if p.Recommend(1, 100) != 4 || p.Recommend(4, 0) != 4 || p.Recommend(4, 0) != 4 || p.Recommend(4, 0) != 1 {
		t.Fatal("expected a bounded scale-up and three samples before scale-down")
	}
	for _, s := range []string{"jobs_queue_depth NaN", "jobs_queue_depth -1", "nothing", "jobs_queue_depth 1.5"} {
		if _, err := Backlog(strings.NewReader(s)); err == nil {
			t.Fatal("invalid sample accepted", s)
		}
	}
	n, err := Backlog(strings.NewReader("jobs_queue_depth 5"))
	if n != 5 || err != nil {
		t.Fatal(n, err)
	}
	t.Log("bounded recommendations, stabilized scale-down, and refused invalid readings")
}
~~~

A backlog of 100 recommends 4 (the ceiling, not 34); three empty readings at 4 replicas recommend 4, 4, then 1; four kinds of bad sample are refused; and a good one is read.

~~~bash
(cd delivery && go vet ./... && go test -race -count=1 -v ./internal/scaling)
~~~

<!-- run: (cd delivery && go vet ./... && go test -race -count=1 -v ./internal/scaling) -->

~~~text
$ (cd delivery && go vet ./... && go test -race -count=1 -v ./internal/scaling)
=== RUN   TestPolicy
    policy_test.go:22: bounded recommendations, stabilized scale-down, and refused invalid readings
--- PASS: TestPolicy (0.00s)
PASS
ok  	switchyard/delivery/internal/scaling	1.022s
~~~

### Step 2: Talk to the Kubernetes API

The controller is `delivery/cmd/scale-worker/main.go`, in four parts. It uses plain HTTP against the Kubernetes API, no client library, so you can see exactly what it sends. Create it with its types:

<!-- file: delivery/cmd/scale-worker/main.go -->
~~~go
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"switchyard/delivery/internal/scaling"
)

type scale struct {
	APIVersion string `json:"apiVersion"`
	Kind       string `json:"kind"`
	Metadata   struct {
		Name            string `json:"name"`
		Namespace       string `json:"namespace"`
		ResourceVersion string `json:"resourceVersion"`
	} `json:"metadata"`
	Spec struct {
		Replicas int `json:"replicas"`
	} `json:"spec"`
}

type controller struct {
	api                          *http.Client
	http                         *http.Client
	endpoint, metrics, tokenPath string
	policy                       scaling.Policy
}
~~~

- `scale` is the JSON shape of a Scale object: kind, name, namespace, **`resourceVersion`**, and `spec.replicas`. The controller reads one, changes `replicas`, and sends the same object back.
- `controller` holds two HTTP clients (one for the Kubernetes API, one for the jobs metrics), the scale and metrics URLs, the path of its API token, and the policy.

Append the two calls:

<!-- append: delivery/cmd/scale-worker/main.go -->
~~~go
func (c *controller) ask(ctx context.Context, method, token string, body []byte) (*http.Response, error) {
	r, err := http.NewRequestWithContext(ctx, method, c.endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Content-Type", "application/json")
	return c.api.Do(r)
}

func (c *controller) readBacklog(ctx context.Context) (int, error) {
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, c.metrics, nil)
	if err != nil {
		return 0, err
	}
	res, err := c.http.Do(r)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return 0, fmt.Errorf("metrics status %d", res.StatusCode)
	}
	return scaling.Backlog(io.LimitReader(res.Body, 1<<20))
}
~~~

- `ask` sends one request to the scale URL with the **service account token** as a bearer token: that's how the Pod proves to the API server who it is.
- `readBacklog` fetches the jobs API's `/metrics` and hands at most 1 MB of it to `Backlog`. A non-200 status is an error.

### Step 3: One reconciliation

Append the loop body:

<!-- append: delivery/cmd/scale-worker/main.go -->
~~~go
func (c *controller) reconcile(ctx context.Context) error {
	current, err := c.readBacklog(ctx)
	if err != nil {
		c.policy.Reset()
		return err
	}
	token, err := os.ReadFile(c.tokenPath)
	if err != nil {
		return err
	}
	t := strings.TrimSpace(string(token))
	res, err := c.ask(ctx, http.MethodGet, t, nil)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("read scale: HTTP %d", res.StatusCode)
	}
	var observed scale
	if err := json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&observed); err != nil {
		return err
	}
	if observed.Metadata.ResourceVersion == "" {
		return errors.New("scale response missing resourceVersion")
	}
	old := observed.Spec.Replicas
	desired := c.policy.Recommend(old, current)
	if old == desired {
		return nil
	}
	observed.Spec.Replicas = desired
	body, err := json.Marshal(observed)
	if err != nil {
		return err
	}
	put, err := c.ask(ctx, http.MethodPut, t, body)
	if err != nil {
		return err
	}
	defer put.Body.Close()
	io.Copy(io.Discard, io.LimitReader(put.Body, 64<<10))
	if put.StatusCode == 409 {
		return nil
	} // A later observation recomputes intent.
	if put.StatusCode != 200 {
		return fmt.Errorf("write scale: HTTP %d", put.StatusCode)
	}
	log.Printf("worker replicas %d -> %d (backlog=%d)", old, desired, current)
	return nil
}
~~~

In order:

1. Read the backlog. If that fails, reset the policy's quiet count and stop: no decision without an observation.
2. Read the token **each time**. Kubernetes rotates service account tokens; the file is updated in place, so reading it once at start-up would stop working after an hour or so.
3. `GET` the scale. It must have a `resourceVersion`.
4. Ask the policy. If the answer equals the current count, do nothing: a controller that writes only when something must change keeps API traffic low.
5. `PUT` the scale back with the new count and the **same** `resourceVersion`. A `409 Conflict` means the Deployment changed since it was read (someone ran `kubectl scale`, say). That's not an error: the next reconciliation reads the new state and recomputes. Any other non-200 is an error.
6. Log every change, with the backlog that caused it.

### Step 4: Start-up

Append `main`:

<!-- append: delivery/cmd/scale-worker/main.go -->
~~~go
func main() {
	metrics := flag.String("metrics", "http://jobs:8080/metrics", "Core 03 job metrics")
	flag.Parse()
	mount := "/var/run/secrets/kubernetes.io/serviceaccount"
	roots := x509.NewCertPool()
	ca, err := os.ReadFile(filepath.Join(mount, "ca.crt"))
	if err != nil || !roots.AppendCertsFromPEM(ca) {
		log.Fatal("cannot read API trust root")
	}
	ns, err := os.ReadFile(filepath.Join(mount, "namespace"))
	if err != nil {
		log.Fatal(err)
	}
	c := &controller{api: &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}}},
		http: &http.Client{Timeout: 2 * time.Second}, metrics: *metrics, tokenPath: filepath.Join(mount, "token"),
		endpoint: "https://kubernetes.default.svc/apis/apps/v1/namespaces/" + strings.TrimSpace(string(ns)) + "/deployments/worker/scale"}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for {
		if err := c.reconcile(ctx); err != nil && ctx.Err() == nil {
			log.Printf("reconcile: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
~~~

- Kubernetes mounts a Pod's service account credentials at `/var/run/secrets/kubernetes.io/serviceaccount`: the API server's CA certificate, the Pod's namespace, and the token.
- The API client trusts only that CA. The scale URL is built from the namespace file, so the controller can only ever address the `worker` Deployment in its own namespace.
- Then the loop: reconcile, wait 2 s, repeat, until `SIGTERM`.

### Step 5: Its identity and its permission

Create `chart/templates/scaler.yaml`:

<!-- file: chart/templates/scaler.yaml -->
~~~yaml
{{- if .Values.scaler.enabled }}
apiVersion: v1
kind: ServiceAccount
metadata: {name: worker-scaler}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: worker-scaler}
rules:
- apiGroups: [apps]
  resources: [deployments/scale]
  resourceNames: [worker]
  verbs: [get, update]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: worker-scaler}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: worker-scaler}
subjects:
- {kind: ServiceAccount, name: worker-scaler, namespace: {{ .Release.Namespace }}}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: worker-scaler}
spec:
  replicas: 1
  strategy: {type: Recreate}
  selector: {matchLabels: {app: worker-scaler}}
  template:
    metadata: {labels: {app: worker-scaler}}
    spec:
      serviceAccountName: worker-scaler
      securityContext: {{- include "delivery.podSecurity" . | nindent 8 }}
      containers:
      - name: scaler
        image: {{ .Values.image | quote }}
        imagePullPolicy: IfNotPresent
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/app/scale-worker]
        resources:
          requests: {cpu: 15m, memory: 16Mi}
          limits: {memory: 96Mi}
{{- end }}
~~~

Four objects, only when `scaler.enabled`:

- A **ServiceAccount**, `worker-scaler`: an identity for Pods, the way a user account is for people.
- A **Role**: in this namespace, on `deployments/scale` in the `apps` API group, for the object **named `worker`** only (`resourceNames`), the verbs `get` and `update`. Nothing on the Deployment itself, nothing on any other Deployment.
- A **RoleBinding** granting that Role to that ServiceAccount.
- The controller's **Deployment**, running as `worker-scaler`. It's the only Pod in the chart whose token is mounted (every other has `automountServiceAccountToken: false`).

And remember lesson 01's worker Deployment: its `replicas` line is only rendered when the scaler is *off*. If the chart kept setting `replicas: 1`, every `helm upgrade` would scale the workers back to one, fighting the controller. One field, one owner.

~~~bash
(cd delivery && go vet ./... && go test -race -count=1 -v ./...) && helm lint chart --set scaler.enabled=true
~~~

<!-- run: (cd delivery && go vet ./... && go test -race -count=1 -v ./...) && helm lint chart --set scaler.enabled=true -->

### Step 6: Deploy it, and check its permissions

Build the `full` stage, which adds the scaler to the image, publish it to the lab registry as in lesson 06, and switch the release to its digest with the scaler on:

~~~bash
bash ops/build-image.sh switchyard-delivery:full full
bash ops/publish.sh switchyard-delivery:full localhost:15119/delivery:full | tee .lab/full.ref
helm upgrade delivery chart -n delivery-steps --reuse-values --set image="$(cat .lab/full.ref)" --set scaler.enabled=true
kubectl -n delivery-steps rollout status deployment/worker-scaler --timeout=120s
kubectl -n delivery-steps rollout status deployment/jobs --timeout=180s
kubectl -n delivery-steps get deployment worker
~~~

~~~text
$ bash ops/build-image.sh switchyard-delivery:full full 2>&1 | tail -1
#7 DONE 0.1s
$ bash ops/publish.sh switchyard-delivery:full localhost:15119/delivery:full | tee .lab/full.ref
The push refers to repository [localhost:15119/delivery]
496bdd98c93c: Waiting
26538842dfbf: Layer already exists
496bdd98c93c: Pushed
full: digest: sha256:9299a5a89cb17449d4b34c9e06717ee5a28892a2cec293d45c50b9a1895d0bfb size: 675
localhost:15119/delivery@sha256:9299a5a89cb17449d4b34c9e06717ee5a28892a2cec293d45c50b9a1895d0bfb
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set image="$(cat .lab/full.ref)" --set scaler.enabled=true | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 17
$ kubectl -n delivery-steps rollout status deployment/worker-scaler --timeout=120s | tail -1; kubectl -n delivery-steps rollout status deployment/jobs --timeout=180s | tail -1
deployment "worker-scaler" successfully rolled out
deployment "jobs" successfully rolled out
$ kubectl -n delivery-steps get deployment worker
NAME     READY   UP-TO-DATE   AVAILABLE   AGE
worker   1/1     1            1           10m
~~~

- Stable and canary keep their digests from lesson 06. `image` sets every other container: the jobs API, the worker, the entry, the metadata voters, and now the scaler.
- Publishing instead of `kind load` keeps lesson 06's rule, every workload by digest, and it matters here. Lesson 10's release job builds this same `full` stage, so it produces the same image. Once the node has pulled that image from the registry, a Pod naming the local tag `switchyard-delivery:full` would fail to pull (lesson 06, step 5). The scaler creates new worker Pods at any moment, so it would be the first to hit it.

`kubectl auth can-i` asks the API server's authorizer a question on someone's behalf, without doing anything:

~~~bash
SA=system:serviceaccount:delivery-steps:worker-scaler
kubectl -n delivery-steps auth can-i update deployments/worker --subresource=scale --as=$SA
kubectl -n delivery-steps auth can-i update deployments/worker --as=$SA
kubectl -n delivery-steps auth can-i update deployments/jobs --subresource=scale --as=$SA
kubectl -n delivery-steps auth can-i get pods --as=$SA
~~~

~~~text
$ kubectl -n delivery-steps auth can-i update deployments/worker --subresource=scale --as=system:serviceaccount:delivery-steps:worker-scaler
yes
$ kubectl -n delivery-steps auth can-i update deployments/worker --as=system:serviceaccount:delivery-steps:worker-scaler
no
$ kubectl -n delivery-steps auth can-i update deployments/jobs --subresource=scale --as=system:serviceaccount:delivery-steps:worker-scaler
no
$ kubectl -n delivery-steps auth can-i get pods --as=system:serviceaccount:delivery-steps:worker-scaler
no
~~~

Yes to the worker's scale, and no to the worker Deployment itself (its image, its command), to the jobs API's scale, and to reading Pods. `can-i` exits non-zero for "no", which is why the output says so as well.

### Step 7: A burst

Submit 30 five-second jobs, then watch the worker count and the queue depth every 10 seconds:

~~~bash
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
kubectl -n delivery-steps port-forward svc/jobs 18081:8080 >/dev/null &
for n in $(seq 30); do
  curl -s -o /dev/null -H 'Content-Type: application/json' localhost:18080/jobs -d '{"description":"burst","duration_ms":5000}'
done
curl -s localhost:18081/metrics | grep '^jobs_queue_depth'
for t in $(seq 0 10 110); do
  printf '%3ss replicas=%s ready=%s depth=%s\n' $t \
    "$(kubectl -n delivery-steps get deploy worker -o jsonpath='{.spec.replicas}')" \
    "$(kubectl -n delivery-steps get deploy worker -o jsonpath='{.status.readyReplicas}')" \
    "$(curl -s localhost:18081/metrics | awk '/^jobs_queue_depth/{print $2}')"
  sleep 10
done
kubectl -n delivery-steps logs deployment/worker-scaler
~~~

The jobs go in through the entry, as a client's would, and on through a stable frontend to the jobs API. The depth comes straight from the jobs API's own `/metrics` (port 18081), the page the scaler reads; the entry's `/metrics` on 18080 holds only its request counters.

~~~text
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
$ kubectl -n delivery-steps port-forward svc/jobs 18081:8080 >/dev/null &
$ for n in $(seq 30); do curl -s -o /dev/null -H 'Content-Type: application/json' localhost:18080/jobs -d '{"description":"burst","duration_ms":5000}'; done; curl -s localhost:18081/metrics | grep '^jobs_queue_depth'
jobs_queue_depth 29
$ watch: worker replicas and queue depth every 10 s
  0s replicas=4 ready=1 depth=29
 10s replicas=4 ready=4 depth=21
 20s replicas=4 ready=4 depth=13
 30s replicas=2 ready=2 depth=5
 40s replicas=1 ready=1 depth=1
 50s replicas=1 ready=1 depth=0
 60s replicas=1 ready=1 depth=0
 70s replicas=1 ready=1 depth=0
 80s replicas=1 ready=1 depth=0
 90s replicas=1 ready=1 depth=0
100s replicas=1 ready=1 depth=0
110s replicas=1 ready=1 depth=0
$ kubectl -n delivery-steps logs deployment/worker-scaler
2026/12/06 13:52:30 reconcile: Get "http://jobs:8080/metrics": dial tcp 10.96.85.144:8080: connect: connection refused
2026/12/06 13:52:36 worker replicas 1 -> 4 (backlog=29)
2026/12/06 13:53:06 worker replicas 4 -> 2 (backlog=5)
2026/12/06 13:53:16 worker replicas 2 -> 1 (backlog=1)
~~~

Read it as the controller saw it:

- **Up fast.** 29 jobs arrived. The very next reconcile, two seconds later, computed `min(4, 1 + 29/3) = 4` and scaled straight from 1 to 4. At `0s` the Deployment already asked for 4 replicas while only 1 was ready; by `10s` all four were running.
- **The work rate matches the arithmetic.** Each job takes 5 seconds, so four workers finish about 8 jobs every 10 seconds: 29 → 21 → 13 → 5.
- **Down slowly, and only as far as the backlog allows.** At a backlog of 5 the formula wants `1 + 5/3 = 2`, but the scaler waited for three quiet readings in a row before acting: 4 → 2 at 30 seconds, then 2 → 1 once the backlog was 1. It never went below one worker.
- **The first log line is a refused connection.** The scaler started while the jobs API was rolling out, couldn't read the metrics, and changed nothing. That's "don't know" treated as "don't act", as step 2 designed. Once the jobs API was ready, the readings resumed.
- The log has one line per change, not one per reconcile. A controller that logs every unchanged tick buries the decisions that matter.

## Break it

Widen the Role the way a hurried fix might: drop `resourceNames`, so the rule covers every Deployment's scale in the namespace:

~~~bash
kubectl -n delivery-steps patch role worker-scaler --type=json -p '[{"op":"remove","path":"/rules/0/resourceNames"}]'
kubectl -n delivery-steps auth can-i update deployments/jobs --subresource=scale --as=$SA
helm upgrade delivery chart -n delivery-steps --reuse-values --force-conflicts
kubectl -n delivery-steps auth can-i update deployments/jobs --subresource=scale --as=$SA
kill %1 %2
~~~

~~~text
$ kubectl -n delivery-steps patch role worker-scaler --type=json -p '[{"op":"remove","path":"/rules/0/resourceNames"}]'
role.rbac.authorization.k8s.io/worker-scaler patched
$ kubectl -n delivery-steps auth can-i update deployments/jobs --subresource=scale --as=system:serviceaccount:delivery-steps:worker-scaler
yes
$ helm upgrade delivery chart -n delivery-steps --reuse-values --force-conflicts | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 18
$ kubectl -n delivery-steps auth can-i update deployments/jobs --subresource=scale --as=system:serviceaccount:delivery-steps:worker-scaler
no
~~~

With one line gone, the scaler may now resize the **jobs coordinator**, which must never run as two copies. Its code would never do that today; but a bug, a misconfigured flag, or an attacker who gets into its Pod could. Permissions are what's possible, not what's intended. Helm's upgrade (with `--force-conflicts`, because `kubectl` changed the Role) put the narrow rule back, and the answer is `no` again.

## Check it

1. Why does the controller write the scale subresource instead of the Deployment?
2. A reading of `jobs_queue_depth NaN` arrives. What does the controller do, and why not treat it as zero?
3. Why scale up at once but down only after three quiet readings?
4. What does the `resourceVersion` in the `PUT` protect against, and what happens on a `409`?
5. Why does the chart stop rendering the worker's `replicas` when the scaler is enabled?
6. Why does the controller reread its token on every pass?

<details>
<summary>Answers</summary>

1. Because permission can be granted on the subresource alone. With write access to the Deployment, the controller could change its image or command; with `deployments/scale` on `worker`, it can change one number.
2. `Backlog` refuses it, `reconcile` resets the quiet count and returns an error, and nothing changes. A bad reading means "unknown"; treating it as zero could scale the workers down in the middle of a burst.
3. Waiting jobs cost latency immediately, so adding workers is urgent. Removing them is never urgent, and a single quiet reading between bursts would otherwise cause a scale-down followed straight away by a scale-up: flapping.
4. Overwriting a change made since the read, by another controller or a person. The API server rejects the stale write with `409`; the controller does nothing this pass and recomputes from fresh state on the next.
5. So the replica count has one owner. Otherwise every `helm upgrade` would reset it to 1, undoing the controller's decision.
6. Kubernetes rotates projected service account tokens and updates the file. A token read once at start-up would eventually expire and every API call would fail.

</details>

This proves the workers follow the backlog within fixed bounds, without flapping, using a permission that can't touch anything else. It doesn't prove the **cluster** enforces boundaries on everything else: any Pod in the namespace can still connect to any other, and nothing stops a Pod from running as root. That's lesson 10.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Scaler logs `read scale: HTTP 403` | The Role or RoleBinding is missing, or names another Deployment | `kubectl -n delivery-steps describe role worker-scaler`; check the `can-i` answers |
| Scaler logs `queue depth was absent` | The jobs API image doesn't export `jobs_queue_depth`, or the URL is wrong | `curl -s localhost:18080/metrics \| grep jobs_queue` through the entry |
| `cannot read API trust root` at start-up | The token isn't mounted | The scaler's Pod must not set `automountServiceAccountToken: false` |
| Workers scale to 4, then straight back to 1 | A second writer, such as a Helm value for `replicas` | The worker template must have no `replicas` when the scaler is on |
| Replicas rise but `ready` stays low | Workers can't start: image or scheduling | `kubectl -n delivery-steps describe pod -l app=worker` |
| `exec: "/app/scale-worker": no such file` | The image is an earlier stage | Build and use the `full` stage |

Read more: Kubernetes documentation, [Controllers](https://kubernetes.io/docs/concepts/architecture/controller/) and [Using RBAC Authorization](https://kubernetes.io/docs/reference/access-authn-authz/rbac/), especially "Referring to resources".
