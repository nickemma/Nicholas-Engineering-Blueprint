# 02 Reach a service by name

> Shared unit: Kubernetes and delivery · Time: ~6 h · Builds on: 01

## The problem

In lesson 01 you deleted the jobs Pod and a new one appeared, with a new name, and, though you didn't look, a **new IP address**. Pods are disposable: every replacement, every upgrade, every rescheduling onto another node gives a new address. Anything that remembered the old one is now talking to nothing.

So clients can't use Pod addresses. They need a name that stays put while the Pods behind it come and go, and that only ever leads to Pods able to serve. A Pod still loading, or one that's failing its readiness check, must be skipped, without anyone editing a configuration file.

There's a second problem coming, too. Lesson 05 will ship a **canary**: a new version that gets a small, deliberate share of traffic first, so a bad release hurts a few test requests instead of everyone. That needs two versions running side by side, each reachable on purpose, and a front door that decides which one a request goes to.

## The mental model

~~~text
client ──▶ frontend-entry ──/candidate/…──▶ frontend-canary (1 Pod) ──┐
              │                                                       ├──▶ jobs ──▶ one jobs API Pod
              └──────── everything else ──▶ frontend-stable (2 Pods) ─┘
~~~

Each arrow is to a **Service** name, never a Pod. A Service is three things:

1. A **selector**, such as `app: frontend-stable`, that picks Pods by label.
2. An **EndpointSlice**, kept up to date by Kubernetes, listing the selected Pods' addresses and whether each is **ready**.
3. A **virtual IP** (the cluster IP) and a **DNS name**. Connections to the virtual IP are forwarded to one of the *ready* endpoints by the node's networking rules (kube-proxy).

A Pod failing readiness stays in the EndpointSlice marked `ready=false`, and gets no new connections. When it passes, it's marked ready and starts receiving them.

The two frontends share **one** jobs API. Core 03's API recovers interrupted jobs at startup, so two of them would fight over the same jobs. The release under test is the frontend layer; the jobs coordinator stays single.

## The pattern

**Address services by name, route only to ready endpoints, and make the release choice explicit at a layer-7 proxy.** Every hop uses a Service name from configuration. Readiness decides membership. And which version a request reaches is decided by something you can see in the request (here, a `/candidate/` prefix), never by chance.

## Build it

### Step 1: A Go module for this unit's code

The unit's own Go programs live in a third module, `delivery/`, next to `jobs/` and `core/`. Create `delivery/go.mod`:

<!-- file: delivery/go.mod -->
~~~text
module switchyard/delivery

go 1.26
~~~

No dependencies: everything in this unit's Go code is the standard library.

### Step 2: Trace identities

The proxy will tag every request with a trace identity, so lesson 07 can follow one request through several hops. The idea is small, so it's here from the start, and lesson 07 explains it fully.

Create `delivery/internal/telemetry/trace.go`, starting with spans:

<!-- file: delivery/internal/telemetry/trace.go -->
~~~go
// Package telemetry exports a bounded stream of lab spans over OTLP/HTTP.
package telemetry

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"
)

type Span struct {
	TraceID      string `json:"traceId"`
	SpanID       string `json:"spanId"`
	ParentSpanID string `json:"parentSpanId,omitempty"`
	Name         string `json:"name"`
	Begin        int64  `json:"startTimeUnixNano,string"`
	End          int64  `json:"endTimeUnixNano,string"`
}

func validID(id string, width int) bool {
	data, err := hex.DecodeString(id)
	return err == nil && len(data) == width && id == strings.ToLower(id) &&
		strings.Trim(id, "0") != ""
}

func Begin(parent, name string, now time.Time) Span {
	s := Span{Name: name, Begin: now.UnixNano(), SpanID: hex.EncodeToString(randBytes(8))}
	parts := strings.Split(parent, "-")
	if len(parts) == 4 && parts[0] == "00" && validID(parts[1], 16) &&
		validID(parts[2], 8) && len(parts[3]) == 2 {
		s.TraceID, s.ParentSpanID = parts[1], parts[2]
	} else {
		s.TraceID = hex.EncodeToString(randBytes(16))
	}
	return s
}

func randBytes(count int) []byte {
	data := make([]byte, count)
	rand.Read(data)
	return data
}

func (s Span) Header() string { return "00-" + s.TraceID + "-" + s.SpanID + "-01" }
~~~

- A `Span` is one timed operation: a 16-byte **trace ID** shared by every operation in one request, an 8-byte **span ID** for this operation, the span ID of its **parent**, a name, and start and end times. The JSON field names follow OpenTelemetry's format, so lesson 07's Collector can read them.
- `Begin` reads the incoming `traceparent` header, the W3C standard format `00-<trace id>-<parent span id>-<flags>`. If it's well formed, the new span **continues** that trace, with the caller's span as its parent. Anything else (missing, wrong length, upper case, all zeros) starts a new trace. A malformed header from outside is never trusted.
- `Header` writes this span's own `traceparent`, to send on to the next hop.

Append the reporter, which sends finished spans to a collector:

<!-- append: delivery/internal/telemetry/trace.go -->
~~~go
type Reporter struct {
	queue chan Span
}

func New(ctx context.Context, endpoint, service string) *Reporter {
	r := &Reporter{}
	if endpoint == "" {
		return r
	}
	r.queue = make(chan Span, 64)
	go r.report(ctx, endpoint, service)
	return r
}

func (r *Reporter) End(s Span) {
	s.End = time.Now().UnixNano()
	select {
	case r.queue <- s:
	default: // Telemetry backpressure cannot stall the jobs path.
	}
}

type scope struct {
	Spans []Span `json:"spans"`
}
type resource struct {
	Resource map[string]any `json:"resource"`
	Scopes   []scope        `json:"scopeSpans"`
}
type envelope struct {
	Resources []resource `json:"resourceSpans"`
}

func (r *Reporter) report(ctx context.Context, endpoint, name string) {
	client := &http.Client{Timeout: 350 * time.Millisecond}
	service := map[string]any{"attributes": []map[string]any{
		{"key": "service.name", "value": map[string]string{"stringValue": name}},
	}}
	for {
		select {
		case <-ctx.Done():
			return
		case s := <-r.queue:
			body, err := json.Marshal(envelope{[]resource{{service, []scope{{[]Span{s}}}}}})
			if err != nil {
				continue
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
			if err != nil {
				continue
			}
			req.Header.Set("Content-Type", "application/json")
			res, err := client.Do(req)
			if err == nil {
				io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
				res.Body.Close()
			}
		}
	}
}
~~~

- `New` with no endpoint returns a reporter that drops everything, which is what this lesson uses. With one, it starts a background goroutine and a queue of 64 spans.
- `End` stamps the end time and offers the span to the queue **without waiting**: if the queue is full, the span is dropped. Tracing is useful, but never worth slowing down a request.
- `report` sends each span to the collector as OTLP/HTTP JSON, with a 350 ms timeout, and ignores the result. A slow or dead collector loses spans; it never stalls the proxy.

### Step 3: The proxy, from the bottom up

The frontend is one small program used three ways: as the stable frontend, as the canary, and as the entry that chooses between them. Create `delivery/cmd/frontend/main.go` with its building blocks:

<!-- file: delivery/cmd/frontend/main.go -->
~~~go
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"sync/atomic"
	"syscall"
	"time"

	"switchyard/delivery/internal/telemetry"
)

type sample struct{ good, bad atomic.Uint64 }

type recorder struct {
	http.ResponseWriter
	status int
}

func (r *recorder) WriteHeader(code int) {
	if r.status == 0 {
		r.status = code
	}
	r.ResponseWriter.WriteHeader(code)
}
func (r *recorder) Write(p []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.ResponseWriter.Write(p)
}
func (r *recorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }
~~~

- `sample` holds two counters, good and bad responses, as atomic integers, because many requests update them at once.
- `recorder` wraps the `http.ResponseWriter` to remember the status code the upstream sent. If a handler writes a body without setting a status, that's an implicit `200`, so `Write` records that too. `Unwrap` lets Go's HTTP code reach the original writer when it needs to.

Append the proxy and the tracking wrapper:

<!-- append: delivery/cmd/frontend/main.go -->
~~~go
func proxy(target *url.URL, transport http.RoundTripper) http.Handler {
	return &httputil.ReverseProxy{
		Rewrite:   func(r *httputil.ProxyRequest) { r.SetURL(target); r.SetXForwarded() },
		Transport: transport,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "upstream unavailable", http.StatusServiceUnavailable)
		},
	}
}

func tracked(h http.Handler, name string, stats *sample, spans *telemetry.Reporter) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		span := telemetry.Begin(r.Header.Get("traceparent"), name, time.Now())
		r = r.Clone(ctx)
		r.Header.Set("traceparent", span.Header())
		w.Header().Set("X-Lab-Trace", span.TraceID)
		re := &recorder{ResponseWriter: w}
		h.ServeHTTP(re, r)
		if re.status >= 200 && re.status < 400 {
			stats.good.Add(1)
		} else {
			stats.bad.Add(1)
		}
		spans.End(span)
	})
}
~~~

- `proxy` builds Go's `httputil.ReverseProxy` for one upstream URL. `Rewrite` points each request at the target and adds the standard `X-Forwarded-*` headers. If the upstream can't be reached, the client gets a plain `503 upstream unavailable`, not Go's default error page.
- `tracked` wraps a handler with the work every proxied request gets: a **3-second deadline**, so no request waits for ever on a stuck upstream; a span that continues the incoming trace; the new `traceparent` sent upstream; the trace ID returned to the client in `X-Lab-Trace`; and, when the response is done, one good or bad count. Codes 200–399 are good; anything else, including the proxy's own `503`, is bad.

Append the routes:

<!-- append: delivery/cmd/frontend/main.go -->
~~~go
func handler(upstream *url.URL, candidate *url.URL, fail bool, delay time.Duration,
	name string, spans *telemetry.Reporter, transport http.RoundTripper) http.Handler {
	mux := http.NewServeMux()
	stableStats, candidateStats := &sample{}, &sample{}
	readyAt := time.Now().Add(delay)
	mux.HandleFunc("GET /live", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("GET /ready", func(w http.ResponseWriter, _ *http.Request) {
		if fail || time.Now().Before(readyAt) {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		fmt.Fprintln(w, "# TYPE delivery_attempts_total counter")
		for _, row := range []struct {
			track string
			count *sample
		}{
			{"stable", stableStats}, {"canary", candidateStats},
		} {
			fmt.Fprintf(w, "delivery_attempts_total{track=%q,result=\"good\"} %d\n", row.track, row.count.good.Load())
			fmt.Fprintf(w, "delivery_attempts_total{track=%q,result=\"bad\"} %d\n", row.track, row.count.bad.Load())
		}
	})
	mux.Handle("/", tracked(proxy(upstream, transport), name, stableStats, spans))
	if candidate != nil {
		mux.Handle("/candidate/", http.StripPrefix("/candidate",
			tracked(proxy(candidate, transport), name, candidateStats, spans)))
	}
	return mux
}
~~~

- `GET /live` always answers `200`: the process is up. That's the liveness and startup check.
- `GET /ready` answers `503` until `delay` has passed since start, and always if `fail` is set; then `200`. That's the readiness check. The `-startup-delay` flag lets you *watch* a Pod that's alive but not ready; lesson 05's `-fail-ready` makes a canary that never becomes ready.
- `GET /metrics` prints the four counters in Prometheus's text format, with labels for track and result. Lesson 08 scrapes it.
- Everything else (`/`) goes to the stable upstream, counted as `stable`.
- If a candidate upstream is configured, `/candidate/…` goes there instead, with the `/candidate` prefix stripped, counted as `canary`. So `/candidate/health` reaches the canary's `/health`.

Append the startup code:

<!-- append: delivery/cmd/frontend/main.go -->
~~~go
func upstream(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.Hostname() == "" || u.User != nil {
		log.Fatal("upstream must be a configured HTTP service")
	}
	return u
}

func main() {
	listen := flag.String("listen", ":8080", "listener")
	target := flag.String("upstream", "", "stable service URL")
	candidate := flag.String("candidate", "", "candidate service URL")
	otlp := flag.String("otlp", "", "collector HTTP traces endpoint")
	delay := flag.Duration("startup-delay", 0, "delay before readiness")
	fail := flag.Bool("fail-ready", false, "lab fixture: readiness never succeeds")
	name := flag.String("name", "jobs-frontend", "span service name")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var other *url.URL
	if *candidate != "" {
		other = upstream(*candidate)
	}
	server := &http.Server{Addr: *listen,
		Handler: handler(upstream(*target), other, *fail, *delay, *name, telemetry.New(ctx, *otlp, *name),
			&http.Transport{ResponseHeaderTimeout: 2 * time.Second, IdleConnTimeout: 30 * time.Second}),
		ReadTimeout: 4 * time.Second, WriteTimeout: 5 * time.Second, IdleTimeout: 15 * time.Second,
	}
	go func() {
		<-ctx.Done()
		drain, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		server.Shutdown(drain)
	}()
	if err := server.ListenAndServe(); err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
~~~

- `upstream` accepts only a plain `http://host[:port]` with no user name or password in it: upstreams come from configuration and are cluster Service names, never anything else.
- The flags: where to listen, the stable and candidate upstreams, an optional collector, the startup delay, the fault flag, and the span name.
- The outgoing `http.Transport` waits at most 2 s for an upstream's response headers and closes idle connections after **30 s**. Remember that number for the "Break it".
- The server has read, write and idle timeouts, and on `SIGTERM`, which Kubernetes sends before stopping a Pod, it stops accepting new connections and gives requests in progress up to 4 s to finish.

### Step 4: Test it without a cluster

Create `delivery/cmd/frontend/main_test.go`:

<!-- file: delivery/cmd/frontend/main_test.go -->
~~~go
package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"switchyard/delivery/internal/telemetry"
)

type fakeTransport func(*http.Request) (*http.Response, error)

func (f fakeTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestLabReadinessAndReleaseCounters(t *testing.T) {
	transport := fakeTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/jobs/1" || r.Header.Get("traceparent") == "" {
			t.Error(r.URL, r.Header)
		}
		code := 200
		if r.URL.Host == "canary" {
			code = 503
		}
		return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}}, nil
	})
	a, _ := url.Parse("http://stable")
	b, _ := url.Parse("http://canary")
	h := handler(a, b, true, 0, "entry", telemetry.New(context.Background(), "", "entry"), transport)
	for path, expected := range map[string]int{"/live": 200, "/ready": 503, "/jobs/1": 200, "/candidate/jobs/1": 503} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != expected {
			t.Fatalf("%s = %d", path, w.Code)
		}
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/metrics", nil))
	for _, label := range []string{`track="stable",result="good"} 1`, `track="canary",result="bad"} 1`} {
		if !strings.Contains(w.Body.String(), label) {
			t.Fatal(w.Body.String())
		}
	}
	t.Log("failed readiness stayed live; stable and canary request outcomes were counted separately")
}
~~~

- `fakeTransport` stands in for the network: the proxy's requests go to a function, which answers `200` for the `stable` host and `503` for the `canary` host, and fails the test if a request arrives without a `traceparent`.
- The handler is built with `fail` set, so `/ready` must be `503` while `/live` is `200`: alive but not ready.
- `/jobs/1` goes to stable (`200`); `/candidate/jobs/1` goes to the canary, with the prefix stripped, and gets its `503`.
- `/metrics` must then show one good stable request and one bad canary request.

~~~bash
(cd delivery && go test -race -count=1 -v ./cmd/frontend)
~~~

<!-- run: (cd delivery && go test -race -count=1 -v ./cmd/frontend) -->

~~~text
$ (cd delivery && go test -race -count=1 -v ./cmd/frontend)
=== RUN   TestLabReadinessAndReleaseCounters
    main_test.go:47: failed readiness stayed live; stable and canary request outcomes were counted separately
--- PASS: TestLabReadinessAndReleaseCounters (0.00s)
PASS
ok  	switchyard/delivery/cmd/frontend	1.019s
~~~

### Step 5: Three Deployments and three Services

Create `chart/templates/frontend.yaml`:

<!-- file: chart/templates/frontend.yaml -->
~~~yaml
{{- range $name := list "stable" "canary" "entry" }}
{{- $label := printf "frontend-%s" $name }}
{{- $image := $.Values.image }}
{{- if eq $name "stable" }}{{ $image = default $image $.Values.stableImage }}{{ end }}
{{- if eq $name "canary" }}{{ $image = default $image $.Values.canaryImage }}{{ end }}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: {{ $label }}}
spec:
  replicas: {{ if eq $name "stable" }}2{{ else }}1{{ end }}
  minReadySeconds: 1
  {{- if eq $name "canary" }}
  strategy: {type: Recreate}
  {{- end }}
  selector: {matchLabels: {app: {{ $label }}}}
  template:
    metadata: {labels: {app: {{ $label }}}}
    spec:
      automountServiceAccountToken: false
      securityContext: {{- include "delivery.podSecurity" $ | nindent 8 }}
      containers:
      - name: frontend
        image: {{ $image | quote }}
        imagePullPolicy: IfNotPresent
        securityContext: {{- include "delivery.security" $ | nindent 10 }}
        command: [/app/frontend]
        args:
        - {{ printf "-name=%s" $label | quote }}
        {{- if eq $name "entry" }}
        - "-upstream=http://frontend-stable:8080"
        - "-candidate=http://frontend-canary:8080"
        {{- else }}
        - "-upstream=http://jobs:8080"
        - {{ printf "-startup-delay=%s" $.Values.frontendStartupDelay | quote }}
        {{- end }}
        {{- if and (eq $name "canary") $.Values.canaryFault }}
        - "-fail-ready"
        {{- end }}
        {{- if $.Values.observability.enabled }}
        - "-otlp=http://collector:4318/v1/traces"
        {{- end }}
        ports: [{name: http, containerPort: 8080}]
        startupProbe:
          httpGet: {path: /live, port: http}
          failureThreshold: 15
          periodSeconds: 2
        readinessProbe:
          httpGet: {path: /ready, port: http}
          periodSeconds: 2
        livenessProbe:
          httpGet: {path: /live, port: http}
          periodSeconds: 5
        resources:
          requests: {cpu: 10m, memory: 16Mi}
          limits: {memory: 96Mi}
---
apiVersion: v1
kind: Service
metadata: {name: {{ $label }}}
spec:
  selector: {app: {{ $label }}}
  ports: [{name: http, port: 8080, targetPort: http}]
{{- end }}
~~~

One template, looped three times with `range` over `stable`, `canary` and `entry`, so the three can't drift apart by accident. For each:

- `$label` is `frontend-stable`, `frontend-canary` or `frontend-entry`: the Deployment's name, its Pods' `app` label, and its Service's name and selector.
- The image is `.Values.image` unless `stableImage` or `canaryImage` overrides it. Lesson 06 uses those to run two different releases side by side.
- Replicas: **2** for stable, so one can restart while the other serves; 1 for the canary and the entry. `minReadySeconds: 1` means a new Pod must stay ready for a second before it counts as available.
- The canary uses `Recreate`: when its image changes, the old canary Pod stops before the new one starts. With a rolling update, the old, healthy canary would keep answering `/candidate/` while the new one failed to become ready, and the canary's results would look fine. (That's this step's hint, as a rule: a canary must be the release under test, alone.)
- The entry's upstreams are `http://frontend-stable:8080` and `http://frontend-canary:8080`: Service names. Stable and canary both send to `http://jobs:8080`, with the startup delay from values. The canary gets `-fail-ready` only when `canaryFault` is set (lesson 05), and every frontend gets the collector address when observability is on (lesson 07).
- Startup and liveness probes use `/live`; readiness uses `/ready`.
- Each Service selects exactly its own Deployment's Pods.

~~~bash
helm lint chart --set database.enabled=false
~~~

<!-- run: helm lint chart --set database.enabled=false -->

### Step 6: Watch a slow start

Build the `frontend` stage, which adds the proxy to the image, load it, and upgrade the release with a 10-second startup delay on stable and canary:

~~~bash
bash ops/build-image.sh switchyard-delivery:frontend frontend
kind load docker-image --name blueprint-delivery switchyard-delivery:frontend
helm upgrade --install delivery chart -n delivery-steps --set database.enabled=false \
  --set image=switchyard-delivery:frontend --set frontendStartupDelay=10s
~~~

~~~text
$ kind load docker-image --name blueprint-delivery switchyard-delivery:frontend
Image: "switchyard-delivery:frontend" with ID "sha256:6f6ab505bc9a81278b756962b2c09112a30e4f11483750ad54e52924ec34ccfe" not yet present on node "blueprint-delivery-control-plane", loading...
$ helm upgrade --install delivery chart -n delivery-steps --set database.enabled=false --set image=switchyard-delivery:frontend --set frontendStartupDelay=10s | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 2
~~~

Within a few seconds, look at the frontends and at the stable Service's EndpointSlice. The `jsonpath` prints each endpoint's Pod and its ready condition:

~~~bash
kubectl -n delivery-steps get pods -l "app in (frontend-stable,frontend-canary,frontend-entry)"
kubectl -n delivery-steps get endpointslice -l kubernetes.io/service-name=frontend-stable \
  -o jsonpath='{range .items[*].endpoints[*]}{.targetRef.name} ready={.conditions.ready}{"\n"}{end}'
~~~

~~~text
$ kubectl -n delivery-steps get pods -l "app in (frontend-stable,frontend-canary,frontend-entry)"
NAME                               READY   STATUS    RESTARTS   AGE
frontend-canary-7ff49c4c8c-jnfln   0/1     Running   0          5s
frontend-entry-75d6d99bf6-lvbjg    1/1     Running   0          4s
frontend-stable-6764b7fd59-jpfx6   0/1     Running   0          5s
frontend-stable-6764b7fd59-vfqll   0/1     Running   0          5s
$ kubectl -n delivery-steps get endpointslice -l kubernetes.io/service-name=frontend-stable -o jsonpath='{range .items[*].endpoints[*]}{.targetRef.name} ready={.conditions.ready}{"\n"}{end}'
frontend-stable-6764b7fd59-jpfx6 ready=false
frontend-stable-6764b7fd59-vfqll ready=false
~~~

All four Pods are `Running`. The entry (no delay) is already `1/1` ready. Stable and canary are `0/1`: their startup probe passed (`/live`), so they're alive and won't be restarted, but `/ready` still says no. Both stable Pods are in the EndpointSlice, marked `ready=false`: the Service knows about them and sends them nothing.

Wait about 12 seconds and look again:

~~~text
$ kubectl -n delivery-steps get pods -l "app in (frontend-stable,frontend-canary,frontend-entry)"
NAME                               READY   STATUS    RESTARTS   AGE
frontend-canary-7ff49c4c8c-jnfln   1/1     Running   0          17s
frontend-entry-75d6d99bf6-lvbjg    1/1     Running   0          16s
frontend-stable-6764b7fd59-jpfx6   1/1     Running   0          17s
frontend-stable-6764b7fd59-vfqll   1/1     Running   0          17s
$ kubectl -n delivery-steps get endpointslice -l kubernetes.io/service-name=frontend-stable -o jsonpath='{range .items[*].endpoints[*]}{.targetRef.name} ready={.conditions.ready}{"\n"}{end}'
frontend-stable-6764b7fd59-jpfx6 ready=true
frontend-stable-6764b7fd59-vfqll ready=true
$ kubectl -n delivery-steps get svc
NAME              TYPE        CLUSTER-IP      EXTERNAL-IP   PORT(S)             AGE
frontend-canary   ClusterIP   10.96.225.181   <none>        8080/TCP            17s
frontend-entry    ClusterIP   10.96.200.210   <none>        8080/TCP            17s
frontend-stable   ClusterIP   10.96.92.72     <none>        8080/TCP            17s
jobs              ClusterIP   10.96.113.18    <none>        8080/TCP,9090/TCP   24s
~~~

Ten seconds after starting, `/ready` began answering `200`, the readiness probe saw it, and the Pods became `1/1` and `ready=true`. No configuration changed. Each Service has its own cluster IP, which stays the same for as long as the Service exists.

### Step 7: Names, from inside the cluster

Start a one-off Pod with `curl` and `nslookup` in it, ask DNS for the stable Service's full name, and call the entry by its short name:

~~~bash
kubectl -n delivery-steps run dns-check --rm -i --restart=Never --image=curlimages/curl:8.18.0 --command -- \
  sh -c "nslookup frontend-stable.delivery-steps.svc.cluster.local | grep -A1 ^Name; curl -s http://frontend-entry:8080/health; echo"
~~~

~~~text
$ kubectl -n delivery-steps run dns-check --rm -i --restart=Never --image=curlimages/curl:8.18.0 --command -- sh -c "nslookup frontend-stable.delivery-steps.svc.cluster.local | grep -A1 ^Name; curl -s http://frontend-entry:8080/health; echo"
Name:	frontend-stable.delivery-steps.svc.cluster.local
Address: 10.96.92.72
{"status":"ok","service":"switchyard"}

All commands and output from this session will be recorded in container logs, including credentials and sensitive information passed through the command prompt.
If you don't see a command prompt, try pressing enter.
pod "dns-check" deleted from delivery-steps namespace
~~~

- The full name is `SERVICE.NAMESPACE.svc.cluster.local`, and it resolves to the Service's cluster IP from the previous step, never to a Pod.
- Inside the same namespace, the short name `frontend-entry` works too: each Pod's DNS settings search its own namespace first.
- The request went entry → stable → jobs and back: the jobs API's own health answer.
- `--rm -i --restart=Never` runs the Pod once, attached, and deletes it afterwards. (The two lines about logs and a prompt are `kubectl run`'s standard notice.)

Now from your machine, through a port-forward to the entry:

~~~bash
kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
curl -s -i localhost:18080/health | grep -E "^HTTP|X-Lab-Trace|^\{"
curl -s localhost:18080/candidate/health
curl -s localhost:18080/metrics
~~~

~~~text
$ kubectl -n delivery-steps port-forward svc/frontend-entry 18080:8080 >/dev/null &
$ curl -s -i localhost:18080/health | grep -E "^HTTP|X-Lab-Trace|^\{"
HTTP/1.1 200 OK
X-Lab-Trace: db3f1c04b2c9c261a17ea5640e824f81
X-Lab-Trace: db3f1c04b2c9c261a17ea5640e824f81
{"status":"ok","service":"switchyard"}
$ curl -s localhost:18080/candidate/health
{"status":"ok","service":"switchyard"}
$ curl -s localhost:18080/metrics
# TYPE delivery_attempts_total counter
delivery_attempts_total{track="stable",result="good"} 2
delivery_attempts_total{track="stable",result="bad"} 0
delivery_attempts_total{track="canary",result="good"} 1
delivery_attempts_total{track="canary",result="bad"} 0
~~~

- `/health` went through stable; `/candidate/health` through the canary. Same answer, different route, chosen by the URL.
- `X-Lab-Trace` appears **twice**, with the same value: the entry set it, and so did the stable frontend, which continued the entry's trace from the `traceparent` header. Lesson 07 follows that thread properly.
- The entry's counters: 2 good on stable (the `dns-check` Pod's request and yours), 1 good on the canary.

## Break it

Mistype the stable Service's selector, as a careless edit might:

~~~bash
kubectl -n delivery-steps patch service frontend-stable -p '{"spec":{"selector":{"app":"frontend-stabel"}}}'
~~~

Then look at the endpoints and call the entry, once at once, and again after 32 seconds:

~~~text
$ kubectl -n delivery-steps get endpointslice -l kubernetes.io/service-name=frontend-stable -o jsonpath='{range .items[*].endpoints[*]}{.targetRef.name} ready={.conditions.ready}{"\n"}{end}'
$ curl -s -w "→ %{http_code}\n" localhost:18080/health
{"status":"ok","service":"switchyard"}
→ 200
$ sleep 32
$ curl -s -w "→ %{http_code}\n" localhost:18080/health
upstream unavailable
→ 503
$ curl -s -w "→ %{http_code}\n" localhost:18080/candidate/health
{"status":"ok","service":"switchyard"}
→ 200
$ kubectl -n delivery-steps patch service frontend-stable -p '{"spec":{"selector":{"app":"frontend-stable"}}}'
service/frontend-stable patched
$ curl -s -w "→ %{http_code}\n" localhost:18080/health
{"status":"ok","service":"switchyard"}
→ 200
~~~

- The EndpointSlice is **empty**: no Pod has the label `frontend-stabel`. The Service now leads nowhere.
- And yet the first request succeeded. The entry proxy already had an open, kept-alive TCP connection to a stable Pod, and removing a Pod from a Service doesn't cut connections that already exist; it only stops new ones.
- After 32 seconds, past the entry transport's 30-second idle timeout, that connection was closed. The next request needed a new connection, found no endpoint behind the Service, and the entry answered `503 upstream unavailable`.
- The canary route, a different Service, was unaffected.
- Fixing the selector brought stable back at once.

Two lessons in one. A Service is only as good as its selector, and nothing warns you when it selects nothing. And endpoint changes, including readiness failures, affect *new* connections: long-lived connections keep going to a Pod that has left the Service, which is why graceful shutdown (step 3's `SIGTERM` handling) and short idle timeouts matter.

Stop the port-forward with `kill %1`.

## Check it

1. A stable Pod is replaced and gets a new IP address. What does the entry proxy need to change?
2. What's the difference between a Pod in an EndpointSlice with `ready=false`, and a Pod not in it at all?
3. Why does the canary Deployment use `Recreate` when stable uses a rolling update?
4. Why does `/live` never fail, while `/ready` can?
5. In the "Break it", why did the first request after the selector change still succeed?

<details>
<summary>Answers</summary>

1. Nothing. It sends to `frontend-stable:8080`; the name and cluster IP don't change, and the Service's endpoints follow the new Pod automatically.
2. `ready=false` means the Service selects the Pod but sends it no new connections until it passes readiness. Not in the slice means the Service doesn't select it at all, usually a label or selector mismatch.
3. During a rolling update the old Pod keeps serving until the new one is ready. For a canary, that would mean a broken candidate hides behind the old, healthy canary, and the canary's results look fine. `Recreate` makes the candidate the only canary.
4. Liveness failures restart the container. A frontend that's waiting to warm up, or deliberately failing readiness, isn't broken and mustn't be restarted, so `/live` only says "the process answers". `/ready` says "send me traffic", and can say no.
5. The entry reused an existing kept-alive connection to a stable Pod. Service changes affect new connections only; the old one lasted until the transport's 30-second idle timeout closed it.

</details>

This proves clients reach the right version by name, that readiness alone decides who gets new traffic, and that a release can be chosen explicitly per request. It doesn't prove anything **survives**: the jobs API still forgets every job when its Pod is replaced. That's lesson 03.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Frontend Pods `CrashLoopBackOff`, logs say `exec: "/app/frontend": no such file` | The image is the `jobs` stage, without the proxy | Build the `frontend` stage and set `image=switchyard-delivery:frontend` |
| Pods stay `0/1` for ever | `frontendStartupDelay` far longer than you think, or `canaryFault` set | `helm get values delivery -n delivery-steps` |
| EndpointSlice empty | Selector and Pod labels differ | `kubectl -n delivery-steps get pods --show-labels` against the Service's selector |
| `curl: (6) Could not resolve host` inside the `dns-check` Pod | Wrong namespace, or a typo in the name | Short names only work within the same namespace; use the full `….svc.cluster.local` name |
| `503 upstream unavailable` from the entry | Stable has no ready endpoints | Check the stable Pods and EndpointSlice, as in step 6 |
| `kind load` fails with `content digest … not found` | Loading a multi-platform image from Docker Hub | Load only images you built; let the node pull public images itself |

Read more: Kubernetes documentation, [Service](https://kubernetes.io/docs/concepts/services-networking/service/) and [DNS for Services and Pods](https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/).
