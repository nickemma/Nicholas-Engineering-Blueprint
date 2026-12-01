# 02 Add cache-aside reads and invalidation

> Shared unit: Caching · Time: ~4 h · Builds on: 01

## The problem

Every `get` in lesson 01 was a database read. Put Redis in front, and most of them won't be. But four questions decide whether that's an improvement or a new source of bugs:

1. **Who fills the cache?** Something has to copy the job into Redis.
2. **What happens on a write?** The copy in Redis is now old. Serving it means showing a job as `running` after it finished.
3. **How long can a wrong copy survive?** Every scheme has some way to leave one behind. There needs to be a limit.
4. **What happens when Redis is slow or down?** If every read waits for Redis, the cache has turned a fast database into a slow one, or a broken one.

This lesson answers all four with the most common caching pattern, **cache-aside**.

## The mental model

~~~text
read  → Redis GET  → hit:  return the copy
                   → miss or error: PostgreSQL → Redis SET with a TTL → return the job
write → PostgreSQL commit → Redis DEL → return the committed job
~~~

In cache-aside, the **application** manages the cache. Redis knows nothing about PostgreSQL. The application looks in Redis first, and on a **miss** it reads the origin and puts a copy in Redis for next time. On a write, it commits to PostgreSQL first, then **invalidates**, deleting the copy so the next read fetches the new revision.

Every copy is stored with a **TTL** (time to live): Redis deletes it after that long, whatever happens. That's the answer to question 3. The TTL is the longest any wrong copy can be served.

## The pattern

**Read through the cache, fall back to the origin, and never let the cache decide the outcome.** A cache error is logged and treated as a miss; a database error is a real error. Give every Redis call its own short deadline, so a stalled Redis costs a little time, not the whole request. Commit before invalidating, and put a TTL on every copy.

## Build it

### Step 1: The repository

Create `internal/cache/repository.go`:

<!-- file: internal/cache/repository.go -->
~~~go
package cache

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"switchyard/caching/internal/jobs"
)

const (
	cacheTimeout = 125 * time.Millisecond
	fillTimeout  = 1200 * time.Millisecond
)

type Origin interface {
	Load(context.Context, string) (jobs.Job, error)
	Save(context.Context, string, string) (jobs.Job, error)
}

type Cache interface {
	Get(context.Context, string) (jobs.Job, bool, error)
	Put(context.Context, jobs.Job, time.Duration) error
	Delete(context.Context, string) error
}

type Repository struct {
	origin Origin
	cache  Cache
	ttl    time.Duration
	logger *slog.Logger
}

func New(origin Origin, cache Cache, ttl time.Duration, logger *slog.Logger) *Repository {
	return &Repository{origin: origin, cache: cache, ttl: ttl, logger: logger}
}

func (r *Repository) lookup(ctx context.Context, id string) (jobs.Job, bool) {
	lookupCtx, cancel := context.WithTimeout(ctx, cacheTimeout)
	defer cancel()
	cached, hit, err := r.cache.Get(lookupCtx, id)
	if err != nil {
		r.logger.Warn("cache lookup failed", "error", err)
		return jobs.Job{}, false
	}
	return cached, hit
}

func (r *Repository) fill(ctx context.Context, id string) (jobs.Job, error) {
	job, err := r.origin.Load(ctx, id)
	if err != nil {
		return jobs.Job{}, err
	}
	writeCtx, cancel := context.WithTimeout(ctx, cacheTimeout)
	defer cancel()
	if err := r.cache.Put(writeCtx, job, r.ttl); err != nil {
		r.logger.Warn("cache fill failed", "error", err)
	}
	return job, nil
}

// Save commits the authoritative row before invalidating the cached copy.
func (r *Repository) Save(ctx context.Context, id, state string) (jobs.Job, error) {
	if !jobs.ValidID(id) || !jobs.ValidState(state) {
		return jobs.Job{}, errors.New("invalid job ID or state")
	}
	job, err := r.origin.Save(ctx, id, state)
	if err != nil {
		return jobs.Job{}, err
	}
	invalidate, cancel := context.WithTimeout(context.WithoutCancel(ctx), cacheTimeout)
	defer cancel()
	if err := r.cache.Delete(invalidate, id); err != nil {
		r.logger.Warn("job saved but cache invalidation failed", "error", err)
	}
	return job, nil
}
~~~

- Two small interfaces, `Origin` and `Cache`, describe what the repository needs from each store. The real ones are PostgreSQL and Redis; the tests in lesson 03 swap in an in-memory cache and an origin that counts its reads.
- `cacheTimeout` (125 ms) bounds every Redis call. `fillTimeout` (1.2 s) bounds a whole miss: the database read plus the cache write.
- `lookup` asks the cache with its own 125 ms deadline. On an error it **logs a warning and reports a miss**. A broken Redis makes reads slower, never wrong or failed.
- `fill` loads from the origin and returns a database error as an error. Then it tries to store the copy with the TTL; if that fails, it logs and still returns the job.
- `Save` validates first, then commits to the origin, and only then deletes the copy. Two details:
  - The delete uses `context.WithoutCancel(ctx)`. If the caller gives up right after the commit, the invalidation still runs (with its own 125 ms deadline), because the write already happened.
  - If the delete fails, the write still succeeded. `Save` logs the failure and returns the committed job. Lesson 04 shows what that leaves behind.

### Step 2: The read path

Create `internal/cache/read.go`:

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

	fillCtx, cancel := context.WithTimeout(ctx, fillTimeout)
	defer cancel()
	return r.fill(fillCtx, id)
}
~~~

Look in the cache; on a hit, return the copy. On a miss, stop if the caller has already given up (`ctx.Err()`), otherwise load and fill with the 1.2 s deadline. Lesson 03 replaces this file to handle many readers missing at once.

### Step 3: The Redis adapter

Create `internal/cache/redis.go`:

<!-- file: internal/cache/redis.go -->
~~~go
package cache

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/redis/go-redis/v9"
	"switchyard/caching/internal/jobs"
)

type Redis struct {
	Client *redis.Client
}

func OpenRedis(url string) (*redis.Client, error) {
	opts, err := redis.ParseURL(url)
	if err != nil {
		return nil, err
	}
	opts.ContextTimeoutEnabled = true
	opts.DialTimeout = cacheTimeout
	opts.ReadTimeout = cacheTimeout
	opts.WriteTimeout = cacheTimeout
	opts.PoolTimeout = cacheTimeout
	opts.MaxRetries = -1
	return redis.NewClient(opts), nil
}

func key(id string) string { return "switchyard:job:v1:" + id }

func (r Redis) Get(ctx context.Context, id string) (jobs.Job, bool, error) {
	body, err := r.Client.Get(ctx, key(id)).Bytes()
	if errors.Is(err, redis.Nil) {
		return jobs.Job{}, false, nil
	}
	if err != nil {
		return jobs.Job{}, false, err
	}
	var job jobs.Job
	if len(body) > 1024 || json.Unmarshal(body, &job) != nil ||
		job.ID != id || job.Revision < 1 || !jobs.ValidState(job.State) {
		return jobs.Job{}, false, errors.New("invalid cached job")
	}
	return job, true, nil
}

func (r Redis) Put(ctx context.Context, job jobs.Job, ttl time.Duration) error {
	if ttl <= 0 {
		return errors.New("cache TTL must be positive")
	}
	body, err := json.Marshal(job)
	if err != nil {
		return err
	}
	return r.Client.Set(ctx, key(job.ID), body, ttl).Err()
}

func (r Redis) Delete(ctx context.Context, id string) error {
	return r.Client.Del(ctx, key(id)).Err()
}
~~~

- `OpenRedis` sets every client timeout to 125 ms and `MaxRetries = -1`, **no retries**. A retry inside the client would turn one 125 ms timeout into several, and the whole point is to get a stalled Redis out of the way fast. `ContextTimeoutEnabled` makes the client respect the deadline on each call's context.
- `key` gives every job key a prefix with a **version**, `switchyard:job:v1:`. If the shape of a cached job ever changes, bump it to `v2`: new code reads new keys, and the old ones expire on their own.
- `Get` treats Redis's "no such key" (`redis.Nil`) as a normal miss. Anything it can't trust, such as oversized data, bad JSON, the wrong ID, a revision below 1 or an unknown state, is an error, so the repository falls back to PostgreSQL rather than serving garbage.
- `Put` refuses a TTL of zero or less, so no copy can live for ever, then stores the JSON with `SET ... EX`, the value and its expiry in one command.
- `Delete` is `DEL`.

### Step 4: Put the cache in the command

Replace `cmd/jobs/main.go` with this version. `get` and `set` now go through the repository, with a 5-second TTL:

<!-- file: cmd/jobs/main.go -->
~~~go
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"log/slog"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"switchyard/caching/internal/cache"
	"switchyard/caching/internal/jobs"
)

func run(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("choose init, get ID, or set ID STATE")
	}
	dsn := os.Getenv("CACHE_DATABASE_URL")
	if dsn == "" {
		return errors.New("CACHE_DATABASE_URL is required")
	}
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return err
	}
	defer db.Close()
	origin := jobs.Postgres{DB: db}
	if args[0] == "init" && len(args) == 1 {
		return origin.Init(ctx)
	}
	if !(args[0] == "get" && len(args) == 2 || args[0] == "set" && len(args) == 3) {
		return errors.New("choose init, get ID, or set ID STATE")
	}
	client, err := cache.OpenRedis(os.Getenv("CACHE_REDIS_URL"))
	if err != nil {
		return err
	}
	defer client.Close()
	repo := cache.New(origin, cache.Redis{Client: client}, 5*time.Second, slog.Default())
	var job jobs.Job
	if args[0] == "get" {
		job, err = repo.Load(ctx, args[1])
	} else {
		job, err = repo.Save(ctx, args[1], args[2])
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(job)
}

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if err := run(ctx, os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
~~~

The changes from lesson 01: it opens Redis from `CACHE_REDIS_URL`, wraps PostgreSQL and Redis in `cache.New`, and calls `repo.Load` and `repo.Save` instead of the origin directly. `init` still only needs PostgreSQL.

~~~bash
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: go vet ./... && go test -race -count=1 ./... -->

### Step 5: Watch hits and misses

Start Redis next to the PostgreSQL container from lesson 01:

~~~bash
docker run -d --name lab-redis -p 127.0.0.1::6379 redis:8
until docker exec lab-redis redis-cli ping; do sleep 0.5; done
export CACHE_REDIS_URL="redis://$(docker port lab-redis 6379/tcp)/0"
rc() { docker exec lab-redis redis-cli "$@"; }
go build -o jobs ./cmd/jobs
~~~

`rc` runs Redis's own client inside the container. Redis keeps counters of hits and misses. Look at them, read the job twice, and look again:

~~~bash
rc INFO stats | grep -E '^keyspace_(hits|misses)'
./jobs get job-1
rc GET switchyard:job:v1:job-1
rc TTL switchyard:job:v1:job-1
./jobs get job-1
rc INFO stats | grep -E '^keyspace_(hits|misses)'
~~~

~~~text
keyspace_hits:0
keyspace_misses:0
{"id":"job-1","state":"running","revision":2}
{"id":"job-1","state":"running","revision":2}
5
{"id":"job-1","state":"running","revision":2}
keyspace_hits:3
keyspace_misses:1
~~~

The first `get` was the one miss: Redis had nothing, so the repository read PostgreSQL and stored the copy, which `rc GET` shows is the job's exact JSON, with 5 seconds to live. The three hits are the second `get` **and** your two `rc` commands: Redis counts every read, including yours.

### Step 6: Invalidate on write

~~~bash
./jobs set job-1 done
rc EXISTS switchyard:job:v1:job-1
./jobs get job-1
~~~

~~~text
{"id":"job-1","state":"done","revision":3}
0
{"id":"job-1","state":"done","revision":3}
~~~

The write committed revision 3 and deleted the copy (`EXISTS` says 0). The next read missed and loaded revision 3. Two more cases. A missing job isn't cached:

~~~bash
./jobs get nope; echo "exit $?"
rc EXISTS switchyard:job:v1:nope
~~~

~~~text
no rows in result set
exit 1
0
~~~

And a corrupted copy isn't served. Overwrite the key with something that isn't a job, and read:

~~~bash
rc SET switchyard:job:v1:job-1 not-json EX 60
./jobs get job-1
rc GET switchyard:job:v1:job-1
~~~

~~~text
OK
WARN cache lookup failed error="invalid cached job"
{"id":"job-1","state":"done","revision":3}
{"id":"job-1","state":"done","revision":3}
~~~

The adapter refused it, the repository logged a warning, read PostgreSQL, and **repaired** the cache with the real job.

## Break it

Make a copy of your module and remove the invalidation from `Save`: delete the `r.cache.Delete` call and its `if` block (keep `_ = invalidate` so the code still compiles). Build it as `jobs-noinval`, then read, write and read again:

~~~bash
./jobs-noinval get job-1
./jobs-noinval set job-1 queued
./jobs-noinval get job-1
sleep 5.5; ./jobs-noinval get job-1
~~~

~~~text
{"id":"job-1","state":"done","revision":3}
{"id":"job-1","state":"queued","revision":4}
{"id":"job-1","state":"done","revision":3}
{"id":"job-1","state":"queued","revision":4}
~~~

The write committed revision 4, and the very next read returned revision 3: the old copy, still in Redis. It stayed wrong until the TTL expired, and then the read found the truth. That's the TTL doing its job as the last line of defence, and it's why the TTL must be short enough that "wrong for that long" is acceptable. Delete `jobs-noinval` and carry on with your real build.

## Check it

1. Why does `Save` commit to PostgreSQL *before* deleting the copy? What could happen with the opposite order?
2. A read misses, loads revision 3 from PostgreSQL, and is slow to store it. Meanwhile a write commits revision 4 and deletes the key. Then the slow read stores revision 3. What does the next read see, and for how long?
3. Why doesn't the repository cache "no such job"?
4. Why is the key prefix `switchyard:job:v1:`, and not just the job ID?

<details>
<summary>Answers</summary>

1. If the delete came first, a read could miss between the delete and the commit, load the **old** row, and store it, so the cache would hold the old revision after the write. Committing first means any read that misses after the delete sees the new row.
2. Revision 3, a stale copy, because the slow read's `SET` came after the delete. It's served until the TTL expires, up to 5 seconds here. This race can't be removed by ordering alone. It's the reason every copy has a TTL, and the README's "short-lived stale copies" warning.
3. A cached "not found" would hide a job created just after, until it expired. Here a missing job is a database error, and errors aren't cached: `fill` returns before `Put`.
4. The prefix namespaces the keys, so other data in the same Redis can't collide with them. The `v1` lets you change the cached format later: new code uses `v2` keys and never misreads old `v1` copies, which expire by themselves.

</details>

This proves a warm read is served from Redis, a write clears the copy so the next read is fresh, missing and corrupted entries fall back to PostgreSQL, and the TTL bounds a stale copy. It doesn't handle many readers missing at once (lesson 03) or Redis itself failing (lesson 04).

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Every `get` is a miss | The fill failed: look for `cache fill failed` | Check `CACHE_REDIS_URL`; check `rc TTL` shows a positive number after a read |
| `WARN cache lookup failed ... connection refused` on every read | Redis isn't running, or the URL's port is stale | Start `lab-redis` and re-export the URL |
| A read right after a write returns the old revision | The write deleted a different key, or didn't delete at all | Check `key()` is used by both `Put` and `Delete`, and that `Save` calls `Delete` |
| `cache TTL must be positive` | The repository was built with a TTL of 0 | Pass a positive TTL to `cache.New` |

Read more: the Redis guide to [cache-aside in Go](https://redis.io/docs/latest/develop/use-cases/cache-aside/go/), and Redis documentation, [`SET`](https://redis.io/docs/latest/commands/set/).
