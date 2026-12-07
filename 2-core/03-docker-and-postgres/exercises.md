# Exercises: Docker and PostgreSQL

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to Switchyard on PostgreSQL, without step-by-step help.
- **A new project:** a reservation service where only one request can take the last seat.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 4 hours for each extension.

Each extension says what the finished service must do, not how to write it. Everything it needs was taught in this module, and the hints name the two small things it wasn't. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker: you prove it works with your own tests, your own session and the module's gate.

Work on a branch, so the code later modules build on stays as the lessons left it:

~~~bash
cd ~/blueprint/switchyard
git switch -c extend/core-03
~~~

When you're done, commit there and `git switch main` before you start Core 04.

### Extension 1: job priority (after lesson 06)

1. **What you're adding:** workers take the oldest queued job first. That's fair, but a password-reset email shouldn't wait behind ten thousand thumbnails. You'll give each job a priority, and make workers take the highest first, with a migration that changes a table that already holds jobs, and an index so the busiest query stays fast.
2. **The finished result:**
   - A new migration, `006`, adds a `priority` column to `jobs`: a whole number from 0 to 9, never empty, 0 for every job that's already there and for any job created without one. The database refuses a value outside 0–9 by itself, whatever program writes it.
   - `POST /jobs` accepts an optional `"priority"`. A value that isn't a whole number from 0 to 9 gets `400` with `{"error":"priority must be a whole number from 0 to 9"}`. The job's JSON includes `"priority"` everywhere it's shown, and a retried keyed submission returns the same priority.
   - A worker asking for work gets the queued job with the **highest** priority; among equals, the oldest.
   - That query is served by an index in priority order: with 100,000 jobs in the table, `EXPLAIN` shows an index scan and no `Sort`.
   - The migration runs on a database that already holds jobs, and running `migrate.sql` twice changes nothing the second time, as lesson 02 requires.
   - The module's tests and gate still pass. (One of the handler tests uses `"priority"` as its example of a field the API doesn't know. It isn't unknown any more; give that test another one.)
3. **A sample session,** against the lab database, with the control plane running and no worker until the jobs are in:

   ~~~text
   $ psql "$SWITCHYARD_TEST_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f db/migrate.sql 2>&1 | grep -E "^(ALTER|CREATE INDEX|COMMIT)"
   ALTER TABLE
   CREATE INDEX
   COMMIT
   $ sql -c "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1;"
    version 
   ---------
          6
   (1 row)

   $ SWITCHYARD_DATABASE_URL="$SWITCHYARD_TEST_DATABASE_URL" ./bin/switchyard > control-plane.log &
   $ curl -s http://127.0.0.1:8080/jobs -H 'Content-Type: application/json' -d '{"description":"p0","duration_ms":300,"priority":0}' | cut -c1-80
   {"id":1,"state":"queued","description":"p0","duration_ms":300,"priority":0,"crea
   $ curl -s http://127.0.0.1:8080/jobs -H 'Content-Type: application/json' -d '{"description":"p4","duration_ms":300,"priority":4}' | cut -c1-80
   {"id":2,"state":"queued","description":"p4","duration_ms":300,"priority":4,"crea
   $ curl -s http://127.0.0.1:8080/jobs -H 'Content-Type: application/json' -d '{"description":"p9","duration_ms":300,"priority":9}' | cut -c1-80
   {"id":3,"state":"queued","description":"p9","duration_ms":300,"priority":9,"crea
   $ curl -s -i http://127.0.0.1:8080/jobs -H 'Content-Type: application/json' -d '{"description":"x","duration_ms":0,"priority":10}' | sed -n '1p;$p'
   HTTP/1.1 400 Bad Request
   {"error":"priority must be a whole number from 0 to 9"}

   $ ./bin/worker > worker.log & sleep 2
   $ sql -c "SELECT id, priority, state FROM jobs ORDER BY updated_at;"
    id | priority |   state   
   ----+----------+-----------
     3 |        9 | completed
     2 |        4 | completed
     1 |        0 | completed
   (3 rows)

   $ sql -q -c "INSERT INTO jobs (description, duration_ns, state, priority, created_at, updated_at) SELECT 'seed ' || n, 0, CASE WHEN n % 1000 = 0 THEN 'queued' ELSE 'completed' END, n % 10, now(), now() FROM generate_series(1, 100000) AS n;" -c 'ANALYZE jobs;'
   $ sql -c "EXPLAIN (COSTS OFF) SELECT id FROM jobs WHERE state = 'queued' ORDER BY priority DESC, id LIMIT 1;"
                           QUERY PLAN                        
   ----------------------------------------------------------
    Limit
      ->  Index Only Scan using jobs_queued_priority on jobs
   (2 rows)
   ~~~
4. **Tests you write:** a domain test for the 0–9 rule; a PostgreSQL test that `FirstQueued` returns the highest priority first, and the oldest of equal priorities (create the jobs, take one, cancel it, take the next); and a handler test for a job created with a priority, without one, and with each invalid value (`10`, `-1`, a string, `2.5`).
5. **Done when:** your tests pass with `go test -race ./...` against the lab database, the session above behaves the same on yours, `EXPLAIN` on a seeded table shows your index with no sort, and `bash gate/run.sh ~/blueprint/switchyard` passes.
6. **Stretch goals:**
   - A job that waits too long should eventually win, or a steady stream of priority-9 jobs starves everything else forever. Design an "ageing" rule and say how you'd index it.
   - Let a caller raise the priority of a job that's still queued. Which lesson's rule stops two such changes from overwriting each other?

<details>
<summary>Hint 1: where to look</summary>

Lesson 02 writes the migrations, the driver that applies each once, and the partial index for queued jobs, and checks it with `EXPLAIN` on 100,000 seeded rows. Lesson 06's `FirstQueued` is the query workers' work comes from. The job's columns are listed once in `pgstore`, and lesson 03's contract tests run against both stores.

</details>

<details>
<summary>Hint 2: the ideas</summary>

`ALTER TABLE … ADD COLUMN … NOT NULL DEFAULT 0` fills the existing rows as it adds the column, and a `CHECK` constraint makes the database itself refuse a bad value. An index can list its columns in the order a query sorts by, `DESC` included, and keep lesson 02's `WHERE state = 'queued'`. Keep the 0–9 rule in the domain too: if only the database refuses a bad priority, the client gets a 500 instead of a 400.

</details>

### Extension 2: purge old finished jobs (after lesson 07)

1. **What you're adding:** nothing is ever deleted. Every completed, failed and cancelled job stays in `jobs` forever, with its effect and its idempotency key, and the table and its indexes only grow. You'll write a command that deletes finished jobs older than a cutoff, safely: in small batches, so it never holds locks for long, and without ever touching a job that isn't finished.
2. **The finished result:**
   - A new command, `cmd/purge`, reads `SWITCHYARD_DATABASE_URL`, and takes `-older-than DURATION` (required, above zero, such as `720h`) and `-batch N` (from 1 to 10,000, default 500).
   - It deletes jobs that are `completed`, `failed` or `cancelled` and were last changed before the cutoff, oldest first, together with every row in other tables that refers to them. `queued` and `running` jobs are never deleted, however old.
   - Each batch of at most N jobs is its own transaction. It prints `batch K: M jobs` after each, and at the end `purged TOTAL finished jobs last changed before CUTOFF`.
   - Stopping it part-way (Ctrl+C, or a crash) keeps every batch it finished, and a second run carries on. A run with nothing to do prints `purged 0 …` and exits 0.
   - A missing or bad `-older-than` or `-batch`, or no database URL, exits with status 2 and a message, before connecting.
   - A new migration, `007`, adds an index that lets the purge query read the oldest finished jobs in order: with 100,000 jobs, its `EXPLAIN` shows an index scan and no `Sort`.
3. **A sample session,** on the database from Extension 1, with one job in 40 made 40 days old, along with every queued job:

   ~~~text
   $ psql "$SWITCHYARD_TEST_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f db/migrate.sql 2>&1 | grep -E "^(CREATE INDEX|COMMIT)"
   CREATE INDEX
   COMMIT
   $ sql -q -c "UPDATE jobs SET updated_at = now() - interval '40 days' WHERE id % 40 = 0 OR state = 'queued';"
   $ sql -c "SELECT state, count(*) FROM jobs WHERE updated_at < now() - interval '30 days' GROUP BY state ORDER BY state;"
      state   | count 
   -----------+-------
    completed |  2500
    queued    |   100
   (2 rows)

   $ SWITCHYARD_DATABASE_URL="$SWITCHYARD_TEST_DATABASE_URL" ./bin/purge -older-than 720h -batch 1000
   batch 1: 1000 jobs
   batch 2: 1000 jobs
   batch 3: 500 jobs
   purged 2500 finished jobs last changed before 2026-11-06T19:30:01Z
   $ sql -c "SELECT state, count(*) FROM jobs WHERE updated_at < now() - interval '30 days' GROUP BY state ORDER BY state;"
    state  | count 
   --------+-------
    queued |   100
   (1 row)

   $ SWITCHYARD_DATABASE_URL="$SWITCHYARD_TEST_DATABASE_URL" ./bin/purge -older-than 720h
   purged 0 finished jobs last changed before 2026-11-06T19:30:02Z
   $ SWITCHYARD_DATABASE_URL="$SWITCHYARD_TEST_DATABASE_URL" ./bin/purge -older-than 720h -batch 0; echo "exit status: $?"
   purge: -batch must be a whole number from 1 to 10000
   exit status: 2
   $ sql -c "EXPLAIN (COSTS OFF) SELECT id FROM jobs WHERE state IN ('completed', 'failed', 'cancelled') AND updated_at < now() - interval '720 hours' ORDER BY updated_at, id LIMIT 1000;"
                                QUERY PLAN                             
   --------------------------------------------------------------------
    Limit
      ->  Index Only Scan using jobs_finished_updated on jobs
            Index Cond: (updated_at < (now() - '720:00:00'::interval))
   (3 rows)
   ~~~

   The 100 old queued jobs survived: they're not finished.
4. **Tests you write:** a PostgreSQL test that sets up old and recent jobs in every state (`INSERT` them with an old `updated_at`), gives one old finished job an effect and a submission key, purges with a small batch, and checks that exactly the old finished jobs and their rows are gone, that no batch was over the limit, and that a second purge finds nothing. A test for the command's flags, without a database.
5. **Done when:** your tests pass against the lab database, the session above behaves the same on yours, the purge query's `EXPLAIN` shows your index, and `bash gate/run.sh ~/blueprint/switchyard` passes.
6. **Stretch goals:**
   - Run `purge` while load is running (Core 02's `kload`) and watch p99. Then try `-batch 10000`. What changes, and why?
   - `-dry-run`: print how many jobs would go, and change nothing.

<details>
<summary>Hint 1: where to look</summary>

Lesson 05 adds `job_effects` and lesson 06 `submission_keys`; both refer to `jobs`, so read their migrations before you delete anything. Lesson 05's completion holds two writes in one transaction with `FOR UPDATE`. Lesson 02 shows how to read a plan with `EXPLAIN`. Core 01 lesson 09 reads settings and refuses bad ones, and Foundations 03 shows the `flag` package.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Choose a batch first, lock it, then delete the rows that refer to those jobs before the jobs themselves, or the foreign keys refuse. pgx sends a Go slice as a PostgreSQL array, and `id = ANY($1)` matches any of them. `FOR UPDATE SKIP LOCKED` locks the rows it picks and passes over any another transaction holds, instead of waiting. A partial index on `updated_at`, for finished states only, holds exactly the rows the purge looks for. Stop when a batch comes back smaller than the limit.

</details>

## Exercise 1: reserve the last seat

1. **What you're building:** a small reservation service, in a new Go repository, with PostgreSQL and Compose. An event has a number of seats, people reserve them over HTTP, and clients retry. It exercises everything this module taught, on a problem where getting it wrong is visible at once: two people with the same seat. It starts with one event and one seat, so every race is a race for the last one.
2. **The finished result:**
   - `GET /events/1` answers `200` with the event's ID and how many seats are left: `{"id":1,"available":1}`.
   - `POST /events/1/reservations` with `{"name":"Ada"}` and an `Idempotency-Key` header takes a seat. It answers `201`, with the reservation in the body and a `Location` header that reads it back from `GET /reservations/{id}`. When no seat is left, it answers `409`.
   - **The same key with the same request gets the same answer:** the same status, `Location` and body, byte for byte, even after the API or the database container restarts. The same key with a different request gets `422`, and the stored reservation doesn't change. Keys are remembered for a retention window you choose and write down in the README.
   - An empty name, a body that isn't one JSON object, or a missing key gets `400`. An event or reservation that doesn't exist gets `404`.
   - Taking the seat, writing the reservation and storing the answer happen in **one transaction**: if any of them fails, none of them happened.
   - A migration creates the tables and the one-seat event, and running it again changes nothing. `docker compose up` starts PostgreSQL, runs the migration, and starts the API.
3. **A sample session,** with two small helpers:

   ~~~bash
   reserve() { curl -s -i -X POST -H "Idempotency-Key: $1" -d "{\"name\":\"$2\"}" localhost:8080/events/1/reservations | grep -iE '^(HTTP|location)|^\{' | tr -d '\r'; }
   sql() { docker compose exec -T postgres psql -U seats -d seats -X -A -t -c "$1"; }
   ~~~

   On a fresh volume:

   ~~~text
   $ curl -s localhost:8080/events/1
   {"id":1,"available":1}
   $ reserve ada-1 Ada
   HTTP/1.1 201 Created
   Location: /reservations/1
   {"id":1,"event_id":1,"name":"Ada"}
   $ curl -s localhost:8080/reservations/1
   {"id":1,"event_id":1,"name":"Ada"}
   $ reserve ada-1 Ada
   HTTP/1.1 201 Created
   Location: /reservations/1
   {"id":1,"event_id":1,"name":"Ada"}
   $ reserve ada-1 Grace
   HTTP/1.1 422 Unprocessable Entity
   {"error":"Idempotency-Key was already used for a different request"}
   $ reserve grace-1 Grace
   HTTP/1.1 409 Conflict
   {"error":"sold out"}
   $ curl -s localhost:8080/events/1
   {"id":1,"available":0}
   $ docker compose restart api > /dev/null 2>&1
   $ reserve ada-1 Ada
   HTTP/1.1 201 Created
   Location: /reservations/1
   {"id":1,"event_id":1,"name":"Ada"}
   ~~~

   On another fresh volume, the migration runs a second time, then ten callers with ten keys race for the one seat:

   ~~~text
   $ docker compose run --rm migrate > /dev/null 2>&1; echo "exit status: $?"
   exit status: 0
   $ sql "SELECT count(*), sum(seats_available) FROM events"
   1|1
   $ seq 10 | xargs -P 10 -I{} curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "Idempotency-Key: key-{}" -d "{\"name\":\"caller {}\"}" localhost:8080/events/1/reservations | sort | uniq -c
         1 201
         9 409
   $ sql "SELECT (SELECT count(*) FROM reservations), (SELECT seats_available FROM events WHERE id = 1)"
   1|0
   ~~~

   And on a third, a trigger makes inserting a reservation fail, after the seat has been taken in the same transaction:

   ~~~text
   $ sql "CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN RAISE EXCEPTION 'injected'; END \$\$; CREATE TRIGGER refuse BEFORE INSERT ON reservations FOR EACH ROW EXECUTE FUNCTION refuse();"
   CREATE FUNCTION
   CREATE TRIGGER
   $ reserve ada-1 Ada
   HTTP/1.1 500 Internal Server Error
   {"error":"internal error"}
   $ curl -s localhost:8080/events/1
   {"id":1,"available":1}
   $ sql "DROP TRIGGER refuse ON reservations"
   DROP TRIGGER
   $ reserve ada-1 Ada
   HTTP/1.1 201 Created
   Location: /reservations/2
   {"id":2,"event_id":1,"name":"Ada"}
   ~~~

   The seat came back, and the same request then succeeded. Its ID is 2, not 1: the failed attempt used up 1, because a sequence never rolls back, even when the transaction that used it does.
4. **Done when:**
   1. The three sessions above behave the same on yours, each on a fresh volume (`docker compose down -v`).
   2. Your tests, run against a real PostgreSQL with `go test -race`, cover the ten-caller race (exactly one winner, no seats left, one reservation row), the replay, the reused key, the unknown event, and the injected failure. Run the race test 20 times: a version that reads the seat count and then writes it back passed this test in 4 of 10 runs here, so one green run proves little.
   3. After `docker compose rm -sf postgres` and `docker compose up -d`, which replaces the database container but keeps its volume, the winning reservation still reads back and its key still replays.
   4. The README gives the commands, the database invariants (seats never below zero, one reservation per seat taken, one answer per key), your key retention window, and which check catches the breaking of each invariant.
5. **Stretch goal:** let an event have 100 seats and a reservation take 1 to 4 of them, never overselling. What changes in the update, and what does a `409` now have to say?
6. **Hints:** lessons 02 (a migration runner that can run twice), 05 (one transaction for several writes, and an `UPDATE` with a condition, checking how many rows it changed), 06 (store the key with a hash of the request and the answer, and replay it), and 08 (building the image and starting the stack with Compose). Two requests with the same key at the same moment must not both take a seat: lesson 06's key handling shows how one waits for the other.
