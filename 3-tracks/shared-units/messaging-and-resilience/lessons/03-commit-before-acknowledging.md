# 03 Commit before acknowledging

> Shared unit: Messaging and resilience · Time: ~7 h · Builds on: 02

## The problem

A worker takes a command off the queue, records the job in PostgreSQL, publishes a "job recorded" event and tells the broker it's done. Four steps, and the process can die between any two of them: a deploy, an out-of-memory kill, a lost machine. The order you choose decides what a crash costs:

- **Acknowledge first, then do the work.** A crash after the acknowledgement loses the command for ever: the broker deleted it, and the work never happened.
- **Do the work first, then acknowledge.** A crash after the work but before the acknowledgement makes the broker deliver the command **again**, to the next worker. Now the work happens twice, unless the worker can tell it already did it.

Brokers can't give you "exactly once" delivery across a crash; nothing can. What you can build is **at-least-once delivery with an idempotent effect**: the command may arrive more than once, and doing it again changes nothing. This lesson builds that worker, then kills it at exactly the worst moment to prove it.

## The mental model

~~~text
receive -> decode -> durable ledger commit -> confirm completion event -> acknowledge
                        |                         |
                  effect survives          event may already exist
~~~

| Crash just after… | The broker… | On redelivery, the worker… |
|---|---|---|
| receiving | redelivers (no ack yet) | does the work for the first time |
| the ledger commit | redelivers | finds the command ID already recorded: no second effect |
| the event's confirm | redelivers | finds the ID recorded, and publishes the event **again**, with the same event ID |
| the acknowledgement | has deleted it | never sees it again: nothing lost, nothing repeated |

The effect is protected by PostgreSQL: one row per command ID, written in a transaction. The event isn't: PostgreSQL and RabbitMQ commit separately, so a crash between them can leave a committed effect whose event was published twice. The stable event ID from lesson 01 lets consumers notice. The [Event streams unit](../../event-streams/README.md) closes that gap with an outbox.

## The pattern

**Make the effect idempotent, commit it, then acknowledge.** Store each command's ID with its effect in one transaction, so a repeat is recognised and does nothing new. Acknowledge only after everything you promised (the effect, and the event) is durable. Treat the same ID with **different** content as a permanent conflict, never as a repeat.

## Build it

### Step 1: The idempotent effect

The effect is one row in `delivery_effects`: the command ID (the primary key) and the job it recorded. Create `internal/ledger/store.go`:

<!-- file: internal/ledger/store.go -->
~~~go
package ledger

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
	"switchyard/messaging/internal/contract"
	"switchyard/messaging/internal/delivery"
)

func Initialize(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.Exec(ctx, `CREATE TABLE IF NOT EXISTS delivery_effects (
		event_id text PRIMARY KEY,
		job_id text NOT NULL
	)`)
	return err
}

// Apply binds one durable effect to each command identity. A repeated command
// observes its prior effect, while conflicting reuse is a permanent error.
func Apply(ctx context.Context, pool *pgxpool.Pool, c contract.Command) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, "INSERT INTO delivery_effects(event_id,job_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", c.ID, c.Job)
	if err != nil {
		return err
	}
	var job string
	if err := tx.QueryRow(ctx, "SELECT job_id FROM delivery_effects WHERE event_id=$1", c.ID).Scan(&job); err != nil {
		return err
	}
	if job != c.Job {
		return delivery.ErrConflict
	}
	return tx.Commit(ctx)
}
~~~

- `Initialize` creates the table on startup. `event_id text PRIMARY KEY` means the database itself refuses a second row with the same command ID.
- `Apply` runs one transaction. `INSERT ... ON CONFLICT DO NOTHING` inserts the row if this ID is new, and silently does nothing if it exists. Either way, the next `SELECT` reads the row that's now there.
- If the stored job matches, this is either the first time or a harmless repeat: commit and return `nil`. Both are success, because the effect exists exactly once.
- If the stored job is **different**, the ID was reused for another job. That's not a repeat, it's a bug in some producer, and retrying can never fix it: return `ErrConflict` (from the next file), and the deferred `Rollback` discards the transaction.

### Step 2: The worker's decision

Create `internal/delivery/breaker.go`. It's a small **circuit breaker**, which lesson 05 explains and tests. For now: it wraps a call to a dependency, and after two failures in a row it refuses further calls for half a second.

<!-- file: internal/delivery/breaker.go -->
~~~go
package delivery

import (
	"errors"
	"time"
)

var ErrOpen = errors.New("dependency circuit open")
var ErrConflict = errors.New("command ID already bound to another job")

// Breaker belongs to one sequential consumer. It admits one call after cooldown.
type Breaker struct {
	failures int
	until    time.Time
}

func (b *Breaker) Attempt(now time.Time, work func() error) error {
	if now.Before(b.until) {
		return ErrOpen
	}
	err := work()
	if err == nil || errors.Is(err, ErrConflict) {
		b.failures = 0
		b.until = time.Time{}
		return err
	}
	b.failures++
	if b.failures >= 2 {
		b.until = now.Add(500 * time.Millisecond)
	}
	return err
}
~~~

Create `internal/delivery/worker.go`:

<!-- file: internal/delivery/worker.go -->
~~~go
package delivery

import (
	"context"
	"errors"
	"time"

	"switchyard/messaging/internal/contract"
)

type Outcome uint8

const (
	Acknowledge Outcome = iota
	DeadLetter
	Retry
)

type Worker struct {
	Store           func(context.Context, contract.Command) error
	Publish         func(context.Context, []byte) error
	AfterCommit     func()
	now             func() time.Time
	storage, broker Breaker
}

func (w *Worker) Handle(ctx context.Context, raw []byte) (Outcome, error) {
	command, err := contract.Decode(raw)
	if err != nil {
		return DeadLetter, err
	}
	now := w.now
	if now == nil {
		now = time.Now
	}
	err = w.storage.Attempt(now(), func() error { return w.Store(ctx, command) })
	if errors.Is(err, ErrConflict) {
		return DeadLetter, err
	}
	if err != nil {
		return Retry, err
	}
	if w.AfterCommit != nil {
		w.AfterCommit()
	}
	err = w.broker.Attempt(now(), func() error { return w.Publish(ctx, contract.Recorded(command)) })
	if err != nil {
		return Retry, err
	}
	return Acknowledge, nil
}
~~~

`Handle` does the work for one delivery and returns an **outcome** (what the caller should tell the broker), never touching the broker itself:

- A message that doesn't decode is `DeadLetter`: no retry can make version 99 supported.
- `Store` runs through the storage breaker. A conflict is `DeadLetter`; any other error (the database is down, a timeout) is `Retry`, because next time it might work.
- `AfterCommit` is a hook that runs **after** the commit and before anything else. In production it's nil. The lab uses it to crash at exactly that point.
- `Publish` sends the completion event through the publisher breaker. If it fails, `Retry`: the effect is committed, and on redelivery, `Store` will find it and the event will be published again.
- Only when both have succeeded is the outcome `Acknowledge`.
- `now` is a field so lesson 05's test can control the clock.

### Step 3: The command-line tool

Create `cmd/messages/main.go`, which wires it all to a real broker and database, with four modes: `send` a command file, `work` as a worker, `drain` the events or dead-letter queue, and `count` the stored effects:

<!-- file: cmd/messages/main.go -->
~~~go
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	amqp "github.com/rabbitmq/amqp091-go"
	"switchyard/messaging/internal/broker"
	"switchyard/messaging/internal/contract"
	"switchyard/messaging/internal/delivery"
	"switchyard/messaging/internal/ledger"
)

func run(ctx context.Context, args []string) error {
	flags := flag.NewFlagSet("messages", flag.ContinueOnError)
	input := flags.String("input", "", "path to a JSON command")
	queue := flags.String("queue", broker.Events, "inspection queue")
	crash := flags.Bool("crash-after-commit", false, "lab: exit before publishing or acknowledging")
	refuse := flags.String("refuse-job", "", "lab: return a temporary storage error for this job")
	if len(args) == 0 {
		return errors.New("choose send, drain, count, or work")
	}
	mode := args[0]
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	var db *pgxpool.Pool
	if mode == "work" || mode == "count" {
		dsn := os.Getenv("MESSAGING_DATABASE_URL")
		if dsn == "" {
			return errors.New("MESSAGING_DATABASE_URL is required")
		}
		d, err := pgxpool.New(ctx, dsn)
		if err != nil {
			return err
		}
		db = d
		defer db.Close()
		if err := ledger.Initialize(ctx, db); err != nil {
			return err
		}
		if mode == "count" {
			var n int
			if err := db.QueryRow(ctx, "SELECT count(*) FROM delivery_effects").Scan(&n); err != nil {
				return err
			}
			fmt.Println(n)
			return nil
		}
	}
	url := os.Getenv("MESSAGING_AMQP_URL")
	if url == "" {
		return errors.New("MESSAGING_AMQP_URL is required")
	}
	conn, err := amqp.Dial(url)
	if err != nil {
		return err
	}
	defer conn.Close()
	ch, err := conn.Channel()
	if err != nil {
		return err
	}
	defer ch.Close()
	if err := broker.Declare(ch); err != nil {
		return err
	}
	switch mode {
	case "send":
		p, err := broker.NewPublisher(ch)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(*input)
		if err != nil {
			return err
		}
		deadline, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		return p.Send(deadline, broker.Commands, data)
	case "drain":
		if *queue != broker.Events && *queue != broker.Dead {
			return errors.New("only event and dead queues may be inspected")
		}
		for {
			d, ok, err := ch.Get(*queue, false)
			if err != nil {
				return err
			}
			if !ok {
				return nil
			}
			if err := json.NewEncoder(os.Stdout).Encode(string(d.Body)); err != nil {
				return err
			}
			if err := d.Ack(false); err != nil {
				return err
			}
		}
	case "work":
		pub, err := conn.Channel()
		if err != nil {
			return err
		}
		defer pub.Close()
		p, err := broker.NewPublisher(pub)
		if err != nil {
			return err
		}
		w := delivery.Worker{
			Store: func(ctx context.Context, c contract.Command) error {
				if c.Job == *refuse {
					return errors.New("lab storage fault")
				}
				return ledger.Apply(ctx, db, c)
			},
			Publish: func(ctx context.Context, b []byte) error { return p.Send(ctx, broker.Events, b) },
		}
		if *crash {
			w.AfterCommit = func() { log.Print("lab crash after durable effect and before acknowledgment"); os.Exit(70) }
		}
		if err := ch.Qos(1, 0, false); err != nil {
			return err
		}
		receipts, err := ch.Consume(broker.Commands, "delivery-worker", false, false, false, false, nil)
		if err != nil {
			return err
		}
		log.Print("worker receiving")
		for {
			select {
			case <-ctx.Done():
				return nil
			case d, ok := <-receipts:
				if !ok {
					return errors.New("broker closed the consumer")
				}
				child, cancel := context.WithTimeout(ctx, 3*time.Second)
				result, reason := w.Handle(child, d.Body)
				cancel()
				if result == delivery.Acknowledge {
					if err := d.Ack(false); err != nil {
						return err
					}
					log.Printf("acknowledged command (redelivered=%t)", d.Redelivered)
					continue
				}
				log.Printf("delivery %d: %v", result, reason)
				if pub.IsClosed() {
					return fmt.Errorf("publisher channel closed: %w", reason)
				}
				if err := d.Reject(result == delivery.Retry); err != nil {
					return err
				}
				if result == delivery.Retry {
					select {
					case <-ctx.Done():
						return nil
					case <-time.After(300 * time.Millisecond):
					}
				}
			}
		}
	default:
		return errors.New("unknown command")
	}
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
~~~

The `work` mode is where acknowledgement happens:

- `ch.Qos(1, 0, false)` sets **prefetch** to 1: the broker sends this worker one unacknowledged command at a time. That keeps the lab's observations easy to attribute, and means a crash leaves at most one command in doubt.
- `ch.Consume(..., autoAck=false, ...)` is essential. With auto-ack, the broker would consider each message handled the moment it was **sent**, which is the "acknowledge first" design from the top of the lesson.
- After `Handle`: `Acknowledge` calls `d.Ack`; `DeadLetter` and `Retry` call `d.Reject(requeue)`, false for dead-lettering and true to try again, after a 300 ms pause, so a failing dependency isn't hammered. `d.Redelivered` reports whether the broker had delivered this message before.
- `-crash-after-commit` sets `AfterCommit` to `os.Exit(70)`: the process ends immediately, with no acknowledgement and no cleanup, like a kill. `-refuse-job` makes storage fail for one job, for lesson 04.
- Both URLs come from environment variables, so passwords don't appear in the process list.

~~~bash
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: go vet ./... && go test -race -count=1 ./... -->

### Step 4: Crash between commit and acknowledgement

Start a disposable broker and database, as in lesson 02, plus PostgreSQL:

~~~bash
docker run -d --name lab-rabbit --user 999:999 -p 127.0.0.1::5672 \
  -e RABBITMQ_DEFAULT_USER=lab -e RABBITMQ_DEFAULT_PASS=lab rabbitmq:4-management
docker run -d --name lab-pg -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=lab -e POSTGRES_DB=messaging postgres:17
until docker exec lab-rabbit rabbitmq-diagnostics -q check_running; do sleep 1; done
until docker exec lab-pg pg_isready -h 127.0.0.1 -d messaging; do sleep 1; done
export MESSAGING_AMQP_URL="amqp://lab:lab@$(docker port lab-rabbit 5672/tcp)/"
export MESSAGING_DATABASE_URL="postgres://postgres:lab@$(docker port lab-pg 5432/tcp)/messaging?sslmode=disable"
go build -o messages ./cmd/messages
q() { sleep 6; docker exec lab-rabbit rabbitmqctl -q list_queues name type messages_ready messages_unacknowledged; }
~~~

Send one command, before any worker is running, and look at the queue:

~~~bash
printf '{"id":"stable","kind":"record-job","version":1,"payload":{"job_id":"job-1"}}' > cmd.json
./messages send -input cmd.json && q
~~~

~~~text
name	type	messages_ready	messages_unacknowledged
switchyard.commands	quorum	1	0
switchyard.dead	classic	0	0
switchyard.events	classic	0	0
~~~

The command waits, durably, with no worker anywhere. Now run a worker that dies right after committing:

~~~bash
./messages work -crash-after-commit; echo "worker exit: $?"
echo "effects: $(./messages count)"; q
~~~

~~~text
worker receiving
lab crash after durable effect and before acknowledgment
worker exit: 70
effects: 1
name	type	messages_ready	messages_unacknowledged
switchyard.commands	quorum	1	0
switchyard.dead	classic	0	0
switchyard.events	classic	0	0
~~~

(Log timestamps trimmed.) The worst moment, captured: the effect **is** in PostgreSQL (one row), but the worker died before acknowledging, so the broker put the command back: 1 ready again. Start a replacement worker in the background and look:

~~~bash
./messages work > worker.log 2>&1 &
sleep 2; cat worker.log; echo "effects: $(./messages count)"
./messages drain -queue switchyard.events
~~~

~~~text
worker receiving
acknowledged command (redelivered=true)
effects: 1
"{\"id\":\"stable:recorded\",\"kind\":\"job-recorded\",\"version\":1,\"payload\":{\"job\":\"job-1\"}}"
~~~

The replacement received the **same** command, marked `redelivered=true`. `Apply` found `stable` already recorded and added nothing (still 1 effect), the worker published the completion event, and only then acknowledged. Nothing was lost, and nothing was done twice.

### Step 5: A repeat from the producer

Now the other source of duplicates: the producer timed out waiting for a confirm (lesson 02) and sends the command again:

~~~bash
./messages send -input cmd.json; sleep 1
tail -1 worker.log; echo "effects: $(./messages count)"
./messages drain -queue switchyard.events
~~~

~~~text
acknowledged command (redelivered=false)
effects: 1
"{\"id\":\"stable:recorded\",\"kind\":\"job-recorded\",\"version\":1,\"payload\":{\"job\":\"job-1\"}}"
~~~

To the broker it's a new message (`redelivered=false`), but the command ID is the same, so there's still exactly **one** effect. Look closely at what else happened, though: a **second** `stable:recorded` event. The effect is idempotent; the event isn't, because the worker re-publishes it every time it handles the command. Its stable ID is what lets a consumer recognise it, and closing that gap properly is the Event streams unit's job.

Leave the worker and containers running for lesson 04, or stop them with `kill %1` and `docker rm -fv lab-rabbit lab-pg`.

## Check it

1. Move `d.Ack(false)` to just after the message is received, before `Handle`. Using the crash flag, what does `count` report after the replacement starts, and what happened to the command?
2. Why is the duplicated event in step 5 not a bug in this design, while a duplicated effect would be?
3. Two producers, by mistake, both use the ID `stable`: one for `job-1`, one for `job-2`. What happens to the second command, and why is retrying it pointless?

<details>
<summary>Answers</summary>

1. With the crash flag, the effect is committed and the process dies, as before, but the broker has already deleted the command, so the replacement never receives it, and the event is never published. `count` still says 1, but the completion is lost. This is exactly the negative control the gate runs in lesson 06.
2. The design promises one **effect** per command ID, and PostgreSQL enforces it. Events are explicitly at-least-once, and carry a stable ID so consumers can de-duplicate. A duplicated effect (two job records) would break the promise itself.
3. `Apply` finds `stable` bound to `job-1`, sees `job-2`, and returns `ErrConflict`, so the worker dead-letters it. No retry can change which job the ID is bound to; only a person can decide which producer is wrong. Lesson 04 shows it in the dead-letter queue.

</details>

This proves a crash between commit and acknowledgement loses nothing and doubles nothing, and that a producer's retry keeps one effect. It doesn't prove the events are exactly-once; they aren't, by design. And it covers one crash point; the gate in lesson 06 adds the dead-letter and retry cases.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `MESSAGING_DATABASE_URL is required` | The environment variable isn't set in this shell | Export both URLs in every shell you use |
| The worker exits with `broker closed the consumer` | The broker restarted, or the channel failed | Start the worker again; check the broker's logs |
| `count` shows 2 after a redelivery | The ID isn't the primary key, or `Apply` inserts without `ON CONFLICT` | Keep one row per command ID |
| A command disappears after a crash | The worker acknowledged before committing, or consumes with auto-ack | Consume with `autoAck=false`; ack only after `Handle` returns `Acknowledge` |
| `worker exit: 70` without the crash flag | You passed `-crash-after-commit` | Only the lab crash uses exit 70 |

Read more: RabbitMQ documentation, [Consumer acknowledgements](https://www.rabbitmq.com/docs/confirms#consumer-acknowledgements), and PostgreSQL documentation, [`INSERT ... ON CONFLICT`](https://www.postgresql.org/docs/17/sql-insert.html#SQL-ON-CONFLICT).
