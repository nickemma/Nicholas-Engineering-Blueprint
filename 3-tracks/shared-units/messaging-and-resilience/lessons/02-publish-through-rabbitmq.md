# 02 Publish through RabbitMQ

> Shared unit: Messaging and resilience · Time: ~5 h · Builds on: 01

## The problem

"I published the message" can mean several things, and only one of them is useful. The client library returned without an error, which may only mean the bytes went into a socket buffer. The broker received them, but kept them in memory, and a broker restart loses them. The broker stored them, but there was no queue by that name, so it **dropped** them, by default without telling anyone. A producer that treats any of these as "sent" will lose messages, and nothing will look wrong.

So publishing has to come with evidence. This lesson sets up the three queues the unit uses and a publisher that reports success only when RabbitMQ has confirmed it **accepted** the message into a queue that will keep it.

## The mental model

~~~text
 producer ── connection (TCP) ── channel ──▶ exchange "" (the default) ──▶ queue named by the routing key
                                   │                                          │
                                   │  publisher confirm: "I have it"           ├─ switchyard.commands (quorum)
                                   │  basic.return: "nowhere to put it" (312)  ├─ switchyard.events
                                   │                                           └─ switchyard.dead
 worker ◀── consume ◀────────────────────────────────────────────────────────────┘
        ── ack: "done, delete it" / reject: "dead-letter it" or "try again"
~~~

| AMQP term | Meaning here |
|---|---|
| **Connection** | One TCP connection to the broker |
| **Channel** | A lightweight session inside a connection; publish and consume happen on a channel |
| **Exchange** | Where a publish goes. The **default exchange** (named `""`) sends each message to the queue whose name equals its routing key |
| **Queue** | Stores messages until a consumer acknowledges them |
| **Durable** queue, **persistent** message | Both survive a broker restart |
| **Publisher confirm** | The broker's acknowledgement to the **producer** that it has taken responsibility for the message |
| **Mandatory** | Asks the broker to send the message **back** if no queue matches, instead of silently dropping it |
| **Consumer acknowledgement** | The **worker** telling the broker a delivery is handled. Lesson 03 is about when to send it |

The two acknowledgements are easy to confuse and do different jobs: the publisher confirm protects the hand-off from producer to broker; the consumer acknowledgement protects the hand-off from broker to worker.

## The pattern

**Count a publish only when the broker confirms it into a durable queue.** Declare durable queues, mark messages persistent, publish with `mandatory` and wait for the confirm, and treat an unroutable return as a failure. Use one channel per sequential publisher, and if a confirm times out, retire that channel: a late confirm could otherwise be mistaken for the next message's.

## Build it

### Step 1: Declare the queues and a confirming publisher

Create `internal/broker/rabbit.go`:

<!-- file: internal/broker/rabbit.go -->
~~~go
package broker

import (
	"context"
	"errors"
	"fmt"

	amqp "github.com/rabbitmq/amqp091-go"
)

const (
	Commands = "switchyard.commands"
	Events   = "switchyard.events"
	Dead     = "switchyard.dead"
)

func Declare(ch *amqp.Channel) error {
	for _, name := range []string{Dead, Events} {
		if _, err := ch.QueueDeclare(name, true, false, false, false, nil); err != nil {
			return err
		}
	}
	_, err := ch.QueueDeclare(Commands, true, false, false, false, amqp.Table{
		"x-queue-type": "quorum", "x-delivery-limit": int32(3),
		"x-dead-letter-exchange": "", "x-dead-letter-routing-key": Dead,
	})
	return err
}

// Publisher is used sequentially. The server sends an unroutable return before
// confirming the publish. Drain it after the confirmation so refusal is visible.
type Publisher struct {
	ch       *amqp.Channel
	returned <-chan amqp.Return
}

func NewPublisher(ch *amqp.Channel) (*Publisher, error) {
	if err := ch.Confirm(false); err != nil {
		return nil, err
	}
	return &Publisher{ch, ch.NotifyReturn(make(chan amqp.Return, 1))}, nil
}

func (p *Publisher) Send(ctx context.Context, queue string, body []byte) error {
	confirmation, err := p.ch.PublishWithDeferredConfirmWithContext(ctx, "", queue, true, false, amqp.Publishing{
		ContentType: "application/json", DeliveryMode: amqp.Persistent, Body: body,
	})
	if err != nil {
		return err
	}
	ok, err := confirmation.WaitContext(ctx)
	if err != nil {
		// A timed-out confirmation can arrive later. Retire this connection
		// path so the next receipt cannot confuse it with a new publish.
		p.ch.Close()
		return err
	}
	if !ok {
		return errors.New("publish was not confirmed")
	}
	select {
	case returned, open := <-p.returned:
		if !open {
			return errors.New("publisher channel closed")
		}
		return fmt.Errorf("message did not route: %d", returned.ReplyCode)
	default:
		return nil
	}
}
~~~

Read `Declare` first:

- `QueueDeclare(name, durable=true, autoDelete=false, exclusive=false, noWait=false, args)` creates the queue if it doesn't exist, or checks it matches if it does. Every process calls it on startup, so whichever starts first, the queues exist.
- The command queue is a **quorum queue** (`x-queue-type: quorum`), RabbitMQ's replicated, durable queue type, designed for data that matters. It's the type that supports the next two arguments.
- `x-delivery-limit: 3` makes the broker count redeliveries of each message, and after the limit, stop retrying it. `x-dead-letter-exchange: ""` and `x-dead-letter-routing-key: switchyard.dead` say where a message goes when it's rejected for good or runs out of retries: to the dead-letter queue, through the default exchange. Lesson 04 uses both.

Then the publisher:

- `ch.Confirm(false)` turns the channel into **confirm mode**: from now on, the broker confirms every publish on it.
- `NotifyReturn` gives a Go channel on which the client delivers **returned** messages, the ones the broker couldn't route.
- `PublishWithDeferredConfirmWithContext(ctx, "", queue, mandatory=true, immediate=false, ...)` publishes to the default exchange with the queue name as routing key, `mandatory` set, and `DeliveryMode: amqp.Persistent`. It returns a handle to wait on.
- `confirmation.WaitContext(ctx)` waits for the broker's confirm or the deadline. On a timeout it closes the channel, because the broker may still confirm that message later, and a later `Send` on the same channel must not mistake it for its own.
- RabbitMQ sends a return **before** the confirm for the same message. So after the confirm, a non-blocking check of the return channel tells you whether the message was confirmed **and** routed, or confirmed and dropped.

~~~bash
go test -race -count=1 ./internal/broker
~~~

<!-- run: go test -race -count=1 ./internal/broker -->

~~~text
?   	switchyard/messaging/internal/broker	[no test files]
~~~

It compiles. There's no unit test, because none of this means anything without a real broker. So start one.

### Step 2: Watch a publish routed, and one refused

Start a disposable RabbitMQ, reachable only from this machine on a random port:

~~~bash
docker run -d --name lab-rabbit --user 999:999 -p 127.0.0.1::5672 \
  -e RABBITMQ_DEFAULT_USER=lab -e RABBITMQ_DEFAULT_PASS=lab rabbitmq:4-management
until docker exec lab-rabbit rabbitmq-diagnostics -q check_running; do sleep 1; done
export MESSAGING_AMQP_URL="amqp://lab:lab@$(docker port lab-rabbit 5672/tcp)/"
~~~

`docker port` prints the host address Docker picked, such as `127.0.0.1:32768`. Now a throwaway program that publishes once to a real queue and once to a misspelled one. Create `cmd/try-route/main.go`:

~~~go
package main

import (
	"context"
	"fmt"
	"os"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"
	"switchyard/messaging/internal/broker"
)

func main() {
	conn, err := amqp.Dial(os.Getenv("MESSAGING_AMQP_URL"))
	if err != nil {
		panic(err)
	}
	defer conn.Close()
	ch, err := conn.Channel()
	if err != nil {
		panic(err)
	}
	if err := broker.Declare(ch); err != nil {
		panic(err)
	}
	p, err := broker.NewPublisher(ch)
	if err != nil {
		panic(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, queue := range []string{broker.Events, "switchyard.typo"} {
		err := p.Send(ctx, queue, []byte(`{"probe":true}`))
		fmt.Printf("send to %-16s -> %v\n", queue, err)
	}
}
~~~

~~~bash
go run ./cmd/try-route
sleep 6 && docker exec lab-rabbit rabbitmqctl -q list_queues name durable type arguments
~~~

~~~text
send to switchyard.events -> <nil>
send to switchyard.typo  -> message did not route: 312
name	durable	type	arguments
switchyard.commands	true	quorum	[{"x-queue-type","quorum"},{"x-delivery-limit",3},{"x-dead-letter-exchange",[]},{"x-dead-letter-routing-key","switchyard.dead"}]
switchyard.dead	true	classic	[{"x-queue-type","classic"}]
switchyard.events	true	classic	[{"x-queue-type","classic"}]
~~~

The first publish was confirmed and routed: `nil`. The second was **also** confirmed by the broker, which had taken it, found no queue called `switchyard.typo`, and sent it back with reply code **312, NO_ROUTE**. Without `mandatory` and the return check, both publishes would have looked identical to the producer, and the second message would simply be gone. The queue listing shows the three queues as declared, durable, with the command queue's arguments. (RabbitMQ refreshes its statistics every few seconds; the `sleep` gives it time.)

Delete the throwaway program, `rm -r cmd/try-route`, and the broker, `docker rm -fv lab-rabbit`. From lesson 03 on, the unit's own command-line tool does the publishing.

## Check it

1. Name the two different acknowledgements in this design. What does each prove, and to whom?
2. A `Send` times out waiting for its confirm. Did the message reach the queue? What should the producer do next?
3. Why is the command queue a quorum queue, while the events and dead-letter queues are classic?

<details>
<summary>Answers</summary>

1. The publisher confirm proves to the **producer** that the broker accepted responsibility for the message. The consumer acknowledgement proves to the **broker** that a worker finished with a delivery, so it can delete it.
2. Unknown: it may have arrived, and the confirm was just late. The producer must retry with the **same** command ID (lesson 01), on a new channel, and rely on the worker to recognise a duplicate (lesson 03). That's why "at least once, with identities" is the normal design.
3. The quorum type is the one that supports a delivery limit and is built for messages that must not be lost, which describes commands. The other two queues only need to be durable for this lab, and the classic type is enough. The single-node lab doesn't test replication either way.

</details>

This proves a publish is counted only when it's confirmed into a queue, and that an unroutable one is reported. It doesn't prove the message is processed. Lesson 03 builds the worker, and decides when it may acknowledge.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `dial tcp ...: connect: connection refused` | The broker isn't up yet, or the URL has the wrong port | Wait for `check_running`; take the port from `docker port` |
| `Exception (403) Reason: "username or password not allowed"` | Credentials differ from the container's | Use the `lab`/`lab` the container was started with |
| `message did not route: 312` | No queue matches the routing key | Check the queue name; declare it first |
| `Exception (406) Reason: "PRECONDITION_FAILED - inequivalent arg ..."` | A queue already exists with different arguments | Delete it in the lab broker, or keep the arguments identical everywhere |
| `list_queues` shows 0 messages right after a publish | Statistics are refreshed every few seconds | Wait a few seconds and list again |

Read more: RabbitMQ documentation, [Consumer acknowledgements and publisher confirms](https://www.rabbitmq.com/docs/confirms), [Quorum queues](https://www.rabbitmq.com/docs/quorum-queues), and [AMQP 0-9-1 model explained](https://www.rabbitmq.com/tutorials/amqp-concepts).
