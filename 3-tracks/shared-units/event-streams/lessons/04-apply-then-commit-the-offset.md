# 04 Apply the event, then commit its offset

> Shared unit: Event streams · Time: ~6 h · Builds on: 03

## The problem

The log now holds four records: `event-1` twice, `event-2` and `event-3`. A **projector** reads them and keeps a count per job in PostgreSQL. The right answer is `job-a: 2, job-b: 1`.

A Kafka consumer keeps its place by **committing an offset**: it tells Kafka "I'm done up to here", and a restarted consumer resumes from there. Like the relay, that's two systems: the count in PostgreSQL and the offset in Kafka. Again the order decides what a crash costs:

- **Commit the offset first, then update the count.** A crash in between and the restarted consumer resumes *after* that record. The update never happens: a lost event.
- **Update the count first, then commit the offset.** A crash in between and the restarted consumer reads that record **again**. Unless it can tell, it counts it twice.

So the projector updates first, and has to recognise a record it has already applied. It also has to cope with the relay's duplicate from lesson 03, which is a *different* record (another offset) carrying the *same* event. One mechanism handles both: remember every event ID applied, in the same transaction as the count.

## The mental model

~~~text
Kafka: fetch one record
PostgreSQL, one transaction:
    INSERT INTO event_inbox (projection, event_id)   new?  → count + 1
                                                     seen? → change nothing
COMMIT
              ← crash here: count committed, offset not
Kafka: commit this record's offset
~~~

The **inbox** is the mirror image of the outbox. The outbox makes "change + event to send" one transaction on the way out. The inbox makes "event received + change" one transaction on the way in.

## The pattern

**Claim the event ID and apply its effect in one transaction, then commit the offset.** The claim is an insert into a table whose primary key is `(projection, event_id)`. If the insert does nothing, the event was already applied: skip the effect. Turn off automatic offset commits, so offsets only move after that transaction has committed.

Consumers that read together share a **consumer group**: Kafka gives each member some of the partitions and stores the group's committed offset per partition. A group's name is its identity. A new group has no offsets and starts from the beginning of the retained log (lesson 05 uses that).

## Build it

### Step 1: The projection

Create `internal/store/project.go`:

<!-- file: internal/store/project.go -->
~~~go
package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5/pgxpool"
	"switchyard/streams/internal/event"
)

// Apply claims an event for this projection and updates the count atomically.
func Apply(ctx context.Context, db *pgxpool.Pool, projection string, e event.Event) (bool, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)

	claim, err := tx.Exec(ctx, `INSERT INTO event_inbox (projection, event_id, job_id)
VALUES ($1, $2, $3) ON CONFLICT (projection, event_id) DO NOTHING`, projection, e.ID, e.Job)
	if err != nil {
		return false, err
	}
	if claim.RowsAffected() == 0 {
		var job string
		if err := tx.QueryRow(ctx, "SELECT job_id FROM event_inbox WHERE projection = $1 AND event_id = $2", projection, e.ID).Scan(&job); err != nil {
			return false, err
		}
		if job != e.Job {
			return false, errors.New("inbox event ID has a different job")
		}
		return false, tx.Commit(ctx)
	}

	if _, err := tx.Exec(ctx, `INSERT INTO job_counts (projection, job_id, total)
VALUES ($1, $2, 1) ON CONFLICT (projection, job_id)
DO UPDATE SET total = job_counts.total + 1`, projection, e.Job); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}

func Snapshot(ctx context.Context, db *pgxpool.Pool, projection string) (map[string]int64, error) {
	rows, err := db.Query(ctx, "SELECT job_id, total FROM job_counts WHERE projection = $1", projection)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	counts := make(map[string]int64)
	for rows.Next() {
		var job string
		var total int64
		if err := rows.Scan(&job, &total); err != nil {
			return nil, err
		}
		counts[job] = total
	}
	return counts, rows.Err()
}
~~~

- `Apply` takes a **projection** name as well as the event. The same database can hold several read models side by side (lesson 05 builds a second), so both the inbox key and the counts are per projection.
- `INSERT INTO event_inbox ... ON CONFLICT (projection, event_id) DO NOTHING` is the claim. `RowsAffected() == 0` means this projection already has this event.
- On a repeat it checks the stored job. A matching job is a harmless repeat: commit and return `false`, "not applied". A different job means two events share an ID, which is a producer bug: return an error and change nothing.
- On a new event it adds 1 to the job's count: `INSERT ... ON CONFLICT ... DO UPDATE SET total = job_counts.total + 1` creates the row at 1 the first time and increments it after. Then it commits, and the claim and the increment become permanent together.
- `Snapshot` reads a projection's counts into a map.

### Step 2: The consumer settings

The consumer half of `internal/stream/kafka.go` arrived in lesson 03. Here's what it does.

`Consumer` builds a group member:

- `ConsumerGroup(group)` and `ConsumeTopics(topic)`: join this group, reading this topic.
- `ConsumeResetOffset(kgo.NewOffset().AtStart())`: if the group has no committed offset for a partition, start at the oldest retained record. Without it, a new group starts at the *end* and sees only new records.
- `DisableAutoCommit()`: the client never commits offsets on its own schedule. Only `CommitRecords`, called explicitly, moves them.
- `BlockRebalanceOnPoll()`: when members join or leave, Kafka **rebalances**, moving partitions between members. This setting holds a rebalance off between a poll and `AllowRebalance()`, so a partition can't be taken away while its record is half-processed.
- The two timeouts say how long a silent member is still considered alive (10 s), and how long a rebalance may take (45 s).

`ConsumeOne` processes exactly one record:

1. `PollRecords(ctx, 1)` fetches at most one record. An empty fetch calls `AllowRebalance()` and polls again; an error does the same and returns.
2. `defer client.AllowRebalance()` releases the rebalance hold however the function ends.
3. `apply` runs with an 8-second deadline. If it fails, `ConsumeOne` returns the error **without committing**, so the record will be read again. The projector stops rather than skipping ahead: skipping would lose that event.
4. Only after `apply` succeeds does `CommitRecords` commit the record's offset.

### Step 3: The complete command

Replace `cmd/streams/main.go` with the final version. It adds `project` and `snapshot`:

<!-- file: cmd/streams/main.go -->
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
		return errors.New("choose init, record, pending, relay, project, or snapshot")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	id := flags.String("id", "", "stable event ID")
	job := flags.String("job", "", "job ID")
	group := flags.String("group", "job-counts-v1", "group and read model name")
	limit := flags.Int("limit", 1, "maximum number of records to relay or project")
	crash := flags.Bool("crash", false, "lab: exit across the selected commit boundary")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 || *limit < 1 || *limit > 100 || !event.ValidName(*group) {
		return errors.New("invalid argument, limit, or group")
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
	case "snapshot":
		counts, err := store.Snapshot(ctx, db, *group)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(counts)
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
	case "project":
		client, err := stream.Consumer(brokers, topic, *group)
		if err != nil {
			return err
		}
		defer client.Close()
		for range *limit {
			err := stream.ConsumeOne(ctx, client, func(ctx context.Context, record *kgo.Record) error {
				e, err := event.Decode(record.Key, record.Value)
				if err != nil {
					return err
				}
				applied, err := store.Apply(ctx, db, *group, e)
				if err != nil {
					return err
				}
				fmt.Printf("received id=%s partition=%d offset=%d applied=%t\n", e.ID, record.Partition, record.Offset, applied)
				if *crash {
					os.Exit(71)
				}
				return nil
			})
			if err != nil {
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

What's new since lesson 03:

- **`-group`** names both the Kafka consumer group *and* the projection in PostgreSQL, default `job-counts-v1`. One flag for both is deliberate, and lesson 05 shows why.
- `snapshot -group NAME` prints that projection's counts as JSON. It only needs PostgreSQL.
- `project` joins the group and handles `-limit` records, one `ConsumeOne` at a time. For each record it decodes the event (lesson 01's key check runs here), applies it, and prints the event ID, the partition, the offset and whether it was applied.
- **`-crash`** on `project` exits with status 71 right after `Apply` has committed, and before `ConsumeOne` can commit the offset. That's the window from the mental model.

~~~bash
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: go vet ./... && go test -race -count=1 ./... -->

### Step 4: Crash the projector in the window

With both containers from lesson 03 still running, build and run one projector in the group `live`, with the crash switch:

~~~bash
go build -o streams ./cmd/streams
./streams project -group live -crash; echo "exit $?"
./streams snapshot -group live
~~~

~~~text
received id=event-3 partition=0 offset=0 applied=true
exit 71
{"job-b":1}
~~~

It started with partition 0, `job-b`'s, not with `event-1`. Kafka hands out records from different partitions in no promised order, so your run may start with partition 1 instead. Everything below still holds; only the order of lines changes. The count was committed (`job-b: 1`), and then the process died. Ask Kafka where the group stands:

~~~bash
k kafka-consumer-groups.sh --bootstrap-server localhost:19092 --describe --group live
~~~

~~~text
GROUP           TOPIC              PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG             CONSUMER-ID                              HOST            CLIENT-ID
live            switchyard-history 1          -               3               -               kgo-2b9698e5-0152-4c70-9b53-9ad580993265 /172.17.0.1     kgo
live            switchyard-history 2          -               0               -               kgo-2b9698e5-0152-4c70-9b53-9ad580993265 /172.17.0.1     kgo
live            switchyard-history 0          -               1               -               kgo-2b9698e5-0152-4c70-9b53-9ad580993265 /172.17.0.1     kgo
~~~

`CURRENT-OFFSET` is `-` for every partition: the group has committed **nothing**. `LOG-END-OFFSET` is where each partition's next record will go: 3 in partition 1, 1 in partition 0, 0 in the empty partition 2. The dead member still appears until its 10-second session times out. Start a replacement and let it handle two records:

~~~bash
./streams project -group live -limit 2
./streams snapshot -group live
~~~

~~~text
received id=event-3 partition=0 offset=0 applied=false
received id=event-1 partition=1 offset=0 applied=true
{"job-a":1,"job-b":1}
~~~

The replacement read partition 0 offset 0 **again**, the same record, and the inbox recognised `event-3`: `applied=false`, and `job-b` stayed at 1. Then it applied `event-1`. Now the offsets are committed:

~~~bash
k kafka-consumer-groups.sh --bootstrap-server localhost:19092 --describe --group live
~~~

~~~text
Consumer group 'live' has no active members.

GROUP           TOPIC              PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG             CONSUMER-ID     HOST            CLIENT-ID
live            switchyard-history 1          1               3               2               -               -               -
live            switchyard-history 0          1               1               0               -               -               -
~~~

A committed offset is the **next** record to read, so partition 1 at 1 means "offset 0 is done". **Lag** is how far behind the group is: 2 records still to read in partition 1, none in partition 0. Handle them:

~~~bash
./streams project -group live -limit 2
./streams snapshot -group live
~~~

~~~text
received id=event-1 partition=1 offset=1 applied=false
received id=event-2 partition=1 offset=2 applied=true
{"job-a":2,"job-b":1}
~~~

Offset 1 is the relay's duplicate from lesson 03: a different record, the same event, and `applied=false`. The count is right: `job-a: 2, job-b: 1`, from four records, one reread and one duplicate. Look at the tables:

~~~bash
psql -c 'SELECT * FROM event_inbox ORDER BY projection, event_id' -c 'SELECT * FROM job_counts ORDER BY projection, job_id'
~~~

~~~text
 projection | event_id | job_id 
------------+----------+--------
 live       | event-1  | job-a
 live       | event-2  | job-a
 live       | event-3  | job-b
(3 rows)

 projection | job_id | total 
------------+--------+-------
 live       | job-a  |     2
 live       | job-b  |     1
(2 rows)
~~~

Three inbox rows, one per event applied, and the counts they produced.

## Break it

Make a copy of the module and break the claim, so a repeated event ID updates the inbox row instead of doing nothing. In `internal/store/project.go`, change `ON CONFLICT (projection, event_id) DO NOTHING` to:

~~~sql
ON CONFLICT (projection, event_id) DO UPDATE SET job_id = EXCLUDED.job_id
~~~

An update counts as an affected row, so `RowsAffected()` is now 1 for a repeat too. Build it as `streams-nodedup` and read all four records into a new group:

~~~bash
./streams-nodedup project -group nodedup -limit 4
./streams snapshot -group nodedup
~~~

~~~text
received id=event-3 partition=0 offset=0 applied=true
received id=event-1 partition=1 offset=0 applied=true
received id=event-1 partition=1 offset=1 applied=true
received id=event-2 partition=1 offset=2 applied=true
{"job-a":3,"job-b":1}
~~~

The relay's duplicate counted twice: `job-a: 3`. Nothing failed, and no error was logged. This is the bug the gate's negative control plants in lesson 06. Leave both containers running for lesson 05.

## Check it

1. Swap the order in `ConsumeOne`, committing the offset and then calling `apply`, and crash in between. What does the count say after a restart?
2. Why does the inbox key include the projection, not just the event ID?
3. The replacement projector read `event-3` at partition 0 offset 0 again, and later `event-1` at partition 1 offset 1. Both were `applied=false`. What's different about how those two repeats arose?
4. A topic has 3 partitions and a group has 5 members. How many members get records?

<details>
<summary>Answers</summary>

1. The restarted consumer resumes after the committed offset, so it never reads that record again, and its effect never happened. The count is one short, for good, with no error anywhere.
2. Several read models share the tables. If the key were only the event ID, a second projection (lesson 05's rebuild) would find every event already claimed by the first and count nothing.
3. The first is a **reread**: the same record, same offset, read again because its offset was never committed (the projector crash). The second is a **duplicate**: a different record at a different offset carrying the same event, because the relay published it twice. The inbox handles both the same way because it keys on the event ID, not the position.
4. Three. Each partition goes to one member of a group, so two members sit idle. Partitions are the unit of parallelism: to run more consumers in parallel, a topic needs more partitions.

</details>

This proves a crash between the database commit and the offset commit leads to a reread, not a double count, and that the relay's duplicate is absorbed too. It doesn't prove a rebuilt read model gives the same answer: lesson 05 does that.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `project` waits 40 s, then `poll Kafka: context deadline exceeded` | The group has already read everything, or `-limit` is more than the records left | Check the group's lag with `kafka-consumer-groups.sh --describe`; ask for fewer records |
| A new group reads nothing old | The consumer starts at the end | Keep `ConsumeResetOffset(kgo.NewOffset().AtStart())` |
| The count is too high after a restart | The claim doesn't stop the increment | Increment only when the inbox insert affected a row |
| The count is too low after a crash | The offset is committed before the transaction | Call `CommitRecords` only after `apply` returns |
| `partition key differs from the job in the payload` | A record was published with the wrong key | Publish with the outbox's `job_id` as the key (lesson 03) |

Read more: Kafka documentation, [Design](https://kafka.apache.org/41/design/design/), the sections on consumer position and delivery semantics, and the franz-go documentation for [`BlockRebalanceOnPoll`](https://pkg.go.dev/github.com/twmb/franz-go@v1.22.1/pkg/kgo#BlockRebalanceOnPoll).
