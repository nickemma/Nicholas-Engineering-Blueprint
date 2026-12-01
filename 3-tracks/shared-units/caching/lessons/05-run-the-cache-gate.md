# 05 Run the cache gate

> Shared unit: Caching · Time: ~1 h · Builds on: 04

## The problem

Thirty-two successful responses say nothing about how many database reads they cost. Lesson 03's "Break it" showed that: without singleflight, every reader still got the right job. Correct answers are necessary, not sufficient. A cache gate has to check the **cost** too, and prove that its checks would notice if the cost went up.

## The mental model

~~~text
the same concurrent cold-key test
    your code:              share the load    →  1 origin read
    a copy without sharing: load per request  → 32 origin reads, and the gate requires that failure
~~~

## Build it

Run the gate against the code you built. Without `SWITCHYARD_CACHING_LIVE=1` it checks formatting, `go vet` and the deterministic tests; with it, it also starts fresh Redis and PostgreSQL containers and runs `TestLive`:

~~~bash
SWITCHYARD_CACHING_LIVE=1 bash "$blueprint/3-tracks/shared-units/caching/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/shared-units/caching/gate/run.sh" "$PWD" -->

The important lines of the output:

~~~text
    repository_test.go:83: cold burst: 32 concurrent misses, 1 origin read
--- PASS: TestColdBurst (0.00s)
    repository_test.go:122: cancelling the first caller preserved the shared fill
--- PASS: TestCancelledWaiter (0.00s)
    live_test.go:70: cold read and warm read: one PostgreSQL read total
    live_test.go:80: write invalidation: revision 2 loaded from PostgreSQL
    live_test.go:121: expiration: the stored copy expired and the next read loaded revision 2
    live_test.go:149: live cold burst: 32 readers, one PostgreSQL read
    live_test.go:180: Redis paused for 2s: fallback read and committed write in 522ms
--- PASS: TestLive (1.19s)
    repository_test.go:81: stampede: origin reads = 32, want 1
--- FAIL: TestColdBurst (0.01s)
negative control: removing singleflight restored the stampede
~~~

What each part proves:

1. **The deterministic tests** (lesson 03): 32 misses, one origin read, and a cancelled waiter that doesn't cancel the load.
2. **`TestLive` against fresh containers** (lessons 02 and 04): a warm read with one database read, invalidation, expiry, the live burst, and a Redis pause survived in well under 1.5 s.
3. **The negative control:** the gate copies your code, replaces `DoChan` with a load per caller (lesson 03's "Break it"), and requires `TestColdBurst` to fail with **exactly** `origin reads = 32`. The `FAIL` lines above are that copy failing, as required. If it passed, the burst test couldn't detect a stampede, and its pass on your code would prove nothing.

The gate removes its containers when it finishes.

## Check it

1. Why does the negative control require *exactly* 32 reads, not just "more than one"?
2. The gate's Redis pause measured 522 ms here. Why does the gate check "under 1.5 s" rather than a tighter number?

<details>
<summary>Answers</summary>

1. Exactly 32 shows the copy really stopped sharing **and** that every reader went to the origin, so the test's counter and its 32 readers work as intended. A vaguer check could pass for the wrong reason, for example if only some readers ran.
2. The time depends on the machine, Docker and the database's load. The limit has to pass on a slow laptop and still fail when something's really wrong, such as retries turning each timeout into several, which would push it towards the 2-second pause or beyond.

</details>

## If it goes wrong

| Symptom | Check |
|---|---|
| Two sequential reads both reach PostgreSQL | The fill warning and the key's TTL (lesson 02) |
| A read after a write returns the previous revision | The database write comes first and the delete uses the same key (lesson 02) |
| The live burst makes several database reads | Per-key sharing, and the recheck inside the group (lesson 03) |
| The paused read finishes only after Redis resumes | Retries disabled and the context deadline respected (lesson 04) |
| `negative control` doesn't print | The gate couldn't make the burst test fail: check `TestColdBurst` counts origin reads |

The [evidence](../evidence/README.md) records a passing run and the reference captures for every lesson.
