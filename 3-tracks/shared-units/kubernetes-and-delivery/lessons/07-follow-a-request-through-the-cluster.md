# 07 Follow a request through the cluster

> Shared unit: Kubernetes and delivery · Time: ~4 h · Builds on: 06

## The problem

A request to `/jobs/1` now passes through three processes before it's answered: the entry proxy, a stable frontend, and the jobs API. When it's slow, or fails, which one was it? Each process has its own log, on its own Pod, with its own timestamps, and two of the three processes run as several copies. Searching every log for "around 14:02" doesn't scale past a handful of requests.

What's needed is a thread through the request: an identifier created at the first hop, passed along to every next hop, and recorded by each one along with what it did and how long it took. That's **distributed tracing**, and Core 06 introduced it. This lesson carries it across the cluster and collects every hop's record in one place.

## The mental model

~~~text
client ──▶ frontend-entry                       ──▶ frontend-stable                      ──▶ jobs
           span: trace T, id A, no parent            span: trace T, id B, parent A
           sends  traceparent: 00-T-A-01             sends traceparent: 00-T-B-01
              │                                         │
              └──────────── OTLP/HTTP ─────────▶ Collector ◀───────── OTLP/HTTP ──┘
                                                 (prints every span it receives)
~~~

- A **trace** is one request's whole journey; every operation in it shares the **trace ID** T.
- A **span** is one operation in it, with its own **span ID** and its **parent's** span ID. Parent links turn a pile of spans into a tree.
- The **`traceparent`** header (a W3C standard) carries the trace ID and the caller's span ID to the next hop.
- The **OpenTelemetry Collector** receives spans over **OTLP**, the OpenTelemetry protocol, and sends them on: to a tracing database in production, or, here, to its own log.

## The pattern

**Continue an incoming trace if it's valid, start one if not, give every hop its own span, and export spans without ever slowing the request.** Return the trace ID to the client, so a support ticket can quote it. Check propagation with the IDs themselves: same trace ID, and each child's parent is the previous hop's span.

## Build it

Lesson 02 already wrote the tracing code, `delivery/internal/telemetry/trace.go`: `Begin` continues or starts a trace, `Header` writes `traceparent`, and the reporter exports finished spans with a bounded queue and a short timeout. The proxies call it for every request. What's missing is a test of the linkage, and somewhere to send the spans.

### Step 1: Test the linkage

Create `delivery/internal/telemetry/trace_test.go`:

<!-- file: delivery/internal/telemetry/trace_test.go -->
~~~go
package telemetry

import (
	"strings"
	"testing"
	"time"
)

func TestTraceContinuesAcrossHop(t *testing.T) {
	root := Begin("", "edge", time.Now())
	next := Begin(root.Header(), "frontend", time.Now())
	if next.TraceID != root.TraceID || next.ParentSpanID != root.SpanID || next.SpanID == root.SpanID {
		t.Fatal("invalid parent linkage", root, next)
	}
	bad := Begin("00-"+strings.Repeat("0", 32)+"-"+root.SpanID+"-01", "frontend", time.Now())
	if bad.ParentSpanID != "" || !validID(bad.TraceID, 16) {
		t.Fatal(bad)
	}
	t.Log("frontend span kept the edge trace ID and used the edge span as its parent")
}
~~~

- `root` starts a trace (no incoming header). `next` begins from `root`'s header, as the next hop would. The test requires the **same trace ID**, `next`'s **parent = root's span ID**, and a **different** span ID of its own.
- Then a header with an all-zero trace ID, which the W3C format declares invalid. `Begin` must start a fresh, valid trace and record no parent: a caller can't inject a meaningless trace, or attach your spans to someone else's.

~~~bash
(cd delivery && go test -race -count=1 -v ./internal/telemetry)
~~~

<!-- run: (cd delivery && go test -race -count=1 -v ./internal/telemetry) -->

~~~text
$ (cd delivery && go test -race -count=1 -v ./internal/telemetry)
=== RUN   TestTraceContinuesAcrossHop
    trace_test.go:19: frontend span kept the edge trace ID and used the edge span as its parent
--- PASS: TestTraceContinuesAcrossHop (0.00s)
PASS
ok  	switchyard/delivery/internal/telemetry	1.036s
~~~

### Step 2: A Collector that prints

Create `chart/files/observability/collector.yaml`:

<!-- file: chart/files/observability/collector.yaml -->
~~~yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
~~~

A Collector is configured as a **pipeline**: receivers take data in, exporters send it out. This one has one receiver, OTLP over HTTP on port 4318 (the standard port), and one exporter, `debug`, which writes every span to the Collector's log in detail. In production the exporter would be Jaeger, Tempo, or a vendor's endpoint; the receiving side, and everything your services do, would stay the same.

### Step 3: The observability stack

Create `chart/templates/observability.yaml`:

<!-- file: chart/templates/observability.yaml -->
~~~yaml
{{- if .Values.observability.enabled }}
apiVersion: v1
kind: ConfigMap
metadata: {name: delivery-observability}
data:
{{ (.Files.Glob "files/observability/*").AsConfig | indent 2 }}
{{- range $app := list "collector" "prometheus" "grafana" }}
{{- $images := dict "collector" $.Values.observability.collectorImage "prometheus" $.Values.observability.prometheusImage "grafana" $.Values.observability.grafanaImage }}
{{- $ports := dict "collector" 4318 "prometheus" 9090 "grafana" 3000 }}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: {{ $app }}}
spec:
  replicas: 1
  selector: {matchLabels: {app: {{ $app }}}}
  template:
    metadata: {labels: {app: {{ $app }}}}
    spec:
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: {{ if eq $app "grafana" }}472{{ else }}65532{{ end }}
        runAsGroup: {{ if eq $app "grafana" }}472{{ else }}65532{{ end }}
        fsGroup: {{ if eq $app "grafana" }}472{{ else }}65532{{ end }}
        seccompProfile: {type: RuntimeDefault}
      containers:
      - name: {{ $app }}
        image: {{ index $images $app | quote }}
        securityContext: {{- include "delivery.security" $ | nindent 10 }}
        {{- if eq $app "collector" }}
        args: ["--config=/etc/lab/collector.yaml"]
        {{- else if eq $app "prometheus" }}
        args: ["--config.file=/etc/lab/prometheus.yaml", "--storage.tsdb.path=/working"]
        {{- else }}
        env:
        - {name: GF_PATHS_DATA, value: /working}
        - {name: GF_PLUGINS_PREINSTALL_DISABLED, value: "true"}
        - {name: GF_AUTH_ANONYMOUS_ENABLED, value: "true"}
        - {name: GF_AUTH_ANONYMOUS_ORG_ROLE, value: Viewer}
        - {name: GF_SECURITY_DISABLE_INITIAL_ADMIN_CREATION, value: "true"}
        {{- end }}
        ports: [{name: http, containerPort: {{ index $ports $app }}}]
        readinessProbe:
          tcpSocket: {port: http}
          periodSeconds: 2
        volumeMounts:
        - {name: config, mountPath: /etc/lab, readOnly: true}
        - {name: working, mountPath: /working}
        {{- if eq $app "grafana" }}
        - {name: config, mountPath: /etc/grafana/provisioning/datasources/lab.yaml, subPath: grafana.yaml, readOnly: true}
        - {name: config, mountPath: /etc/grafana/provisioning/dashboards/lab.yaml, subPath: provider.yaml, readOnly: true}
        {{- end }}
        resources:
          requests: {cpu: 20m, memory: 24Mi}
          limits: {memory: 384Mi}
      volumes:
      - name: config
        configMap: {name: delivery-observability}
      - {name: working, emptyDir: {}}
---
apiVersion: v1
kind: Service
metadata: {name: {{ $app }}}
spec:
  selector: {app: {{ $app }}}
  ports: [{name: http, port: {{ index $ports $app }}, targetPort: http}]
{{- end }}
{{- end }}
~~~

When `observability.enabled` is set, it renders:

- One **ConfigMap**, `delivery-observability`, holding every file in `chart/files/observability/`. Right now that's only `collector.yaml`; lesson 08 adds Prometheus's and Grafana's.
- Then, with `range`, three Deployments and Services: `collector` (port 4318), `prometheus` (9090) and `grafana` (3000). Each runs a pinned image from values, as a non-root user (Grafana's image expects user 472), with the ConfigMap mounted at `/etc/lab` and an `emptyDir` for working data.
  - The Collector gets `--config=/etc/lab/collector.yaml`.
  - Prometheus gets its config file and a storage path (lesson 08).
  - Grafana gets environment settings: anonymous, read-only viewing, no admin account, no plugin downloads; and two provisioning files mounted where Grafana looks for them (lesson 08).

And in lesson 02's `frontend.yaml`, observability being on adds `-otlp=http://collector:4318/v1/traces` to every frontend.

~~~bash
helm lint chart --set observability.enabled=true
~~~

<!-- run: helm lint chart --set observability.enabled=true -->

### Step 4: Turn it on

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values --set observability.enabled=true
kubectl -n delivery-steps rollout status deployment/collector --timeout=120s
kubectl -n delivery-steps rollout status deployment/frontend-entry --timeout=120s
kubectl -n delivery-steps rollout status deployment/frontend-stable --timeout=120s
kubectl -n delivery-steps get pods -l "app in (collector,prometheus,grafana)"
kubectl -n delivery-steps get deployment frontend-entry -o jsonpath="{.spec.template.spec.containers[0].args}{\"\n\"}"
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set observability.enabled=true | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 13
$ kubectl -n delivery-steps rollout status deployment/collector --timeout=120s
Waiting for deployment "collector" rollout to finish: 0 of 1 updated replicas are available...
deployment "collector" successfully rolled out
$ kubectl -n delivery-steps rollout status deployment/frontend-entry --timeout=120s | tail -1; kubectl -n delivery-steps rollout status deployment/frontend-stable --timeout=120s | tail -1
deployment "frontend-entry" successfully rolled out
deployment "frontend-stable" successfully rolled out
$ kubectl -n delivery-steps get pods -l "app in (collector,prometheus,grafana)"
NAME                          READY   STATUS    RESTARTS      AGE
collector-76f4978bb9-l6g6r    1/1     Running   0             16s
grafana-779d59cbb6-8glpt      0/1     Running   0             16s
prometheus-6dd87df48f-fc8ss   0/1     Running   2 (13s ago)   16s
$ kubectl -n delivery-steps get deployment frontend-entry -o jsonpath="{.spec.template.spec.containers[0].args}{\"\\n\"}"
["-name=frontend-entry","-upstream=http://frontend-stable:8080","-candidate=http://frontend-canary:8080","-otlp=http://collector:4318/v1/traces"]
~~~

- The Collector is `Running` and ready: its pipeline started.
- **Prometheus keeps restarting and Grafana isn't ready. That's expected.** Depending on the moment you look, Prometheus shows `CrashLoopBackOff` or `Running` but not ready, with its restart count climbing. The ConfigMap holds only `collector.yaml` so far: Prometheus exits because its config file doesn't exist, and Grafana waits for provisioning files. Lesson 08 adds both files.
- Turning observability on changed the frontends' Pod template (the new `-otlp` argument), so all three frontends rolled out again. The entry's arguments now name the Collector's Service by its DNS name, `collector`, exactly as lesson 02's proxies name each other.

### Step 5: Follow one request

Send one request through the entry and keep its trace ID, then find every span with that ID in the Collector's log:

~~~bash
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
curl -s -D - -o /dev/null localhost:18080/health | grep -i x-lab-trace
trace=<the X-Lab-Trace value>
kubectl -n delivery-steps logs deployment/collector | grep -B5 -A3 "Trace ID       : $trace" \
  | grep -E "service.name|Trace ID|Parent ID|    ID  |Name  "
~~~

`curl -D -` prints the response headers. Paste the trace ID it shows in place of `<the X-Lab-Trace value>`.

~~~text
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
$ curl -s -D - -o /dev/null localhost:18080/health | grep -i x-lab-trace
X-Lab-Trace: 2b61d95484a9abfd04f5b4bae98eb8cb
X-Lab-Trace: 2b61d95484a9abfd04f5b4bae98eb8cb
$ trace=<the X-Lab-Trace value>
$ kubectl -n delivery-steps logs deployment/collector | grep -B5 -A3 "Trace ID       : $trace" | grep -E "service.name|Trace ID|Parent ID|    ID  |Name  "
     -> service.name: Str(frontend-stable)
    Trace ID       : 2b61d95484a9abfd04f5b4bae98eb8cb
    Parent ID      : 00ddfbe2f1102910
    ID             : cf1f023931efabe7
    Name           : frontend-stable
     -> service.name: Str(frontend-entry)
    Trace ID       : 2b61d95484a9abfd04f5b4bae98eb8cb
    Parent ID      :
    ID             : 00ddfbe2f1102910
    Name           : frontend-entry
~~~

Two spans, one request:

- Both carry the **same trace ID**, the value `curl` showed. That ID is what ties them together.
- `frontend-entry` has an **empty parent**: it was the first hop, so it started the trace.
- `frontend-stable`'s **parent is the entry's span ID** (`00dd…` here). That's the `traceparent` header at work: the entry sent `00-<trace>-<its own span ID>-01`, and the stable frontend began its span from it.
- Each span has its **own** ID. The tree is: entry → stable.
- The Collector prints spans in the order their batches arrived, so the child may come first, as it did here. The parent IDs, not the print order, give the tree.

`X-Lab-Trace` appears twice because both hops set it. The entry sets it on its response, then the reverse proxy copies the upstream's response headers onto that response, and the stable frontend had set its own. The values match, which is one more check of the same fact.

The jobs API doesn't appear, though the stable frontend passed `/health` on to it: the jobs API doesn't report spans. It received the `traceparent` header and ignored it. A trace only shows the hops that report spans, and a missing hop isn't proof the request skipped it.

## Break it

The proxies trust a well-formed incoming `traceparent`, and must refuse a malformed one. Send one of each, with a made-up trace ID, and look at the trace ID that comes back:

~~~bash
curl -s -D - -o /dev/null -H "traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" localhost:18080/health | grep -i x-lab-trace
curl -s -D - -o /dev/null -H "traceparent: 00-00000000000000000000000000000000-b7ad6b7169203331-01" localhost:18080/health | grep -i x-lab-trace
kill %1
~~~

~~~text
$ curl -s -D - -o /dev/null -H "traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" localhost:18080/health | grep -i x-lab-trace
X-Lab-Trace: 0af7651916cd43dd8448eb211c80319c
X-Lab-Trace: 0af7651916cd43dd8448eb211c80319c
$ curl -s -D - -o /dev/null -H "traceparent: 00-00000000000000000000000000000000-b7ad6b7169203331-01" localhost:18080/health | grep -i x-lab-trace
X-Lab-Trace: b48abcc516e00114da3639c352cbd8b2
X-Lab-Trace: b48abcc516e00114da3639c352cbd8b2
~~~

- The **well-formed** header's trace ID, `0af7…319c`, came straight back: the entry continued the caller's trace instead of starting its own. That's what lets a trace begin in a browser or another service and continue through yours.
- The **all-zero** trace ID was refused. The response carries a fresh, random ID, so the entry started a new trace, as the test in step 1 required. The caller's span ID was dropped too: a span with an invalid trace ID can't be anyone's parent.

That's the rule from the pattern: continue a valid trace, start a new one otherwise. Accepting garbage would merge every request that sent the same meaningless ID into one huge "trace".

## Check it

1. What do the trace ID and the parent span ID each prove about two spans?
2. Why does each hop create a new span ID instead of reusing the incoming one?
3. The Collector is down. What happens to requests, and to spans?
4. Why is an all-zero trace ID refused rather than continued?
5. A client reports a failed request and quotes its `X-Lab-Trace`. What can you find with it?

<details>
<summary>Answers</summary>

1. The same trace ID says they belong to the same request. The child's parent ID equal to the other's span ID says which one called which.
2. Each hop is a separate operation with its own timing and outcome. Reusing the caller's ID would merge two operations into one, and lose the parent link that orders them.
3. Requests are unaffected: the reporter drops spans when its queue is full and gives each export 350 ms. Spans from that period are lost.
4. The W3C format defines all zeros as invalid. Continuing it would group unrelated requests that all sent the same meaningless ID into one "trace".
5. Every span of that request, from every hop, in the tracing backend (here, the Collector's log): which hops it passed, which one failed, and how long each took.

</details>

This proves one request keeps its identity across every hop, and that the evidence collects in one place. It doesn't turn that evidence into a **decision**: whether the canary is failing enough to stop a release. That's lesson 08.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| No spans in the Collector's log | Frontends started before observability was on, or don't have `-otlp` | Check the entry's args (step 4); `kubectl -n delivery-steps rollout restart deployment/frontend-entry` |
| Only the entry's span appears | The stable frontend's export failed or isn't configured | Check `frontend-stable`'s args for `-otlp` too |
| `grep` finds nothing | The trace ID was pasted with a stray `\r` or quote | Copy just the 32 hex characters |
| Prometheus or Grafana not running | Expected in this lesson: their configuration arrives in lesson 08 | Carry on; lesson 08 brings them up |

Read more: W3C, [Trace Context](https://www.w3.org/TR/trace-context/), sections 3.2 (the `traceparent` header) and 3.2.2.3 (invalid IDs); OpenTelemetry, [Collector configuration](https://opentelemetry.io/docs/collector/configuration/).
