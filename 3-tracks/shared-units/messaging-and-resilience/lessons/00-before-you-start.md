# 00 Before you start

> Shared unit: Messaging and resilience · Time: ~1 h · Builds on: [Core 01](../../../../2-core/01-go-runtime-and-reliable-services/README.md) and [Core 03](../../../../2-core/03-docker-and-postgres/README.md)

## What this unit is about

In Core 01, Switchyard's services called each other directly: a request went out and a response came back. That breaks down the moment the receiver is slow, restarting or down: the sender has to wait, retry or give up, and either way the work is tied to that one request.

A **message broker** decouples them. The sender hands a message to the broker, which stores it, and the receiver takes it when it can. The sender doesn't need the receiver to be up at that moment, and the broker keeps the message until someone confirms it was handled. That's how most infrastructure moves work between services: job queues, event notifications, the pipeline from an API to the workers behind it.

The catch is that "confirms it was handled" is where all the hard problems live. A worker can crash after doing the work but before confirming, so the broker hands the same message to someone else. Retries happen, and duplicates happen. This unit builds a producer and a worker on **RabbitMQ** and **PostgreSQL**, and then crashes the worker at the worst possible moment, on purpose, to see exactly what survives.

## What you need

- **Go 1.26.6 or later**, from the core.
- **Docker**, from Core 03. The lessons and the gate start their own RabbitMQ and PostgreSQL containers, publish them only on loopback, and remove them afterwards.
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

Your versions may be newer. Fetch the two images now, so the first lab doesn't wait on a download:

~~~bash
docker pull rabbitmq:4-management && docker pull postgres:17
~~~

## Set up a working directory

From your Blueprint checkout, save the repository path (the gate lives there) and make a fresh directory for this unit's code:

~~~bash
export blueprint="$PWD"
mkdir -p ~/blueprint/messaging && cd ~/blueprint/messaging
~~~

Everything you write in this unit goes in that directory, as one Go module, `switchyard/messaging`. Lesson 01 creates it.
