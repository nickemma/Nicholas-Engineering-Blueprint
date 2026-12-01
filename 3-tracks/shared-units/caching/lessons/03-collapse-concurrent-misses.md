# 03 Collapse concurrent misses with singleflight

> Shared unit: Caching · Time: ~3 h · Builds on: 02

## The problem

A popular job's copy expires. In the next few milliseconds, 32 dashboards ask for it. All 32 look in Redis, all 32 miss, and all 32 read PostgreSQL, for the **same row**, at the same moment. Then all 32 write the same copy back to Redis.

That's a **cache stampede** (also called a thundering herd), and it happens exactly when the cache is most valuable: a hot key that everyone wants. With thousands of readers it's worse than having no cache, because the database sees the whole crowd in one instant instead of spread out over time.

The fix is for the first reader to do the load, and the other 31 to **wait for its result** instead of starting their own. That raises a new question: if the first reader gives up halfway (its user closed the page), the other 31 still want the answer. Cancelling the shared load because one waiter left would be wrong.

## The mental model

~~~text
32 callers miss the same key
    ├─ the first: starts the shared load → rechecks Redis → reads PostgreSQL once → fills Redis
    └─ the rest:  wait for that result, each until its own deadline
~~~

## The pattern

**Share one load per key among concurrent misses, give the shared load its own deadline, and let each waiter leave on its own.** Go's `golang.org/x/sync/singleflight` package does the sharing: calls with the same key while one is in flight get that call's result. Inside the shared load, **check the cache again**: a reader can miss, then arrive just after another caller filled the key and left the group. The recheck turns that late arrival into a hit instead of another database read.

Sharing is per **process**. Two replicas of the service each have their own group, so with N replicas a stampede costs at most N database reads, not one. That's usually good enough, and it needs nothing shared between them.

## Build it

### Step 1: Give the repository a group

The repository needs one `singleflight.Group`, kept for the life of the process, which is why it lives in the `Repository` struct and why the command builds one repository and reuses it. Two edits to `internal/cache/repository.go`. First the import:

<!-- edit: internal/cache/repository.go -->
~~~go
	"switchyard/caching/internal/jobs"
~~~

Replace it with the group-enabled version.

~~~go
	"golang.org/x/sync/singleflight"
	"switchyard/caching/internal/jobs"
~~~

Then the struct:

<!-- edit: internal/cache/repository.go -->
~~~go
type Repository struct {
	origin Origin
	cache  Cache
	ttl    time.Duration
	logger *slog.Logger
}
~~~

Replace it with the group-enabled version.

~~~go
type Repository struct {
	origin Origin
	cache  Cache
	ttl    time.Duration
	logger *slog.Logger
	loads  singleflight.Group
}
~~~


A `singleflight.Group`'s zero value is ready to use, so `New` doesn't need to change.

### Step 2: Share the fill and its result

Replace `internal/cache/read.go`:

<!-- file: internal/cache/read.go -->
~~~go
package cache

import (
	"context"
	"errors"

	"switchyard/caching/internal/jobs"
)

func (r *Repository) Load(ctx context.Context, id string) (jobs.Job, error) {
	if !jobs.ValidID(id) {
		return jobs.Job{}, errors.New("invalid job ID")
	}
	if cached, hit := r.lookup(ctx, id); hit {
		return cached, nil
	}
	if err := ctx.Err(); err != nil {
		return jobs.Job{}, err
	}

	result := r.loads.DoChan(id, func() (any, error) {
		// The shared fill has its own deadline. One departing waiter does
		// not cancel the result for every other waiter.
		fillCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), fillTimeout)
		defer cancel()
		if cached, hit := r.lookup(fillCtx, id); hit {
			return cached, nil
		}
		return r.fill(fillCtx, id)
	})
	select {
	case <-ctx.Done():
		return jobs.Job{}, ctx.Err()
	case received := <-result:
		if received.Err != nil {
			return jobs.Job{}, received.Err
		}
		return received.Val.(jobs.Job), nil
	}
}
~~~

What changed from lesson 02:

- After a miss, every caller registers with `r.loads.DoChan(id, ...)`. The first caller for an ID starts the function; later callers for the same ID, while it's running, are attached to it. `DoChan` returns a channel that delivers the result to each of them.
- Inside the function, the shared load gets its own context: `context.WithoutCancel(ctx)` with the 1.2 s fill deadline. It's built from the *first* caller's context but no longer cancelled by it, so that caller leaving doesn't stop the load for everyone else.
- The function looks in Redis again before reading PostgreSQL: the recheck from the pattern.
- Each caller then waits in a `select` on two things: its **own** `ctx.Done()`, or the shared result. A caller whose deadline passes returns `ctx.Err()` at once; the load carries on for the others.
- `received.Val.(jobs.Job)` turns the shared result, typed `any`, back into a job.

### Step 3: Test a stampede, deterministically

A stampede depends on timing: all the readers have to miss before the first load finishes. Real sleeps would make the test slow and still flaky. Go's `testing/synctest` package solves that. Inside `synctest.Test`, goroutines run in a **bubble** with a fake clock, and `synctest.Wait()` returns once every goroutine in the bubble is blocked. So the test can start 32 readers, wait until all of them are stuck waiting, and only then let the database answer.

Create `internal/cache/repository_test.go`:

<!-- file: internal/cache/repository_test.go -->
~~~go
package cache

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"switchyard/caching/internal/jobs"
)

type originProbe struct {
	Origin
	read  func(context.Context, string) (jobs.Job, error)
	reads atomic.Int64
}

func (p *originProbe) Load(ctx context.Context, id string) (jobs.Job, error) {
	p.reads.Add(1)
	return p.read(ctx, id)
}

type memoryCache struct{ values sync.Map }

func (m *memoryCache) Get(_ context.Context, id string) (jobs.Job, bool, error) {
	if value, ok := m.values.Load(id); ok {
		return value.(jobs.Job), true, nil
	}
	return jobs.Job{}, false, nil
}

func (m *memoryCache) Put(_ context.Context, job jobs.Job, _ time.Duration) error {
	m.values.Store(job.ID, job)
	return nil
}

func (m *memoryCache) Delete(_ context.Context, id string) error {
	m.values.Delete(id)
	return nil
}

func TestColdBurst(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const requests = 32
		releaseOrigin := make(chan struct{})
		want := jobs.Job{ID: "burst", State: "queued", Revision: 1}
		probe := &originProbe{read: func(ctx context.Context, _ string) (jobs.Job, error) {
			select {
			case <-releaseOrigin:
				return want, nil
			case <-ctx.Done():
				return jobs.Job{}, ctx.Err()
			}
		}}
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		repo := New(probe, &memoryCache{}, time.Second, logger)
		results := make(chan error, requests)

		for range requests {
			go func() {
				got, err := repo.Load(t.Context(), want.ID)
				if err == nil && got != want {
					err = errors.New("read returned the wrong job")
				}
				results <- err
			}()
		}
		synctest.Wait()
		close(releaseOrigin)
		for range requests {
			if err := <-results; err != nil {
				t.Fatal(err)
			}
		}
		if calls := probe.reads.Load(); calls != 1 {
			t.Fatalf("stampede: origin reads = %d, want 1", calls)
		}
		t.Logf("cold burst: %d concurrent misses, %d origin read", requests, probe.reads.Load())
	})
}

func TestCancelledWaiter(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		releaseOrigin := make(chan struct{})
		probe := &originProbe{read: func(ctx context.Context, id string) (jobs.Job, error) {
			select {
			case <-releaseOrigin:
				return jobs.Job{ID: id, State: "queued", Revision: 1}, nil
			case <-ctx.Done():
				return jobs.Job{}, ctx.Err()
			}
		}}
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		repo := New(probe, &memoryCache{}, time.Second, logger)
		first, cancel := context.WithCancel(t.Context())
		defer cancel()
		stopped, kept := make(chan error, 1), make(chan error, 1)
		go func() {
			_, err := repo.Load(first, "job")
			stopped <- err
		}()
		synctest.Wait()
		go func() {
			_, err := repo.Load(t.Context(), "job")
			kept <- err
		}()
		synctest.Wait()

		cancel()
		if err := <-stopped; !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled waiter: %v", err)
		}
		close(releaseOrigin)
		if err := <-kept; err != nil || probe.reads.Load() != 1 {
			t.Fatalf("remaining waiter: %v, origin reads = %d", err, probe.reads.Load())
		}
		t.Log("cancelling the first caller preserved the shared fill")
	})
}
~~~

- `originProbe` wraps an origin and counts `Load` calls with an atomic counter, safe from many goroutines. The test decides what each load does.
- `memoryCache` is a cache in a `sync.Map`, so the test needs no Redis.
- **`TestColdBurst`**: the origin blocks until `releaseOrigin` is closed. 32 goroutines call `Load`; `synctest.Wait()` returns when all 32 are blocked, either in the origin or waiting on the shared result. Then the test releases the origin and checks that every reader got the right job, and that the origin was read **exactly once**.
- **`TestCancelledWaiter`**: a first reader starts the load and blocks; a second joins it. The test cancels the first one, which must return `context.Canceled`. Then it releases the origin, and the second reader must still get the job, from one origin read.

~~~bash
go test -race -count=1 -v -run 'TestColdBurst|TestCancelledWaiter' ./internal/cache
~~~

<!-- run: go test -race -count=1 -v -run 'TestColdBurst|TestCancelledWaiter' ./internal/cache -->

~~~text
=== RUN   TestColdBurst
    repository_test.go:83: cold burst: 32 concurrent misses, 1 origin read
--- PASS: TestColdBurst (0.00s)
=== RUN   TestCancelledWaiter
    repository_test.go:122: cancelling the first caller preserved the shared fill
--- PASS: TestCancelledWaiter (0.00s)
PASS
ok  	switchyard/caching/internal/cache	1.036s
~~~

32 concurrent misses, one origin read; and a waiter leaving didn't take the load away from the one that stayed.

## Break it

Take singleflight out, without changing anything else: in a copy of the module, replace `r.loads.DoChan(id, func()` with a function that runs the load in its own goroutine and returns its result on a channel, the same shape as `DoChan` but with no sharing. (This is exactly what the gate's negative control does in lesson 05.) Run the burst test:

~~~text
--- FAIL: TestColdBurst (0.01s)
    repository_test.go:81: stampede: origin reads = 32, want 1
FAIL
FAIL	switchyard/caching/internal/cache	0.030s
FAIL
~~~

32 readers, 32 origin reads: the stampede is back, and every reader still got the right answer, so nothing but the read count shows it. That's why the test counts reads instead of only checking results.

## Check it

1. Why does the shared load use `context.WithoutCancel`, instead of the first caller's context?
2. What does the recheck inside the shared function save, given that every caller already missed?
3. Three replicas of the service each get a burst of 32 readers for the same cold key. How many PostgreSQL reads?
4. Why does the test use `synctest` rather than `time.Sleep` to line the readers up?

<details>
<summary>Answers</summary>

1. With the first caller's context, that caller giving up would cancel the database read, and every waiter would get its cancellation error. `WithoutCancel` keeps the load running for the others, and the 1.2 s fill deadline still stops it from running for ever.
2. A caller can miss, then reach `DoChan` just after another caller's load finished, filled Redis and left the group. Without the recheck it would start a new database read; with it, it finds the fresh copy.
3. Three: one per process. Each replica's group shares loads only within that replica.
4. A sleep only makes it *likely* that all 32 have blocked; on a slow or busy machine some may not have, and the test would sometimes fail, or pass without testing a burst at all. `synctest.Wait()` returns exactly when every goroutine is blocked, so the burst is guaranteed, and the fake clock makes it instant.

</details>

This proves concurrent misses for one key cost one origin read in one process, and that one waiter leaving doesn't cancel the load for the rest. It doesn't prove it against real Redis and PostgreSQL. Lesson 04's live test repeats the burst there.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `stampede: origin reads = 32, want 1` | Each call creates its own group, or doesn't use `DoChan` | Keep one `singleflight.Group` in the repository, and use the same repository for every request |
| `cancelled waiter: <nil>` | The waiter doesn't watch its own context | `select` on `ctx.Done()` as well as the result |
| `remaining waiter: context canceled` | The shared load uses the first caller's context | Build the load's context with `context.WithoutCancel` |
| `undefined: synctest.Test` | Go older than 1.25 | Use Go 1.26.6 or later |

Read more: Go documentation, [`singleflight.Group.DoChan`](https://pkg.go.dev/golang.org/x/sync/singleflight#Group.DoChan), and the Go blog, [Testing concurrent code with `testing/synctest`](https://go.dev/blog/synctest).
