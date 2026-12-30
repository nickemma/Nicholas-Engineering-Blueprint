# 01 A pipeline that people rely on

> Data infrastructure and engineering track · Time 6 weeks at 12–15 hours a week · Builds on [Docker and Postgres](../../../2-core/03-docker-and-postgres/README.md) and [Event streams](../../shared-units/event-streams/README.md) · Status ready

## What you'll build

Switchyard's job events come in at one end, and a bill comes out at the other. In between is a pipeline that you can kill at any point, run twice, and feed with late, doubled or broken events, and the bill is still right to the last unit.

You'll write SQL from joins to window functions, collect events from Kafka into files, and build tables with prices that change over time. Then you'll hand the queries to dbt and the nights to Airflow, and look inside both. This module covers most of what a data engineer does all day. The rest of the track is about the engines underneath.

Everything runs on your laptop: DuckDB, dbt, Airflow, and Kafka in a container.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Ask the events a question](lessons/01-ask-the-events-a-question.md) | Filters, groups and joins. A report that bills some customers twice, without an error. |
| 1 | 02 | [Look at the rows around a row](lessons/02-look-at-the-rows-around-a-row.md) | Windows: remove copies, find an outage that nobody reported, count what runs at once. |
| 2 | 03 | [Collect the events](lessons/03-collect-the-events.md) | From Kafka to files, with the position in the file's name. A kill at every point. |
| 2 | 04 | [Tables that people can use](lessons/04-tables-that-people-can-use.md) | Facts, dimensions, a price that changed, and where to round. |
| 3 | 05 | [Late and duplicate events](lessons/05-late-and-duplicate-events.md) | Rebuild only the days that new files touch. Two weeks, one morning at a time. |
| 3 | 06 | [Run it again safely](lessons/06-run-it-again-safely.md) | A new rule for old days, compared before it's published. Invoices that never change. |
| 4 | 07 | [Transformations as code](lessons/07-transformations-as-code.md) | The same tables in dbt, the SQL that it really runs, and a popular filter that loses jobs. |
| 5 | 08 | [A schedule that recovers](lessons/08-a-schedule-that-recovers.md) | Airflow catches up on eight nights, and is killed in the fourth. |
| 6 | 09 | [Trust the numbers](lessons/09-trust-the-numbers.md) | A contract, a quarantine, and an audit that holds a bad day back. |

## The review lab

A teammate keeps running totals for the customers' page, so that nobody has to add up everything. The test passes. Review it, reproduce what's wrong, and fix it. [Review lab](review-lab.md)

**The lab is required:** the module is done when both gates pass.

## The gate

- Kill the collector twelve times, and compare its files with the log.
- Send random events in random order and random pieces, and compare the bill with one in plain Python.
- Close a week, bring late jobs, and check that the invoice stays and the adjustments add up.
- Spoil a day in five ways. Each must be held back.
- Build the dbt models in three steps and from nothing.
- Plant eight bugs, one per copy. Each must be caught.

It needs neither Kafka nor Airflow. [Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Say the grain of a table, see when a join multiplies rows, and write a query with a window. |
| Intermediate | Build a pipeline that can run twice, handles late and duplicate events, and keeps prices with their periods. Read what dbt and Airflow really do. |
| Senior | Decide what stops a night and what only warns, plan a backfill for a changed rule, and keep what was invoiced apart from what's known now. |

## Practice

- Raise an alarm for a single silent customer, without crying wolf. Then keep the history of a table that only ever shows today. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
