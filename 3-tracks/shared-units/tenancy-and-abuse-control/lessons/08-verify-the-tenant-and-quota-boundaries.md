# 08 Verify the tenant and quota boundaries

> Shared unit: Tenancy and abuse control · Time: ~4 h · Builds on: 07

## The problem

Lesson 07 showed the whole service working, once, by hand. You read every line and judged it. That doesn't scale and it doesn't last. Next month someone changes the store, or the policy table, or the limiter's prefix, and nobody runs the forty `curl` commands again.

Worse, the bugs that matter most here are **quiet**. Lesson 04's session-level `set_config` leaked a tenant without an error. Lesson 05's loosened role table let a reader create, and the probe printed `PASS`. Lesson 06's split prefix doubled the budget, and nothing was logged. A request that works for its own tenant tells you nothing about any of them.

So the last step is a test that checks each boundary from the outside, against real PostgreSQL and Redis, and **fails** when one moves. Then the gate: the same test, run against fresh containers, plus a deliberately broken variant that the test must catch.

## The mental model

~~~text
lesson 03 unit tests  ─▶ token boundary, key rotation
lesson 05 unit test   ─▶ local buckets refill and stay separate
TestLive, against real services:
  policy_and_tenant_rows ─▶ 401 / 403 / 404 / 400 / 201, and one ID meaning two rows
  database_policy        ─▶ the runtime role is restricted; ONE reused connection
                            leaves no tenant behind; unscoped writes refused
  shared_quota           ─▶ two API instances admit 2 of 16, quiet tenant unaffected
  quota_unavailable      ─▶ Redis paused → 503 within a second
gate: all of the above in fresh containers, then the same quota check against
      per-instance buckets, which MUST fail with 4 admitted
~~~

## The pattern

**Test the boundary, not the happy path: assert what each caller must *not* get, reuse the shared resources the way production does, and prove every test can fail by running it against a known-broken variant.** A test that has never failed might not be testing anything.

## Build it

### Step 1: Clear away the probes and the lab files

The probes in `internal/api` and `internal/quota` printed; the test you're about to write checks. Remove them, and the files lesson 07's session left behind:

~~~bash
rm -f internal/api/peek_test.go internal/quota/peek_test.go
rm -rf bin lab.log lab-a.log lab-b.log clients.json
~~~

<!-- run: rm -f internal/api/peek_test.go internal/quota/peek_test.go && rm -rf bin lab.log lab-a.log lab-b.log clients.json -->

### Step 2: A small HTTP helper

The live test lives in `internal/api/live_test.go`, written in six parts. Create it with a helper that makes one request and records the parts the test checks:

<!-- file: internal/api/live_test.go -->
~~~go
package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"switchyard/tenantlab/internal/identity"
	"switchyard/tenantlab/internal/jobs"
	"switchyard/tenantlab/internal/quota"
)

type response struct {
	status int
	retry  string
	body   string
	err    error
}

func call(client *http.Client, method, endpoint, token, body string) response {
	request, err := http.NewRequest(method, endpoint, strings.NewReader(body))
	if err != nil {
		return response{err: err}
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	reply, err := client.Do(request)
	if err != nil {
		return response{err: err}
	}
	defer reply.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(reply.Body, 4096))
	return response{status: reply.StatusCode, retry: reply.Header.Get("Retry-After"), body: string(raw), err: err}
}
~~~

`call` returns the status, the `Retry-After` header, up to 4 KB of the body, and any error, in one value, instead of failing the test itself. That matters in step 6, where it runs in 16 goroutines: only the test's own goroutine may call `t.Fatal`.

### Step 3: Set up real services

Append the start of `TestLive`:

<!-- append: internal/api/live_test.go -->
~~~go
func TestLive(t *testing.T) {
	if os.Getenv("TENANT_TEST_LIVE") != "1" {
		t.Skip("the live gate provides a database and Redis")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	config, err := pgxpool.ParseConfig(os.Getenv("TENANT_DB_URL"))
	if err != nil {
		t.Fatal(err)
	}
	config.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	store := jobs.Store{Pool: pool}

	signer := identity.NewIssuer("trainer", "jobs")
	if err := signer.Stage("current"); err != nil {
		t.Fatal(err)
	}
	if err := signer.Activate("current"); err != nil {
		t.Fatal(err)
	}
	keys, err := signer.JWKS()
	if err != nil {
		t.Fatal(err)
	}
	issue := func(p identity.Principal) string {
		t.Helper()
		token, err := signer.Issue(p, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	acme := issue(identity.Principal{Subject: "acme-view", Tenant: "acme", Role: "reader"})
	blue := issue(identity.Principal{Subject: "blue-view", Tenant: "blue", Role: "reader"})
	writer := issue(identity.Principal{Subject: "acme-write", Tenant: "acme", Role: "writer"})
	client := &http.Client{Timeout: 4 * time.Second}
	defer client.CloseIdleConnections()
	start := func(t *testing.T, limiter quota.Limiter) string {
		t.Helper()
		verifier := identity.NewVerifier("trainer", "jobs")
		if err := verifier.ReplaceJWKS(keys); err != nil {
			t.Fatal(err)
		}
		server := httptest.NewServer(Server{Verify: verifier, Store: store, Quota: limiter, Now: time.Now}.Routes())
		t.Cleanup(server.Close)
		return server.URL
	}
~~~

- It **skips** unless `TENANT_TEST_LIVE=1`, so `go test ./...` still passes with no containers. The gate sets it.
- `config.MaxConns = 1`: the pool has exactly **one** connection, so every transaction in the test runs on the same one, one after another. That's the pooled-connection reuse from lesson 04, made certain instead of left to chance.
- One issuer, key `current`, and three tokens: an Acme reader, a Blue reader, an Acme writer.
- `start` launches a real HTTP server for the API with `httptest.NewServer`, with its **own** verifier loaded from the same key snapshot, and returns its URL. Each call is one API instance, sharing the store, with whatever limiter it's given. `t.Cleanup` shuts it down when the subtest ends.

### Step 4: The HTTP policy

Append the first subtest:

<!-- append: internal/api/live_test.go -->
~~~go
	t.Run("policy_and_tenant_rows", func(t *testing.T) {
		endpoint := start(t, quota.NewLocal([]string{"acme", "blue"}, 20, time.Minute, time.Now))
		check := func(method, path, token, body string, expected int, want string) {
			t.Helper()
			got := call(client, method, endpoint+path, token, body)
			if got.err != nil || got.status != expected || !strings.Contains(got.body, want) {
				t.Fatalf("%s %s: %+v; want %d %q", method, path, got, expected, want)
			}
		}
		check("GET", "/jobs/shared", "", "", 401, "")
		check("POST", "/jobs", acme, `{"id":"created","name":"writer only"}`, 403, "")
		check("GET", "/jobs/shared", acme, "", 200, "Acme fixture")
		check("GET", "/jobs/shared", blue, "", 200, "Blue fixture")
		check("GET", "/jobs/blue-only", acme, "", 404, "job not found")
		check("GET", "/jobs/absent", acme, "", 404, "job not found")
		check("POST", "/jobs", writer, `{"id":"created","name":"valid","tenant":"blue"}`, 400, "")
		check("POST", "/jobs", writer, `{"id":"created","name":"Acme created"}`, 201, "")
		check("GET", "/jobs/created", writer, "", 200, "Acme created")
		check("GET", "/jobs/created", blue, "", 404, "")
		t.Log("HTTP policy: authentication and role boundaries held; the job ID resolved inside its tenant")
	})
~~~

The probe from lesson 05, turned into assertions. `check` fails the test unless the status is exactly the one expected and the body contains the expected text. In order: no token `401`; a reader creating `403`; each tenant reading `shared` gets its own fixture; Acme reading Blue's job and a missing job get the same `404`; a body with a `tenant` field `400`; the writer creates `created`, reads it back, and Blue can't see it.

The gate's database has the same three fixtures you added by hand in lesson 04.

### Step 5: The database policy, on one connection

Append the second:

<!-- append: internal/api/live_test.go -->
~~~go
	t.Run("database_policy", func(t *testing.T) {
		var restricted bool
		err := pool.QueryRow(ctx, `SELECT current_user = 'tenant_api'
AND NOT rolsuper AND NOT rolbypassrls
AND pg_get_userbyid(relowner) <> current_user AND relforcerowsecurity
FROM pg_roles CROSS JOIN pg_class
WHERE rolname = current_user AND pg_class.oid = 'tenant_lab.jobs'::regclass`).Scan(&restricted)
		if err != nil || !restricted {
			t.Fatalf("database role is not covered by forced RLS: %t %v", restricted, err)
		}
		checkRows := func(tenant string, limit int) {
			t.Helper()
			tx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(ctx)
			if tenant != "" {
				if _, err := tx.Exec(ctx, "SELECT set_config('switchyard.tenant', $1, true)", tenant); err != nil {
					t.Fatal(err)
				}
			}
			var matches int
			if err := tx.QueryRow(ctx, "SELECT count(*) FROM tenant_lab.jobs WHERE id = 'shared'").Scan(&matches); err != nil || matches != limit {
				t.Fatalf("tenant %q saw %d rows, want %d: %v", tenant, matches, limit, err)
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
		}
		checkRows("acme", 1)
		checkRows("", 0)
		checkRows("blue", 1)
		checkRows("", 0)
		_, err = pool.Exec(ctx, "INSERT INTO tenant_lab.jobs (tenant, id, name) VALUES ('acme', 'unscoped', 'fixture')")
		var failure *pgconn.PgError
		if !errors.As(err, &failure) || failure.Code != "42501" {
			t.Fatalf("unscoped insert did not fail with a policy refusal: %v", err)
		}
		t.Log("database policy: reused connection saw one scoped row; missing context exposed zero rows and refused the insert")
	})
~~~

First, one query against PostgreSQL's catalog checks the setup itself. It's true only if the test is connected as `tenant_api`, which is not a superuser, doesn't have `BYPASSRLS`, doesn't own the table, and the table has `FORCE ROW LEVEL SECURITY`. If someone points `TENANT_DB_URL` at `postgres`, this fails first, with a message that says why, instead of every other check passing for the wrong reason.

Then `checkRows` runs one transaction: optionally set a tenant, count the rows with ID `shared`, commit. The sequence is the point:

~~~text
acme → 1     blank → 0     blue → 1     blank → 0
~~~

All four on the **same connection**. Each "blank" transaction comes straight after a scoped one, and must see nothing. A tenant that outlived its transaction would show up here as a 1.

Last, an insert outside any transaction, with no tenant, must fail with PostgreSQL error `42501`, the code for a row-level security refusal.

### Step 6: The shared quota

Append the third:

<!-- append: internal/api/live_test.go -->
~~~go
	t.Run("shared_quota", func(t *testing.T) {
		redisURL := os.Getenv("TENANT_REDIS_URL")
		limiter := func() quota.Limiter {
			if os.Getenv("TENANT_TEST_PER_REPLICA") == "1" {
				return quota.NewLocal([]string{"acme", "blue"}, 2, time.Minute, time.Now)
			}
			redisClient, err := quota.OpenRedis(redisURL)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { redisClient.Close() })
			return quota.Shared{Client: redisClient, Prefix: "gate:quota:", Burst: 2, Interval: time.Minute}
		}
		endpoints := []string{start(t, limiter()), start(t, limiter())}
		results := make(chan response, 16)
		for n := range 16 {
			go func() { results <- call(client, "GET", endpoints[n%2]+"/jobs/shared", acme, "") }()
		}
		accepted, limited := 0, 0
		for range 16 {
			got := <-results
			switch {
			case got.err == nil && got.status == 200:
				accepted++
			case got.err == nil && got.status == 429:
				delay, err := strconv.Atoi(got.retry)
				if err != nil || delay < 1 {
					t.Fatalf("bad Retry-After: %q", got.retry)
				}
				limited++
			default:
				t.Fatalf("unexpected quota response: %+v", got)
			}
		}
		if accepted != 2 || limited != 14 {
			t.Fatalf("shared quota: accepted=%d, want 2; limited=%d, want 14", accepted, limited)
		}
		if got := call(client, "GET", endpoints[1]+"/jobs/shared", blue, ""); got.err != nil || got.status != 200 {
			t.Fatalf("quiet tenant: %+v", got)
		}
		t.Log("shared quota: two API instances accepted 2 hot-tenant reads total; 14 returned 429 with Retry-After; quiet tenant succeeded")
	})
~~~

- `limiter()` builds a shared Redis limiter, burst 2, one token a **minute** (so nothing refills during the test), with its own Redis client, as each API instance would have. If `TENANT_TEST_PER_REPLICA=1`, it builds a lesson 05 local limiter instead. That switch exists only for the gate's negative control.
- Two API instances, each from its own `limiter()` call.
- 16 goroutines send Acme's reads at the same time, alternating between the instances. Each result goes into a channel; the test's own goroutine collects all 16.
- A `200` is counted as accepted. A `429` must carry a whole-number `Retry-After` of at least 1. Anything else, including a `503`, fails the test.
- Exactly **2 accepted and 14 limited**, and then Blue must still get a `200`.

### Step 7: Redis stops answering

Append the last subtest, which also closes `TestLive`:

<!-- append: internal/api/live_test.go -->
~~~go
	t.Run("quota_unavailable", func(t *testing.T) {
		redisClient, err := quota.OpenRedis(os.Getenv("TENANT_REDIS_URL"))
		if err != nil {
			t.Fatal(err)
		}
		defer redisClient.Close()
		if err := redisClient.Do(ctx, "CLIENT", "PAUSE", 1600, "ALL").Err(); err != nil {
			t.Fatal(err)
		}
		endpoint := start(t, quota.Shared{Client: redisClient, Prefix: "gate:outage:", Burst: 2, Interval: time.Minute})
		at := time.Now()
		got := call(client, "GET", endpoint+"/jobs/shared", blue, "")
		if got.err != nil || got.status != 503 || time.Since(at) >= time.Second {
			t.Fatalf("quota failure: %+v in %s", got, time.Since(at))
		}
		t.Logf("unavailable quota failed closed with 503 in %s", time.Since(at).Round(time.Millisecond))
	})
}
~~~

`CLIENT PAUSE 1600 ALL` freezes Redis for 1.6 seconds. During that, one request must get `503`, and in **under a second**: the 300 ms limiter deadline, not the full pause. A limiter that waited for Redis to come back would fail this.

Without the live services the test skips, and everything else passes:

~~~bash
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: go vet ./... && go test -race -count=1 ./... -->

### Step 8: Run the gate

The gate runs `gofmt`, `go vet` and every test, and with `SWITCHYARD_TENANCY_LIVE=1` it then runs `gate/live.py`, which:

1. Starts **fresh** `postgres:17` and `redis:8` containers on random loopback ports, with random passwords. Your lab containers aren't touched.
2. Creates `tenant_api` with a password, applies **your** `db/schema.sql`, and adds the three fixtures.
3. Builds **your** `cmd/tenant-lab` and runs a smoke test like lesson 07: fetch the key set (and check it has no `d`), get a token, create a job, read it back.
4. Runs `TestLive` with the services' addresses.
5. Runs the `shared_quota` subtest again with `TENANT_TEST_PER_REPLICA=1`, and **requires** it to fail with exactly `accepted=4, want 2; limited=12, want 14`. If that variant passed, the quota check would be proven unable to tell a shared budget from a doubled one.
6. Removes both containers and their data, pass or fail.

~~~bash
SWITCHYARD_TENANCY_LIVE=1 bash "$blueprint/3-tracks/shared-units/tenancy-and-abuse-control/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/shared-units/tenancy-and-abuse-control/gate/run.sh" "$PWD" -->

The unit tests from lessons 03 and 05 print first, as you've seen them. Then the live part:

~~~text
CLI smoke: published public keys, issued a token, and created and read a scoped job
=== RUN   TestLive
=== RUN   TestLive/policy_and_tenant_rows
    live_test.go:118: HTTP policy: authentication and role boundaries held; the job ID resolved inside its tenant
=== RUN   TestLive/database_policy
    live_test.go:160: database policy: reused connection saw one scoped row; missing context exposed zero rows and refused the insert
=== RUN   TestLive/shared_quota
    live_test.go:203: shared quota: two API instances accepted 2 hot-tenant reads total; 14 returned 429 with Retry-After; quiet tenant succeeded
=== RUN   TestLive/quota_unavailable
2026/12/01 07:33:52 WARN quota unavailable error="read tcp 127.0.0.1:42564->127.0.0.1:32927: i/o timeout"
    live_test.go:221: unavailable quota failed closed with 503 in 305ms
--- PASS: TestLive (0.45s)
    --- PASS: TestLive/policy_and_tenant_rows (0.07s)
    --- PASS: TestLive/database_policy (0.02s)
    --- PASS: TestLive/shared_quota (0.04s)
    --- PASS: TestLive/quota_unavailable (0.31s)
PASS
ok  	switchyard/tenantlab/internal/api	1.473s
=== RUN   TestLive
=== RUN   TestLive/shared_quota
    live_test.go:198: shared quota: accepted=4, want 2; limited=12, want 14
--- FAIL: TestLive (0.08s)
    --- FAIL: TestLive/shared_quota (0.07s)
FAIL
FAIL	switchyard/tenantlab/internal/api	0.124s
FAIL
negative control: independent replicas doubled the fixture tenant's allowance
~~~

Every boundary held, with real services: the HTTP policy, the database role and its reused connection, 2 of 16 across two instances, and a `503` in 305 ms. Then the negative control: the identical test, with one bucket per instance, failed by admitting 4. The gate counts that failure as the success it's looking for, and says so on the last line.

### Step 9: Remove the lab containers

The gate made and removed its own. Remove the two you started in lessons 04 and 06:

~~~bash
docker rm -fv tenant-pg tenant-redis
~~~

`-v` removes their data volumes too.

## Break it

Bring back lesson 04's quiet bug, in the real store this time. In `internal/jobs/store.go`, change the `true` in `begin`'s `set_config` to `false`:

~~~go
	if _, err := tx.Exec(ctx, "SELECT set_config('switchyard.tenant', $1, false)", tenant); err != nil {
~~~

and run the live gate again:

~~~text
=== RUN   TestLive
=== RUN   TestLive/policy_and_tenant_rows
    live_test.go:118: HTTP policy: authentication and role boundaries held; the job ID resolved inside its tenant
=== RUN   TestLive/database_policy
    live_test.go:152: tenant "" saw 1 rows, want 0: <nil>
=== RUN   TestLive/shared_quota
    live_test.go:203: shared quota: two API instances accepted 2 hot-tenant reads total; 14 returned 429 with Retry-After; quiet tenant succeeded
=== RUN   TestLive/quota_unavailable
2026/12/01 07:34:22 WARN quota unavailable error="read tcp 127.0.0.1:51830->127.0.0.1:32929: i/o timeout"
    live_test.go:221: unavailable quota failed closed with 503 in 305ms
--- FAIL: TestLive (0.48s)
    --- PASS: TestLive/policy_and_tenant_rows (0.09s)
    --- FAIL: TestLive/database_policy (0.01s)
    --- PASS: TestLive/shared_quota (0.06s)
    --- PASS: TestLive/quota_unavailable (0.31s)
FAIL
FAIL	switchyard/tenantlab/internal/api	0.508s
…
subprocess.CalledProcessError: Command '('go', 'test', '-race', '-count=1', '-v', './internal/api', '-run', '^TestLive$')' returned non-zero exit status 1.
~~~

Look at which check caught it. The HTTP policy subtest **passed**: every request it made set its own tenant first, so a leftover tenant never mattered. Only `database_policy` failed, at line 152: a transaction with no tenant, on the reused connection, saw one row, left there by the last HTTP request's tenant. Without that one subtest and its one-connection pool, this bug would ship. Then the gate stopped: the reference run failed, so it never reached the negative control.

Put `true` back and run the gate once more; it must pass before you move on.

## Check it

1. Why does the live test's pool have exactly one connection?
2. The catalog query in `database_policy` checks the role before any rows. What mistake is it there for?
3. Why does the gate run a variant it *expects* to fail, and why must it fail with an exact message, not just fail?
4. In the Break it run, why did `policy_and_tenant_rows` pass?
5. Why must `quota_unavailable` answer in under a second, when Redis is paused for 1.6?
6. `call` returns errors instead of calling `t.Fatal`. Why?

<details>
<summary>Answers</summary>

1. So every transaction reuses the same connection, in order. That's what makes "a tenant left behind on a pooled connection" observable every time, instead of only when the pool happens to hand back the same connection.
2. Running the test, or the service, as `postgres` or another role that bypasses row-level security. Every row check would then pass for the wrong reason, because the expected rows are visible along with all the others.
3. To prove the quota check can fail at all: a check that passes for both a shared and a doubled budget is worthless. Requiring the exact message makes sure it failed for the *right* reason, counting 4 admissions, and not because of something unrelated, like a container that didn't start.
4. Every request it made set its own tenant at the start of its transaction, overriding whatever the connection carried. The leak only shows in a transaction that sets no tenant at all.
5. To prove the limiter gives up after its own deadline (300 ms) rather than waiting for Redis. A request that hung until Redis returned would mean every client waits as long as the outage lasts.
6. `t.Fatal` may only be called from the goroutine running the test. In `shared_quota`, `call` runs in 16 other goroutines, so it hands back the result and the test goroutine decides.

</details>

This proves the unit's claims, repeatably, against real services: token and rotation boundaries (lesson 03), the role and tenant policy over HTTP, the database confining a restricted role across connection reuse, one budget shared across instances, and a bounded failure when Redis stops. And it proves the quota check can tell a shared budget from a doubled one. What it doesn't prove: anything about TLS (Core 08), keys that survive restarts, or a JWKS fetched across a network. Those are where a production system would go next.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `database role is not covered by forced RLS` | Schema without `FORCE`, or the test connected as an owner or superuser | Apply the whole `db/schema.sql`; check `TENANT_DB_URL` names `tenant_api` |
| `tenant "" saw 1 rows, want 0` | A tenant outlived its transaction: `set_config(…, false)` somewhere | `true` in `store.go`'s `begin` |
| `shared quota: accepted=4, want 2` in the main run | The instances don't share a bucket: different prefixes, or local buckets | Both instances must use `quota.Shared` with the same prefix |
| `quota negative control did not report the expected doubled budget` | The `TENANT_TEST_PER_REPLICA` switch in `limiter()` is missing or changed | Keep the switch exactly as written |
| `quota failure: … in 1.6s` | The Redis client retries or has no deadline | `MaxRetries = -1` and the 300 ms timeouts in `OpenRedis` |
| `service did not become ready` | Docker isn't running, or an image is missing | `docker version`; `docker pull postgres:17 && docker pull redis:8` |
| A long Python traceback at the end | Normal when a live check fails: the gate stops there | Read the Go test output above it; the traceback only says which step failed |

Read more: PostgreSQL documentation, [`CREATE POLICY`](https://www.postgresql.org/docs/17/sql-createpolicy.html), especially the table of which commands each policy clause applies to.
