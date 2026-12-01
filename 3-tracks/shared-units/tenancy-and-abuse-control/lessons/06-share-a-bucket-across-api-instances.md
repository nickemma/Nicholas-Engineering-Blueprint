# 06 Share a bucket across API instances

> Shared unit: Tenancy and abuse control · Time: ~4 h · Builds on: 05

## The problem

One copy of the API is a single point of failure, so production runs several behind a load balancer: two, five, twenty. Each copy is an **instance**, and the load balancer spreads requests across them.

Lesson 05's buckets live in each instance's memory. Give Acme a burst of 2 and run two instances: instance A has a bucket of 2 for Acme, and so does instance B. Acme's requests are spread across both, so Acme gets **4**. With twenty instances, 40. The limit you configured is multiplied by however many instances happen to be running, which changes every time the service scales up for load, exactly when the limit matters most.

The buckets need to be in one place that every instance asks. Here, that's Redis. But moving them raises two new questions:

- **Two instances spend the last token at the same moment.** Both read "1 token left", both decide "allowed", both write "0 left". Two requests got through on one token. How do you stop that?
- **Redis is down.** Every protected request now depends on a network call to Redis. What should the API do when it gets no answer?

## The mental model

~~~text
instance A ──┐
             ├──▶ Redis: key switchyard:tenant-quota:v1:acme  {tokens, at}
instance B ──┘        one script, run atomically:
                        read the bucket → refill for the time passed → spend 1 or refuse
                        → write it back → set it to expire when idle → reply
~~~

Redis runs a **Lua script** from start to finish without running any other command in between. So "read, decide, write" is one step: two instances asking at the same moment are simply put in order, and the second sees the first's result. That's what **atomic** means here.

## The pattern

**Keep the bucket in one shared store, and change it only with one atomic operation that reads, refills, spends and writes.** Use the store's clock, not each instance's, so instances with slightly different clocks can't disagree about how much has refilled. Give every call a short deadline. And decide in advance what happens when the store doesn't answer; here, refuse with `503`, so the limit never silently disappears.

## Build it

### Step 1: Start a lab Redis

Like the PostgreSQL container, this one stays running until lesson 08:

~~~bash
docker run -d --name tenant-redis -p 127.0.0.1::6379 redis:8
until docker exec tenant-redis redis-cli PING; do sleep 0.5; done
export TENANT_REDIS_URL="redis://$(docker port tenant-redis 6379/tcp)/0"
~~~

~~~text
edf54335d16b6b7ef0a41615a4db5d16ad835a0e3e312f5679a7fce8870739a1
PONG
~~~

`docker port` prints the loopback address Docker chose, and the URL adds Redis database `0`. If you open a new terminal later, run the `export` line again.

### Step 2: The shared limiter

Create `internal/quota/redis.go`:

<!-- file: internal/quota/redis.go -->
~~~go
package quota

import (
	"context"
	"errors"
	"time"

	"github.com/redis/go-redis/v9"
)

// Redis owns both the clock and each bucket's atomic state transition.
var take = redis.NewScript(`
local burst = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local state = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local last = tonumber(state[2]) or now
local clock = math.max(now, last)
local tokens = math.min(burst, (tonumber(state[1]) or burst) + (clock - last) / interval)
local allowed = 0
local retry = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry = math.ceil((1 - tokens) * interval + clock - now)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', tostring(clock))
redis.call('PEXPIRE', KEYS[1], burst * interval + clock - now + 1)
return {allowed, retry}
`)

type Shared struct {
	Client   *redis.Client
	Prefix   string
	Burst    int
	Interval time.Duration
}

func OpenRedis(url string) (*redis.Client, error) {
	opts, err := redis.ParseURL(url)
	if err != nil {
		return nil, err
	}
	opts.DialTimeout = 300 * time.Millisecond
	opts.ReadTimeout = 300 * time.Millisecond
	opts.WriteTimeout = 300 * time.Millisecond
	opts.PoolTimeout = 300 * time.Millisecond
	opts.ContextTimeoutEnabled = true
	opts.MaxRetries = -1
	return redis.NewClient(opts), nil
}

func (s Shared) Take(ctx context.Context, tenant string) (Decision, error) {
	if s.Burst < 1 || s.Interval.Milliseconds() < 1 {
		return Decision{}, errors.New("invalid bucket configuration")
	}
	attempt, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancel()
	reply, err := take.Run(attempt, s.Client, []string{s.Prefix + tenant}, s.Burst, s.Interval.Milliseconds()).Int64Slice()
	if err != nil {
		return Decision{}, err
	}
	if len(reply) != 2 || (reply[0] != 0 && reply[0] != 1) || reply[1] < 0 {
		return Decision{}, errors.New("invalid bucket reply")
	}
	return Decision{Allowed: reply[0] == 1, Retry: time.Duration(reply[1]) * time.Millisecond}, nil
}
~~~

The Lua script first, line by line. `KEYS[1]` is the tenant's key; `ARGV[1]` and `ARGV[2]` are the burst and the refill interval in milliseconds.

- `redis.call('TIME')` asks **Redis** for the time, as seconds and microseconds, and turns it into milliseconds. Every instance's request is measured against the same clock.
- `HMGET` reads the bucket's two fields: `tokens` (possibly a fraction) and `at` (when it was last updated). For a new tenant both are missing: `last` becomes `now`, and the bucket starts full (`or burst`).
- `clock = math.max(now, last)`: if Redis's clock ever steps **backwards** (after a failover to a replica whose clock is a little behind, say), use the stored time instead, so a bucket never refills for negative time or earns tokens twice.
- `tokens = min(burst, stored + elapsed / interval)`: refill for the time passed, never above the burst.
- With at least one whole token, spend it. Otherwise, work out how long until there would be one: `(1 − tokens) × interval`, plus any clock step-back.
- `HSET` stores the new balance and time, and `PEXPIRE` sets the key to expire after `burst × interval`, the time an idle bucket takes to refill completely. A full bucket and a missing one mean the same thing, so deleting idle keys loses nothing and stops Redis filling up with tenants who stopped calling.
- It returns `{allowed, retry}`.

Because all of that is one script, there's no gap between the read and the write where another instance could slip in.

Then the Go side:

- `redis.NewScript` keeps the script and its SHA-1 hash. `Run` first asks Redis to run the script by hash (`EVALSHA`), and only sends the full text if Redis doesn't have it yet.
- `Shared` is the shared limiter: a client, a key prefix, a burst and an interval. It satisfies lesson 05's `Limiter` interface, so the API doesn't change. The prefix ends in `v1:`: if the bucket's format ever changes, a `v2:` prefix keeps old and new code from misreading each other's keys.
- `OpenRedis` sets a 300 ms limit on connecting, reading, writing, and waiting for a pooled connection, and `MaxRetries = -1` turns off the library's automatic retries. A retry would double the wait, and worse: if the first attempt *did* run before timing out, a retry would spend a second token for one request.
- `Take` refuses a nonsensical configuration, gives the call its own 300 ms deadline, and checks the reply's shape before trusting it. An error of any kind goes back to the API, which answers `503`.

~~~bash
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: go vet ./... && go test -race -count=1 ./... -->

### Step 3: Two instances, one bucket

Another probe. It builds two `Shared` limiters, **each with its own Redis client**, as two API instances would have, with the same prefix. It doesn't need the API at all: it calls `Take` directly.

Create `internal/quota/peek_test.go`:

<!-- file: internal/quota/peek_test.go -->
~~~go
package quota

import (
	"fmt"
	"os"
	"sync"
	"testing"
	"time"
)

// TestPeekShared is a lesson probe: two "API instances", each with its own
// Redis client, spending one tenant's bucket. Lesson 08 replaces it.
func TestPeekShared(t *testing.T) {
	url := os.Getenv("TENANT_REDIS_URL")
	if url == "" {
		t.Skip("set TENANT_REDIS_URL to the lab Redis")
	}
	open := func() *Shared {
		client, err := OpenRedis(url)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { client.Close() })
		prefix := fmt.Sprintf("peek:%d:", time.Now().UnixNano()/1e6)
		return &Shared{Client: client, Prefix: prefix, Burst: 2, Interval: time.Second}
	}
	a, b := open(), open()
	b.Prefix = a.Prefix

	fmt.Println("-- one at a time: burst 2, one token a second")
	for n, instance := range []*Shared{a, b, a} {
		decision, err := instance.Take(t.Context(), "acme")
		fmt.Printf("take %d on instance %c → allowed=%t retry=%s err=%v\n", n+1, "aba"[n], decision.Allowed, decision.Retry, err)
	}
	state := a.Client.HGetAll(t.Context(), a.Prefix+"acme").Val()
	ttl := a.Client.PTTL(t.Context(), a.Prefix+"acme").Val()
	fmt.Printf("Redis %sacme: tokens=%s at=%s, expires in %s\n", a.Prefix, state["tokens"], state["at"], ttl)
	time.Sleep(1100 * time.Millisecond)
	decision, err := b.Take(t.Context(), "acme")
	fmt.Printf("take 4 on instance b, 1.1 s later → allowed=%t retry=%s err=%v\n", decision.Allowed, decision.Retry, err)

	fmt.Println("-- 16 at once, 8 through each instance")
	a.Interval, b.Interval = time.Minute, time.Minute
	var mu sync.Mutex
	counts := map[string]int{}
	var wg sync.WaitGroup
	for n := range 16 {
		instance := []*Shared{a, b}[n%2]
		wg.Go(func() {
			decision, err := instance.Take(t.Context(), "hot")
			mu.Lock()
			defer mu.Unlock()
			counts[fmt.Sprintf("allowed=%t err=%v", decision.Allowed, err)]++
		})
	}
	wg.Wait()
	fmt.Println("hot tenant:", counts)
	decision, err = a.Take(t.Context(), "quiet")
	fmt.Printf("quiet tenant → allowed=%t err=%v\n", decision.Allowed, err)

	fmt.Println("-- Redis paused for 1 s")
	if err := a.Client.Do(t.Context(), "CLIENT", "PAUSE", 1000, "ALL").Err(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	decision, err = b.Take(t.Context(), "quiet")
	fmt.Printf("take during the pause → allowed=%t err=%v after %s\n", decision.Allowed, err, time.Since(start).Round(time.Millisecond))
}
~~~

- Each run uses a fresh prefix with the current time in it, so runs don't share buckets.
- Part 1: burst 2, one token a second. Three takes alternate between instances, then the probe reads the bucket straight from Redis, waits 1.1 s, and takes once more.
- Part 2: 16 goroutines take at the same moment, 8 through each instance, from a bucket that refills only once a minute. Then a different tenant takes one.
- Part 3: it pauses Redis for a second with `CLIENT PAUSE` (Redis accepts the connection but answers nothing) and times a take.

Without `TENANT_REDIS_URL` it skips, so the lesson's checks still pass without Redis. With it:

~~~bash
go test -count=1 -v -run TestPeekShared ./internal/quota
~~~

<!-- run: go vet ./... && go test -count=1 -v -run TestPeekShared ./internal/quota -->

~~~text
=== RUN   TestPeekShared
-- one at a time: burst 2, one token a second
take 1 on instance a → allowed=true retry=0s err=<nil>
take 2 on instance b → allowed=true retry=0s err=<nil>
take 3 on instance a → allowed=false retry=993ms err=<nil>
Redis peek:1796139806119:acme: tokens=0.007 at=1796139806133, expires in 1.999s
take 4 on instance b, 1.1 s later → allowed=true retry=0s err=<nil>
-- 16 at once, 8 through each instance
hot tenant: map[allowed=false err=<nil>:14 allowed=true err=<nil>:2]
quiet tenant → allowed=true err=<nil>
-- Redis paused for 1 s
take during the pause → allowed=false err=read tcp 127.0.0.1:35958->127.0.0.1:32932: i/o timeout after 301ms
--- PASS: TestPeekShared (1.46s)
PASS
ok  	switchyard/tenantlab/internal/quota	1.474s
~~~

Part 1: instance A took one, instance B took the second **from the same bucket**, and A was refused the third with a retry just under a second. The bucket in Redis shows a sliver of a token: the few milliseconds between the takes refilled a little. Its `at` is Redis's clock in milliseconds, and it expires in 2 s, the time it would take to refill completely. After 1.1 s, B got a token again.

Part 2 is the one that matters: **16 simultaneous requests through two instances, exactly 2 allowed.** No two instances spent the same token. And the quiet tenant still had its own.

Part 3: with Redis frozen, `Take` gave up after 301 ms with an `i/o timeout`. The API turns that into `503`.

### Step 4: Fail closed, or fail open?

That last result is a choice, and it's worth making on purpose. When the quota store doesn't answer, the API can:

| Choice | Requests during the outage | The limit |
|---|---|---|
| **Fail closed** (this lab): `503` | Refused | Holds: nothing gets through unmetered |
| **Fail open**: allow | Served | Gone: a runaway client gets everything |
| **Fall back** to a local bucket | Served, at a limit | Multiplied by the number of instances, as before |

Failing closed turns a Redis outage into an API outage for protected routes. It's right when the limit protects something that can't take the extra load, like a database that would fall over. Failing open or falling back keeps the service up but means the limit isn't there when Redis isn't. Either can be correct; what isn't correct is not knowing which one your system does. The 300 ms deadline bounds the cost: a request waits at most that long before being refused, rather than hanging.

## Break it

Imagine a deploy that changes the key prefix, and for a few minutes half the instances run the old version and half the new. In the probe, change

~~~go
	b.Prefix = a.Prefix
~~~

to

~~~go
	b.Prefix = "v2:" + a.Prefix
~~~

and run it again:

~~~text
take 1 on instance a → allowed=true retry=0s err=<nil>
take 2 on instance b → allowed=true retry=0s err=<nil>
take 3 on instance a → allowed=true retry=0s err=<nil>
take 4 on instance b, 1.1 s later → allowed=true retry=0s err=<nil>
hot tenant: map[allowed=false err=<nil>:12 allowed=true err=<nil>:4]
take during the pause → allowed=false err=read tcp 127.0.0.1:37456->127.0.0.1:32932: i/o timeout after 301ms
~~~

Three takes in a row allowed with a burst of 2, and **4 of 16** in the burst: each instance spent its own bucket. Nothing failed, no error was logged; the limit just doubled. Lesson 08's gate catches this from the outside, by counting what two instances admit. Put the line back.

## Check it

1. Two instances each read "1 token" and each write "0". How does the Lua script stop both requests getting through?
2. Why does the script use Redis's `TIME` rather than a time sent by each instance?
3. Why does a bucket key expire after `burst × interval` of being idle, and why is that safe?
4. Why are the Redis client's automatic retries turned off?
5. The API runs 10 instances with lesson 05's local buckets and a burst of 2. What burst does one tenant really get? With this lesson's shared bucket?
6. Redis is unreachable for 30 seconds. What do clients of protected routes see, and what would change if `Take` errors were treated as "allowed"?

<details>
<summary>Answers</summary>

1. Redis runs the whole script as one step, with no other command in between. The second instance's script runs after the first has written `0`, reads `0`, and refuses.
2. So every instance measures refill against one clock. Instances' clocks drift apart by milliseconds or more; with their own times, one instance could compute a refill another hadn't, or a bucket could refill twice.
3. After that long idle, the bucket would be full again anyway, and a missing key is treated as a full bucket. Expiring it changes nothing except freeing the memory.
4. A retry doubles the wait during an outage. And if the first attempt actually ran but its reply was lost, a retry would spend a second token for the same request.
5. Local: up to 20, two per instance, and it changes when the service scales. Shared: 2, however many instances there are.
6. `503 capacity check unavailable`, each after at most about 300 ms. Treated as "allowed", they'd all be served, with no limit at all for those 30 seconds.

</details>

This proves the shared bucket admits the configured burst across instances, keeps tenants apart, and fails within a bounded time when Redis stops answering. It doesn't prove the **whole service** does this, through real HTTP, with real tokens and PostgreSQL. Lesson 07 wires it together and runs it.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| The probe says `SKIP` | `TENANT_REDIS_URL` isn't set in this terminal | Run the `export` line from step 1 |
| `dial tcp …: connect: connection refused` | The container isn't running, or the port changed after a restart | `docker ps`; run the `export` line again |
| 4 of 16 allowed | The two limiters don't share a prefix, or one is a `Local` | Same prefix, both `Shared` |
| `invalid bucket configuration` | `Burst` below 1, or an `Interval` under a millisecond | Use whole milliseconds; the script works in them |
| `ERR … script` errors from Redis | A typo in the Lua script | Copy it again; Redis reports the line it failed at |

Read more: Redis documentation, [Scripting with Lua](https://redis.io/docs/latest/develop/programmability/eval-intro/), especially the section on how scripts run atomically.
