# Tenancy and abuse control · Exercises

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to the jobs API you typed in lessons 01–08, without step-by-step help.
- **Two new exercises:** a reservation API for a different product, and a rotation drill with verifiers that cache their keys.

Both parts are optional practice. The unit is done when [the gate](gate/README.md) passes. Do the extensions on a branch (`git switch -c extend/tenancy`), so your lesson code stays as the gate expects it.

## Extend what you built

**Time:** about 3 hours for each extension.

Each extension says what the finished program must do, not how to write it. Everything it needs was taught in lessons 01–08. The hints are folded away: open one only when you're stuck. There's no checker script for this unit: you prove it works with your own tests and a captured session. The gate must still pass on your branch.

For the sample sessions, start the lab containers and the server as in lesson 07 (steps 6–9), with `token` and `say` defined. The database holds the lesson 04 fixtures and lesson 07's `demo` job.

### Extension 1: list your tenant's jobs

1. **What you're adding:** a dashboard wants to show all of a tenant's jobs, not fetch them one ID at a time. This is the query most likely to leak in a real system: it has no ID to scope it, only the tenant. You'll add it, then prove that the **database** keeps it inside the tenant even if the application's filter is missing.
2. **The finished result:**
   - `GET /jobs` returns `{"jobs":[…]}`: the caller's tenant's jobs, sorted by ID, each as `{"id":…,"name":…}`.
   - At most 50 jobs. `?limit=N` asks for fewer; `N` must be a whole number from 1 to 50, otherwise `400 limit must be 1 to 50`.
   - A tenant with no jobs gets `{"jobs":[]}`, an empty list, not `null`.
   - It's a **read**: readers and writers may list, it spends the read budget, and no token gets `401`.
   - `GET /jobs/{id}` and `POST /jobs` behave exactly as before.
3. **A sample session:**

   ~~~text
   $ say -H "Authorization: Bearer $acme_view" http://127.0.0.1:8080/jobs
   {"jobs":[{"id":"demo","name":"Demo job"},{"id":"shared","name":"Acme fixture"}]}
   → 200
   $ say -H "Authorization: Bearer $blue_view" http://127.0.0.1:8080/jobs
   {"jobs":[{"id":"blue-only","name":"Blue private fixture"},{"id":"shared","name":"Blue fixture"}]}
   → 200
   $ say -H "Authorization: Bearer $blue_view" "http://127.0.0.1:8080/jobs?limit=1"
   {"jobs":[{"id":"blue-only","name":"Blue private fixture"}]}
   → 200
   $ say -H "Authorization: Bearer $blue_view" "http://127.0.0.1:8080/jobs?limit=0"
   limit must be 1 to 50
   → 400
   $ say -H "Authorization: Bearer $blue_view" "http://127.0.0.1:8080/jobs?limit=lots"
   limit must be 1 to 50
   → 400
   $ say http://127.0.0.1:8080/jobs
   authentication required
   → 401
   ~~~

4. **Tests you write:**
   - A unit test with an in-memory store (lesson 05's probe had one): sorting, the 50 cap, `limit` values `0`, `51`, `lots` and empty (`?limit=`) refused with `400`, and an empty list encoded as `[]`.
   - A live test, skipped without `TENANT_TEST_LIVE=1` like `TestLive`: inside a transaction scoped to each tenant, run your list query **with `WHERE tenant = $1` removed**, and show it still returns only that tenant's IDs (`blue-only shared` for Blue).
   - Run it against the lab database by exporting `TENANT_TEST_LIVE=1` and lesson 07's `TENANT_DB_URL`. The gate runs only `TestLive`, so it won't run this one for you.
5. **Done when:** both tests pass with `go test -race`, your session shows each row of the result above, and the `SWITCHYARD_TENANCY_LIVE=1` gate passes on your branch.
6. **Stretch goal:** add `?after=ID`, returning jobs whose ID sorts after the given one, so a client can page through more than 50. Why is this better than `?offset=N` when jobs are created while someone is paging?

<details>
<summary>Hint 1: where to look</summary>

Lesson 04's `Get` is the shape of the store method: `begin` with the tenant, query, commit. Lesson 05's `Routes` is where a new route gets its operation, and `get` is the shape of the handler. Lesson 05's `JobStore` interface lists what the API may ask of the store, so it grows a method, and so does any fake store you test with.

</details>

<details>
<summary>Hint 2: the ideas</summary>

A query returning many rows gives back `pgx.Rows`; pgx has helpers that collect rows into a slice of structs, such as `pgx.CollectRows` with `pgx.RowToStructByPos`. `LIMIT` takes a parameter like any other value. `r.URL.Query()` reads the query string, and it can tell "absent" from "present but empty" (`Has`). Go's JSON encoder writes a nil slice as `null` and an empty, non-nil slice as `[]`.

</details>

### Extension 2: separate read and write budgets

1. **What you're adding:** reading a job is cheap; creating one starts real work downstream. One budget for both means a tenant polling its jobs can use up the allowance it needs to create them, and a tenant creating in a loop gets as many creates as reads. This extension gives each tenant **two** buckets.
2. **The finished result:**
   - Reads (`GET /jobs/{id}`, and `GET /jobs` if you did extension 1): burst 5, one more each second, as now.
   - Creates (`POST /jobs`): burst 2, one more every **10 seconds**. A refused create gets `429` with `Retry-After` up to `10`.
   - Spending one budget never touches the other, and neither touches another tenant's.
   - Both modes: in `redis` mode the keys are `switchyard:tenant-quota:v1:read:TENANT` and `switchyard:tenant-quota:v1:write:TENANT`. An unknown `TENANT_QUOTA_MODE` still refuses to start.
   - The gate's `TestLive` builds `Server` with only `Quota` set. It must still compile and pass, with `Quota` used for everything when no create budget is given.
3. **A sample session:** six reads, three creates, then Blue, all within a second or two:

   ~~~text
   $ for n in $(seq 6); do curl -s -o /dev/null -w "read  %{http_code} %header{retry-after}\n" -H "Authorization: Bearer $acme_write" http://127.0.0.1:8080/jobs; done
   read  200
   read  200
   read  200
   read  200
   read  200
   read  429 1
   $ for n in 1 2 3; do curl -s -o /dev/null -w "write %{http_code} %header{retry-after}\n" -H "Authorization: Bearer $acme_write" -d "{\"id\":\"w$n\",\"name\":\"Write $n\"}" http://127.0.0.1:8080/jobs; done
   write 201
   write 201
   write 429 10
   $ curl -s -o /dev/null -w "blue read %{http_code}\n" -H "Authorization: Bearer $blue_view" http://127.0.0.1:8080/jobs
   blue read 200
   ~~~

   And in `redis` mode, after one read and one create:

   ~~~text
   $ curl -s -o /dev/null -w "read  %{http_code}\n" -H "Authorization: Bearer $acme_write" http://127.0.0.1:8080/jobs; curl -s -o /dev/null -w "write %{http_code}\n" -H "Authorization: Bearer $acme_write" -d "{\"id\":\"r1\",\"name\":\"Redis write\"}" http://127.0.0.1:8080/jobs
   read  200
   write 201
   $ docker exec tenant-redis redis-cli --scan --pattern 'switchyard:*' | sort
   switchyard:tenant-quota:v1:read:acme
   switchyard:tenant-quota:v1:write:acme
   ~~~

4. **Tests you write:** a unit test with controlled clocks and an in-memory store: spend all 5 reads, then 2 creates must still succeed; the third create gets `429` with `Retry-After: 10`; Blue can still read. Then capture a session like the one above.
5. **Done when:** the test passes with `go test -race`, your session shows each row of the result, and the gate passes on your branch. Write one sentence on this: a create with an invalid body (`400`) still spends a create token, because the budget is taken before the body is read. Would you change that, and what would it cost?
6. **Stretch goal:** with burst 2 and one per 10 seconds, what's the most creates a tenant can make in one minute? Prove it with a test that moves the clock.

<details>
<summary>Hint 1: where to look</summary>

Lesson 05's `protect` is the one place a budget is spent, and it knows the route's operation. Lesson 07's step 4 is where limiters are built for each mode. Lesson 06's `Shared` already takes its key prefix as a field.

</details>

<details>
<summary>Hint 2: the ideas</summary>

An optional field in a struct is `nil` when nobody sets it, and code can fall back to another field when it's `nil`; that's how an existing caller keeps working unchanged. Two `Shared` limiters can share one Redis client and differ only in prefix, burst and interval.

</details>

## Exercise 1: a workspace reservation API (about 10 hours)

1. **What you're building:** a service that lets companies reserve meeting rooms, in a new module, with this unit's patterns. Companies are tenants. Two companies can both have a room called `atlas` and a reservation called `r-1`.
2. **The finished result:**
   - An issuer with provisioned clients, short-lived access tokens and a published JWKS; a verifier with the checks from lesson 02.
   - Two roles: `viewer` (list and read reservations) and `scheduler` (also create them).
   - `GET /reservations/{id}`, `GET /reservations?room=NAME` and `POST /reservations` (room, start, end). Two reservations for the same room may not overlap.
   - PostgreSQL with a composite key, row-level security through a dedicated runtime role, and the tenant set per transaction.
   - Per-tenant budgets in Redis, shared by two instances.
3. **What your tests must show:**

   | Case | Expected |
   |---|---|
   | No token; a viewer creating | `401`; `403` |
   | Two companies create `r-1` in rooms both called `atlas` | Both succeed, as different rows |
   | A reservation in another company, and one that doesn't exist | The same `404` |
   | An overlapping reservation in the same room and company | `409` |
   | The same times in another company's room of the same name | `201` |
   | One-connection pool: a scoped transaction, then an unscoped one | The unscoped one sees zero reservations and can't insert |
   | Rotation: stage, refresh, activate, wait one lifetime, retire | No valid token refused at any point; the old key's tokens refused after retirement |
   | Two instances, one company's burst of 16 | Exactly the burst admitted; another company still served |
   | The same burst with one local bucket per instance | Your negative control: twice the burst |
   | Redis paused | Your chosen status, within your chosen deadline |

4. **Done when:** every row has a test or a captured run, and you've written down, in a few sentences, what your service does when Redis is unavailable and why that's the right trade for a booking system.
5. **Stretch goal:** let a scheduler cancel a reservation. Which grant does the runtime role need now, and which RLS clause decides which rows it may cancel?
6. **Hints:** lessons 01–03 are the identity half, unchanged apart from the role names. Two schedulers booking the same slot at the same moment is a race: check for an overlap and insert in **one** transaction, with the room's existing reservations locked (`SELECT … FOR UPDATE`, from [Core 03 lesson 05](../../../2-core/03-docker-and-postgres/lessons/05-complete-a-job-in-one-transaction.md)). If you want to read ahead, PostgreSQL's exclusion constraints do the same job in the schema. Lesson 08's `TestLive` is the shape of your live test.

## Exercise 2: rotation with cached key sets (about 3 hours)

1. **What you're doing:** proving lesson 03's claim that verifiers which refresh on a timer stretch the rotation. In a new module, copy lesson 01–02's `identity` package, and add a **refreshing verifier** that fetches the issuer's JWKS from a URL at start and then every `R` minutes, measured on a clock your tests control.
2. **The finished result:** a test that runs two rotations with tokens issued throughout, and counts refused valid tokens:
   - **Too fast:** stage, activate at once, retire one token lifetime later.
   - **Safe:** stage, wait `R`, activate, wait one token lifetime, retire.
3. **Expected:** with `R` = 10 minutes and 5-minute tokens, the fast rotation refuses valid tokens, for up to 10 minutes after activation; the safe one refuses none and takes at least 15 minutes from staging to retiring.
4. **Done when:** the test passes, prints both refusal counts, and you've written two or three sentences on what an unknown-`kid` refresh (lesson 03, "What a real issuer adds") would change, and why it needs its own rate limit.
5. **Hints:** serve the JWKS with `httptest.NewServer` and the issuer's routes. Advance a `time.Time` variable instead of sleeping. Keep the refresh decision separate from the HTTP fetch, so "is a refresh due?" can be tested on its own.

## Additional practice

[flagpole, multi-tenant feature flags](exercise-flagpole.md), a larger project that uses every idea in this unit and adds webhooks, mutual TLS, secrets management and audit logs.
