# 01 Name the event and its partition key

> Shared unit: Event streams · Time: ~3 h · Builds on: 00

## The problem

Here is a log a consumer could receive. Three records, read in this order:

~~~text
partition 1, offset 0:  {"id": "event-1", "job": "job-a", ...}
partition 1, offset 1:  {"id": "event-1", "job": "job-a", ...}
partition 1, offset 2:  {"id": "event-2", "job": "job-a", ...}
~~~

How many things happened to `job-a`: three, or two?

If you count records, three. But the first two are the same business event, `event-1`, published twice. That's exactly what happens when a publisher crashes after Kafka accepted a record but before it could note "done", and a replacement publishes it again. You'll cause that crash in lesson 03. The right answer is two, and the only way a consumer can know is if every event carries an identity that **stays the same on every retry**.

Notice what doesn't work as that identity: the record's position. The two copies of `event-1` are at offsets 0 and 1, which are different positions in the log. Kafka assigns positions when a record arrives; it knows nothing about which records mean the same thing. And the content alone isn't enough either: two genuinely different events about the same job can look identical.

So an event needs two kinds of name, and this lesson is about keeping them apart.

## The mental model

~~~text
event ID   event-1                          chosen by the producer, same on every retry
job key    job-a                            chosen by the producer, picks the partition
location   topic / partition / offset       assigned by Kafka when the record is stored
~~~

The Kafka words you need:

- A **topic** is a named log, here `switchyard-history`. Producers append records to it; consumers read from it.
- A topic is split into **partitions**, separate logs that can live on different brokers so the topic can grow. Each partition is ordered: records come out in the order they went in.
- An **offset** is a record's position within its partition: 0, 1, 2, and so on. Offsets are per partition, so partition 0 and partition 1 each have an offset 0.
- Every record can have a **key**. Kafka's default partitioner hashes the key to choose the partition, so all records with the same key land in the same partition, **in order**. Records with different keys can land anywhere, and Kafka promises nothing about their order relative to each other.

That's why the job ID is the key: everything that happens to one job stays in one partition, in the order it was published.

## The pattern

**Give every event a stable business ID, use the entity it describes as the key, and validate both on the way in.** The event ID comes from the producer and never changes on a retry. The key comes from the event itself (the job), so the consumer can check that the record it received was keyed correctly. The format carries a **kind** and a **version** so it can change later without confusing old consumers, as you did with commands in the Messaging unit.

One rule follows from hashing keys to partitions: **keep the partition count fixed.** If you add partitions later, the same key can hash to a different partition, and a job's new events can overtake its old ones. This lab creates its topic with three partitions and never changes it.

## Build it

### Step 1: Start the module and pin the clients

This unit uses two client libraries: **pgx** for PostgreSQL, which you used in Core 03 and the Messaging unit, and **franz-go** for Kafka. Pinning exact versions means your build matches the lessons' output. Create `go.mod`:

<!-- file: go.mod -->
~~~go
module switchyard/streams

go 1.26.6

require (
	github.com/jackc/pgx/v5 v5.11.0
	github.com/twmb/franz-go v1.22.1
	github.com/twmb/franz-go/pkg/kadm v1.19.0
)

require (
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	github.com/klauspost/compress v1.20.0 // indirect
	github.com/pierrec/lz4/v4 v4.1.30 // indirect
	github.com/twmb/franz-go/pkg/kmsg v1.14.0 // indirect
	golang.org/x/sync v0.17.0 // indirect
	golang.org/x/text v0.29.0 // indirect
)
~~~

- `module switchyard/streams` names the module; imports inside it start with that path.
- The first `require` block lists the libraries this code imports directly: pgx, franz-go, and franz-go's admin package `kadm` (lesson 03 uses it to create the topic).
- The second block, marked `// indirect`, is what those libraries need in turn.

Now the checksums. `go.sum` records a cryptographic hash of every module version, so a download that's been tampered with, or simply changed, fails the build instead of running. Create `go.sum`:

<!-- file: go.sum -->
~~~text
github.com/davecgh/go-spew v1.1.0/go.mod h1:J7Y8YcW2NihsgmVo/mv3lAwl/skON4iLHjSsI+c5H38=
github.com/davecgh/go-spew v1.1.1 h1:vj9j/u1bqnvCEfJOwUhtlOARqs3+rkHYY13jYWTU97c=
github.com/davecgh/go-spew v1.1.1/go.mod h1:J7Y8YcW2NihsgmVo/mv3lAwl/skON4iLHjSsI+c5H38=
github.com/jackc/pgpassfile v1.0.0 h1:/6Hmqy13Ss2zCq62VdNG8tM1wchn8zjSGOBJ6icpsIM=
github.com/jackc/pgpassfile v1.0.0/go.mod h1:CEx0iS5ambNFdcRtxPj5JhEz+xB6uRky5eyVu/W2HEg=
github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 h1:iCEnooe7UlwOQYpKFhBabPMi4aNAfoODPEFNiAnClxo=
github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761/go.mod h1:5TJZWKEWniPve33vlWYSoGYefn3gLQRzjfDlhSJ9ZKM=
github.com/jackc/pgx/v5 v5.11.0 h1:IzBBtyK9AHqf98cctWFifYSci2hgQR/cd56wB4p+ogg=
github.com/jackc/pgx/v5 v5.11.0/go.mod h1:mal1tBGAFfLHvZzaYh77YS/eC6IX9OWbRV1QIIM0Jn4=
github.com/jackc/puddle/v2 v2.2.2 h1:PR8nw+E/1w0GLuRFSmiioY6UooMp6KJv0/61nB7icHo=
github.com/jackc/puddle/v2 v2.2.2/go.mod h1:vriiEXHvEE654aYKXXjOvZM39qJ0q+azkZFrfEOc3H4=
github.com/klauspost/compress v1.20.0 h1:a3C1ke2ohxFymNlb2HWAHjDeKCI90scRskErZkR0ezA=
github.com/klauspost/compress v1.20.0/go.mod h1:LUdAzn7YLVvxLpc7y3V1m40wESHTgc1422pwwBSKYuI=
github.com/pierrec/lz4/v4 v4.1.30 h1:cchX8N2DVP668WkElI9QMwVyoNabLkq1LofDHFeIrdg=
github.com/pierrec/lz4/v4 v4.1.30/go.mod h1:EoQMVJgeeEOMsCqCzqFm2O0cJvljX2nGZjcRIPL34O4=
github.com/pmezard/go-difflib v1.0.0 h1:4DBwDE0NGyQoBHbLQYPwSUPoCMWR5BEzIk/f1lZbAQM=
github.com/pmezard/go-difflib v1.0.0/go.mod h1:iKH77koFhYxTK1pcRnkKkqfTogsbg7gZNVY4sRDYZ/4=
github.com/stretchr/objx v0.1.0/go.mod h1:HFkY916IF+rwdDfMAkV7OtwuqBVzrE8GR6GFx+wExME=
github.com/stretchr/testify v1.3.0/go.mod h1:M5WIy9Dh21IEIfnGCwXGc5bZfKNJtfHm1UVUgZn+9EI=
github.com/stretchr/testify v1.7.0/go.mod h1:6Fq8oRcR53rry900zMqJjRRixrwX3KX962/h/Wwjteg=
github.com/stretchr/testify v1.11.1 h1:7s2iGBzp5EwR7/aIZr8ao5+dra3wiQyKjjFuvgVKu7U=
github.com/stretchr/testify v1.11.1/go.mod h1:wZwfW3scLgRK+23gO65QZefKpKQRnfz6sD981Nm4B6U=
github.com/twmb/franz-go v1.22.1 h1:J7Xixbb7k0Itl39eaBot5PIblZh9IL3ZKYgo2yzlf40=
github.com/twmb/franz-go v1.22.1/go.mod h1:b2qISbZgMTJRcIsltVqPz4+Bb2Lw/9bN+/Gd0C07kYw=
github.com/twmb/franz-go/pkg/kadm v1.19.0 h1:5Nx/WWFkpNUi8Z55Skxvn9x5HOCjw+BUntSNB1kLglk=
github.com/twmb/franz-go/pkg/kadm v1.19.0/go.mod h1:emmsx5J7YPU9A7UHcSoz0fBMYVmCcJO2etylJeU0VHU=
github.com/twmb/franz-go/pkg/kmsg v1.14.0 h1:gSxrBEKWl3qnsx3QKWol5OEVujuPmIoDkhMt3didFKM=
github.com/twmb/franz-go/pkg/kmsg v1.14.0/go.mod h1:+DPt4NC8RmI6hqb8G09+3giKObE6uD2Eya6CfqBpeJY=
golang.org/x/sync v0.17.0 h1:l60nONMj9l5drqw6jlhIELNv9I0A4OFgRsG9k2oT9Ug=
golang.org/x/sync v0.17.0/go.mod h1:9KTHXmSnoGruLpwFjVSX0lNNA75CykiMECbovNTZqGI=
golang.org/x/text v0.29.0 h1:1neNs90w9YzJ9BocxfsQNHKuAT4pkghyXc4nhZ6sJvk=
golang.org/x/text v0.29.0/go.mod h1:7MhJOA9CD2qZyOKYazxdYMF85OwPdEr9jTtBpO7ydH4=
gopkg.in/check.v1 v0.0.0-20161208181325-20d25e280405/go.mod h1:Co6ibVJAznAaIkqp8huTwlJQCZ016jof/cbN4VW5Yz0=
gopkg.in/yaml.v3 v3.0.0-20200313102051-9f266ea9e77c/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
gopkg.in/yaml.v3 v3.0.1 h1:fxVm/GzAzEWqLHuvctI91KS9hhNmmWOoWu0XTYJS7CA=
gopkg.in/yaml.v3 v3.0.1/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
~~~

You never write this file by hand in a real project: `go mod tidy` produces it. It's here in full so your build fetches exactly what the lessons used.

### Step 2: The event format

Create `internal/event/event.go`:

<!-- file: internal/event/event.go -->
~~~go
// Package event defines the records stored in the outbox and published to Kafka.
package event

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
)

const recorded = "job-recorded"

var name = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$`)

type Event struct {
	ID      string `json:"id"`
	Job     string `json:"job"`
	Kind    string `json:"kind"`
	Version int    `json:"version"`
}

func New(id, job string) (Event, error) {
	e := Event{ID: id, Job: job, Kind: recorded, Version: 1}
	return e, e.validate()
}

func Decode(key, body []byte) (Event, error) {
	var e Event
	if len(body) > 4096 {
		return Event{}, errors.New("record exceeds 4096 bytes")
	}
	if err := json.Unmarshal(body, &e); err != nil {
		return Event{}, fmt.Errorf("decode record: %w", err)
	}
	if err := e.validate(); err != nil {
		return Event{}, err
	}
	if string(key) != e.Job {
		return Event{}, errors.New("partition key differs from the job in the payload")
	}
	return e, nil
}

func (e Event) validate() error {
	if e.Kind != recorded || e.Version != 1 {
		return errors.New("unsupported event kind or version")
	}
	if !ValidName(e.ID) || !ValidName(e.Job) {
		return errors.New("invalid event or job identity")
	}
	return nil
}

func ValidName(value string) bool { return name.MatchString(value) }
~~~

Reading it top to bottom:

- `recorded` is the only kind this unit uses: `"job-recorded"`. It's unexported (lower case), so other packages can't invent kinds.
- `name` is a regular expression for IDs: 1 to 80 characters of letters, digits, `.`, `_` and `-`, starting with a letter or digit. It rejects spaces, empty strings and anything absurdly long. That matters because these strings become Kafka keys and PostgreSQL rows.
- `Event` has the four fields, with JSON tags so it's written as `{"id": ..., "job": ..., "kind": ..., "version": ...}`.
- `New` is how the **producer** makes an event: it fills in the kind and version itself, so a caller can't get them wrong, and returns the validation result.
- `Decode` is how the **consumer** reads one. It refuses anything over 4 KiB before parsing (a cheap guard against a huge record), parses the JSON, validates the kind, version and names, and then checks the line that matters most here: `string(key) != e.Job`. The record's Kafka key must be the job named inside the event. If it isn't, the record may be in the wrong partition, and per-job ordering can't be trusted, so it's refused rather than quietly counted.
- `validate` holds the rules both sides share: the right kind, version 1, and valid names.
- `ValidName` is exported because the command in lesson 02 uses the same rule for group and topic names.

### Step 3: Test that producer and consumer agree

Create `internal/event/event_test.go`:

<!-- file: internal/event/event_test.go -->
~~~go
package event

import (
	"encoding/json"
	"testing"
)

func TestDecodeChecksKeyAndVersion(t *testing.T) {
	e, err := New("event-1", "job-1")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(e)
	if err != nil {
		t.Fatal(err)
	}
	if decoded, err := Decode([]byte(e.Job), raw); err != nil || decoded != e {
		t.Fatalf("decode = %+v, %v", decoded, err)
	}
	if _, err := Decode([]byte("job-2"), raw); err == nil {
		t.Fatal("accepted the wrong partition key")
	}
	if _, err := Decode([]byte(e.Job), []byte(`{"id":"event-1","job":"job-1","kind":"job-recorded","version":2}`)); err == nil {
		t.Fatal("accepted an unsupported version")
	}
}
~~~

The test builds an event the way the producer does, turns it into JSON, and decodes it the way the consumer does. The round trip must give back the same event. Then it changes **one thing at a time**: the key (`job-2` instead of `job-1`), then the version (`2`). Each must be refused. Changing one property per case means that when a case fails, you know exactly which rule broke.

~~~bash
go test -race -count=1 -v ./internal/event
~~~

<!-- run: go test -race -count=1 -v ./internal/event -->

~~~text
=== RUN   TestDecodeChecksKeyAndVersion
--- PASS: TestDecodeChecksKeyAndVersion (0.00s)
PASS
ok  	switchyard/streams/internal/event	1.037s
~~~

## Break it

Delete the key check, the three lines starting `if string(key) != e.Job`, and run the tests again:

~~~text
--- FAIL: TestDecodeChecksKeyAndVersion (0.00s)
    event_test.go:21: accepted the wrong partition key
FAIL
FAIL	switchyard/streams/internal/event	0.008s
FAIL
~~~

The test catches it: a record keyed `job-2` that says `job-1` inside was accepted. In production nothing would crash. A wrongly keyed record would simply be counted, possibly out of order with that job's other events, in a partition nobody expects it in. Put the three lines back and check that the test passes again.

## Check it

1. A relay publishes `event-1` twice, at partition 1 offsets 0 and 1. Which fields of the two records are equal, and which differ?
2. Why is the job ID the key, rather than the event ID?
3. Someone raises the topic from three partitions to six while the system is running. What can go wrong for one job's events?
4. Why does `Decode` check the size before parsing, rather than after?

<details>
<summary>Answers</summary>

1. The key (`job-a`) and the whole value, including the event ID, are equal. The offset differs, and so does any timestamp Kafka adds. The partition is the same, because the key is the same.
2. The key decides the partition, and only records in the same partition are ordered. Keying by job keeps all of one job's events in order. Keying by event ID would scatter one job's events across partitions, so its event 2 could be read before its event 1.
3. The default partitioner hashes the key modulo the partition count. With six partitions, `job-a` may hash to a different partition than before. Its new events then sit in a different log from its old ones, and a consumer can read a new event before an older one still waiting in the first partition.
4. Parsing allocates memory in proportion to the input. Checking the length first refuses an oversized record for the cost of one comparison, before any of that work.

</details>

This proves the producer and consumer agree on the format, and that a wrongly keyed or unknown-version record is refused. It doesn't prove anything about Kafka yet: there's no broker in this lesson. Lesson 03 shows records with the same key landing in the same partition.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `go: downloading ...` then `verifying ...: checksum mismatch` | `go.sum` was mistyped, or a proxy served different bytes | Copy `go.sum` again exactly; don't edit it by hand |
| `invalid event or job identity` from `New` | An ID with a space, an empty string, or more than 80 characters | Use letters, digits, `.`, `_` and `-` |
| The bad-key case passes validation | The check compares the wrong values, or was removed | Compare the record's **key** with `e.Job` |
| `package switchyard/streams/internal/event is not in std` | You're not in the module directory | `cd ~/blueprint/streams` |

Read more: Kafka documentation, [Introduction](https://kafka.apache.org/41/getting-started/introduction/), the sections on topics, partitions and offsets.
