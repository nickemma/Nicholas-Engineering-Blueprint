# 03 Relay and resend after a crash

> Shared unit: Event streams · Time: ~6 h · Builds on: 02

## The problem

The outbox holds a promise: `event-1`, waiting, `sent_at` empty. Something has to keep it. That's the **relay**: a process that takes the oldest unsent row, publishes it to Kafka, and marks it sent.

Look at those last two steps. Publishing goes to Kafka; marking sent goes to PostgreSQL. It's two systems again. Kafka can accept the record, and the relay can die before PostgreSQL records `sent_at`. The next relay sees an unsent row and publishes it **again**.

That can't be designed away. The relay could mark the row sent *before* publishing, but then a crash in between would leave a row marked sent that was never published: the event lost, again. Between "lost" and "published twice", the outbox chooses twice, and leaves it to the consumer to recognise the repeat by its event ID. This lesson builds the relay, then kills it in exactly that window, so you can see the duplicate in the log.

## The mental model

~~~text
BEGIN
  lock the oldest unsent row  ──────────── other relays skip past or wait
  publish to Kafka, wait for "stored"
                     ← crash here: Kafka has it, PostgreSQL doesn't know
  UPDATE ... SET sent_at = now()
COMMIT
~~~

If the relay dies anywhere before `COMMIT`, PostgreSQL rolls the transaction back and releases the lock. The row is unsent again, and the next relay publishes it. If the crash came after Kafka stored the record, the log now holds that event twice, at two offsets.

## The pattern

**Publish inside a transaction that holds a lock on the row, and mark it sent only after the broker confirms.** "Confirms" has to mean "durably stored", not "received", so the producer waits for every in-sync replica. Read the key and body from the stored row every time, never from memory, so a retry publishes exactly what was committed.

## Build it

### Step 1: The relay

Create `internal/store/relay.go`:

<!-- file: internal/store/relay.go -->
~~~go
package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Publish func(context.Context, string, []byte) error

// RelayOne leaves a row pending until Kafka has confirmed publication.
// The lab runs one relay. The row lock also keeps duplicate relay processes
// from picking the same pending row while the first publish is in flight.
func RelayOne(ctx context.Context, db *pgxpool.Pool, publish Publish) (bool, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)

	var seq int64
	var key string
	var body []byte
	err = tx.QueryRow(ctx, `SELECT seq, job_id, body FROM event_outbox
WHERE sent_at IS NULL ORDER BY seq LIMIT 1 FOR UPDATE`).Scan(&seq, &key, &body)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := publish(ctx, key, body); err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, "UPDATE event_outbox SET sent_at = now() WHERE seq = $1", seq); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
~~~

- `Publish` is a function type: "something that publishes a key and a body". `RelayOne` doesn't know about Kafka; the command passes in a function that does. That keeps this file testable and the Kafka details in one place.
- The `SELECT ... WHERE sent_at IS NULL ORDER BY seq LIMIT 1 FOR UPDATE` takes the oldest unsent row and **locks** it until the transaction ends. A second relay running the same query waits for that row instead of publishing it at the same time. (This lab runs one relay, but the lock costs nothing and makes a second one safe.)
- `pgx.ErrNoRows` means there's nothing to send. That's not an error: `RelayOne` returns `false, nil`, meaning "no more".
- If `publish` fails, `RelayOne` returns before the `UPDATE`. The deferred rollback releases the lock and the row stays unsent, ready for the next attempt.
- Only after `publish` succeeds does it set `sent_at`, and only `tx.Commit` makes that permanent.

### Step 2: The Kafka clients

Create `internal/stream/kafka.go`:

<!-- file: internal/stream/kafka.go -->
~~~go
package stream

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
)

func EnsureTopic(ctx context.Context, client *kgo.Client, topic string) error {
	admin := kadm.NewClient(client)
	_, err := admin.CreateTopic(ctx, 3, 1, nil, topic)
	if err != nil && !errors.Is(err, kerr.TopicAlreadyExists) {
		return fmt.Errorf("create topic: %w", err)
	}
	return nil
}

func Producer(brokers []string) (*kgo.Client, error) {
	return kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.RequiredAcks(kgo.AllISRAcks()),
		kgo.RecordPartitioner(kgo.StickyKeyPartitioner(nil)),
		kgo.RecordDeliveryTimeout(8*time.Second),
	)
}

func Consumer(brokers []string, topic, group string) (*kgo.Client, error) {
	return kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.ConsumerGroup(group),
		kgo.ConsumeTopics(topic),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()),
		kgo.DisableAutoCommit(),
		kgo.BlockRebalanceOnPoll(),
		kgo.SessionTimeout(10*time.Second),
		kgo.RebalanceTimeout(45*time.Second),
	)
}

// ConsumeOne processes and commits a single record. On failure the caller
// exits instead of polling ahead of the failed offset in that partition.
func ConsumeOne(ctx context.Context, client *kgo.Client, apply func(context.Context, *kgo.Record) error) error {
	var record *kgo.Record
	for record == nil {
		fetches := client.PollRecords(ctx, 1)
		if err := fetches.Err(); err != nil {
			client.AllowRebalance()
			return fmt.Errorf("poll Kafka: %w", err)
		}
		if records := fetches.Records(); len(records) > 0 {
			record = records[0]
		} else {
			client.AllowRebalance()
		}
	}
	defer client.AllowRebalance()
	attempt, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if err := apply(attempt, record); err != nil {
		return fmt.Errorf("partition %d offset %d: %w", record.Partition, record.Offset, err)
	}
	if err := client.CommitRecords(attempt, record); err != nil {
		return fmt.Errorf("commit offset for partition %d: %w", record.Partition, err)
	}
	return nil
}
~~~

This file holds every Kafka setting the unit uses. This lesson needs the first two functions; lesson 04 explains the consumer half.

- `EnsureTopic` creates the topic with **3 partitions and a replication factor of 1**, one copy of each partition, since the lab has one broker. "Already exists" isn't an error, so `init` can run twice.
- `Producer` configures the publishing client:
  - `RequiredAcks(kgo.AllISRAcks())`: Kafka only reports success once every in-sync replica has the record. With one broker that's one copy, but the setting is what you'd want on a real cluster, where a leader that acknowledged and then died could otherwise lose the record.
  - `StickyKeyPartitioner(nil)`: records with a key go to the partition chosen by hashing the key, the same hash Kafka's own clients use. That's what keeps one job's events together.
  - `RecordDeliveryTimeout(8*time.Second)`: give up on a record after 8 seconds, rather than retrying for ever while the outbox row stays locked.

franz-go also turns on the **idempotent producer** by default: it numbers its records, so if *the same client* retries a record because an acknowledgement got lost, the broker drops the repeat. That helps within one process. It can't help across a crash: the replacement relay is a new client with new numbers, and to Kafka its publish is a brand-new record.

### Step 3: Add `relay` to the command

Replace `cmd/streams/main.go` with this version. It adds Kafka settings, creates the topic in `init`, and adds the `relay` subcommand:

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
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/twmb/franz-go/pkg/kgo"
	"switchyard/streams/internal/event"
	"switchyard/streams/internal/store"
	"switchyard/streams/internal/stream"
)

func run(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("choose init, record, pending, or relay")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	id := flags.String("id", "", "stable event ID")
	job := flags.String("job", "", "job ID")
	limit := flags.Int("limit", 1, "maximum number of records to relay")
	crash := flags.Bool("crash", false, "lab: exit after Kafka accepts, before the sent marker commits")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 || *limit < 1 || *limit > 100 {
		return errors.New("invalid argument or limit")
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
	}

	seeds := os.Getenv("STREAMS_KAFKA_BROKERS")
	topic := os.Getenv("STREAMS_TOPIC")
	if seeds == "" || !event.ValidName(topic) {
		return errors.New("STREAMS_KAFKA_BROKERS and a valid STREAMS_TOPIC are required")
	}
	brokers := strings.Split(seeds, ",")
	switch args[0] {
	case "init", "relay":
		client, err := stream.Producer(brokers)
		if err != nil {
			return err
		}
		defer client.Close()
		if args[0] == "init" {
			if err := stream.EnsureTopic(ctx, client, topic); err != nil {
				return err
			}
			_, err := db.Exec(ctx, store.Schema)
			return err
		}
		for range *limit {
			attempt, cancel := context.WithTimeout(ctx, 10*time.Second)
			more, err := store.RelayOne(attempt, db, func(ctx context.Context, key string, body []byte) error {
				record := &kgo.Record{Topic: topic, Key: []byte(key), Value: body}
				if err := client.ProduceSync(ctx, record).FirstErr(); err != nil {
					return err
				}
				fmt.Printf("published job=%s partition=%d offset=%d\n", key, record.Partition, record.Offset)
				if *crash {
					os.Exit(70)
				}
				return nil
			})
			cancel()
			if err != nil || !more {
				return err
			}
		}
		return nil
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

What's new since lesson 02:

- Three new settings. `-limit` says how many rows to relay, at most 100. `-crash` is the lab's fault switch. `STREAMS_KAFKA_BROKERS` and `STREAMS_TOPIC` say where to publish. `pending` and `record` still work without Kafka, because the Kafka settings are only read after those cases have returned.
- `init` now creates the topic too, then the tables.
- `relay` calls `RelayOne` up to `-limit` times, each with its own 10-second deadline. The function it passes publishes with `ProduceSync`, which waits for Kafka's answer. After success, `record.Partition` and `record.Offset` say where Kafka stored it, and the relay prints them.
- **`-crash`**: right after Kafka confirms, and before `RelayOne` can mark the row sent, the process exits with status 70. That's the exact window from the mental model.

~~~bash
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: go vet ./... && go test -race -count=1 ./... -->

### Step 4: Start Kafka

Kafka runs here as a single node that is both its own controller and its only broker (KRaft mode: no ZooKeeper). The one awkward part is **advertised listeners**. When a client connects, Kafka tells it which address to use for each broker, and the client then connects to *that*. So the address Kafka advertises must be one your host can reach: `127.0.0.1:9092`, the port published below. The `INTERNAL` listener is for Kafka's own tools inside the container.

~~~bash
docker run -d --name lab-kafka -p 127.0.0.1:9092:9092 \
  -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
  -e KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093,INTERNAL://:19092 \
  -e KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://127.0.0.1:9092,INTERNAL://localhost:19092 \
  -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT,INTERNAL:PLAINTEXT \
  -e KAFKA_INTER_BROKER_LISTENER_NAME=INTERNAL -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
  -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093 -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
  -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 -e KAFKA_AUTO_CREATE_TOPICS_ENABLE=false \
  apache/kafka:4.1.0
k() { docker exec lab-kafka /opt/kafka/bin/"$@"; }
until k kafka-broker-api-versions.sh --bootstrap-server localhost:19092 >/dev/null 2>&1; do sleep 1; done
export STREAMS_KAFKA_BROKERS=127.0.0.1:9092 STREAMS_TOPIC=switchyard-history
go build -o streams ./cmd/streams
~~~

Two settings worth noticing: `KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1` lets Kafka store consumer positions with only one broker (lesson 04 needs that), and `KAFKA_AUTO_CREATE_TOPICS_ENABLE=false` means a typo in a topic name is an error, not a new empty topic. The `k` function runs Kafka's own command-line tools inside the container.

Create the topic and look at it:

~~~bash
./streams init
k kafka-topics.sh --bootstrap-server localhost:19092 --describe --topic switchyard-history
~~~

~~~text
Topic: switchyard-history	TopicId: eJvE1kWUSpmj_XRsaMqr0A	PartitionCount: 3	ReplicationFactor: 1	Configs: min.insync.replicas=1
	Topic: switchyard-history	Partition: 0	Leader: 1	Replicas: 1	Isr: 1	Elr: 	LastKnownElr: 
	Topic: switchyard-history	Partition: 1	Leader: 1	Replicas: 1	Isr: 1	Elr: 	LastKnownElr: 
	Topic: switchyard-history	Partition: 2	Leader: 1	Replicas: 1	Isr: 1	Elr: 	LastKnownElr: 
~~~

Three partitions, each with one replica on broker 1, which is also each one's leader and its only in-sync replica (`Isr`). Your `TopicId` will differ. `init` ran its `CREATE TABLE IF NOT EXISTS` again, harmlessly.

### Step 5: Crash the relay in the window

`event-1` has been waiting in the outbox since lesson 02. Relay it, with the crash switch on:

~~~bash
./streams pending
./streams relay -crash; echo "exit $?"
./streams pending
~~~

~~~text
1
published job=job-a partition=1 offset=0
exit 70
1
~~~

Kafka stored `event-1` at partition 1, offset 0, and then the relay died. PostgreSQL rolled back its transaction, so the row is **still pending**. Start a replacement relay:

~~~bash
./streams relay; echo "exit $?"
./streams pending
~~~

~~~text
published job=job-a partition=1 offset=1
exit 0
0
~~~

The same event again, in the same partition (same key, same hash), at the **next** offset. Now the row is marked sent. Record two more events, one for each job, and relay them:

~~~bash
./streams record -id event-2 -job job-a
./streams record -id event-3 -job job-b
./streams relay -limit 10
~~~

~~~text
published job=job-a partition=1 offset=2
published job=job-b partition=0 offset=0
~~~

`-limit 10` stopped after two, because the outbox was empty. `job-a`'s event went to partition 1 again, after its earlier records; `job-b` hashed to partition 0, where it's offset 0. Read the whole topic with Kafka's console consumer:

~~~bash
k kafka-console-consumer.sh --bootstrap-server localhost:19092 --topic switchyard-history --from-beginning \
  --property print.partition=true --property print.offset=true --property print.key=true --max-messages 4
~~~

~~~text
Partition:1	Offset:0	job-a	{"id": "event-1", "job": "job-a", "kind": "job-recorded", "version": 1}
Partition:1	Offset:1	job-a	{"id": "event-1", "job": "job-a", "kind": "job-recorded", "version": 1}
Partition:1	Offset:2	job-a	{"id": "event-2", "job": "job-a", "kind": "job-recorded", "version": 1}
Partition:0	Offset:0	job-b	{"id": "event-3", "job": "job-b", "kind": "job-recorded", "version": 1}
Processed a total of 4 messages
~~~

There's the duplicate from lesson 01's opening, for real: `event-1` at offsets 0 and 1, byte-for-byte the same value. Reading the console consumer did nothing to the records, by the way. Kafka keeps them whoever reads them. Finally, the outbox:

~~~bash
psql -c 'SELECT seq, event_id, job_id, sent_at IS NOT NULL AS sent FROM event_outbox ORDER BY seq'
~~~

~~~text
 seq | event_id | job_id | sent 
-----+----------+--------+------
   1 | event-1  | job-a  | t
   4 | event-2  | job-a  | t
   5 | event-3  | job-b  | t
(3 rows)
~~~

Three events, all sent, and the gaps in `seq` left by lesson 02's rolled-back inserts. Leave both containers running for lesson 04.

## Check it

1. Why can't the relay avoid the duplicate by marking the row sent first and publishing second?
2. The producer is idempotent. Why didn't that stop the second copy of `event-1`?
3. Run two relays at the same moment against one pending row. What does the `FOR UPDATE` lock do, and can they still publish it twice?
4. `event-3` went to partition 0 and `event-2` to partition 1. Which of them will a consumer see first?

<details>
<summary>Answers</summary>

1. Then a crash between the two steps would leave a row marked sent that was never published. Nothing would ever retry it: the event is lost, silently. A duplicate can be detected by its event ID; a loss can't be detected at all.
2. Idempotence works within one producer session: the broker drops a retry that carries the same producer ID and sequence number. The replacement relay is a new process, so a new producer with a new ID. Its publish of `event-1` is, to Kafka, a different record.
3. The second relay's `SELECT ... FOR UPDATE` waits on the first one's lock. If the first commits, the row is no longer unsent and the second moves on to the next row (or finds none). They can't publish it at the same time. A crash can still produce a duplicate later, exactly as in step 5, which is why consumers deduplicate anyway.
4. Kafka doesn't say. Order is only defined within a partition, and these are in different partitions. That's fine here because they're about different jobs. Lesson 04 shows a consumer reading partition 0 first.

</details>

This proves an event committed to the outbox is published even if the relay dies, that the price is a possible duplicate at the next offset with the same event ID, and that one job's events stay in one partition, in order. It doesn't prove anything about consuming them: lesson 04 does that.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `relay` hangs, then `context deadline exceeded` | Kafka advertises an address your host can't reach | Check `KAFKA_ADVERTISED_LISTENERS` says `PLAINTEXT://127.0.0.1:9092` and the port is published as `127.0.0.1:9092:9092` |
| `create topic: ... UNKNOWN_TOPIC_OR_PARTITION` or `relay` fails on an unknown topic | `init` hasn't run with Kafka set, or `STREAMS_TOPIC` changed | Run `./streams init` with both Kafka variables exported |
| `STREAMS_KAFKA_BROKERS and a valid STREAMS_TOPIC are required` | The Kafka variables aren't set in this shell | Export both again |
| `docker: ... port is already allocated` | Something else uses 9092 | Stop it, or publish another port and change both the `-p` mapping and the advertised address |
| `pending` reaches 0 after a crash | The row was marked sent before publishing | Set `sent_at` only after `publish` returns success |

Read more: Kafka documentation, [Design](https://kafka.apache.org/41/design/design/), the sections on the producer and message delivery semantics, and PostgreSQL documentation, [The locking clause](https://www.postgresql.org/docs/17/sql-select.html#SQL-FOR-UPDATE-SHARE).
