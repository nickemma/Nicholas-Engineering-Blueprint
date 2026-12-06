# Exercises: Go runtime and reliable services

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to Switchyard, the service you built in lessons 03–16, without step-by-step help.
- **Two new projects,** `tempconv` and `shortlinks`, which use this module's ideas on problems the lessons never showed you. Each describes exactly what the finished project does, so you always know what you're aiming at.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes. Lessons 13–16 have no project of their own; the gate and the second extension are their test.

## Extend what you built

**Time:** about 4 hours for each extension. Both build on the finished module, so start them after lesson 16.

Each extension says what the finished service must do, not how to write it. Everything it needs was taught in this module. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea.

Work on a branch, so the code the next module builds on stays as the lessons left it:

~~~bash
cd ~/blueprint/switchyard
git switch -c extend/core-01
~~~

When you're done, commit there and `git switch main` before you start Core 02.

When you think you're done, run the checker. It builds *your* control plane and worker with the race detector, runs them, and checks each feature with real requests, killing workers where the extension needs it. It contains no solution. At the end it runs the module's gate, because an extension must not break what you already built. It takes about a minute.

~~~bash
bash gate/extend.sh ~/blueprint/switchyard            # both
bash gate/extend.sh ~/blueprint/switchyard list       # Extension 1 only
bash gate/extend.sh ~/blueprint/switchyard attempts   # Extension 2 only
~~~

### Extension 1: list and page through jobs (after lesson 16)

1. **What you're adding:** a client can fetch one job if it knows the ID, but nobody can ask "what's queued right now?" or "which jobs failed?". You'll add a list, filtered by state, returned one page at a time, so a list of a million jobs never has to fit in one response.
2. **The finished result:**
   - `GET /jobs` returns `{"jobs":[...],"next":N}`. Each element of `jobs` is exactly what `GET /jobs/{id}` returns for that job, and the jobs are in ID order, lowest first.
   - `?state=S` keeps only jobs in state S: `queued`, `running`, `completed`, `failed` or `cancelled`.
   - `?limit=N` sets the page size, from 1 to 100. Without it, a page holds 20.
   - `next` is what to pass as `?after=` to get the following page: the ID of the last job on this page. On the last page it's `null`. `?after=ID` starts after that ID; `0` (or leaving it out) starts at the beginning.
   - A page with nothing on it is `{"jobs":[],"next":null}`: an empty list, never `null`.
   - **Bad input** gets `400` and `{"error":"..."}` saying what's wrong: a state that isn't one of the five (they're case-sensitive), a limit that isn't a whole number from 1 to 100, or an `after` that isn't a whole number of 0 or more.
   - The filtering and the paging are done by the repository and the service. The handler only reads the query, calls the service and writes JSON, as lesson 08's handlers do.
3. **A sample session,** with the control plane running and no workers, so new jobs stay queued:

   ~~~text
   (no workers running, so new jobs stay queued)
   $ for i in 1 2 3 4 5; do curl -s -o /dev/null http://127.0.0.1:8080/jobs -H 'Content-Type: application/json' -d '{"description":"resize","duration_ms":0}'; done
   $ curl -s -X POST http://127.0.0.1:8080/jobs/2/cancel -o /dev/null; curl -s -X POST http://127.0.0.1:8080/jobs/4/cancel -o /dev/null
   $ curl -s 'http://127.0.0.1:8080/jobs?state=queued&limit=2'
   {"jobs":[{"id":1,"state":"queued","description":"resize","duration_ms":0,"created_at":"2026-12-06T18:41:47.689787064Z","updated_at":"2026-12-06T18:41:47.689787064Z"},{"id":3,"state":"queued","description":"resize","duration_ms":0,"created_at":"2026-12-06T18:41:47.711547719Z","updated_at":"2026-12-06T18:41:47.711547719Z"}],"next":3}

   $ curl -s 'http://127.0.0.1:8080/jobs?state=queued&limit=2&after=3'
   {"jobs":[{"id":5,"state":"queued","description":"resize","duration_ms":0,"created_at":"2026-12-06T18:41:47.732399001Z","updated_at":"2026-12-06T18:41:47.732399001Z"}],"next":null}

   $ curl -s 'http://127.0.0.1:8080/jobs?state=failed'
   {"jobs":[],"next":null}

   $ curl -s -i 'http://127.0.0.1:8080/jobs?limit=500' | sed -n '1p;$p'
   HTTP/1.1 400 Bad Request
   {"error":"limit must be a whole number from 1 to 100"}

   $ curl -s 'http://127.0.0.1:8080/jobs?state=finished'
   {"error":"state must be one of queued, running, completed, failed, cancelled"}
   ~~~
4. **Tests you write:** a store test for the new repository method (ID order, the state filter, `after`, and the limit); a service test for the page size and `next`, including a list that ends exactly at a page boundary; and a handler test that walks two pages of queued jobs, checks an empty result is `[]`, and checks each bad query gets `400`. Lessons 05–08's tests keep passing.
5. **Done when:** `bash gate/extend.sh ~/blueprint/switchyard list` passes, and `gofmt -l`, `go vet` and `go test -race ./...` are clean.
6. **Stretch goals:**
   - `?state=` with several states, comma-separated: `?state=failed,cancelled`.
   - A `next` that's an opaque token instead of an ID, so you could change how paging works later without breaking clients. What would you put in it, and how do you stop a client from editing it?

<details>
<summary>Hint 1: where to look</summary>

Lesson 06 defines the `Repository` port and the in-memory store behind it. Lesson 05 lists the states, and lesson 16 adds the fifth, `cancelled`. Lesson 08's `getJob`, `parseID` and `writeError` show how a handler reads input, refuses bad input and writes JSON. `r.URL.Query().Get` reads a query parameter.

</details>

<details>
<summary>Hint 2: the ideas</summary>

A map has no order, so collect the matching IDs, sort them (`slices.Sort`), and take the first `limit`. To know whether there's a next page without counting everything, ask the store for one job more than the page holds: if it comes back, there's another page, and the last job you *keep* gives `next`. `encoding/json` writes a nil slice as `null` and an empty one as `[]`, and a pointer field can be `null` too.

</details>

### Extension 2: give up on a job that keeps losing its worker (after lesson 16)

1. **What you're adding:** lesson 16's reconcile loop hands a job back to the queue whenever its worker's lease expires. That's right for a worker that crashed for its own reasons. But if the *job* is what kills its workers (a payload that crashes the code, a task that always runs out of memory), handing it back forever kills one worker after another. That's a **poison job**. You'll count each job's attempts, and fail it once it has had enough.
2. **The finished result:**
   - Every job reports `"attempts"` in its JSON: how many times a worker has started it. A new job has `"attempts":0`.
   - A new setting, `MAX_ATTEMPTS` (default 3). When a job's lease expires and the job has already been started `MAX_ATTEMPTS` times, the reconcile loop fails it, with `failure_reason` `gave up after N attempts`, instead of handing it back. A job with attempts left is handed back as before.
   - A failed job is final: it's never handed to a worker again, and it has no effect.
   - `MAX_ATTEMPTS` that isn't a whole number from 1 to 100 stops the control plane at start-up, with a message naming the setting, like lesson 09's other settings.
   - The control plane logs a warning when it gives up on a job, with the job's ID and its attempts.
   - The gate still passes. It kills workers on purpose, and a job that runs out of attempts there is fine: `failed` is a final state.
3. **A sample session,** with a 5-second job and a worker killed after a second, twice:

   ~~~text
   $ LEASE_TTL=1s MAX_ATTEMPTS=2 ./switchyard > control-plane.log &
   $ curl -s http://127.0.0.1:8080/jobs -H 'Content-Type: application/json' -d '{"description":"resize","duration_ms":5000}'
   {"id":1,"state":"queued","description":"resize","duration_ms":5000,"attempts":0,"created_at":"2026-12-06T18:42:10.958460405Z","updated_at":"2026-12-06T18:42:10.958460405Z"}

   $ ./worker > worker-1.log & sleep 1; kill -9 $!
   $ curl -s http://127.0.0.1:8080/jobs/1
   {"id":1,"state":"queued","description":"resize","duration_ms":5000,"attempts":1,"created_at":"2026-12-06T18:42:10.958460405Z","updated_at":"2026-12-06T18:42:12.656948439Z"}

   $ ./worker > worker-2.log & sleep 1; kill -9 $!
   $ curl -s http://127.0.0.1:8080/jobs/1
   {"id":1,"state":"failed","description":"resize","duration_ms":5000,"failure_reason":"gave up after 2 attempts","attempts":2,"created_at":"2026-12-06T18:42:10.958460405Z","updated_at":"2026-12-06T18:42:15.823762381Z"}

   $ grep "lease expired" control-plane.log
   {"time":"2026-12-06T18:42:12.656959871Z","level":"WARN","msg":"lease expired; job handed back","job_id":1,"worker":"worker-1"}
   {"time":"2026-12-06T18:42:15.823784764Z","level":"WARN","msg":"lease expired; out of attempts, job failed","job_id":1,"attempts":2}
   $ MAX_ATTEMPTS=0 ./switchyard; echo "exit status: $?"
   MAX_ATTEMPTS must be a positive whole number, got "0"
   exit status: 1
   ~~~
4. **Tests you write:** a domain test that starting a job counts an attempt and nothing else does; a service test with a limit of 2 that hands a job back once and fails it the second time, with the right reason; a coordinator test, with lesson 16's fake clock, that an expired lease on a job out of attempts fails it and the job is never leased again; and a config test for `MAX_ATTEMPTS`, including 0, 101 and a value that isn't a number.
5. **Done when:** `bash gate/extend.sh ~/blueprint/switchyard attempts` passes, and `gofmt -l`, `go vet` and `go test -race ./...` are clean.
6. **Stretch goals:**
   - Export a counter, `jobs_given_up_total`, next to lesson 16's `jobs_handed_back_total`, and watch it during a gate run.
   - Hand a job back with a delay that grows with its attempts, so a poison job doesn't take down a fresh worker straight away. Lesson 14's backoff is a starting point.

<details>
<summary>Hint 1: where to look</summary>

Lesson 05's `Job` and its `Start` method are where a job begins running. Lesson 16's `Reconcile` calls the service's `Requeue` when a lease expires; that call is where the decision belongs. Lesson 09's `loadConfig`, with lesson 13's `positiveIntFromEnv`, reads a setting and refuses a bad one, and lesson 08's `toResponse` decides what a job looks like in JSON.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Count attempts where a job *starts*, not where it's handed back, so the count is right however the attempt ends. Keep the rule ("this many attempts, then fail") in the service, next to the other state changes, and give it the limit through an option, as `WithDispatcher` gets its queue: the domain stays free of configuration. The coordinator only needs to notice that the job it tried to hand back came back failed, and not put it on the hand-back list.

</details>


## Exercise 1: `tempconv`, a temperature-conversion service (after lesson 04)

1. **What you're building:** a small web service, in a new repository, that converts temperatures between Celsius (`C`), Fahrenheit (`F`) and Kelvin (`K`). A caller sends a value and two units, and gets the converted value back as JSON. It rejects anything it can't convert, with a clear reason. It uses lessons 03 and 04 (routing, method checks, JSON, input validation, three levels of tests, CI) on a problem they never showed you.
2. **The finished result:**

   | Request | Response |
   |---|---|
   | `GET /health` | `200`, `Content-Type: application/json`, body `{"status":"ok"}` |
   | `GET /convert?value=V&from=U1&to=U2` | `200`, `Content-Type: application/json`, body `{"value":V,"from":"U1","to":"U2","result":R}` |
   | `/convert` with `value` missing or not a number | `400`, body `value must be a number` |
   | `/convert` with `from` or `to` missing, or not one of `C`, `F`, `K` | `400`, body `unit must be one of C, F, K` |
   | `/convert` where the input is below absolute zero (below 0 K) | `400`, body `temperature is below absolute zero` |
   | Any method other than GET or HEAD on `/health` or `/convert` | `405`, with header `Allow: GET, HEAD` (what lesson 03's method-aware routes give you) |
   | Any other path, including `/` | `404` |

   - Conversions use the standard formulas: F = C × 9/5 + 32, and K = C + 273.15.
   - `result` is **rounded to 2 decimal places**. Floating-point arithmetic isn't exact: 98.6 °F converts to 36.99999999999999 °C before rounding, and must be reported as `37`.
   - Converting a unit to itself is allowed and returns the same value.
   - Units are case-sensitive: `c` is rejected.
   - The service listens on `127.0.0.1:8080` and uses its own `ServeMux`, built by a function your tests can call.

   Files:

   - `main.go`, with one handler per route, a `newMux()` function, and conversion logic in plain functions that know nothing about HTTP (for example, `toCelsius(value, unit)` and `fromCelsius(value, unit)`).
   - `main_test.go`, with tests at all three levels: the conversion functions, the router (a table test), and one real connection (`httptest.NewServer`).
   - `.github/workflows/test.yml`, running `gofmt`, `go vet` and `go test -race` on every push.
3. **A sample session,** with the finished service running:

   ~~~text
   $ curl -i 'http://127.0.0.1:8080/convert?value=100&from=C&to=F'
   HTTP/1.1 200 OK
   Content-Type: application/json

   {"value":100,"from":"C","to":"F","result":212}

   $ curl -s 'http://127.0.0.1:8080/convert?value=98.6&from=F&to=C'
   {"value":98.6,"from":"F","to":"C","result":37}

   $ curl -s 'http://127.0.0.1:8080/convert?value=0&from=K&to=C'
   {"value":0,"from":"K","to":"C","result":-273.15}

   $ curl -s 'http://127.0.0.1:8080/convert?value=300&from=K&to=F'
   {"value":300,"from":"K","to":"F","result":80.33}

   $ curl -i 'http://127.0.0.1:8080/convert?value=-300&from=C&to=K'
   HTTP/1.1 400 Bad Request

   temperature is below absolute zero

   $ curl -i 'http://127.0.0.1:8080/convert?value=hot&from=C&to=F'
   HTTP/1.1 400 Bad Request

   value must be a number

   $ curl -i 'http://127.0.0.1:8080/convert?value=10&from=C&to=X'
   HTTP/1.1 400 Bad Request

   unit must be one of C, F, K

   $ curl -i -X POST 'http://127.0.0.1:8080/convert?value=10&from=C&to=F'
   HTTP/1.1 405 Method Not Allowed
   Allow: GET, HEAD

   Method Not Allowed

   $ curl -i http://127.0.0.1:8080/
   HTTP/1.1 404 Not Found

   404 page not found
   ~~~

   Other headers, such as `Date` and `Content-Length`, are left out above; yours will have them.
4. **Done when:**

   1. Every row of the contract table has at least one test.
   2. The conversion functions have table tests covering all six unit pairs, plus same-unit conversions.
   3. The router test includes the boundaries: exactly 0 K is accepted, and anything below it is rejected.
   4. The rounding case `98.6 F → C = 37` has a test.
   5. One test starts a real server with `httptest.NewServer` and calls `/convert` over a real connection.
   6. Every command in the sample session produces the output shown.
   7. `gofmt -l .` prints nothing, and `go vet ./...` and `go test -race ./...` pass.
   8. Your repository's CI run is green, and its history shows one red run that you fixed.
5. **Stretch goals:**

   - Accept lowercase units too (`c`, `f`, `k`), and decide whether the response echoes the input or the canonical uppercase form. Write the rule down, then test it.
   - Add `GET /units`, returning `[{"symbol":"C","name":"Celsius"}, ...]`.
   - Convert many values in one request: `POST /convert` with `{"to":"K","values":[{"value":100,"from":"C"},{"value":32,"from":"F"}]}` returns `{"results":[...]}`, one result per value in the same order, each shaped like a `GET /convert` response. Decide what happens when one value in the batch is invalid: refuse the whole batch with `400` naming its position, or return an error in that position and convert the rest. Write the rule down, then test it. Cap the batch (say, 100 values) and the body size, and test both limits. `POST` must then leave the `405` row of the table for `/convert`; update the table and its test.
   - Return errors as JSON (`{"error":"..."}`) with `Content-Type: application/json`, and make every error test check the content type.
6. **Hints:** reading the query, validating and returning early is lesson 03's `greet`; the `Allow` header and `405` come from the router (lesson 03); `strconv.ParseFloat` turns text into a number and returns an error if it can't; for rounding, look up `math.Round` and think about how to round to 2 places, not 0. Lesson 04 has the three test levels and the CI workflow.

## Exercise 2: `shortlinks`, a URL shortener (after lesson 12)

1. **What you're building:** a service that turns long URLs into short aliases. `POST /links` stores a URL under an alias, either one you choose or a generated one. Visiting `/r/{alias}` redirects to the URL and counts the visit. Many users create links and follow them at once, and the service must stay exact: an alias is never given out twice, and no visit is lost. It uses lessons 05–12: layers and ports, a domain with rules, a race a mutex can't fix, strict JSON, deadlines, logs and metrics, graceful shutdown.
2. **The finished result:**

   | Request | Success | Errors |
   |---|---|---|
   | `GET /health` | `200` `{"status":"ok"}` | — |
   | `POST /links` with `{"url": "...", "alias": "..."}` (alias optional) | `201`, the link as JSON, and `Location: /links/{alias}` | `400` invalid URL or alias; `409` alias already taken; `413` body over 4 KiB; `415` not `application/json` |
   | `GET /links/{alias}` | `200`, the link as JSON | `404` no such alias |
   | `GET /r/{alias}` | `302 Found`, `Location: <the url>`, and the link's `visits` goes up by exactly 1 | `404` no such alias |
   | `DELETE /links/{alias}` | `204 No Content` | `404` no such alias |
   | Wrong method on a known path | — | `405` with `Allow` |

   All error bodies are JSON: `{"error":"..."}`.

   The link's JSON shape:

   ~~~json
   {"alias":"go-docs","url":"https://go.dev/doc/","visits":0,"created_at":"2026-10-04T12:00:00Z"}
   ~~~

   - `url` must be an absolute `http` or `https` URL with a host, at most 2,048 characters. Anything else is a 400 with `{"error":"url must be an absolute http or https URL"}`.
   - `alias`, if given, must be 3–32 characters from `a-z`, `0-9` and `-`. Anything else is a 400 with `{"error":"alias must be 3-32 characters of a-z, 0-9 and -"}`.
   - A generated alias is 7 random characters from `a-z` and `0-9`. If it collides with an existing one, try again; it must never overwrite.
   - **An alias is claimed exactly once.** If 100 requests try to create the same alias at the same moment, exactly one gets `201` and the other 99 get `409`.
   - **No visit is lost.** After 1,000 concurrent requests to `/r/{alias}`, `visits` is exactly 1,000.
   - Every request has a deadline (`REQUEST_TIMEOUT`, default `2s`). The server has read-header, read, write and idle timeouts.
   - The service logs one JSON line per request (method, route pattern, status, duration), and **never logs URLs**: they can contain private tokens.
   - `/metrics` exposes `http_requests_total{route,method,code}`, `http_request_duration_seconds`, and `links_created_total`.
   - SIGTERM and SIGINT trigger a graceful shutdown, bounded by `SHUTDOWN_GRACE` (default `10s`).
   - Configuration comes from the environment: `LISTEN_ADDR` (default `127.0.0.1:8080`), `REQUEST_TIMEOUT` and `SHUTDOWN_GRACE`. Bad values stop the service at startup with a clear message.

   Structure:

   ~~~text
   cmd/shortlinks/main.go          composition root: config, wiring, server, graceful shutdown
   internal/links/link.go          domain: Link, Alias and URL value objects, validation
   internal/links/repository.go    the Repository port the domain needs
   internal/links/service.go       use cases: Create, Get, Visit, Delete
   internal/memstore/store.go      an in-memory adapter: map plus mutex
   internal/httpapi/               handlers, strict JSON, middleware, metrics
   ~~~

   The domain imports nothing from `httpapi` or `memstore`. The service receives its repository, clock and alias generator through its constructor, so tests can inject fixed ones.
3. **A sample session:**

   ~~~text
   $ curl -i -X POST http://127.0.0.1:8080/links -H 'Content-Type: application/json' \
       -d '{"url":"https://go.dev/doc/","alias":"go-docs"}'
   HTTP/1.1 201 Created
   Content-Type: application/json
   Location: /links/go-docs

   {"alias":"go-docs","url":"https://go.dev/doc/","visits":0,"created_at":"2026-10-04T12:00:00Z"}

   $ curl -i -X POST http://127.0.0.1:8080/links -H 'Content-Type: application/json' \
       -d '{"url":"https://example.com/","alias":"go-docs"}'
   HTTP/1.1 409 Conflict

   {"error":"alias already taken"}

   $ curl -s -X POST http://127.0.0.1:8080/links -H 'Content-Type: application/json' -d '{"url":"https://example.com/"}'
   {"alias":"k3x9q2a","url":"https://example.com/","visits":0,"created_at":"2026-10-04T12:00:01Z"}

   $ curl -i http://127.0.0.1:8080/r/go-docs
   HTTP/1.1 302 Found
   Location: https://go.dev/doc/

   $ curl -s http://127.0.0.1:8080/links/go-docs
   {"alias":"go-docs","url":"https://go.dev/doc/","visits":1,"created_at":"2026-10-04T12:00:00Z"}

   $ curl -i -X POST http://127.0.0.1:8080/links -H 'Content-Type: application/json' -d '{"url":"ftp://x"}'
   HTTP/1.1 400 Bad Request

   {"error":"url must be an absolute http or https URL"}

   $ curl -i -X POST http://127.0.0.1:8080/links -H 'Content-Type: application/json' -d '{"url":"https://x.org","alias":"No Spaces!"}'
   HTTP/1.1 400 Bad Request

   {"error":"alias must be 3-32 characters of a-z, 0-9 and -"}

   $ curl -i -X DELETE http://127.0.0.1:8080/links/go-docs
   HTTP/1.1 204 No Content

   $ curl -i http://127.0.0.1:8080/r/go-docs
   HTTP/1.1 404 Not Found

   {"error":"link not found"}
   ~~~

   The generated alias (`k3x9q2a`) and the timestamps will differ. Every other part of each response must match.
4. **Done when:**

   1. Every row of the contract table has a test.
   2. The domain has table tests for URL and alias validation, including both sides of every length limit.
   3. **Alias race:** a test runs 100 goroutines that create the same alias, and asserts exactly one 201 and 99 409s. It fails if you remove your concurrency protection, even when run without `-race`. (Hint: you may need to widen the race window the way `slowGetRepository` did.)
   4. **Visit counter:** a test makes 1,000 concurrent visits, then asserts `visits == 1000`, under `go test -race`.
   5. A deadline test: with a repository that stalls longer than `REQUEST_TIMEOUT`, the request returns promptly with an error status, not after the stall.
   6. A log test proves URLs never appear in log output.
   7. A metrics test reads `/metrics` and finds `links_created_total`.
   8. A graceful-shutdown test proves an in-flight request finishes after shutdown begins.
   9. Every command in the sample session behaves as shown.
   10. `gofmt`, `go vet` and `go test -race ./...` pass, and CI is green.
5. **Stretch goals:**

   - Add `expires_at` to `POST /links`. Expired links return `410 Gone`. Inject the clock so the test doesn't wait.
   - Rate-limit `POST /links` to 10 per second per client IP, returning `429` with `Retry-After` (look up the token-bucket algorithm).
   - Add `GET /links?limit=20&after=go-docs` with stable cursor pagination.
   - Change where a link points: `PATCH /links/{alias}` with `{"url":"..."}` returns `200` and the updated link, keeping its alias, its `visits` and its `created_at`. The new URL obeys the same rule as on create (`400` otherwise); an unknown alias is `404`; a body with any field but `url` is `400`. A visit that arrives while the URL changes must redirect to the old URL or the new one, never to anything else, and must still be counted: test it with many visits and updates at once under `-race`.
6. **Hints:** "claim an alias exactly once" is a check-then-act problem: revisit lesson 07, where what made the job safe wasn't the mutex. "No lost visits" is a read-modify-write problem: where should the `+1` happen so that it's under one lock? `net/url.Parse` parses URLs, and its result has `Scheme` and `Host` fields. `crypto/rand` generates random aliases; think about what happens on a collision. `http.Redirect(w, r, url, http.StatusFound)` writes a redirect.
