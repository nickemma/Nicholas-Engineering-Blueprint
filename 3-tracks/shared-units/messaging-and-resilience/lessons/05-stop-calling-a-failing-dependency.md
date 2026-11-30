# 05 Stop calling a failing dependency

> Shared unit: Messaging and resilience · Time: ~4 h · Builds on: 04

## The problem

When PostgreSQL is struggling, perhaps overloaded or failing over, every worker that keeps calling it makes things worse. Each call waits for its timeout, holding a connection, and the moment the database starts to recover, a wall of retries knocks it over again. Meanwhile the workers spend all their time waiting on calls that are going to fail. A failing dependency plus eager callers is how one slow component turns into a whole-system outage.

A **circuit breaker** is the standard defence, named after the electrical one. After enough failures in a row, it **opens** and refuses calls immediately, without touching the dependency, for a cooldown period. Then it lets **one** trial call through. If that succeeds, it closes and traffic resumes; if not, it opens again. The dependency gets room to recover, and the caller fails fast instead of slowly.

You already saw one open in lesson 04 (`dependency circuit open`). This lesson tests exactly how it behaves, with a clock you control.

## The mental model

~~~text
            success                                      cooldown passed: allow ONE call
   ┌──────────────────┐                                  ┌───────────────────────────┐
   ▼                  │                                  │                           ▼
 CLOSED ── failure ──▶ count 1 ── failure ──▶ OPEN ──────┘                     (trial call)
 calls go through                             refuse at once (ErrOpen),         success → CLOSED
                                              dependency not called             failure → OPEN again
~~~

Two breakers, one per dependency: storage (PostgreSQL) and publisher (RabbitMQ events). If they shared one, a publisher fault would also stop database writes, and an operator reading "circuit open" couldn't tell which dependency was failing.

A breaker and a retry answer different questions. A **retry** decides what happens to a **delivery** (try again later, or dead-letter it). A **breaker** decides whether to **call a dependency** at all right now. In lesson 04, a delivery was retried even when the breaker refused to call the database.

## The pattern

**Fail fast while a dependency is down, and probe it gently when it might be back.** Open a breaker per dependency after a run of failures. While it's open, refuse calls without contacting the dependency. After a cooldown, allow a single trial, and let its result decide. Test the timing with a controlled clock, never with sleeps.

## Build it

### Step 1: Read the breaker

`internal/delivery/breaker.go` from lesson 03:

~~~go
package delivery

import (
	"errors"
	"time"
)

var ErrOpen = errors.New("dependency circuit open")
var ErrConflict = errors.New("command ID already bound to another job")

// Breaker belongs to one sequential consumer. It admits one call after cooldown.
type Breaker struct {
	failures int
	until    time.Time
}

func (b *Breaker) Attempt(now time.Time, work func() error) error {
	if now.Before(b.until) {
		return ErrOpen
	}
	err := work()
	if err == nil || errors.Is(err, ErrConflict) {
		b.failures = 0
		b.until = time.Time{}
		return err
	}
	b.failures++
	if b.failures >= 2 {
		b.until = now.Add(500 * time.Millisecond)
	}
	return err
}
~~~

- `until` is the time the breaker stays open until. Before it, `Attempt` returns `ErrOpen` and never calls `work`.
- A success resets everything: closed, no failures. So does `ErrConflict`, because a conflict means the database answered correctly, and that's not a sign the dependency is failing.
- Each other failure adds one. At two, `until` is set half a second ahead.
- After `until` passes, the next call goes through as the trial. If it fails, `failures` is already at least 2, so it reopens at once. If it succeeds, it's closed.
- Note what isn't here: no locks. A `Breaker` belongs to one worker, which handles one delivery at a time (prefetch 1), so there's no concurrent access. A breaker shared by many goroutines would need a mutex or atomics (Core 05).

### Step 2: Test it with a controlled clock

A test that sleeps half a second to wait out the cooldown is slow, and flaky on a busy machine. Instead, the `Worker` takes its time from its `now` field, and the test sets it. Create `internal/delivery/worker_test.go`:

<!-- file: internal/delivery/worker_test.go -->
~~~go
package delivery

import (
	"context"
	"errors"
	"testing"
	"time"

	"switchyard/messaging/internal/contract"
)

func TestBothBreakersOpenAndRecover(t *testing.T) {
	for _, dependency := range []string{"store", "publish"} {
		t.Run(dependency, func(t *testing.T) {
			now := time.Unix(100, 0)
			calls := 0
			fault := true
			attempt := func() error {
				calls++
				if fault {
					return errors.New("unavailable")
				}
				return nil
			}
			w := Worker{now: func() time.Time { return now }, Store: func(context.Context, contract.Command) error { return nil },
				Publish: func(context.Context, []byte) error { return nil }}
			if dependency == "store" {
				w.Store = func(context.Context, contract.Command) error { return attempt() }
			} else {
				w.Publish = func(context.Context, []byte) error { return attempt() }
			}
			raw := []byte(`{"id":"cmd","kind":"record-job","version":2,"payload":{"job":"job"}}`)
			for range 2 {
				if got, _ := w.Handle(context.Background(), raw); got != Retry {
					t.Fatal(got)
				}
			}
			if got, err := w.Handle(context.Background(), raw); got != Retry || !errors.Is(err, ErrOpen) || calls != 2 {
				t.Fatal(got, err, calls)
			}
			now = now.Add(500 * time.Millisecond)
			fault = false
			if got, err := w.Handle(context.Background(), raw); got != Acknowledge || err != nil || calls != 3 {
				t.Fatal(got, err, calls)
			}
			t.Log("two failures opened the circuit; after cooldown one success closed it")
		})
	}
}
~~~

The test runs the same script twice, once failing the store and once the publisher, using `t.Run` subtests:

1. Two deliveries fail: both `Retry`, and the dependency was called twice.
2. The third delivery is refused with `ErrOpen`, and the **call count is still 2**: the breaker didn't touch the dependency. That's the whole point, checked directly.
3. The fake clock moves forward 500 ms, and the dependency is "fixed". The next delivery is the trial: it reaches the dependency (count 3), succeeds, and is acknowledged.

~~~bash
go test -race -count=1 -v ./internal/delivery
~~~

<!-- run: go test -race -count=1 -v ./internal/delivery -->

~~~text
=== RUN   TestBothBreakersOpenAndRecover
=== RUN   TestBothBreakersOpenAndRecover/store
    worker_test.go:46: two failures opened the circuit; after cooldown one success closed it
=== RUN   TestBothBreakersOpenAndRecover/publish
    worker_test.go:46: two failures opened the circuit; after cooldown one success closed it
--- PASS: TestBothBreakersOpenAndRecover (0.00s)
    --- PASS: TestBothBreakersOpenAndRecover/store (0.00s)
    --- PASS: TestBothBreakersOpenAndRecover/publish (0.00s)
PASS
ok  	switchyard/messaging/internal/delivery	1.027s
~~~

The whole half-second cooldown was tested in 0.00 s, deterministically. The test file is in package `delivery` itself, which is what lets it set the unexported `now` field.

## Check it

1. In lesson 04's log, the third delivery said `dependency circuit open`. Did the worker contact PostgreSQL for it? How does this lesson's test prove that kind of claim?
2. Why does a conflict reset the breaker, instead of counting as a failure?
3. Ten workers each have their own breaker for the same database. What does that mean for the trial calls after an outage, compared with one shared breaker?

<details>
<summary>Answers</summary>

1. No. While open, `Attempt` returns `ErrOpen` without calling `work`. The test counts calls to the dependency and requires the count to stay at 2 across the refused delivery.
2. A conflict means the database worked perfectly and gave a definite answer about the data. Counting it as a failure would let a bad producer open the breaker and stop writes for everyone.
3. Up to ten trial calls at the end of each cooldown, one per worker, instead of one. That's still far gentler than ten workers retrying freely, and it avoids coordinating workers, but a very fragile dependency might need a shared or randomised scheme.

</details>

This proves each breaker opens after two failures, refuses without calling its dependency, and closes after one good trial, independently for storage and publishing. It doesn't prove two failures and half a second suit a real database: those numbers should come from measuring how it fails and recovers.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| The test takes half a second or more | It sleeps instead of moving the fake clock | Set the worker's `now` and advance it |
| The call count is 3 after the refused delivery | The breaker calls `work` while open | Return `ErrOpen` before calling `work` |
| A publisher fault stops database writes | One breaker shared by both dependencies | Keep one `Breaker` per dependency |
| The breaker never closes after the outage | The trial call fails, or `until` isn't cleared on success | Reset `failures` and `until` on success |
| `w.now undefined` in a test | The test is in another package (`delivery_test`) | Put the test in package `delivery` |

Read more: Martin Fowler, ["Circuit Breaker"](https://martinfowler.com/bliki/CircuitBreaker.html), and Michael Nygard, *Release It!*, chapter 5, "Stability Patterns".
