# 01 Commands, events, and versions

> Shared unit: Messaging and resilience · Time: ~5 h · Builds on: 00

## The problem

A message on a queue outlives the code that sent it. That's the point of a broker, and it causes a problem that direct calls don't have. You deploy a new producer that sends a field called `job`, while yesterday's messages, saying `job_id`, are still waiting in the queue, and some producers haven't been upgraded yet. For a while, the worker receives both shapes. If it only understands the new one, the old messages fail; if it only understands the old one, the deploy breaks everything.

There's a second, subtler question: what makes two messages "the same"? A producer that times out waiting for the broker sends the message again. The broker redelivers a message whose worker crashed. Either way the worker sees it twice, and it must do the work **once**. That needs an identity that travels with the message and survives every retry, which the content alone can't provide: two different requests to record the same job are not the same request.

This lesson defines the message format: what a command is, what an event is, how each is identified, and how two versions of a command become one thing inside the worker.

## The mental model

~~~text
 envelope (what travels on the queue)
 {"id":"stable", "kind":"record-job", "version":1, "payload":{"job_id":"job-1"}}   ← old producers
 {"id":"stable", "kind":"record-job", "version":2, "payload":{"job":"job-1"}}      ← new producers
        │                                    │
        │ the command's identity:            │ which payload shape to expect
        │ the same on every retry            ▼
        └────────────── Decode ──────▶ Command{ID: "stable", Job: "job-1"}    one internal form
                                              │ the worker records it, then announces it
                                              ▼
 {"id":"stable:recorded", "kind":"job-recorded", "version":1, "payload":{"job":"job-1"}}   ← the event
~~~

- A **command** asks the receiver to do something ("record job-1"). It can fail, be refused or be retried.
- An **event** records that something happened ("job-1 was recorded"). It's a fact. Other services react to it, but it can't be refused.
- Both carry an **ID** that never changes for that message, however many times it's sent or delivered. The event's ID is derived from the command's (`stable` becomes `stable:recorded`), so whoever receives the event can recognise a duplicate in the same way.
- The **version** says which payload shape to read. It's separate from the ID: the same command can arrive as version 1 or version 2 and still be the same command.

## The pattern

**Identify every message, version its shape, and normalise at the edge.** Give each command an ID chosen by the producer and kept across retries. Put the schema version in the envelope. Decode every supported version into one internal type as soon as the message arrives, so nothing past the decoder knows there ever were two shapes. Refuse versions you don't support, rather than guessing.

## Build it

### Step 1: Start the module

Create `go.mod`. The module uses two libraries: **pgx**, the PostgreSQL driver from Core 03, and **amqp091-go**, RabbitMQ's official Go client. (AMQP 0-9-1 is the protocol RabbitMQ speaks.)

<!-- file: go.mod -->
~~~text
module switchyard/messaging

go 1.26.6

require (
	github.com/jackc/pgx/v5 v5.11.0
	github.com/rabbitmq/amqp091-go v1.15.0
)

require (
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	golang.org/x/sync v0.17.0 // indirect
	golang.org/x/text v0.29.0 // indirect
)
~~~

Create `go.sum`, which records the exact checksum of every dependency, so a build anywhere uses byte-for-byte the same code:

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
github.com/pmezard/go-difflib v1.0.0 h1:4DBwDE0NGyQoBHbLQYPwSUPoCMWR5BEzIk/f1lZbAQM=
github.com/pmezard/go-difflib v1.0.0/go.mod h1:iKH77koFhYxTK1pcRnkKkqfTogsbg7gZNVY4sRDYZ/4=
github.com/rabbitmq/amqp091-go v1.15.0 h1:LEQL4/yp48/Wigt6A6XOu18RQRo8ZHtB5I/KZJn+gkw=
github.com/rabbitmq/amqp091-go v1.15.0/go.mod h1:Hy4jKW5kQART1u+JkDTF9YYOQUHXqMuhrgxOEeS7G4o=
github.com/stretchr/objx v0.1.0/go.mod h1:HFkY916IF+rwdDfMAkV7OtwuqBVzrE8GR6GFx+wExME=
github.com/stretchr/testify v1.3.0/go.mod h1:M5WIy9Dh21IEIfnGCwXGc5bZfKNJtfHm1UVUgZn+9EI=
github.com/stretchr/testify v1.7.0/go.mod h1:6Fq8oRcR53rry900zMqJjRRixrwX3KX962/h/Wwjteg=
github.com/stretchr/testify v1.11.1 h1:7s2iGBzp5EwR7/aIZr8ao5+dra3wiQyKjjFuvgVKu7U=
github.com/stretchr/testify v1.11.1/go.mod h1:wZwfW3scLgRK+23gO65QZefKpKQRnfz6sD981Nm4B6U=
go.uber.org/goleak v1.3.0 h1:2K3zAYmnTNqV73imy9J1T3WC+gmCePx2hEGkimedGto=
go.uber.org/goleak v1.3.0/go.mod h1:CoHD4mav9JJNrW/WLlf7HGZPjdw8EucARQHekz1X6bE=
golang.org/x/sync v0.17.0 h1:l60nONMj9l5drqw6jlhIELNv9I0A4OFgRsG9k2oT9Ug=
golang.org/x/sync v0.17.0/go.mod h1:9KTHXmSnoGruLpwFjVSX0lNNA75CykiMECbovNTZqGI=
golang.org/x/text v0.29.0 h1:1neNs90w9YzJ9BocxfsQNHKuAT4pkghyXc4nhZ6sJvk=
golang.org/x/text v0.29.0/go.mod h1:7MhJOA9CD2qZyOKYazxdYMF85OwPdEr9jTtBpO7ydH4=
gopkg.in/check.v1 v0.0.0-20161208181325-20d25e280405/go.mod h1:Co6ibVJAznAaIkqp8huTwlJQCZ016jof/cbN4VW5Yz0=
gopkg.in/yaml.v3 v3.0.0-20200313102051-9f266ea9e77c/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
gopkg.in/yaml.v3 v3.0.1 h1:fxVm/GzAzEWqLHuvctI91KS9hhNmmWOoWu0XTYJS7CA=
gopkg.in/yaml.v3 v3.0.1/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
~~~

You'd normally let `go mod tidy` write these. Typing them out here pins the exact versions the lessons were captured with.

### Step 2: Decode both versions into one command

**Your turn.** Create `internal/contract/message.go`, package `contract`, with:

- `Command{ID, Job string}`, the one internal form;
- `Decode(raw []byte) (Command, error)`, which accepts the envelope above with kind `record-job`, reads the job from `job_id` in version 1 and from `job` in version 2, and refuses anything else: bodies over 64 KiB, missing or over-long IDs and jobs, other kinds, other versions;
- `Recorded(Command) []byte`, which builds the `job-recorded` event, with ID `<command ID>:recorded`.

<details>
<summary>Hint</summary>

Decode the envelope first, with the payload left as `json.RawMessage` (raw bytes, decoded later). Then `switch e.Version` and decode the payload into a small struct with the right field tag for that version.

</details>

<details>
<summary>The answer</summary>

Create `internal/contract/message.go`.

<!-- file: internal/contract/message.go -->
~~~go
// Package contract turns both supported wire versions into one command.
package contract

import (
	"encoding/json"
	"errors"
)

type Command struct{ ID, Job string }

type envelope struct {
	ID      string          `json:"id"`
	Kind    string          `json:"kind"`
	Version int             `json:"version"`
	Payload json.RawMessage `json:"payload"`
}

func Decode(raw []byte) (Command, error) {
	var e envelope
	if len(raw) > 65536 || json.Unmarshal(raw, &e) != nil || e.ID == "" || len(e.ID) > 128 || e.Kind != "record-job" {
		return Command{}, errors.New("invalid command envelope")
	}
	var job string
	switch e.Version {
	case 1:
		var p struct {
			Job string `json:"job_id"`
		}
		if err := json.Unmarshal(e.Payload, &p); err != nil {
			return Command{}, err
		}
		job = p.Job
	case 2:
		var p struct {
			Job string `json:"job"`
		}
		if err := json.Unmarshal(e.Payload, &p); err != nil {
			return Command{}, err
		}
		job = p.Job
	default:
		return Command{}, errors.New("unsupported command schema")
	}
	if job == "" || len(job) > 128 {
		return Command{}, errors.New("invalid job identity")
	}
	return Command{ID: e.ID, Job: job}, nil
}

func Recorded(command Command) []byte {
	p, _ := json.Marshal(struct {
		Job string `json:"job"`
	}{command.Job})
	raw, _ := json.Marshal(envelope{command.ID + ":recorded", "job-recorded", 1, p})
	return raw
}
~~~

</details>

- `json.RawMessage` keeps the payload as unparsed bytes inside the envelope, so the version can be read **before** deciding how to parse the rest.
- Each version has its own little struct, with the JSON tag of that version's field: `job_id` for 1, `job` for 2. Both feed the same `job` variable, and from there on, nothing knows which version arrived.
- `default: return ... "unsupported command schema"` refuses a version 99 outright. A worker that guessed at an unknown shape could record the wrong job. Lesson 04 sends these refusals somewhere a person can look at them.
- The limits (64 KiB, 128-byte IDs and jobs) cap what a single message can make the worker allocate or store, as lesson 04 of Core 08 did for HTTP bodies.
- `Recorded` writes the event in its own envelope, with the derived ID and its own version 1, independent of which command version arrived.

### Step 3: Test that both versions mean the same

Create `internal/contract/message_test.go`:

<!-- file: internal/contract/message_test.go -->
~~~go
package contract

import "testing"

func TestBothVersionsNormalize(t *testing.T) {
	for _, raw := range []string{
		`{"id":"cmd","kind":"record-job","version":1,"payload":{"job_id":"job"}}`,
		`{"id":"cmd","kind":"record-job","version":2,"payload":{"job":"job"}}`,
	} {
		got, err := Decode([]byte(raw))
		if err != nil || got != (Command{"cmd", "job"}) {
			t.Fatalf("got %+v %v", got, err)
		}
	}
	if _, err := Decode([]byte(`{"id":"cmd","kind":"record-job","version":99,"payload":{"job":"job"}}`)); err == nil {
		t.Fatal("accepted unsupported version")
	}
	t.Log("two command versions normalize to the same effect")
}
~~~

~~~bash
go test -race -count=1 -v ./internal/contract
~~~

<!-- run: go test -race -count=1 -v ./internal/contract -->

~~~text
=== RUN   TestBothVersionsNormalize
    message_test.go:18: two command versions normalize to the same effect
--- PASS: TestBothVersionsNormalize (0.00s)
PASS
ok  	switchyard/messaging/internal/contract	1.026s
~~~

The first time you run it, Go downloads the two libraries and their dependencies, checking each against `go.sum`. The test feeds the same command as version 1 and as version 2, requires the identical `Command` from both, and requires version 99 to be refused.

Lesson 04 runs both versions through a real broker and worker: version 1, then version 2 of the same command, leave exactly **one** recorded job, and the version 99 command ends up in the dead-letter queue, unprocessed.

## Check it

1. A producer sends command `stable` for `job-1` as version 1, times out, upgrades, and resends it as version 2. Should the worker do the work twice? What makes that decision possible?
2. Why is the event's ID derived from the command's, instead of being a fresh random ID?
3. You need a version 3 that adds an optional `priority` field. What changes in `Decode`, and what must happen before producers start sending version 3?

<details>
<summary>Answers</summary>

1. No: it's the same command, `stable`, and the version only changed its shape. `Decode` turns both into `Command{ID: "stable", Job: "job-1"}`, and lesson 03 keys the stored effect on that ID.
2. If the worker crashes after publishing the event and the command is redelivered, it publishes the event again. With a derived ID, both copies are `stable:recorded`, and a consumer can see they're the same event. A fresh random ID would make a duplicate look like a new event.
3. A `case 3:` with its own payload struct, and a `priority` field on `Command` (with a default for versions 1 and 2). Workers that understand version 3 must be deployed **everywhere** before any producer sends it. Otherwise old workers refuse version 3 messages as unsupported.

</details>

This proves two shapes of one command decode to the same value, and an unknown shape is refused. It doesn't prove anything about delivery: there's no broker yet. Lesson 02 adds RabbitMQ.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `missing go.sum entry for module providing package` | `go.sum` is incomplete or mistyped | Copy it exactly, or run `go mod tidy` |
| `verifying ...: checksum mismatch` | A changed line in `go.sum` | Copy it exactly; never edit checksums by hand |
| Version 1 decodes with an empty job | The version 1 struct's tag isn't `json:"job_id"` | Match each version's field name exactly |
| `invalid command envelope` for a message that looks fine | Wrong `kind`, an empty or over-long ID, or over 64 KiB | Send `kind: "record-job"` and a short ID |
| An unknown version is processed anyway | `Decode` has no `default` refusal | Refuse every version you don't explicitly support |

Read more: Martin Fowler, ["What do you mean by 'Event-Driven'?"](https://martinfowler.com/articles/201701-event-driven.html), and the Go documentation for [`json.RawMessage`](https://pkg.go.dev/encoding/json#RawMessage).
