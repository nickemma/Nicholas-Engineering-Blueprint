# 00 Before you start

> Shared unit: Event streams · Time: ~1 h · Builds on: [Core 03](../../../../2-core/03-docker-and-postgres/README.md) and [Messaging and resilience](../../messaging-and-resilience/README.md)

## What this unit is about

The Messaging and resilience unit ended with a known gap. The worker committed a job to PostgreSQL, then published a "job recorded" event to RabbitMQ. Those are two different systems with two separate commits. A crash between them meant the event could be published twice, and a different ordering could lose it entirely. That unit's lesson 03 pointed here: "the Event streams unit closes that gap".

This unit closes it from both ends:

- **On the way out**, the event is written into PostgreSQL *in the same transaction* as the job history, in a table called the **outbox**. A separate **relay** process later copies it to Kafka. If the transaction commits, the event will eventually be published; if it rolls back, there's no event to publish.
- **On the way in**, a **projector** reads the events from Kafka and keeps a count per job, a **read model**. It records every event it has applied in an **inbox** table, in the same transaction as the count, so a repeat delivery changes nothing.

**Kafka** is different from RabbitMQ in one way that matters here. RabbitMQ deletes a message once it's acknowledged. Kafka keeps every record in an append-only **log** for a configured time, whether anyone has read it or not. Each reader just remembers how far it got. That means you can start a brand-new reader at the beginning and rebuild a read model from history, which lesson 05 does.

Then, as in the Messaging unit, you'll crash the relay and the projector at the worst moments, on purpose, and check that the count is still right.

## What you need

- **Go 1.26.6 or later**, from the core.
- **Docker**, from Core 03. The lessons start one PostgreSQL and one Kafka container, published only on loopback. The gate starts and removes its own.
- **Bash and Python 3**, for the gate.

Check them:

~~~bash
go version && docker version --format '{{.Server.Version}}' && python3 --version
~~~

~~~text
go version go1.26.6 linux/amd64
29.7.1
Python 3.14.7
~~~

Your versions may be newer. Fetch the two images now (about 400 MB together), so the first lab doesn't wait on a download:

~~~bash
docker pull postgres:17 && docker pull apache/kafka:4.1.0
~~~

The lessons publish Kafka on `127.0.0.1:9092`. If something else already uses that port (`ss -ltn | grep 9092` prints a line), stop it before lesson 03.

## Set up a working directory

From your Blueprint checkout, save the repository path (the gate lives there) and make a fresh directory for this unit's code:

~~~bash
export blueprint="$PWD"
mkdir -p ~/blueprint/streams && cd ~/blueprint/streams
~~~

Everything you write in this unit goes in that directory, as one Go module, `switchyard/streams`. Lesson 01 creates it.

## The map

| Lesson | You build | You run |
|---|---|---|
| 01 | The event format, and a test that the producer and consumer agree on it | Unit tests |
| 02 | The writer: job history and outbox in one transaction | PostgreSQL: a forced rollback, and a broken writer that loses an event |
| 03 | The relay, and the Kafka client settings | Kafka: a relay crash that publishes one event twice |
| 04 | The projector, with its inbox | A projector crash that reads one record twice |
| 05 | Nothing new: you use what you built | A rebuild of the read model from the log |
| 06 | Nothing new | The gate, which repeats every crash against fresh containers |
