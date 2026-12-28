# 05 Many machines

> Data infrastructure and engineering track · Time 3 weeks at 12–15 hours a week · Builds on [04 Tables on object storage](../04-tables-on-object-storage/README.md) · Status ready

## What you'll build

One question, shared by many machines: a coordinator cuts the plan into stages, workers do the tasks, and rows move between them by key. It's the design of Spark, in about 850 lines of Rust around the engine that you already have.

You begin with what each machine can do alone. Then rows with the same key have to meet, one key turns out to have most of the rows, and a machine dies in the middle of the work. In the last lesson you measure all of it against one good machine, and you'll see how often that one wins.

The machines are processes on your laptop. They talk over TCP, and you'll kill, freeze and slow them down.

The [capstone](../06-a-small-data-platform/README.md) lets this cluster answer questions about tables in a bucket.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Cut a plan into stages](lessons/01-cut-a-plan-into-stages.md) | A worker, a coordinator, and partial aggregates. An average that's wrong. |
| 1–2 | 02 | [Move rows by key](lessons/02-move-rows-by-key.md) | A shuffle, two ways to join, and readers who set the speed. |
| 2 | 03 | [One key with most of the rows](lessons/03-one-key-with-most-of-the-rows.md) | A large part, shared by several tasks. |
| 2–3 | 04 | [A machine dies](lessons/04-a-machine-dies.md) | Signs of life, lost rows made again, and answers that count once. |
| 3 | 05 | [Is it worth it?](lessons/05-is-it-worth-it.md) | One thread, eight threads, eight workers and DuckDB in one table. |

## The gate

- Give the work of a slow machine to another one as well, and take the first answer. No lesson shows you how.
- Answer 1,560 random questions like DuckDB does, with one, two and three workers.
- Kill, freeze and slow down workers at random moments. No answer changes.
- Share a favourite key, and keep nothing when a question is over.
- Plant eight bugs, one at a time. Each must be caught.

[Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Read the stages of a Spark job, and say where rows move and why. |
| Intermediate | Find out why a job is slow: a broadcast that should be a shuffle, a skewed key, too many small tasks. Then fix the one that matters. |
| Senior | Decide whether a job needs a cluster at all, say which limit of one machine it hits, and explain what happens to the answer when machines die or hang. |

## Practice

- Sort on many machines, count different values, or send a filter ahead of a join. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
