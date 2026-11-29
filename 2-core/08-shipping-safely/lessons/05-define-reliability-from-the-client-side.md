# 05 Define reliability from the client side

> Module: Shipping safely · Time: ~7 h · Builds on: 04

## The problem

At the end of lesson 04, with `metad` stopped, the gateway was still running. Its process was up, its port was open, TLS handshakes succeeded, and every request got `503 upstream unavailable`. A health check that asks "is the process alive?" would report everything fine through the whole outage.

This is the most common way monitoring lies. A dashboard full of green "up" checks, CPU and memory graphs, while users get errors, timeouts or, worse, wrong answers. The only measurement that can't be fooled this way is one taken from where the user is: make a real request, through the real front door, with real credentials, and check that the answer is right and arrives in time.

This lesson defines reliability that way, as a number with a target, and builds the **probe** that measures it and decides when to wake someone up.

## The mental model

~~~text
 probe (a real reader client)   every 250 ms: POST /command {"Op":"get","Key":"mode"} over mTLS
     │
     ▼ classify each attempt:
     good      200, value == the expected value, inside the deadline
     http      any other status (403, 503, ...)
     response  200, but the body is wrong or the value differs
     deadline  no complete answer inside the deadline
     transport the connection itself failed (refused, TLS error)
     │
     ▼ every attempt counts: SLI = good attempts / all attempts
 rolling window of the last 4:  fire when fewer than 3 are good; clear when 3 or more are again

 attempt        1 2 3 4 5 6 7 8 9
 good?          Y Y Y Y N N Y Y Y
 transition               fire  clear
~~~

Three terms from site reliability engineering:

- An **SLI** (service level indicator) is something you measure. Here it's good probe attempts divided by **all** attempts made.
- An **SLO** (service level objective) is the target for an SLI over a window, such as "99.9% of attempts good over 30 days".
- The **error budget** is what the SLO allows to fail. At 99.9%, 0.1% of attempts may be bad: in 10,000 attempts, 10. While budget remains, a team can ship changes; when it's spent, reliability work comes first.

## The pattern

**Measure from the client, count every attempt, and alert on transitions.** A good outcome is the full contract (right status, right value, on time). Everything else stays in the denominator, especially the failures that are easiest to drop, like timeouts and refused connections. Alert when the state changes, not on every bad sample, and require a full window before deciding anything.

## Build it

### Step 1: The rolling window

**Your turn.** Create `internal/sli/window.go`, package `sli`, with a `Window` that remembers the last `size` outcomes and reports a `State` after each `Observe(good bool)`: how many samples it holds, how many are good, whether it's firing (only once the window is full, and fewer than `minGood` are good), and a `Transition` of `"firing"` or `"clear"` only on the observation where that changes. Then the test that pins down the sequence in the drawing.

<details>
<summary>Hint</summary>

Keep the samples in a fixed slice used as a ring, with `next` the slot to overwrite. Once the window is full, the sample being overwritten leaves the count: subtract it if it was good, then add the new one. Remember the previous `firing` value to detect a change.

</details>

<details>
<summary>The answer</summary>

Create `internal/sli/window.go`.

<!-- file: internal/sli/window.go -->
~~~go
// Package sli tracks an availability objective over a rolling probe window.
package sli

type Window struct {
	samples []bool
	minGood int
	next    int
	total   int
	good    int
	firing  bool
}

func New(size, minGood int) *Window {
	return &Window{samples: make([]bool, size), minGood: minGood}
}

type State struct {
	Total      int    `json:"total"`
	Good       int    `json:"good"`
	Firing     bool   `json:"firing"`
	Transition string `json:"transition,omitempty"`
}

func (w *Window) Observe(good bool) State {
	if w.total == len(w.samples) {
		if w.samples[w.next] {
			w.good--
		}
	} else {
		w.total++
	}
	if good {
		w.good++
	}
	w.samples[w.next] = good
	w.next = (w.next + 1) % len(w.samples)
	state := State{Total: w.total, Good: w.good}
	firing := w.total == len(w.samples) && w.good < w.minGood
	if firing != w.firing {
		state.Transition = "clear"
		if firing {
			state.Transition = "firing"
		}
	}
	w.firing = firing
	state.Firing = firing
	return state
}
~~~

Create `internal/sli/window_test.go`.

<!-- file: internal/sli/window_test.go -->
~~~go
package sli

import "testing"

func TestFiringAndRecovery(t *testing.T) {
	w := New(4, 3)
	input := []bool{true, true, true, true, false, false, true, true, true}
	for i, good := range input {
		state := w.Observe(good)
		if state.Total != min(i+1, 4) {
			t.Fatalf("sample %d: %+v", i, state)
		}
		want := map[int]string{5: "firing", 8: "clear"}[i]
		if state.Transition != want || state.Firing != (i >= 5 && i < 8) {
			t.Fatalf("sample %d got %+v want transition %q", i, state, want)
		}
		if want != "" {
			t.Logf("attempt %d: %s (%d/%d good)", i+1, want, state.Good, state.Total)
		}
	}
}
~~~

</details>

- The window is lesson 06 of Core 05's ring again, without the threads: a fixed array of slots and a position that wraps (`w.next = (w.next + 1) % len(w.samples)`). Keeping a running `good` count makes each observation constant work, however big the window.
- `firing` requires `w.total == len(w.samples)`: with fewer than four samples there isn't enough evidence to decide either way, so a slow start can't page anyone.
- `Transition` is set only when `firing` differs from the last state. An alerting system acts on transitions (open an incident, then resolve it), not on every bad sample.
- The test feeds the exact sequence from the drawing and checks the transitions land on attempts 6 and 9.

### Step 2: A probe that is a real client

The probe must use the same entry point as a client: the gateway's HTTPS URL, a real reader certificate, and a `get` for a key whose value you set up in advance and know. It checks the whole contract and classifies the outcome with a fixed reason, never a value.

Create `cmd/ship-probe/main.go`:

<!-- file: cmd/ship-probe/main.go -->
~~~go
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"time"

	"switchyard/metad/internal/edge"
	"switchyard/metad/internal/sli"
)

type observation struct {
	Attempt int       `json:"attempt"`
	At      time.Time `json:"at"`
	Status  int       `json:"status"`
	Reason  string    `json:"reason"`
	sli.State
}

func measure(client *http.Client, address string, body []byte, expected string, deadline time.Duration) (int, string) {
	ctx, cancel := context.WithTimeout(context.Background(), deadline)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, address, bytes.NewReader(body))
	if err != nil {
		return 0, "transport"
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return 0, "deadline"
		}
		return 0, "transport"
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return res.StatusCode, "http"
	}
	var actual edge.Metadata
	raw, err := io.ReadAll(io.LimitReader(res.Body, edge.ResponseLimit+1))
	if ctx.Err() != nil {
		return res.StatusCode, "deadline"
	}
	if err != nil || len(raw) > edge.ResponseLimit || json.Unmarshal(raw, &actual) != nil ||
		!actual.Found || actual.Value != expected {
		return res.StatusCode, "response"
	}
	return res.StatusCode, "good"
}

func run() error {
	address := flag.String("url", "", "HTTPS command URL")
	keyName := flag.String("lookup", "", "synthetic metadata key")
	expect := flag.String("expect-file", "", "file with the exact expected value")
	ca := flag.String("ca", "", "server trust root PEM")
	cert := flag.String("cert", "", "probe certificate PEM")
	key := flag.String("key", "", "probe private key PEM")
	interval := flag.Duration("interval", 250*time.Millisecond, "pause between attempts")
	deadline := flag.Duration("deadline", time.Second, "end-to-end deadline")
	count := flag.Int("count", 0, "stop after this many attempts; zero runs continuously")
	flag.Parse()
	parsed, err := url.Parse(*address)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil ||
		*keyName == "" || len(*keyName) > 128 || *count < 0 || *interval <= 0 || *deadline <= 0 {
		return errors.New("invalid probe configuration")
	}
	expected, err := os.ReadFile(*expect)
	if err != nil {
		return err
	}
	if len(expected) > 512 {
		return errors.New("expected value exceeds metadata limit")
	}
	cfg, err := edge.TLSConfig(*ca, *cert, *key, false)
	if err != nil {
		return err
	}
	transport := &http.Transport{TLSClientConfig: cfg}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	body, _ := json.Marshal(edge.Command{Op: "get", Key: *keyName})
	window := sli.New(4, 3)
	out := json.NewEncoder(os.Stdout)
	for attempt := 1; *count == 0 || attempt <= *count; attempt++ {
		status, reason := measure(client, parsed.String(), body, string(expected), *deadline)
		row := observation{Attempt: attempt, At: time.Now().UTC(), Status: status, Reason: reason,
			State: window.Observe(reason == "good")}
		if err := out.Encode(row); err != nil {
			return err
		}
		if attempt != *count {
			time.Sleep(*interval)
		}
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
~~~

- `measure` makes one attempt under one deadline, `context.WithTimeout(..., deadline)`, covering the connection, the TLS handshake, the response **and** reading its body. It returns one of the five reasons. When the request fails, `ctx.Err() != nil` tells a timeout apart from a connection failure.
- A 200 isn't good enough: the body must decode, say `found`, and carry exactly the expected value. A gateway returning stale or wrong data counts as bad.
- The expected value comes from a file (`-expect-file`), not a command-line flag, so it doesn't show up in `ps` output. The probe prints the reason, never the value.
- Each attempt prints one JSON line: the attempt number, time, status, reason and the window's state. A file of these lines is the raw evidence for every number in an incident report.
- Every attempt goes into the window, `window.Observe(reason == "good")`, whatever the reason. Nothing is skipped.

Create `cmd/ship-probe/main_test.go`:

<!-- file: cmd/ship-probe/main_test.go -->
~~~go
package main

import (
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (fn transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return fn(r) }

func TestMeasure(t *testing.T) {
	for _, x := range []struct {
		status     int
		body, want string
	}{
		{200, `{"found":true,"value":"canary"}`, "good"},
		{200, `{"found":true,"value":"wrong"}`, "response"},
		{200, `{"found":false}`, "response"},
		{503, "", "http"},
	} {
		client := &http.Client{Transport: transportFunc(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: x.status, Body: io.NopCloser(strings.NewReader(x.body))}, nil
		})}
		if _, reason := measure(client, "https://probe/command", nil, "canary", time.Second); reason != x.want {
			t.Fatalf("%+v: got reason %s", x, reason)
		}
	}
}

func TestMeasureDeadline(t *testing.T) {
	client := &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}
	if _, reason := measure(client, "https://probe/command", nil, "canary", time.Millisecond); reason != "deadline" {
		t.Fatal(reason)
	}
}
~~~

The tests give `measure` a fake transport instead of a network: `TestMeasure` returns a right value, a wrong value, `found: false` and a 503, and checks each reason; `TestMeasureDeadline` never answers, and checks a 1 ms deadline is reported as `deadline`.

~~~bash
go vet ./internal/sli ./cmd/ship-probe && go test -race -count=1 -v ./internal/sli ./cmd/ship-probe
~~~

<!-- run: go vet ./internal/sli ./cmd/ship-probe && go test -race -count=1 -v ./internal/sli ./cmd/ship-probe -->

~~~text
=== RUN   TestFiringAndRecovery
    window_test.go:18: attempt 6: firing (2/4 good)
    window_test.go:18: attempt 9: clear (3/4 good)
--- PASS: TestFiringAndRecovery (0.00s)
PASS
ok  	switchyard/metad/internal/sli	1.019s
=== RUN   TestMeasure
--- PASS: TestMeasure (0.00s)
=== RUN   TestMeasureDeadline
--- PASS: TestMeasureDeadline (0.00s)
PASS
ok  	switchyard/metad/cmd/ship-probe	1.021s
~~~

### Step 3: Watch an outage through the probe

Set up lesson 04's gateway and stand-in `metad` again. Add two lines at the top of `~/scratch/fake_metad.py`, after `path = sys.argv[1]`, so a restarted stand-in removes the socket file a killed one left behind:

~~~python
if os.path.exists(path):
    os.unlink(path)
~~~

Write the expected value to a file, start the probe for 12 attempts four times a second, and meanwhile kill `metad`, then start it again:

~~~bash
printf 'canary-7f3a' > "$lab/expected"
go build -o /tmp/ship-probe ./cmd/ship-probe
probe() { /tmp/ship-probe -url https://127.0.0.1:8443/command -lookup mode \
  -ca $c/ca.crt -cert $c/reader.crt -key $c/reader.key "$@"; }
probe -expect-file "$lab/expected" -count 12 -interval 250ms > "$lab/probe.jsonl" &
sleep 1.1; kill %1; sleep 0.6
python3 ~/scratch/fake_metad.py "$lab/run/metad.sock" "$lab/seen.log" &
wait %3
sed -E 's/"at":"[^"]*",//' "$lab/probe.jsonl"
~~~

`kill %1` is the stand-in `metad` (job 1), and `%3` is the probe. The `sed` only drops the timestamps, to keep the lines short.

~~~text
{"attempt":1,"status":200,"reason":"good","total":1,"good":1,"firing":false}
{"attempt":2,"status":200,"reason":"good","total":2,"good":2,"firing":false}
{"attempt":3,"status":200,"reason":"good","total":3,"good":3,"firing":false}
{"attempt":4,"status":200,"reason":"good","total":4,"good":4,"firing":false}
{"attempt":5,"status":200,"reason":"good","total":4,"good":4,"firing":false}
{"attempt":6,"status":503,"reason":"http","total":4,"good":3,"firing":false}
{"attempt":7,"status":503,"reason":"http","total":4,"good":2,"firing":true,"transition":"firing"}
{"attempt":8,"status":200,"reason":"good","total":4,"good":2,"firing":true}
{"attempt":9,"status":200,"reason":"good","total":4,"good":2,"firing":true}
{"attempt":10,"status":200,"reason":"good","total":4,"good":3,"firing":false,"transition":"clear"}
{"attempt":11,"status":200,"reason":"good","total":4,"good":4,"firing":false}
{"attempt":12,"status":200,"reason":"good","total":4,"good":4,"firing":false}
~~~

Read it as an incident timeline. Four good attempts establish the window. `metad` dies: attempts 6 and 7 get 503s (the gateway is up and answering, but wrongly), and the window drops to 2 of 4 good, so the alert **fires** at attempt 7. `metad` comes back, and attempt 8 is good, but the alert keeps firing: two failures are still in the window. It **clears** at attempt 10, when 3 of the last 4 are good. Your attempt numbers may shift by one or two, with the timing.

Now the other two reasons. Probe once with an expected value that doesn't match. Then make the stand-in slow: add `time` to its imports and `time.sleep(float(os.environ.get("DELAY", "0")))` as the first line of `do_POST`, restart it with `DELAY=0.5`, and probe with a 200 ms deadline:

~~~bash
printf 'something-else' > "$lab/wrong"
probe -expect-file "$lab/wrong" -count 1
probe -expect-file "$lab/expected" -count 1 -deadline 200ms
~~~

~~~text
{"attempt":1,"status":200,"reason":"response","total":1,"good":0,"firing":false}
{"attempt":1,"status":0,"reason":"deadline","total":1,"good":0,"firing":false}
~~~

A 200 with the wrong value is still a failure (`response`). And a request that got no answer in time has no status at all (`0`) but still counts (`deadline`). [Captured output](../evidence/05-sli.txt)

### Step 4: Budgets and blind spots

Turn the target into numbers you can plan with. Suppose the probe runs every 15 seconds for 30 days, against an SLO of 99.9%:

~~~text
attempts in 30 days     = 30 × 24 × 60 × 4      = 172,800
error budget (0.1%)     = 172,800 × 0.001       ≈ 173 bad attempts
as continuous outage    = 173 × 15 s            ≈ 43 minutes
~~~

So 99.9% allows about 43 minutes of total failure a month, or a few hours of partial failure. That's why teams don't set 100%: it would allow no change at all. Now look at what the numbers depend on:

- **Every failure must stay in the denominator.** In step 3 the failures were 503s, so they were easy to count. Now imagine the gateway itself crashes: every attempt is a refused connection, `transport`. A probe that recorded only attempts that got an HTTP response would record nothing, and the SLI would look perfect exactly when users were failing. Lesson 07's gate runs a deliberately broken probe that does this, and requires the game day to catch it.
- **A stopped probe produces nothing.** Zero attempts isn't 100% good, it's no evidence. A real deployment monitors the probe itself and alerts on missing data.
- **The probe measures one journey.** This one is a reader's `get`. It says nothing about writes, and nothing about other keys. An outage that only breaks `put` would be invisible to it.

The lab's window (3 of the last 4) is deliberately tiny so the game day finishes in seconds. Production alerts use longer windows and the rate at which the budget is being spent (**burn rate**). The Kubernetes shared unit sets those up in Prometheus.

## Check it

1. In step 3's run, what's the SLI over all 12 attempts, and how much of a 99.9% budget for those 12 attempts did the outage spend?
2. A teammate changes the probe so that `deadline` and `transport` outcomes are logged but not passed to `window.Observe`, "because they're network noise". What does the alert do if the gateway process crashes? And if `metad` hangs instead?
3. What does this probe tell you about writer availability?

<details>
<summary>Answers</summary>

1. 10 good of 12, about 83.3%. A 99.9% budget for 12 attempts is 0.012 bad attempts, so 2 bad attempts spent it many times over. Short windows make that look dramatic, which is why budgets are judged over days.
2. If the gateway crashes, every attempt is a refused connection (`transport`), so nothing reaches the window, it never changes, and the alert never fires: the worst outage is invisible. If `metad` hangs, the gateway's own 750 ms upstream timeout answers 503 before the probe's 1-second deadline, so those `http` failures are still counted and the alert fires. Whether an outage is seen would depend on which layer happened to fail, which is exactly why every outcome must count.
3. Nothing directly. It only exercises a reader's `get`. The shared path (TLS, gateway, socket, `metad`) is the same for writes, so many failures would show up anyway, but a fault that only breaks `put` wouldn't. A second probe, as a writer, would be needed.

</details>

This proves the probe sees an upstream outage as the client does, fires within the window, and clears after recovery, with every failure kind counted. It doesn't prove anyone acts on the alert. That's the runbook and the game day, in lesson 07.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `invalid probe configuration` | URL not `https://`, empty `-lookup`, or a zero interval or deadline | Check the flags |
| Every attempt is `transport` | Wrong URL or port, or the client doesn't trust the gateway's CA | Check `-url` and `-ca` (lesson 03's errors) |
| Every attempt is `http` with status 403 | The probe's certificate isn't a reader or writer | Use the reader's certificate and key |
| Every attempt is `response` | The expected-value file differs from the stored value (often a trailing newline) | Write it with `printf`, not `echo` |
| The alert never fires during an outage | Failures aren't reaching `Observe`, or the window isn't full yet | Count every attempt; wait for the first 4 |
| `OSError: [Errno 98] Address already in use` restarting the stand-in | A killed process left its socket file | Remove the socket file before binding |

Read more: Google's *Site Reliability Engineering* book, chapter 4, [Service Level Objectives](https://sre.google/sre-book/service-level-objectives/), and *The Site Reliability Workbook*, chapter 5, [Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/).
