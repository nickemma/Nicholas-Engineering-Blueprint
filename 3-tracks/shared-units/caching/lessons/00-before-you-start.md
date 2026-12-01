# 00 Before you start

> Shared unit: Caching · Time: ~1 h · Builds on: [Core 03](../../../../2-core/03-docker-and-postgres/README.md)

## What this unit is about

A dashboard shows the status of a running job, and it asks for that status every second. So do a hundred other dashboards. Almost every one of those questions gets the same answer as last time, and every one of them takes a PostgreSQL connection that a real write could have used.

A **cache** keeps a copy of recent answers somewhere cheaper to ask, here **Redis**, an in-memory key-value store. Most reads are then answered from the copy, and PostgreSQL only sees the reads the cache couldn't answer.

That's the easy part. The hard part is that a copy can be **wrong**: the job changed, and the copy didn't. This unit is about making the copy wrong for as short a time as possible, and never letting the cache become something the system can't live without. You'll build the cache in front of PostgreSQL and count the database reads it saves. Then you'll break it in the three classic ways: a copy that's never cleared, a crowd of readers all missing at once, and Redis itself stopping.

## What you need

- **Go 1.26.6 or later**, from the core.
- **Docker**, from Core 03. The lessons start one PostgreSQL and one Redis container, published only on loopback. The gate starts and removes its own.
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

Your versions may be newer. Fetch the two images now:

~~~bash
docker pull postgres:17 && docker pull redis:8
~~~

## Set up a working directory

From your Blueprint checkout, save the repository path (the gate lives there) and make a fresh directory for this unit's code:

~~~bash
export blueprint="$PWD"
mkdir -p ~/blueprint/caching && cd ~/blueprint/caching
~~~

Everything you write in this unit goes in that directory, as one Go module, `switchyard/caching`. Lesson 01 creates it.

## The map

| Lesson | You build | You run |
|---|---|---|
| 01 | The job table and a command that reads and writes it | PostgreSQL only: revisions, and 20 writers at once |
| 02 | Cache-aside reads, and invalidation on write | Hits and misses in Redis's own counters, and a broken build that serves an old value |
| 03 | Singleflight, so a crowd of misses becomes one read | Tests that hold 32 readers at a miss, and a build without it |
| 04 | Live tests for expiry and Redis failure | Redis paused during a write, and the stale copy it leaves |
| 05 | Nothing new | The gate, which repeats every case against fresh containers |
