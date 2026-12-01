# 02 Commit the event with the write

> Shared unit: Event streams · Time: ~5 h · Builds on: 01

## The problem

A job finishes. Two things must now happen: PostgreSQL records it in the job history, and a "job recorded" event goes out so other systems can react. The obvious code does them one after the other:

~~~text
1. INSERT INTO job_history ...; COMMIT
2. publish the event to Kafka
~~~

The process can die between 1 and 2. A deploy, an out-of-memory kill, a lost machine. Then the history says the job happened, and no event was ever sent. Every system downstream of the event, such as a count, an invoice or a notification, silently never hears about it, and nothing will ever retry it, because nothing remembers it was due.

Swap the order and you get the opposite failure: the event goes out, the process dies before the commit, and everyone downstream reacts to a job that, according to the database, never happened.

This is the **dual-write problem**: two systems, two commits, and no way to make them succeed or fail together. You can't fix it by being careful about the order. You fix it by making it **one** write.

## The mental model

~~~text
one PostgreSQL transaction
    INSERT INTO job_history   (the business fact)
    INSERT INTO event_outbox  (the promise to publish it)
COMMIT                         both rows, or neither

later, separately: the relay reads event_outbox and publishes (lesson 03)
~~~

The outbox row is the event itself, plus a note that it hasn't been sent yet. Because it's in the same transaction as the history, PostgreSQL guarantees they commit together. Publishing is still a separate step, but now it's a step that can be **retried**: the promise is durable, so a relay that crashes simply finds it again. That's the **transactional outbox** pattern.

## The pattern

**Write the business change and the outgoing event in one transaction; publish from the table afterwards.** Make the write idempotent too: recording the same event ID for the same job a second time is a harmless repeat that keeps the original outbox row. The same event ID with a *different* job is a conflict, because some producer reused an ID, and it's refused.

## Build it

### Step 1: The tables and the writer

Create `internal/store/writer.go`:

<!-- file: internal/store/writer.go -->
~~~go
package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5/pgxpool"
	"switchyard/streams/internal/event"
)

const Schema = `
CREATE TABLE IF NOT EXISTS job_history (
    event_id text PRIMARY KEY,
    job_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS event_outbox (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id text NOT NULL UNIQUE REFERENCES job_history(event_id),
    job_id text NOT NULL,
    body jsonb NOT NULL,
    sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS event_outbox_pending ON event_outbox (seq) WHERE sent_at IS NULL;
CREATE TABLE IF NOT EXISTS event_inbox (
    projection text NOT NULL,
    event_id text NOT NULL,
    job_id text NOT NULL,
    PRIMARY KEY (projection, event_id)
);
CREATE TABLE IF NOT EXISTS job_counts (
    projection text NOT NULL,
    job_id text NOT NULL,
    total bigint NOT NULL,
    PRIMARY KEY (projection, job_id)
);
`

// Record commits the job history and publication intent in one transaction.
func Record(ctx context.Context, db *pgxpool.Pool, e event.Event) error {
	body, err := json.Marshal(e)
	if err != nil {
		return err
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	result, err := tx.Exec(ctx, `INSERT INTO job_history (event_id, job_id)
VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING`, e.ID, e.Job)
	if err != nil {
		return err
	}
	if result.RowsAffected() == 0 {
		var job string
		if err := tx.QueryRow(ctx, "SELECT job_id FROM job_history WHERE event_id = $1", e.ID).Scan(&job); err != nil {
			return err
		}
		if job != e.Job {
			return errors.New("event ID already belongs to a different job")
		}
		return tx.Commit(ctx)
	}

	if _, err := tx.Exec(ctx, "INSERT INTO event_outbox (event_id, job_id, body) VALUES ($1, $2, $3::jsonb)", e.ID, e.Job, body); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func Pending(ctx context.Context, db *pgxpool.Pool) (int64, error) {
	var pending int64
	err := db.QueryRow(ctx, "SELECT count(*) FROM event_outbox WHERE sent_at IS NULL").Scan(&pending)
	return pending, err
}
~~~

Start with `Schema`, the four tables. This lesson uses two of them. The other two belong to the projector in lesson 04, and are created now so one `init` sets up everything:

- **`job_history`**: one row per event, keyed by `event_id`. The primary key is what makes a repeat detectable.
- **`event_outbox`**: the events waiting to be published.
  - `seq` is an identity column, a number PostgreSQL assigns in increasing order. The relay publishes in `seq` order.
  - `event_id` is `UNIQUE` and `REFERENCES job_history(event_id)`, so an outbox row can't exist without its history row, and there's at most one per event.
  - `job_id` is stored separately from `body` so the relay can use it as the Kafka key without parsing JSON.
  - `body` is the full event as `jsonb`.
  - `sent_at` is empty until the relay has published the row.
- **`event_outbox_pending`** is a **partial index**: it only contains rows `WHERE sent_at IS NULL`. The relay's question, "what's the oldest unsent row?", stays fast even after millions of rows have been sent, because sent rows aren't in the index at all.
- **`event_inbox`** and **`job_counts`** are for lesson 04.

`Record` is the writer:

- `json.Marshal(e)` turns the event into the bytes the outbox stores.
- `db.Begin` starts a transaction. `defer tx.Rollback(ctx)` means "if this function returns without committing, undo everything". After a successful `Commit`, the deferred rollback does nothing.
- The first `INSERT ... ON CONFLICT (event_id) DO NOTHING` inserts the history row, or does nothing if this event ID already exists. `RowsAffected()` tells which happened.
- If it was a repeat (`RowsAffected() == 0`), it reads the stored job. The same job means this is a retry of something already recorded: commit and return success, **without** a second outbox row. A different job means the ID was reused: return an error, and the deferred rollback discards the transaction.
- Otherwise it inserts the outbox row **using `tx`**, the same transaction, and commits both.

`Pending` counts the unsent rows. You'll use it to watch the outbox fill and drain.

### Step 2: A command to drive it

The command grows over the next three lessons. This first version has three subcommands: `init` creates the tables, `record` writes one event, and `pending` prints how many are waiting. Create `cmd/streams/main.go`:

<!-- file: cmd/streams/main.go -->
~~~go
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"switchyard/streams/internal/event"
	"switchyard/streams/internal/store"
)

func run(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("choose init, record, or pending")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	id := flags.String("id", "", "stable event ID")
	job := flags.String("job", "", "job ID")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("invalid argument")
	}

	dsn := os.Getenv("STREAMS_DATABASE_URL")
	if dsn == "" {
		return errors.New("STREAMS_DATABASE_URL is required")
	}
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return err
	}
	defer db.Close()

	switch args[0] {
	case "init":
		_, err := db.Exec(ctx, store.Schema)
		return err
	case "record":
		e, err := event.New(*id, *job)
		if err != nil {
			return err
		}
		return store.Record(ctx, db, e)
	case "pending":
		n, err := store.Pending(ctx, db)
		if err == nil {
			fmt.Println(n)
		}
		return err
	default:
		return errors.New("unknown command")
	}
}

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	if err := run(ctx, os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
~~~

- `run` does the work and returns an error; `main` only sets a 40-second deadline for the whole command and turns an error into `log.Fatal`, which prints it and exits 1.
- `flag.NewFlagSet(args[0], ...)` parses the flags that come after the subcommand, so `record -id event-1 -job job-a` works.
- The database address comes from `STREAMS_DATABASE_URL`. `pgxpool.New` opens a connection pool, and `defer db.Close()` closes it when `run` returns.
- `event.New` validates the IDs before anything touches the database.

Check that it builds and the tests still pass:

~~~bash
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: go vet ./... && go test -race -count=1 ./... -->

### Step 3: Record an event

Start PostgreSQL, published on a random loopback port, and point the command at it:

~~~bash
docker run -d --name lab-pg -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=lab -e POSTGRES_DB=streams postgres:17
until docker exec lab-pg pg_isready -h 127.0.0.1 -d streams; do sleep 1; done
export STREAMS_DATABASE_URL="postgres://postgres:lab@$(docker port lab-pg 5432/tcp)/streams?sslmode=disable"
psql() { docker exec lab-pg psql -U postgres -d streams "$@"; }
go build -o streams ./cmd/streams
~~~

The `psql` function runs PostgreSQL's client inside the container, so you don't need it installed. Create the tables and record one event, then record it again:

~~~bash
./streams init
./streams record -id event-1 -job job-a && ./streams pending
./streams record -id event-1 -job job-a && ./streams pending
~~~

~~~text
1
1
~~~

`init` and `record` print nothing when they succeed. The second `record` succeeded too, but `pending` is still 1: it was recognised as a repeat, and no second outbox row was written. Now reuse the ID for a different job, and try an ID that isn't valid:

~~~bash
./streams record -id event-1 -job job-b; echo "exit $?"
./streams record -id 'event 1' -job job-a; echo "exit $?"
~~~

~~~text
event ID already belongs to a different job
exit 1
invalid event or job identity
exit 1
~~~

(Log timestamps trimmed, here and below.) Look at what's stored:

~~~bash
psql -c 'SELECT * FROM job_history' -c 'SELECT seq, event_id, job_id, body, sent_at FROM event_outbox'
~~~

~~~text
 event_id | job_id 
----------+--------
 event-1  | job-a
(1 row)

 seq | event_id | job_id |                                  body                                   | sent_at 
-----+----------+--------+-------------------------------------------------------------------------+---------
   1 | event-1  | job-a  | {"id": "event-1", "job": "job-a", "kind": "job-recorded", "version": 1} | 
(1 row)
~~~

One history row, one outbox row holding the whole event, and an empty `sent_at`: the promise to publish, waiting for the relay you'll build in lesson 03.

### Step 4: Force the outbox insert to fail

The claim is "both rows, or neither". Test it: add a constraint that refuses one particular event in the outbox, then record that event.

~~~bash
psql -c "ALTER TABLE event_outbox ADD CONSTRAINT lab_block CHECK (event_id <> 'blocked')"
./streams record -id blocked -job job-a; echo "exit $?"
psql -Atc "SELECT count(*) FROM job_history WHERE event_id = 'blocked'"
~~~

~~~text
ALTER TABLE
ERROR: new row for relation "event_outbox" violates check constraint "lab_block" (SQLSTATE 23514)
exit 1
0
~~~

The history insert ran first and succeeded, inside the transaction. Then the outbox insert failed, `Record` returned the error, and the deferred `Rollback` undid the history insert too. Zero rows: no history without its event.

## Break it

Now see what the dual write does. Make a copy of your module and change the end of `Record` so it commits the history first, then writes the outbox row as a separate statement, outside the transaction:

~~~go
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	_, err = db.Exec(ctx, "INSERT INTO event_outbox (event_id, job_id, body) VALUES ($1, $2, $3::jsonb)", e.ID, e.Job, body)
	return err
}
~~~

Build it as `streams-dual` and record the blocked event with it:

~~~bash
./streams-dual record -id blocked -job job-a; echo "exit $?"
psql -Atc "SELECT count(*) FROM job_history WHERE event_id = 'blocked'" -c "SELECT count(*) FROM event_outbox WHERE event_id = 'blocked'"
~~~

~~~text
ERROR: new row for relation "event_outbox" violates check constraint "lab_block" (SQLSTATE 23514)
exit 1
1
0
~~~

The same error, but now the history row **stayed** and the outbox row doesn't exist. The job happened and its event never will be published. It gets worse. Run the same command again, as any caller would after an error:

~~~bash
./streams-dual record -id blocked -job job-a; echo "exit $?"
~~~

~~~text
exit 0
~~~

Success. The retry found the history row, decided this was a harmless repeat, and returned without writing an outbox row. The event is now lost **for good**, and every part of the system reports success. That's why the outbox insert has to be in the same transaction: the repeat check is only correct if "history exists" really means "the event was promised too".

Clean up the experiment, and check the outbox is back to the one real event:

~~~bash
psql -c "DELETE FROM job_history WHERE event_id = 'blocked'" -c 'ALTER TABLE event_outbox DROP CONSTRAINT lab_block'
./streams pending
~~~

~~~text
DELETE 1
ALTER TABLE
1
~~~

Leave `lab-pg` running for lesson 03.

## Check it

1. In `Record`, the outbox insert uses `tx.Exec`. What would change if it used `db.Exec` but still came *before* `tx.Commit`?
2. Record `event-1` for `job-a` twice: why does the second call succeed, and why is `pending` still 1?
3. Lesson 03 will show `seq` values 1, 4 and 5 for the first three real events. What happened to 2 and 3?
4. The outbox guarantees the event will be published *at least* once. Why not exactly once?

<details>
<summary>Answers</summary>

1. Every new event fails. `db.Exec` runs on another connection, and that connection can't see the history row, because the transaction that inserted it hasn't committed. The foreign key `REFERENCES job_history(event_id)` finds no such row: `violates foreign key constraint "event_outbox_event_id_fkey"`. `Record` returns the error and the history rolls back, so nothing is recorded at all. The foreign key turned a subtle bug into a loud one, which is part of why it's there.
2. The history insert hits the primary key and does nothing; `RowsAffected()` is 0; the stored job matches, so `Record` commits and returns `nil` without inserting into the outbox. The effect, one history row and one outbox row, exists exactly once.
3. They were taken by inserts that never committed: the blocked event's outbox insert, and the broken writer's. PostgreSQL hands out identity values immediately and doesn't take them back on rollback, so `seq` has gaps. It's an ordering aid, never a count.
4. The relay has to publish to Kafka and then mark the row sent in PostgreSQL: two systems again. A crash between those two steps leaves a published row that still looks unsent, and it gets published again. Lesson 03 causes exactly that.

</details>

This proves the history and the promise to publish commit together, that a repeat is harmless and a reused ID is refused, and what goes wrong without the shared transaction. It doesn't publish anything yet: nothing reads the outbox until lesson 03.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `STREAMS_DATABASE_URL is required` | The variable isn't set in this shell | Run the `export` line again in every shell you use |
| `relation "job_history" does not exist` | You haven't run `init` against this database | `./streams init` |
| `failed to connect ... connection refused` | PostgreSQL isn't up yet, or the container was removed | Wait for `pg_isready`, or start `lab-pg` again and re-export the URL (the port changes) |
| History rows remain after a failed `record` | The outbox insert doesn't use `tx` | Insert into the outbox through the same transaction |
| `pending` grows on every repeat | The repeat path inserts into the outbox | Return before the outbox insert when `RowsAffected()` is 0 |

Read more: PostgreSQL documentation, [Transactions](https://www.postgresql.org/docs/17/tutorial-transactions.html), and the transactional outbox pattern at [microservices.io](https://microservices.io/patterns/data/transactional-outbox.html).
