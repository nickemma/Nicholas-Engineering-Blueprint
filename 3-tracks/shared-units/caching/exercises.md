# Caching · Exercises

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to the cache you typed in lessons 01–04, without step-by-step help.
- **Two new exercises:** a cache for warehouse balances, and a measurement of where singleflight's sharing stops.

Both parts are optional practice. The unit is done when [the gate](gate/README.md) passes. Do the extensions on a branch (`git switch -c extend/caching`), so your lesson code stays as the gate expects it.

## Extend what you built

**Time:** about 3 hours for extension 1 and 2 for extension 2.

Each extension says what the finished program must do, not how to write it. Everything it needs was taught in lessons 01–04. The hints are folded away: open one only when you're stuck. There's no checker script for this unit: you prove it works with your own tests and a captured session. The gate must still pass on your branch.

### Extension 1: remember "no such job", briefly

1. **What you're adding:** lesson 02 refused to cache a missing job, and its check question said why: a cached "not found" can hide a job created just after. But a client that polls a job before it exists sends every one of those reads to PostgreSQL. This extension caches "missing" safely: for a short time, and cleared the moment the job is created.
2. **The finished result:**
   - A `get` that finds no job stores a marker in Redis under `switchyard:job:v1:missing:ID`, with a **2-second** TTL, and returns the usual error (`no rows in result set`, exit 1).
   - A `get` while the marker exists returns the same error **without reading PostgreSQL**.
   - A `set` that creates or updates the job removes the marker, so the very next `get` returns the job.
   - If Redis fails, everything behaves as before: a failed marker lookup or write is a miss, never an error.
   - Cached jobs and the lessons' gate behave exactly as before.
3. **A sample session,** on a fresh lab:

   ~~~text
   $ ./jobs get job-9; echo "exit $?"
   no rows in result set
   exit 1
   $ rc PTTL switchyard:job:v1:missing:job-9
   1767
   $ ./jobs get job-9; echo "exit $?"
   no rows in result set
   exit 1
   $ ./jobs set job-9 queued
   {"id":"job-9","state":"queued","revision":1}
   $ rc EXISTS switchyard:job:v1:missing:job-9
   0
   $ ./jobs get job-9
   {"id":"job-9","state":"queued","revision":1}
   $ ./jobs get job-8; echo "exit $?"
   no rows in result set
   exit 1
   $ rc EXISTS switchyard:job:v1:missing:job-8; sleep 2.1; rc EXISTS switchyard:job:v1:missing:job-8
   1
   0
   ~~~

   The `PTTL` is the marker's remaining lifetime in milliseconds; yours will differ.
4. **Tests you write:** with lesson 03's `originProbe` and an in-memory cache, two `Load`s of a missing job make **one** origin read; a `Save` in between makes the second `Load` read the origin again and return the job. Capture a live session like the one above.
5. **Done when:** the tests pass with `go test -race`, your session shows each row of the result above, and `SWITCHYARD_CACHING_LIVE=1` gate runs pass.
6. **Stretch goal:** 32 concurrent `get`s for a missing job. How many origin reads, and does singleflight already handle it? Prove your answer with a test.

<details>
<summary>Hint 1: where to look</summary>

Lesson 02's `fill` is where a database "not found" is noticed, and `Save` is where a copy is cleared. Lesson 02's `Cache` interface is what the repository can ask of Redis, and lesson 03's `memoryCache` is what your test uses instead.

</details>

<details>
<summary>Hint 2: the ideas</summary>

The marker is a second kind of cache entry with its own key and its own, shorter TTL. Check it after a cache miss and before the origin. Clearing it can be part of the same `DEL` that clears the job's copy: `DEL` takes several keys. "No such job" from pgx is a specific error value you can compare with `errors.Is`, and you can return that same value from the marker check, so callers can't tell the difference.

</details>

### Extension 2: jitter the TTL

1. **What you're adding:** if many hot keys are filled at the same moment, for example after a deploy empties the cache, they all expire at the same moment too, and lesson 03's stampede happens for all of them at once. **Jitter** spreads the expiries: each copy lives for the base TTL plus a random extra.
2. **The finished result:**
   - Each copy's TTL is the base TTL plus a random extra of 0–20% of it: between 5 and 6 seconds for the command's 5-second TTL.
   - Copies filled at the same time get different TTLs.
   - `Put` still refuses a base TTL of zero or less.
3. **A sample session:** fill ten copies one after another, reading each one's remaining lifetime straight after its fill:

   ~~~text
   $ for i in $(seq 10); do ./jobs set burst-$i queued >/dev/null; ./jobs get burst-$i >/dev/null; rc PTTL switchyard:job:v1:burst-$i; done | sort -n | tr "\n" " "; echo
   4773 4835 4925 5260 5260 5496 5508 5583 5593 5685
   ~~~

   Each value is read a moment after its fill (starting `redis-cli` takes a little while), so some read just under 5,000. None can exceed 6,000. Without jitter they'd all sit just under 5,000.
4. **Tests you write:** a test that the jittered TTL always lies between the base and base + 20%, over many draws. Make the random source something the test controls, so it's deterministic.
5. **Done when:** the test passes, a live session like the one above shows spread-out lifetimes, none above 6,000 ms, and the gate passes on your branch. **Expect it not to at first.** Lesson 04's `expiry` subtest checks that a copy's lifetime is at most the TTL, and with jitter it nearly always fails (in the reference: `Redis PTTL = 590ms ... want positive TTL up to 500ms`). Your own test encodes the old rule. Update it to the new one, and write one sentence on why changing a test was right here and wouldn't be in general.
6. **Stretch goal:** jitter spreads expiries over time. What does it *not* help with? Think about one very hot key.

<details>
<summary>Hint 1: where to look</summary>

Lesson 02's `Put` in the Redis adapter is the one place a TTL is chosen. Lesson 04's `expiry` subtest is the check that needs the new bound.

</details>

<details>
<summary>Hint 2: the ideas</summary>

`math/rand/v2` gives random integers below a bound. A `time.Duration` is an integer number of nanoseconds, so "a random extra up to a fifth of the TTL" is integer arithmetic. To make it testable, pass the random function in rather than calling it directly.

</details>

## Exercise 1: cache warehouse balances (about 6 hours)

1. **What you're building:** a read path for warehouse stock, with the patterns from this unit. PostgreSQL holds each SKU's quantity and a revision; Redis holds short-lived copies. It's a new module, with your own tests.
2. **The finished result:**
   - `Balance(sku)` returns the quantity and revision, through a cache adapter with its own deadline and versioned keys (`warehouse:balance:v1:SKU`).
   - `Adjust(sku, delta)` commits a new quantity and revision, then deletes the copy.
   - Your tests can count PostgreSQL reads, as lesson 03's `originProbe` does.
3. **What your tests must show:**

   | Case | Expected |
   |---|---|
   | Two sequential reads of one cold SKU | 1 PostgreSQL read |
   | Two different SKUs | each gets its own balance |
   | Adjust, then read | the new revision, and 1 more PostgreSQL read |
   | 32 concurrent reads of a cold SKU, one process | 1 PostgreSQL read |
   | The same burst with sharing removed | 32 PostgreSQL reads (your negative control) |
   | Redis paused, then a read and an adjust | both succeed from PostgreSQL; record the elapsed time and the logged invalidation failure |

4. **Done when:** every row has a test or a captured live run, and you've written down, as a numbered schedule of steps, the race in which a slow reader stores an old revision **after** a newer adjust deleted the key. Then show, with a short TTL in a live run, that the TTL removes that copy and the next read gets the new revision.
5. **Stretch goal:** add extension 1's "missing" marker for SKUs that don't exist yet.
6. **Hints:** lessons 02 and 03 are the shape; lesson 03's `synctest` burst gives you the deterministic 32-reader case; lesson 04's `CLIENT PAUSE` gives you the stall.

## Exercise 2: where does sharing stop? (about 1 hour)

1. **What you're doing:** proving lesson 03's claim that singleflight shares loads within a process only.
2. **The finished result:** a test with **two** repository instances, standing in for two replicas, using the same Redis and the same counting origin. Block the origin until both instances have missed, then release it and count the reads.
3. **Expected:** 2 origin reads, one per instance, however many readers each instance had.
4. **Done when:** the test passes, and you've written two or three sentences answering: which coordination happened in Redis (shared by both instances), and which happened in each process? What would it take to get one read across both, and what would that cost when Redis is down?
5. **Hints:** lesson 03's `TestColdBurst` already blocks the origin and counts reads. Give each instance its own goroutines.
