# 04 Measure expiry and Redis failure

> Shared unit: Caching · Time: ~2 h · Builds on: 03

## The problem

So far Redis has always answered. In production it won't, always. It restarts, it gets overloaded, a network blip stalls it for a couple of seconds. Two things must hold then:

- **Reads and writes keep working.** The cache was added to save database reads; it must never be the reason a request fails. A request should lose about one cache timeout, not wait for Redis to come back.
- **The damage is bounded.** If Redis was unreachable at the moment a write tried to invalidate the copy, the old copy is still there when Redis comes back. Something must stop it being served for ever.

You can't take either on trust, because a cache that's slow when Redis stalls looks exactly like a working cache until the day Redis stalls. So this lesson measures both: a live test that pauses Redis on purpose, and a pause you cause by hand during a write.

## The mental model

~~~text
Redis stops replying → each cache call times out after 125 ms → PostgreSQL answers
write during the pause → commit succeeds → DEL times out → old copy stays → TTL removes it
~~~

## The pattern

**Measure failure behaviour as numbers: elapsed time, database reads, and which revision a read returns.** Pause Redis with `CLIENT PAUSE`, which makes it hold every client's command for a set time, exactly like a stall. Check the read and write still finish well inside the request deadline, and that the logs show which cache steps failed.

## Build it

### Step 1: A live test against real Redis and PostgreSQL

Create `internal/cache/live_test.go`:

<!-- file: internal/cache/live_test.go -->
~~~go
package cache

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"switchyard/caching/internal/jobs"
)

func TestLive(t *testing.T) {
	if os.Getenv("CACHE_TEST_LIVE") != "1" {
		t.Skip("the live gate provisions Redis and PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, os.Getenv("CACHE_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	pg := jobs.Postgres{DB: pool}
	if err := pg.Init(ctx); err != nil {
		t.Fatal(err)
	}
	url := os.Getenv("CACHE_REDIS_URL")
	client, err := OpenRedis(url)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	redisCache := Redis{Client: client}
	newRepo := func(ttl time.Duration, logger *slog.Logger) (*Repository, *originProbe) {
		probe := &originProbe{Origin: pg, read: pg.Load}
		return New(probe, redisCache, ttl, logger), probe
	}
	seed := func(t *testing.T, origin Origin, id, state string) jobs.Job {
		t.Helper()
		job, err := origin.Save(ctx, id, state)
		if err != nil {
			t.Fatal(err)
		}
		return job
	}
	checkRead := func(t *testing.T, origin Origin, want jobs.Job) {
		t.Helper()
		if got, err := origin.Load(ctx, want.ID); err != nil || got != want {
			t.Fatalf("read = %+v, %v; want %+v", got, err, want)
		}
	}

	t.Run("warm_and_invalidate", func(t *testing.T) {
		repo, probe := newRepo(10*time.Second, slog.Default())
		id := rand.Text()
		initial := seed(t, pg, id, "queued")
		checkRead(t, repo, initial)
		checkRead(t, repo, initial)
		if got := probe.reads.Load(); got != 1 {
			t.Fatalf("two reads made %d database reads; want 1", got)
		}
		t.Log("cold read and warm read: one PostgreSQL read total")

		changed := seed(t, repo, id, "running")
		if _, hit, err := redisCache.Get(ctx, id); hit || err != nil {
			t.Fatalf("cache after write: hit=%t, err=%v", hit, err)
		}
		checkRead(t, repo, changed)
		if changed.Revision != 2 || probe.reads.Load() != 2 {
			t.Fatal("committed revision 2 did not reload from PostgreSQL")
		}
		t.Log("write invalidation: revision 2 loaded from PostgreSQL")
	})

	t.Run("expiry", func(t *testing.T) {
		const ttl = 500 * time.Millisecond
		repo, probe := newRepo(ttl, slog.Default())
		id := rand.Text()
		initial := seed(t, pg, id, "queued")
		checkRead(t, repo, initial)

		remaining, err := client.PTTL(ctx, key(id)).Result()
		if err != nil || remaining <= 0 || remaining > ttl {
			t.Fatalf("Redis PTTL = %s, %v; want positive TTL up to %s", remaining, err, ttl)
		}

		// Bypass the invalidation path to isolate the effect of expiry.
		changed := seed(t, pg, id, "done")
		for deadline := time.Now().Add(2 * time.Second); ; {
			_, hit, err := redisCache.Get(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if !hit {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("Redis key did not expire")
			}
			time.Sleep(10 * time.Millisecond)
		}
		missingID := "missing-" + rand.Text()
		if _, err := repo.Load(ctx, missingID); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("missing job returned %v", err)
		}
		if _, hit, err := redisCache.Get(ctx, missingID); err != nil || hit {
			t.Fatalf("missing job was cached: hit=%t, err=%v", hit, err)
		}
		checkRead(t, repo, changed)
		if probe.reads.Load() != 3 {
			t.Fatalf("database reads = %d, want 3", probe.reads.Load())
		}
		t.Log("expiration: the stored copy expired and the next read loaded revision 2")
	})

	t.Run("concurrent_misses", func(t *testing.T) {
		const requests = 32
		repo, probe := newRepo(10*time.Second, slog.Default())
		want := seed(t, pg, rand.Text(), "queued")
		start := make(chan struct{})
		results := make(chan error, requests)
		for range requests {
			go func() {
				<-start
				got, err := repo.Load(ctx, want.ID)
				if err == nil && got != want {
					err = errors.New("read returned the wrong job")
				}
				results <- err
			}()
		}
		close(start)
		for range requests {
			if err := <-results; err != nil {
				t.Fatal(err)
			}
		}
		if got := probe.reads.Load(); got != 1 {
			t.Fatalf("burst made %d PostgreSQL reads; want 1", got)
		}
		t.Logf("live cold burst: %d readers, one PostgreSQL read", requests)
	})

	t.Run("redis_paused", func(t *testing.T) {
		var warnings bytes.Buffer
		logger := slog.New(slog.NewTextHandler(&warnings, nil))
		repo, probe := newRepo(5*time.Second, logger)
		initial := seed(t, pg, rand.Text(), "queued")
		checkRead(t, repo, initial)

		opts, err := redis.ParseURL(url)
		if err != nil {
			t.Fatal(err)
		}
		control := redis.NewClient(opts)
		defer control.Close()
		if err := control.Do(ctx, "CLIENT", "PAUSE", 2000, "ALL").Err(); err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		checkRead(t, repo, initial)
		changed := seed(t, repo, initial.ID, "done")
		checkRead(t, pg, changed)
		elapsed := time.Since(start)
		if probe.reads.Load() != 2 || changed.Revision != 2 || elapsed >= 1500*time.Millisecond {
			t.Fatalf("fallback: reads=%d revision=%d elapsed=%s", probe.reads.Load(), changed.Revision, elapsed)
		}
		if log := warnings.String(); !strings.Contains(log, "cache lookup failed") ||
			!strings.Contains(log, "cache invalidation failed") {
			t.Fatalf("did not observe the cache failures: %s", log)
		}
		t.Logf("Redis paused for 2s: fallback read and committed write in %s", elapsed.Round(time.Millisecond))
	})
}
~~~

It only runs when `CACHE_TEST_LIVE=1`; otherwise it skips, so `go test ./...` still works without containers. When it runs, it uses the real PostgreSQL and Redis from the environment, wrapped in lesson 03's `originProbe` so every database read is counted. Each subtest uses a fresh random job ID from `rand.Text()`, so they don't interfere.

- **`warm_and_invalidate`**: a cold read and a warm read must make one database read in total. A write must leave no copy, and the next read must load revision 2.
- **`expiry`**: with a 500 ms TTL, the copy's `PTTL` (remaining lifetime in milliseconds) must be positive and at most 500. Then it writes revision 2 **directly to PostgreSQL**, bypassing invalidation, and waits for Redis to drop the key. A missing job must not be cached. The next read must load revision 2: expiry alone fixed the stale copy. Three database reads in total.
- **`concurrent_misses`**: lesson 03's burst, live: 32 goroutines released at once, one PostgreSQL read.
- **`redis_paused`**: warms a copy, then pauses Redis for 2 seconds from a **separate** connection. During the pause it reads and writes through the repository, and requires both to finish in under 1.5 s, the write to have committed revision 2, and the log to contain both `cache lookup failed` and `cache invalidation failed`.

~~~bash
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: go vet ./... && go test -race -count=1 ./... -->

Now run it against your lab. If you stopped the containers after lesson 02, start them again as there, and re-export both URLs.

~~~bash
CACHE_TEST_LIVE=1 go test -race -count=1 -v -run TestLive ./internal/cache
~~~

~~~text
=== RUN   TestLive
=== RUN   TestLive/warm_and_invalidate
    live_test.go:70: cold read and warm read: one PostgreSQL read total
    live_test.go:80: write invalidation: revision 2 loaded from PostgreSQL
=== RUN   TestLive/expiry
    live_test.go:121: expiration: the stored copy expired and the next read loaded revision 2
=== RUN   TestLive/concurrent_misses
    live_test.go:149: live cold burst: 32 readers, one PostgreSQL read
=== RUN   TestLive/redis_paused
    live_test.go:180: Redis paused for 2s: fallback read and committed write in 522ms
--- PASS: TestLive (1.18s)
    --- PASS: TestLive/warm_and_invalidate (0.02s)
    --- PASS: TestLive/expiry (0.52s)
    --- PASS: TestLive/concurrent_misses (0.04s)
    --- PASS: TestLive/redis_paused (0.53s)
PASS
ok  	switchyard/caching/internal/cache	2.214s
~~~

During a 2-second Redis pause, a read and a committed write took 522 ms together. Most of that is the 125 ms cache timeouts, one after another; your number will differ. The gate allows up to 1.5 s.

### Step 2: Pause Redis during a write, by hand

The live test proves a write *succeeds* during a pause. Now look at what it leaves behind. Read `job-1` so there's a copy, check its lifetime, then pause Redis for 2 seconds and work through it:

~~~bash
./jobs get job-1
rc PTTL switchyard:job:v1:job-1
rc CLIENT PAUSE 2000 ALL
time ./jobs get job-1
time ./jobs set job-1 running
~~~

~~~text
{"id":"job-1","state":"queued","revision":4}
4712
OK
WARN cache lookup failed error="i/o timeout"
WARN cache lookup failed error="i/o timeout"
WARN cache fill failed error="i/o timeout"
{"id":"job-1","state":"queued","revision":4}

real	0m0.401s
WARN job saved but cache invalidation failed error="i/o timeout"
{"id":"job-1","state":"running","revision":5}

real	0m0.162s
~~~

(`user` and `sys` times trimmed. Your revision numbers depend on what you did in lesson 02.) The read cost three timeouts, about 0.4 s: the first lookup, the recheck inside the shared load from lesson 03, and the fill. Each gave up after 125 ms, and PostgreSQL answered. The write committed revision 5, and its invalidation timed out. Now wait for the pause to end and read again:

~~~bash
sleep 2; ./jobs get job-1
sleep 5; ./jobs get job-1
~~~

~~~text
{"id":"job-1","state":"queued","revision":4}
{"id":"job-1","state":"running","revision":5}
~~~

Redis is back, and the read returns **revision 4**: the copy the failed invalidation couldn't delete. The database has had revision 5 for two seconds. Once the 5-second TTL ran out, the next read found revision 5. That's the bound in action: a failed invalidation costs at most one TTL of staleness, never more. Stop the lab when you've finished:

~~~bash
docker rm -fv lab-redis lab-pg
~~~

## Check it

1. The paused read took about 0.4 s, not 0.125 s. Where did the three timeouts come from?
2. What would happen to the paused read if `OpenRedis` left the client's retries at their default?
3. After the pause, a read returned revision 4 although revision 5 was committed. Is that a bug? What limits it?
4. How would you choose the TTL for job status in a real system?

<details>
<summary>Answers</summary>

1. The first `lookup` in `Load`, then the recheck `lookup` inside the shared function (lesson 03), then the `Put` in `fill`. Each is a separate Redis call with its own 125 ms deadline.
2. Each call could retry, and each retry waits for its own timeout, so one stalled lookup could cost several times 125 ms. Those delays add up on every request during the stall. Turning retries off (`MaxRetries = -1`) keeps the worst case at one timeout per call.
3. It's the documented trade-off of cache-aside, not a bug: the write can't delete a copy in a Redis it can't reach. The TTL limits it. The stale copy was served for at most 5 seconds. A shorter TTL bounds it more tightly and costs more database reads.
4. From how stale the reader can tolerate, and how much load the database can take. A status dashboard can probably accept a few seconds of staleness; a billing decision can't, and shouldn't read through a cache at all. The TTL is a business decision written as a number.

</details>

This proves Redis failure costs a bounded amount of time rather than failed requests, that a write during a failure still commits, and that the stale copy it leaves expires within the TTL. It doesn't prove anything about Redis failing for longer than the pause, or about many replicas: those still each fall back to PostgreSQL, which must then absorb the full read load.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `TestLive` says `SKIP` | `CACHE_TEST_LIVE` isn't 1 | Run with `CACHE_TEST_LIVE=1`, and both URLs exported |
| `redis_paused` fails on elapsed time | Retries are on, or the client ignores the context | Keep `MaxRetries = -1` and `ContextTimeoutEnabled = true` |
| `expiry` fails with `Redis key did not expire` | The copy was stored without a TTL | Store with `SET ... EX`, via `Put` |
| A read after the pause never returns the new revision | The copy has no expiry | Check `rc TTL` on the key; it must be positive |
| `did not observe the cache failures` | The logger the test passes isn't used | Log cache failures through the repository's logger |

Read more: Redis documentation, [`EXPIRE`](https://redis.io/docs/latest/commands/expire/) and [`CLIENT PAUSE`](https://redis.io/docs/latest/commands/client-pause/).
