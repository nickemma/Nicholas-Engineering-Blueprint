# 00 Before you start

> A small data platform capstone · Week 1 · Builds on: Data infrastructure and engineering 01 to 05

You have five things that don't know each other. A pipeline that turns events into a bill, in a DuckDB file on one laptop. A file format. A query engine. Tables in a bucket. And a cluster that can only read a directory. In this capstone they become one platform: events come in every night, tables in a bucket are right every morning, and anybody can ask them any question, even while machines die.

You use what you built in:

- [A pipeline that people rely on](../../01-a-pipeline-that-people-rely-on/README.md): the collector, the build and the audit.
- [Tables on object storage](../../04-tables-on-object-storage/README.md): snapshots, and commits that count once.
- [Many machines](../../05-many-machines/README.md): the workers, and all that's below them.

## Set up the lab

You go on in `~/table-lab`. Everything has to be there up to the end of module 05, and the pipeline comes into a directory of its own.

<!-- continue: ../../05-many-machines -->
<!-- continue: ../../01-a-pipeline-that-people-rely-on into pipeline -->

~~~bash
export blueprint=$(pwd)      # in your clone of the Blueprint
cd ~/table-lab
cp -r ~/usage-lab pipeline
~~~

The copy brings its old warehouse and its old files along. Start with empty ones, and with the events of two weeks:

<!-- run: cargo build -q --release && cd pipeline && rm -rf lake warehouse.duckdb warehouse.duckdb.wal mornings.jsonl tmp && uv sync -q && uv run -q python -m usage.generate data && uv run -q python -m usage.produce 2026-11-02 -->

~~~bash
cargo build -q --release
cd pipeline
rm -rf lake warehouse.duckdb warehouse.duckdb.wal mornings.jsonl tmp
uv sync -q
uv run -q python -m usage.generate data
uv run -q python -m usage.produce 2026-11-02
~~~

~~~text
$ cargo build -q --release
$ cd pipeline
$ rm -rf lake warehouse.duckdb warehouse.duckdb.wal mornings.jsonl tmp
$ uv sync -q
$ uv run -q python -m usage.generate data
84600 events in data/events.jsonl
$ uv run -q python -m usage.produce 2026-11-02
6033 records sent to FileLog
~~~

The log is plain files here, as in the pipeline's tests. If you want Kafka instead, set `USAGE_KAFKA` as you did in [Collect the events](../../01-a-pipeline-that-people-rely-on/lessons/03-collect-the-events.md). Nothing else changes.

## What goes where

~~~text
 log ──collect──▶ raw files ──build──▶ warehouse ──ship──▶ tables in a bucket ◀──ask── workers
      module 01              module 01  (DuckDB)   new       module 04, 02            modules 05, 03
~~~

The warehouse is where the rules are applied, on one machine, with SQL and transactions. The bucket is where everybody reads. Only one program writes to it.

## Write your design first

Read [Write the design before you build](../../../design-docs.md), and write a `DESIGN.md` at the top of your lab. These questions matter here:

- The build commits in the warehouse. Then the machine loses power, before the lake knows about it. How does the next run find out which days are missing over there?
- Three tables have to change together: the events, the bill's lines, and a total for each day. Your table format can only commit one table at a time. What may a reader see in between, and how can they know that a day is finished?
- What do you promise, to whom, and by when? Write it so that a program can say yes or no each morning.
- What may go wrong without anybody having to get up?
- A customer leaves, and asks to be forgotten. In how many places are their rows?

You'll come back to your answers in the last lesson.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. Counts and amounts should match ours. Times and random names won't: ours come from an 8-core AMD Ryzen 7 PRO 5850U laptop under WSL.

[Lesson 01](01-join-it-up.md) connects the two halves.
