# Review lab: a pull request that passes its tests

> Module: Go runtime and reliable services · Time: ~5 h · Builds on: lessons 10, 13 and 16 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

A teammate has opened a pull request against your Switchyard. It does something useful: it tells another service when a job finishes. The code is tidy, it comes with tests, and `go test -race` passes. CI is green.

Your job is to decide whether it can merge. Passing tests tell you the code does what its author thought of. A review asks what happens in the cases they didn't think of: a dependency that is slow, one that is down, a burst of load, a shutdown halfway through. Code is cheap now, from a teammate or from an AI assistant. Judging it is the work that's left.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its tests pass.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate. It measures what the pull request does under failure. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../review-labs/README.md) first. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#42 Notify a receiver when a job finishes**
>
> Billing wants to know when a job completes, so it can charge for it without polling `GET /jobs`. This adds `NOTIFY_URL`: when it's set, the control plane POSTs a small JSON event (`job_id`, `state`, `finished_at`) to that URL each time a job completes.
>
> - Notifications go out one at a time, oldest first, from a single background loop. Queueing one never waits, so a slow receiver can't slow jobs down.
> - Each send gives up after `NOTIFY_TIMEOUT` (default 2 s), so one stuck request can't hold up the rest.
> - New metrics: `notify_queue_depth`, `notify_sent_total`, `notify_failed_total`.
> - Notifications are best effort. Billing reconciles against `GET /jobs` once a day, so a missed notification delays a charge but never loses one.
>
> **Testing:** unit tests for ordering, receiver errors, a slow receiver, and `Enqueue` under load. Ran the module gate locally: passes.

The diff, against the code lessons 01–16 leave you with:

<!-- file: pr-42.patch -->
~~~diff
diff --git a/cmd/switchyard/main.go b/cmd/switchyard/main.go
index dd547c5..4994d41 100644
--- a/cmd/switchyard/main.go
+++ b/cmd/switchyard/main.go
@@ -35,6 +35,7 @@ import (
 	"switchyard/internal/jobs"
 	"switchyard/internal/ledger"
 	"switchyard/internal/memstore"
+	"switchyard/internal/notify"
 	"switchyard/internal/queue"
 )
 
@@ -56,6 +57,8 @@ type config struct {
 	QueueCapacity  int
 	IdempotencyTTL time.Duration
 	LeaseTTL       time.Duration
+	NotifyURL      string
+	NotifyTimeout  time.Duration
 }
 
 func loadConfig(getenv func(string) string) (config, error) {
@@ -67,6 +70,7 @@ func loadConfig(getenv func(string) string) (config, error) {
 		QueueCapacity:  100,
 		IdempotencyTTL: 24 * time.Hour,
 		LeaseTTL:       3 * time.Second,
+		NotifyTimeout:  2 * time.Second,
 	}
 	var err error
 	if cfg.ListenAddr, err = hostPortFromEnv(getenv, "LISTEN_ADDR", cfg.ListenAddr); err != nil {
@@ -90,6 +94,10 @@ func loadConfig(getenv func(string) string) (config, error) {
 	if cfg.LeaseTTL, err = durationFromEnv(getenv, "LEASE_TTL", cfg.LeaseTTL); err != nil {
 		return config{}, err
 	}
+	cfg.NotifyURL = getenv("NOTIFY_URL") // empty: don't notify
+	if cfg.NotifyTimeout, err = durationFromEnv(getenv, "NOTIFY_TIMEOUT", cfg.NotifyTimeout); err != nil {
+		return config{}, err
+	}
 	return cfg, nil
 }
 
@@ -140,7 +148,13 @@ func run(ctx context.Context, getenv func(string) string, stdout io.Writer, read
 	effects := ledger.New()
 	pending := queue.New(cfg.QueueCapacity)
 	service := jobs.NewService(memstore.New(), jobs.WithDispatcher(pending), jobs.WithEffects(effects))
-	coordinator := coord.New(service, pending.Next(), cfg.LeaseTTL, time.Now, logger)
+	var finisher coord.Jobs = service
+	var notifier *notify.Notifier
+	if cfg.NotifyURL != "" {
+		notifier = notify.New(cfg.NotifyURL, cfg.NotifyTimeout, logger)
+		finisher = notifyOnFinish{Jobs: service, notifier: notifier}
+	}
+	coordinator := coord.New(finisher, pending.Next(), cfg.LeaseTTL, time.Now, logger)
 	keys := idempotency.NewStore(cfg.IdempotencyTTL, time.Now)
 
 	metrics := httpapi.NewMetrics()
@@ -162,6 +176,19 @@ func run(ctx context.Context, getenv func(string) string, stdout io.Writer, read
 			Help: "Job effects recorded in the ledger.",
 		}, func() float64 { applied, _ := effects.Counts(); return float64(applied) }),
 	)
+	if notifier != nil {
+		metrics.MustRegister(
+			gauge("notify_queue_depth", "Notifications waiting to be sent.", func() float64 { return float64(notifier.Stats().Queued) }),
+			prometheus.NewCounterFunc(prometheus.CounterOpts{
+				Name: "notify_sent_total",
+				Help: "Notifications the receiver accepted.",
+			}, func() float64 { return float64(notifier.Stats().Sent) }),
+			prometheus.NewCounterFunc(prometheus.CounterOpts{
+				Name: "notify_failed_total",
+				Help: "Notifications that failed or were skipped.",
+			}, func() float64 { return float64(notifier.Stats().Failed) }),
+		)
+	}
 
 	handler := httpapi.NewHandler(service,
 		httpapi.WithLogger(logger),
@@ -203,6 +230,13 @@ func run(ctx context.Context, getenv func(string) string, stdout io.Writer, read
 			}
 		}
 	}()
+	if notifier != nil {
+		background.Add(1)
+		go func() {
+			defer background.Done()
+			notifier.Run(loops)
+		}()
+	}
 
 	listener, err := net.Listen("tcp", cfg.ListenAddr)
 	if err != nil {
@@ -266,3 +300,18 @@ func run(ctx context.Context, getenv func(string) string, stdout io.Writer, read
 	logger.Info("stopped", "jobs_left_in_queue", pending.Len(), "leases_held", coordinator.Stats().Leases)
 	return nil
 }
+
+// notifyOnFinish passes every call through to the jobs service, and queues
+// a notification once a job has finished.
+type notifyOnFinish struct {
+	coord.Jobs
+	notifier *notify.Notifier
+}
+
+func (j notifyOnFinish) Finish(ctx context.Context, id jobs.ID, workErr error) (jobs.Job, error) {
+	job, err := j.Jobs.Finish(ctx, id, workErr)
+	if err == nil {
+		j.notifier.Enqueue(notify.EventFor(job))
+	}
+	return job, err
+}
diff --git a/cmd/switchyard/main_test.go b/cmd/switchyard/main_test.go
index 69e0223..3d2b02e 100644
--- a/cmd/switchyard/main_test.go
+++ b/cmd/switchyard/main_test.go
@@ -27,7 +27,12 @@ func TestLoadConfig(t *testing.T) {
 		t.Fatalf("overrides = %+v, %v", cfg, err)
 	}
 
-	for name, bad := range map[string]string{"QUEUE_CAPACITY": "lots", "LEASE_TTL": "-1s", "LISTEN_ADDR": "8080", "GRPC_ADDR": "9090"} {
+	cfg, err = loadConfig(env(map[string]string{"NOTIFY_URL": "http://127.0.0.1:7070/events", "NOTIFY_TIMEOUT": "500ms"}))
+	if err != nil || cfg.NotifyURL != "http://127.0.0.1:7070/events" || cfg.NotifyTimeout != 500*time.Millisecond {
+		t.Fatalf("notify = %+v, %v", cfg, err)
+	}
+
+	for name, bad := range map[string]string{"QUEUE_CAPACITY": "lots", "LEASE_TTL": "-1s", "LISTEN_ADDR": "8080", "GRPC_ADDR": "9090", "NOTIFY_TIMEOUT": "soon"} {
 		if _, err := loadConfig(env(map[string]string{name: bad})); err == nil {
 			t.Errorf("%s=%q was accepted", name, bad)
 		}
diff --git a/internal/notify/notify.go b/internal/notify/notify.go
new file mode 100644
index 0000000..aab4765
--- /dev/null
+++ b/internal/notify/notify.go
@@ -0,0 +1,141 @@
+// Package notify tells another service when a job finishes, so it can act
+// on the result (bill for it, email the owner) without polling Switchyard.
+package notify
+
+import (
+	"bytes"
+	"context"
+	"encoding/json"
+	"errors"
+	"fmt"
+	"log/slog"
+	"net/http"
+	"sync"
+	"time"
+
+	"switchyard/internal/jobs"
+)
+
+// Event is the JSON body sent to the receiver.
+type Event struct {
+	JobID      jobs.ID    `json:"job_id"`
+	State      jobs.State `json:"state"`
+	FinishedAt time.Time  `json:"finished_at"`
+}
+
+// EventFor describes a job that has just finished.
+func EventFor(job jobs.Job) Event {
+	return Event{JobID: job.ID, State: job.State, FinishedAt: job.UpdatedAt}
+}
+
+var errSlow = errors.New("receiver too slow; notification skipped")
+
+// Notifier sends events to one URL, one at a time, oldest first. Enqueue
+// never waits, so a slow receiver can't slow jobs down.
+type Notifier struct {
+	url     string
+	timeout time.Duration
+	log     *slog.Logger
+
+	mu      sync.Mutex
+	pending []Event
+	sent    int
+	failed  int
+	wake    chan struct{}
+}
+
+// New returns a notifier that POSTs to url and gives up on a send that
+// takes longer than timeout.
+func New(url string, timeout time.Duration, logger *slog.Logger) *Notifier {
+	return &Notifier{url: url, timeout: timeout, log: logger, wake: make(chan struct{}, 1)}
+}
+
+// Enqueue adds an event to send.
+func (n *Notifier) Enqueue(ev Event) {
+	n.mu.Lock()
+	n.pending = append(n.pending, ev)
+	n.mu.Unlock()
+	select {
+	case n.wake <- struct{}{}:
+	default:
+	}
+}
+
+// Run sends queued events until ctx is done.
+func (n *Notifier) Run(ctx context.Context) {
+	for {
+		if ctx.Err() != nil {
+			return
+		}
+		ev, ok := n.next()
+		if !ok {
+			select {
+			case <-ctx.Done():
+				return
+			case <-n.wake:
+			}
+			continue
+		}
+		err := n.send(ev)
+		n.mu.Lock()
+		if err != nil {
+			n.failed++
+		} else {
+			n.sent++
+		}
+		n.mu.Unlock()
+		if err != nil {
+			n.log.Warn("notification failed", "job_id", ev.JobID, "err", err)
+		}
+	}
+}
+
+func (n *Notifier) next() (Event, bool) {
+	n.mu.Lock()
+	defer n.mu.Unlock()
+	if len(n.pending) == 0 {
+		return Event{}, false
+	}
+	ev := n.pending[0]
+	n.pending = n.pending[1:]
+	return ev, true
+}
+
+// send POSTs one event. It gives up after n.timeout, so one slow receiver
+// can't hold up the rest of the queue.
+func (n *Notifier) send(ev Event) error {
+	body, err := json.Marshal(ev)
+	if err != nil {
+		return err
+	}
+	done := make(chan error)
+	go func() {
+		resp, err := http.Post(n.url, "application/json", bytes.NewReader(body))
+		if err == nil {
+			resp.Body.Close()
+			if resp.StatusCode >= 300 {
+				err = fmt.Errorf("receiver answered %s", resp.Status)
+			}
+		}
+		done <- err
+	}()
+	select {
+	case err := <-done:
+		return err
+	case <-time.After(n.timeout):
+		return errSlow
+	}
+}
+
+// Stats is a snapshot for metrics.
+type Stats struct {
+	Queued int
+	Sent   int
+	Failed int
+}
+
+func (n *Notifier) Stats() Stats {
+	n.mu.Lock()
+	defer n.mu.Unlock()
+	return Stats{Queued: len(n.pending), Sent: n.sent, Failed: n.failed}
+}
diff --git a/internal/notify/notify_test.go b/internal/notify/notify_test.go
new file mode 100644
index 0000000..a041d62
--- /dev/null
+++ b/internal/notify/notify_test.go
@@ -0,0 +1,111 @@
+package notify
+
+import (
+	"context"
+	"encoding/json"
+	"io"
+	"log/slog"
+	"net/http"
+	"net/http/httptest"
+	"sync"
+	"testing"
+	"time"
+
+	"switchyard/internal/jobs"
+)
+
+// receiver records the events it is sent, after an optional delay.
+type receiver struct {
+	mu     sync.Mutex
+	got    []Event
+	delay  time.Duration
+	status int
+}
+
+func (r *receiver) ServeHTTP(w http.ResponseWriter, req *http.Request) {
+	time.Sleep(r.delay)
+	var ev Event
+	if err := json.NewDecoder(req.Body).Decode(&ev); err != nil {
+		http.Error(w, err.Error(), http.StatusBadRequest)
+		return
+	}
+	r.mu.Lock()
+	r.got = append(r.got, ev)
+	r.mu.Unlock()
+	if r.status != 0 {
+		w.WriteHeader(r.status)
+	}
+}
+
+func (r *receiver) events() []Event {
+	r.mu.Lock()
+	defer r.mu.Unlock()
+	return append([]Event(nil), r.got...)
+}
+
+func start(t *testing.T, rcv *receiver, timeout time.Duration) *Notifier {
+	t.Helper()
+	srv := httptest.NewServer(rcv)
+	t.Cleanup(srv.Close)
+	n := New(srv.URL, timeout, slog.New(slog.NewTextHandler(io.Discard, nil)))
+	ctx, cancel := context.WithCancel(context.Background())
+	done := make(chan struct{})
+	go func() { n.Run(ctx); close(done) }()
+	t.Cleanup(func() { cancel(); <-done })
+	return n
+}
+
+func waitFor(t *testing.T, what string, ok func() bool) {
+	t.Helper()
+	deadline := time.Now().Add(2 * time.Second)
+	for !ok() {
+		if time.Now().After(deadline) {
+			t.Fatalf("timed out waiting for %s", what)
+		}
+		time.Sleep(5 * time.Millisecond)
+	}
+}
+
+func TestSendsEventsInOrder(t *testing.T) {
+	rcv := &receiver{}
+	n := start(t, rcv, time.Second)
+	for id := jobs.ID(1); id <= 3; id++ {
+		n.Enqueue(Event{JobID: id, State: jobs.StateCompleted})
+	}
+	waitFor(t, "3 sends", func() bool { return n.Stats().Sent == 3 })
+	for i, ev := range rcv.events() {
+		if ev.JobID != jobs.ID(i+1) {
+			t.Fatalf("event %d is for job %d, want %d", i, ev.JobID, i+1)
+		}
+	}
+	if s := n.Stats(); s.Sent != 3 || s.Failed != 0 || s.Queued != 0 {
+		t.Fatalf("stats = %+v, want 3 sent", s)
+	}
+}
+
+func TestAnErrorDoesNotStopTheQueue(t *testing.T) {
+	rcv := &receiver{status: http.StatusInternalServerError}
+	n := start(t, rcv, time.Second)
+	n.Enqueue(Event{JobID: 1})
+	n.Enqueue(Event{JobID: 2})
+	waitFor(t, "2 failures", func() bool { return n.Stats().Failed == 2 })
+}
+
+func TestASlowReceiverIsSkipped(t *testing.T) {
+	rcv := &receiver{delay: 200 * time.Millisecond}
+	n := start(t, rcv, 50*time.Millisecond)
+	n.Enqueue(Event{JobID: 1})
+	waitFor(t, "a skipped send", func() bool { return n.Stats().Failed == 1 })
+}
+
+func TestEnqueueNeverWaits(t *testing.T) {
+	rcv := &receiver{delay: 100 * time.Millisecond}
+	n := start(t, rcv, time.Second)
+	began := time.Now()
+	for id := jobs.ID(1); id <= 1000; id++ {
+		n.Enqueue(Event{JobID: id})
+	}
+	if took := time.Since(began); took > 50*time.Millisecond {
+		t.Fatalf("1000 Enqueue calls took %v; a slow receiver is slowing callers down", took)
+	}
+}
~~~

## Step 1: Apply it

Work on a branch, so your finished module stays on `main`. Save the diff above as `pr-42.patch` at the top of your module (the code block's copy button keeps the tabs and trailing spaces a patch needs), then check that it applies before applying it:

~~~bash
cd ~/blueprint/switchyard
git switch -c pr-42
git apply --check pr-42.patch && git apply pr-42.patch
git status --short
~~~

<!-- run: git apply pr-42.patch && rm pr-42.patch -->

~~~text
Switched to a new branch 'pr-42'
 M cmd/switchyard/main.go
 M cmd/switchyard/main_test.go
?? internal/notify/
~~~

If `git apply --check` fails, your code differs from the lessons somewhere the patch touches. Run `git apply --reject pr-42.patch`, which applies every part that fits and leaves each part that doesn't in a `.rej` file next to its target. Make those few changes by hand.

Run the checks the author ran:

<!-- run: go vet ./... && go test -race -count=1 ./internal/notify ./cmd/switchyard -->

~~~bash
go vet ./... && go test -race -count=1 ./internal/notify ./cmd/switchyard
~~~

~~~text
ok  	switchyard/internal/notify	1.380s
ok  	switchyard/cmd/switchyard	1.161s
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Notify a receiver when a job finishes (PR #42)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. Note what the change promises and what it depends on. Then ask, for each new thing it creates:

- **Each goroutine:** what ends it? Follow every path, including the one where nobody is listening any more.
- **Each queue, slice or map that grows:** what bounds it, and what happens at the bound?
- **Each call to another process:** what if it's slow, down, or never answers? Where's the deadline, and what enforces it?
- **Each claim in the description:** "one stuck request can't hold up the rest", "queueing never waits". Is each one true, and true for the right reason?

Then **run it** with a receiver that misbehaves. You don't need to write one. `nc -l` from Foundations 04 accepts a connection, reads whatever arrives, and never answers. It's the worst receiver there is:

~~~bash
go build -o bin/switchyard ./cmd/switchyard && go build -o bin/worker ./cmd/worker
nc -lk 127.0.0.1 7070 > /dev/null &      # a receiver that never answers
nc_pid=$!
NOTIFY_URL=http://127.0.0.1:7070/events NOTIFY_TIMEOUT=500ms bin/switchyard > /tmp/cp.log 2> /tmp/cp.err &
sleep 0.5
bin/worker > /tmp/worker.log 2>&1 &
sleep 1
go run ./cmd/loadjobs -rate 100 -for 5s -job 1ms > /dev/null   # lesson 13's load generator
~~~

The logs go to `/tmp`, so they stay out of your repository. Four ways to see inside the running process:

- `curl -s localhost:8080/metrics | grep -E '^(go_goroutines|notify_)'` shows the pull request's own metrics, next to the runtime's goroutine count. Take a reading before the load, right after it, and again a few seconds later. A number that only goes up is a finding.
- `ss -tn "( dport = :7070 )"` lists the TCP connections from Switchyard to the receiver, with their states, as in Foundations 04.
- `kill -QUIT "$(pgrep -x switchyard)"` makes a Go program print the stack of **every goroutine** to its standard error, then exit. Each stack starts with a line such as `goroutine 29 gp=0x1106cd1a63c0 m=nil [select]:`, where the part in brackets says what the goroutine is waiting for. Each frame below it names a file and line. To count the states, run `grep -o "^goroutine [0-9]* gp=[^ ]* m=[^ ]* \[[^]]*\]" /tmp/cp.err | sed "s/.*\[//; s/\]//" | sort | uniq -c | sort -rn`. Then read one stack of each kind, and `grep -c "notify.go:" /tmp/cp.err` counts the stacks that pass through the new code. This works on any Go binary, in production too, with nothing added to the code.
- Stop the receiver (`kill $nc_pid`) and take the readings again. A receiver that's **down** behaves differently from one that **hangs**: one fails at once, the other never answers.

Write what you find in `REVIEW.md` at the top of your module, in the format from [How to review a change](../../review-labs/README.md#write-each-finding-so-it-can-be-checked). The gate checks that it has at least three findings, and that each has a severity, a `file:line` from the diff, and a reproduction in a code block. It can't check that you're right. Step 5 is for that.

Write the review **before** you change any code. You'll come back to it in step 5, so commit it as written:

~~~bash
git add REVIEW.md && git commit -m "Review of PR #42"
~~~

## Step 3: Run the gate on the pull request as written

The gate builds your control plane and worker with the race detector. It points `NOTIFY_URL` at a receiver it controls, which answers, then hangs, then recovers, and it reads `/metrics` throughout. At the end it runs the module's own gate, because a fix mustn't break what you built.

~~~bash
bash gate/review-lab.sh ~/blueprint/switchyard
~~~

Run from the module folder in your Blueprint checkout, as with the module's gate. On the pull request as written, the review lab's own checks print:

~~~text
FAIL  REVIEW.md: write your review in REVIEW.md at the top of your module, before you fix anything
PASS  gofmt -l . lists nothing
PASS  go vet ./...
PASS  go test -race ./...
PASS  a receiver that answers was told about every finished job once (100 of 100)
the receiver now hangs; sending 1,000 jobs over 5 s
PASS  jobs kept finishing while the receiver hung (1000 of 1000 in 5.8 s)
FAIL  the notification queue stays within NOTIFY_QUEUE_CAPACITY
      notify_queue_depth reached 989 with NOTIFY_QUEUE_CAPACITY=50. Memory grows with every job while the receiver is down.
FAIL  each request to a hung receiver is given up within NOTIFY_TIMEOUT (500ms)
      14 of 14 requests were held longer than 1.5s, 14 still open; the longest for 8.5 s
PASS  every finished job was sent, failed or dropped, and counted (1100 = 1086 sent + 14 failed + 0 dropped)
PASS  after recovery, a new job was run and notified in 22 ms
FAIL  goroutines come back to the baseline
      32 before the receiver hung; 48 ten seconds after it recovered. Something starts goroutines that never end.
PASS  SIGTERM stopped the control plane within the grace period (1 s)
PASS  the race detector reported nothing
~~~

<!-- run: bash "$BLUEPRINT_ROOT/2-core/01-go-runtime-and-reliable-services/gate/review-lab.sh" . > review-gate.out 2>&1; status=$?; { test $status = 1 && test "$(grep -c '^FAIL' review-gate.out)" = 4 && grep -q '^FAIL  REVIEW.md' review-gate.out && grep -q '^FAIL  the notification queue stays' review-gate.out && grep -q '^FAIL  each request to a hung receiver' review-gate.out && grep -q '^FAIL  goroutines come back' review-gate.out; } || { cat review-gate.out; exit 1; }; rm review-gate.out -->

After those come the module's gate, which passes on this code (all its lines are PASS), and then `review lab failed`. The pull request breaks nothing the module's gate measures.

[The gate's page](gate/review-lab.md) says what each check does. Put the gate's failures next to your review. For each failure, did you have a finding, with a reproduction? For each of your findings, does the gate measure it? A finding the gate doesn't measure isn't wrong. The gate checks a few measurable things, and a review covers more.

## Step 4: Fix it

What fixed means here:

- **The queue has a bound.** Read `NOTIFY_QUEUE_CAPACITY` (default 1000) the way `QUEUE_CAPACITY` is read, and never hold more events than that. When it's full, drop the new event and count it in a counter, `notify_dropped_total`. The description allows dropping: notifications are best effort. Before you choose another behaviour, find out where `Finish` is called from, and what else is waiting while it runs.
- **Every send ends within `NOTIFY_TIMEOUT`**, whatever the receiver does, and stops when the control plane shuts down.
- **No goroutine outlives its send.**
- **The tests would have caught it.** For each blocking finding, add a test that fails on the pull request and passes on your fix. Check it by running the test against the author's commit: `git stash`, `go test ./internal/notify`, `git stash pop`.

Then run the gate again. A pass looks like:

~~~text
PASS  REVIEW.md: 4 findings (3 blocking, 1 nit), each with a location and a reproduction
PASS  gofmt -l . lists nothing
PASS  go vet ./...
PASS  go test -race ./...
PASS  a receiver that answers was told about every finished job once (100 of 100)
the receiver now hangs; sending 1,000 jobs over 5 s
PASS  jobs kept finishing while the receiver hung (1000 of 1000 in 5.8 s)
PASS  the notification queue stayed within NOTIFY_QUEUE_CAPACITY (largest depth 50 of 50)
PASS  each of the 14 requests to a hung receiver was given up within NOTIFY_TIMEOUT (longest 500 ms)
PASS  every finished job was sent, failed or dropped, and counted (1100 = 146 sent + 14 failed + 940 dropped)
PASS  after recovery, a new job was run and notified in 22 ms
PASS  goroutines came back to the baseline (31 before the hang, 32 after)
PASS  SIGTERM stopped the control plane within the grace period (1 s)
PASS  the race detector reported nothing
~~~

That's followed by the module's gate, which must pass too:

~~~text
PASS  gofmt -l . lists nothing
PASS  go vet ./...
PASS  go test -race ./...
sending 10,000 state changes from 32 clients while workers are killed; this takes a minute or two
sent 10000 state changes in 1.6 s: 7066 creates, 1703 repeated with the same key, 1231 cancels (999 accepted)
settled after 22.2 s: 7066 jobs: 6067 completed, 999 cancelled, 0 failed
PASS  every request got an expected answer
PASS  a repeated request with the same key returned the same job
PASS  every job reached a final state (none lost, none stuck)
PASS  every job cancelled with 200 ended cancelled, never completed
PASS  every completed job has exactly one effect; every other job, none
      workers killed with SIGKILL: 16; one paused past its lease
      jobs handed back by the reconcile loop: 10
PASS  goroutines came back to the baseline (28 before, 28 after)
PASS  SIGTERM stopped the control plane and every worker within the grace period (1 s)
PASS  the race detector reported nothing
gate passed
review lab passed
~~~

`git diff main` now shows the pull request with your fixes. Commit them on the branch. Your `REVIEW.md` stays as you wrote it in step 2.

### If it goes wrong

| Symptom | Likely cause | What to check |
|---|---|---|
| `jobs keep finishing while the receiver hangs` fails, with far fewer than 1000 completed | A full queue makes `Enqueue` wait | `Enqueue` must never block. Find who calls `Finish`, and which lock they hold |
| Goroutines still don't come back, though every send now has a deadline | The goroutine that did the send has nowhere to deliver its result after the caller gave up | Who receives from the channel once the `select` has taken the other branch? Do you need the goroutine at all? |
| `each request to a hung receiver is given up` fails, with every request still open | The timeout stops the caller waiting, but not the request | What does `http.Post` use for a deadline? Look at `http.NewRequestWithContext` |
| `every finished job was sent, failed or dropped` fails | An event left the queue without being counted | Every path out of `Enqueue` and `Run` increments exactly one counter |
| `SIGTERM stops the control plane` fails | `Run` is inside a send to a hung receiver when shutdown begins | Derive each send's deadline from the context `Run` was given |

## Step 5: Compare with a worked review

Compare only after your own `REVIEW.md` is committed. Note what you missed and what you found that this review doesn't have. Both are normal: two good reviewers rarely write the same list.

<details>
<summary>A worked review</summary>

In a `REVIEW.md`, each finding's heading starts with `##`. They're smaller here to fit inside this page.

**Review: #42 Notify a receiver when a job finishes**

**Request changes.** The feature is wanted and its shape is right: one sender, off the job's path, with metrics. But a receiver that hangs or goes down makes Switchyard hold more memory with every job, keep requests open forever, and leak goroutines. None of this shows in the tests or in the module's gate, because all of them use receivers that answer.

Every reproduction below starts from this setup, at the top of the module:

```bash
go build -o bin/switchyard ./cmd/switchyard && go build -o bin/worker ./cmd/worker
nc -lk 127.0.0.1 7070 > /dev/null &      # a receiver that never answers
nc_pid=$!
NOTIFY_URL=http://127.0.0.1:7070/events NOTIFY_TIMEOUT=500ms bin/switchyard > /tmp/cp.log 2> /tmp/cp.err &
sleep 0.5
bin/worker > /tmp/worker.log 2>&1 &
sleep 1
curl -s localhost:8080/metrics | grep -E "^(go_goroutines|notify_)"
go run ./cmd/loadjobs -rate 100 -for 5s -job 1ms > /dev/null
```

Before the load, Switchyard has 17 goroutines and an empty queue:

```text
go_goroutines 17
notify_failed_total 0
notify_queue_depth 0
notify_sent_total 0
```

#### 1. [blocking] internal/notify/notify.go:56 The queue has no bound

`Enqueue` appends to `n.pending` with no limit. While the receiver hangs, the sender gets through one event per `NOTIFY_TIMEOUT`: two a second at 500 ms, and one every two seconds at the default. Jobs finish far faster than that. The slice grows for as long as the receiver is unhealthy, and memory grows with it until the process is killed. This is lesson 13's rule: a queue with no limit moves overload into memory.

Why the tests pass: `TestEnqueueNeverWaits` checks that 1,000 calls return quickly, which is exactly what an unbounded slice is good at. No test asks how much is held.

Reproduce:

```bash
curl -s localhost:8080/metrics | grep -E "^(go_goroutines|notify_)"
sleep 5
curl -s localhost:8080/metrics | grep -E "^(go_goroutines|notify_)"
```

```text
go_goroutines 42
notify_failed_total 10
notify_queue_depth 489
notify_sent_total 0
go_goroutines 62
notify_failed_total 20
notify_queue_depth 479
notify_sent_total 0
```

About 500 jobs finished in five seconds. Five seconds later, only ten more events had left the queue, each one given up after 500 ms. At the default `NOTIFY_TIMEOUT` of 2 s, these 479 events would take 16 minutes to clear. Every job that finishes in the meantime adds one more.

Fix: a channel of `NOTIFY_QUEUE_CAPACITY` events. When it's full, drop the event and count it, which the description allows. It must not wait for room: `Finish` is called from `coord.Complete` while the coordinator's mutex is held (`internal/coord/coord.go:208–218`). A waiting `Enqueue` would stop every lease, heartbeat and completion in the control plane.

#### 2. [blocking] internal/notify/notify.go:113 The request has no deadline

`http.Post` uses `http.DefaultClient`, whose `Timeout` is zero, which means no limit. The `time.After` in `send` stops `send` waiting, but it doesn't stop the request. The request stays open for as long as the receiver keeps it open, holding a goroutine and a socket. The description says "each send gives up after `NOTIFY_TIMEOUT`". That's true of the caller and false of the request.

Why the tests pass: the slow receiver in `TestASlowReceiverIsSkipped` answers after 200 ms, so every request ends eventually.

Reproduce:

```bash
ss -tn "( dport = :7070 )" | awk "NR > 1 {print \$1}" | sort | uniq -c
kill -QUIT "$(pgrep -x switchyard)"; sleep 0.5
grep -o "^goroutine [0-9]* gp=[^ ]* m=[^ ]* \[[^]]*\]" /tmp/cp.err | sed "s/.*\[//; s/\]//" | sort | uniq -c | sort -rn
grep -c "notify.go:113" /tmp/cp.err
```

```text
      3 ESTAB
     18 SYN-SENT
     32 select
     24 IO wait
     16 GC worker (idle)
      1 select, locked to thread
      1 force gc (idle)
      1 finalizer wait
      1 cleanup wait
      1 GOMAXPROCS updater (idle)
      1 GC sweep wait
      1 GC scavenge wait
21
```

Twenty-one requests are open: three connected, eighteen still trying to connect, because `nc` takes one connection at a time. That's one for each of the 20 sends already given up on, plus the one in progress. The dump shows 21 stacks that pass through `notify.go:113`, each waiting inside `http.Post`. Nothing will ever end them, so each holds a goroutine and a socket for good.

Fix: build the request with `http.NewRequestWithContext`, under `context.WithTimeout(ctx, n.timeout)`, where `ctx` is the one `Run` was given. Then shutdown ends a send in progress too.

#### 3. [blocking] internal/notify/notify.go:111 A send that times out leaks its goroutine

`done` is unbuffered. Once `time.After` wins the `select`, nothing will ever receive from `done`. When the request finally ends, its goroutine blocks on `done <- err` (line 120) forever. This is separate from finding 2: with a deadline on the request, every send that times out still leaves one goroutine behind.

Why the tests pass: no test counts goroutines, and a blocked goroutine fails nothing.

Reproduce. After the setup, stop the receiver, so every open request ends with an error:

```bash
sleep 5
kill $nc_pid
sleep 2
curl -s localhost:8080/metrics | grep -E "^(go_goroutines|notify_)"
kill -QUIT "$(pgrep -x switchyard)"; sleep 0.5
grep -c "notify.go:120" /tmp/cp.err
```

```text
go_goroutines 42
notify_failed_total 500
notify_queue_depth 0
notify_sent_total 0
17
```

Every request has ended and the queue is empty: the receiver refuses connections now, so each remaining event failed at once. Even so, 25 more goroutines are running than before the load. The dump shows 17 of them in the same place, waiting to send on `done`, and nothing will ever receive from it:

```text
goroutine 54 [chan send]:
runtime.gopark(0x1b8fdbdc4da0?, 0x1b8fdbdc4da8?, 0x0?, 0x0?, 0x1b8fdbdc4f28?)
	/usr/local/go/src/runtime/proc.go:474 +0xca
runtime.chansend(0x1b8fdbd804d0, 0x1b8fdbdc4fc0, 0x1, 0xa60f2e?)
	/usr/local/go/src/runtime/chan.go:283 +0x3fc
runtime.chansend1(0x122b2e8?, 0x1b8fdbb1000b?)
	/usr/local/go/src/runtime/chan.go:161 +0x17
switchyard/internal/notify.(*Notifier).send.func1()
	/home/ada/blueprint/switchyard/internal/notify/notify.go:120 +0x1ce
```

(The `gp=` and `m=` fields on the first line, and the `fp=`, `sp=` and `pc=` addresses after each frame, are cut here for width.)

Fix: give `done` a buffer of one, or better, drop the goroutine. With a deadline on the request, `send` can make the call itself and return when it ends.

#### 4. [nit] cmd/switchyard/main.go:97 A malformed NOTIFY_URL is accepted at start

`NOTIFY_URL=127.0.0.1:7070`, with the scheme missing, starts without complaint. Then every notification fails. Lesson 09 makes bad configuration stop the service at start; check this setting the same way, with `url.Parse` and a required `http` or `https` scheme and host.

Reproduce:

```bash
NOTIFY_URL=127.0.0.1:7070 bin/switchyard > /tmp/cp.log 2>&1 &
sleep 0.5
bin/worker > /tmp/worker.log 2>&1 &
sleep 1
go run ./cmd/jobsctl create "one job" 1 > /dev/null
sleep 1
grep -m1 "notification failed" /tmp/cp.log
```

```text
{"time":"2026-12-21T08:42:07.040736068Z","level":"WARN","msg":"notification failed","job_id":1,"err":"parse \"127.0.0.1:7070\": first path segment in URL cannot contain colon"}
```

</details>

## What you practised

- Reading a change for what it **creates**: each goroutine, queue and outbound call needs an owner, a bound, and an end.
- Reproducing a suspicion with tools every Linux machine has: `nc` as a broken dependency, `/metrics`, `ss`, and a SIGQUIT goroutine dump.
- Telling a finding from an opinion: a reproduction that someone else can run, and a reason the tests didn't catch it.
- Fixing to a measurable bar, then proving the tests would now catch a regression.

Next: back to [the module](README.md) for the checkpoint, or on to [Core 02](../02-python-runtime-and-honest-measurement/README.md).
