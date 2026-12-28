# 04 Tables on object storage

> Data infrastructure and engineering track · Time 4 weeks at 12–15 hours a week · Builds on [03 A query engine](../03-a-query-engine/README.md) · Status ready

## What you'll build

A bucket has no transactions, no rename and nobody who watches over it. On top of that, you'll build tables that many programs can write to at once, and nobody ever sees half a change: about 600 lines of Rust, with your own query engine to read them.

You start with what a bucket promises, and find the one promise that everything else can stand on. Then come snapshots, commits that survive a lost answer, columns that can be renamed, deletes that really delete, and a compaction that runs beside live writers. At the end you read a real Apache Iceberg table by hand, down to the bytes of its manifests, and find the same ideas in it.

The [capstone](../06-a-small-data-platform/README.md) puts the pipeline's data into these tables.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [What a bucket promises](lessons/01-what-a-bucket-promises.md) | Requests, waiting, and two writers who both think they've won. |
| 1 | 02 | [A table is a list of files](lessons/02-a-table-is-a-list-of-files.md) | Snapshots and manifests. A loader that dies halfway. |
| 2 | 03 | [Two writers at once](lessons/03-two-writers-at-once.md) | Commits that are refused and tried again. An answer that gets lost. |
| 2 | 04 | [Change the columns](lessons/04-change-the-columns.md) | Rename, add and drop without touching a file. A column that comes back from the dead. |
| 3 | 05 | [Deletes and old versions](lessons/05-deletes-and-old-versions.md) | Copy on write, expiry, and a clean-up that destroys a loader's work. |
| 3 | 06 | [Small files](lessons/06-small-files.md) | From 811 requests to 16. A compaction that brings back a deleted customer. |
| 4 | 07 | [Iceberg by hand](lessons/07-iceberg-by-hand.md) | A real table, read with your own Avro reader. |

## The gate

- Write an *upsert*: new rows replace old ones with the same key, in one commit. No lesson shows you how.
- Go through four random histories, and compare every version with a list.
- Let five upserts fight over the same keys. In the end, each key is there once.
- Pull the plug 15 times, and lose an answer.
- Plant eight bugs, one at a time. Each must be caught.

[Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Say what a snapshot and a manifest are, and why nobody may read the folder directly. |
| Intermediate | Keep tables healthy at work: compaction, expiry, sort order, and columns that change. Find out why a question asks for ten thousand files. |
| Senior | Decide what a commit must check for each kind of change, how old an orphan has to be, and whether a table needs one writer or many. |

## Practice

- Delete without rewriting files, tag a version, or give the table partitions. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
