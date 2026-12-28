# 06 Capstone: a small data platform

> Data infrastructure and engineering track · Time 3 weeks at 12–15 hours a week · Builds on [Many machines](../05-many-machines/README.md) and [A pipeline that people rely on](../01-a-pipeline-that-people-rely-on/README.md) · Status ready · The track's capstone

## What you'll build

You join up everything from this track. Events come in every night, and go through your pipeline into your tables in a bucket. Your cluster answers questions about them, in SQL, while days are replaced and machines die. Then you write down what the platform promises, let a program check it every morning, and rehearse fourteen nights in which every step dies somewhere.

At the end you ask the question that every platform should be asked: would two files and a cron job have done the same?

Everything runs on your laptop. The bucket is a directory, or a container that speaks S3.

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

In plain terms, you'll have a small version of what companies buy as a "lakehouse", and you'll know every line of it.

- **A bill that's right** to the last unit, after fourteen nights with accidents, compared with a sum in plain Python that shares no code with it.
- **A promise that a program can check,** from outside, every morning, and that says no when it can't look.
- **Answers while things change.** Whoever asks sees whole days, and a dead worker changes nothing.
- **A customer who's really gone:** from raw files, from the warehouse, and from every old version in the bucket, while the invoices stay.
- **Numbers against the simplest thing that would do,** and a line from which on your platform is worth it.
- **A gate that checks the checks:** eight planted bugs, each caught.
- **Your own design, checked against reality.** You write a short design document before lesson 01, and record what changed, and why, at the end. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **Outbox:** a list of what still has to be told to others, written in the same transaction as the change itself.
- **SLO:** a promise with a number, about what users get.
- **Error budget:** how often the promise may be broken before you stop building new things.
- **Lakehouse:** tables with transactions, as files in a bucket, that several engines can read.

## A sample session

This is real output from the finished project:

~~~text
$ uv run python -m usage.rehearse 5 0.4 6
2026-11-02 good 
2026-11-03 good 
2026-11-04 good collect died at written | build died at taken
2026-11-05 good build died at taken | ship died at shipped-usage
…
$ uv run python -m usage.health --report
14 of 14 mornings were good, 0 bad ones used 0% of this month's budget
looking took 0.2 s at most
$ ../target/release/cluster --lake lake/tables "SELECT e.tenant, count(*), sum(u.amount) FROM events e JOIN usage u ON e.job = u.job WHERE e.type = 'submitted' GROUP BY e.tenant ORDER BY 2 DESC LIMIT 3" --workers=127.0.0.1:7131,127.0.0.1:7132,127.0.0.1:7133
127.0.0.1:7133 is gone
tenant	count(*)	sum(u.amount)
acme	8018	48577980
birch	4923	30368450
cobalt	3682	21880190
~~~

What must match: the amounts, and fourteen good mornings with seed 5.

## Tools

| Tool | Version | What it's for | Where you met it |
|---|---|---|---|
| Rust | 1.100 | The file format, the engine, the tables and the workers | [02](../02-columnar-storage/README.md) to [05](../05-many-machines/README.md) |
| Python, DuckDB | 3.14, 2.0.1 | The pipeline, the warehouse and the checks | [01](../01-a-pipeline-that-people-rely-on/README.md) |
| SeaweedFS | 4.57, in a container | A bucket that speaks S3, for one check | [04](../04-tables-on-object-storage/README.md) |
| Airflow | 3.4.1 | The schedule. The rehearsal doesn't need it | [01](../01-a-pipeline-that-people-rely-on/README.md) |

## What your machine needs

- **Operating system:** Linux, or WSL.
- **Memory and disk:** 2 GB free memory, and 3 GB of disk for the lab with its builds.
- **Quiet:** lesson 03 measures, so close anything heavy while it runs.

## What you hand in

- [ ] The gate passes, with your `usage.forget`.
- [ ] A README that a stranger can follow to run a night, ask a question and check everything.
- [ ] `results/README.md`: your numbers against the simplest thing that would do, and what they don't show.
- [ ] Your `DESIGN.md`, written before lesson 01, with its **What changed** section filled in at the end.
- [ ] A source archive that passes its own gate in an empty directory.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 00 | [Before you start](lessons/00-before-you-start.md) | Two labs become one, and your own design first. |
| 1 | 01 | [Join it up](lessons/01-join-it-up.md) | Whole days replaced in one commit, an outbox, and workers that read from a bucket. A day that nobody misses. |
| 2 | 02 | [Keep the promise](lessons/02-keep-the-promise.md) | A check from outside, a budget for bad mornings, and fourteen rehearsed nights. |
| 3 | 03 | [What it costs](lessons/03-what-it-costs.md) | Tidy up, ask from far away, and compare with two files. |

## The gate

First you write the one step that's still missing: a customer asks to be forgotten. Then one command runs fourteen nights with accidents, spoils the lake in four ways, changes the rules for old days, asks while days are replaced, and lets the customer leave. Then it plants eight bugs. It takes about four minutes. [Gate](gate/README.md) · [Evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Follow an event from the log to an answer, run a night by hand, and explain what each check looks at. |
| Intermediate | Add a table to the platform so that it survives every accident, and write a promise for it that a program can check. |
| Senior | Decide what to promise and what it may cost, say when a platform like this is worth it, and find every place where a customer's data lives. |

## Practice

- Ship every minute, let customers see only their own rows, or move the lake to Iceberg. [Exercises](exercises.md)
- Explain the design and its limits from memory. [Self-check](self-check.md)
- Pack it up for somebody else to check. [Gate and export](gate/README.md)
