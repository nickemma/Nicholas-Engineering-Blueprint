# 03 A query engine

> Data infrastructure and engineering track · Time 5–6 weeks at 12–15 hours a week · Builds on [02 Columnar storage](../02-columnar-storage/README.md) · Status ready

## What you'll build

A program that takes SQL and answers it from your own files: joins, groups, sorting, on all cores, with less memory than the data needs. About 2,000 lines of Rust, and no database underneath.

You start with an engine that works on one row at a time and is easy to believe. Then you replace it, piece by piece, with one that's many times as fast, while a program asks both of them and DuckDB thousands of random questions. You'll find out why a hash table is slower than arithmetic, how one wrong guess makes a join take a hundred times as long, and what `NULL` does to people who are in a hurry.

[Many machines](../05-many-machines/README.md) cuts the plans of this engine into pieces and sends them around.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [From SQL to a plan](lessons/01-from-sql-to-a-plan.md) | A tree of steps from a question, with names and types checked. |
| 1 | 02 | [One row at a time](lessons/02-one-row-at-a-time.md) | An engine that's slow and right. Random questions, with DuckDB as the judge. |
| 2 | 03 | [Thousands of rows at a time](lessons/03-thousands-of-rows-at-a-time.md) | The same steps over columns. How large should a batch be? |
| 2 | 04 | [Groups](lessons/04-groups.md) | Hashes column by column, a table of your own, and totals. |
| 3 | 05 | [Joins](lessons/05-joins.md) | Build one side, ask with the other. Left joins and unknown keys. |
| 3 | 06 | [Do less](lessons/06-do-less.md) | Rules that move conditions and drop columns. Rules that lie. |
| 4 | 07 | [The order of the joins](lessons/07-the-order-of-the-joins.md) | Guess sizes, compare orders, and see a guess go wrong. |
| 4–5 | 08 | [Many threads](lessons/08-many-threads.md) | Every step on all cores, and what doesn't get faster. |
| 5–6 | 09 | [More data than memory](lessons/09-more-data-than-memory.md) | Rows that wait on the disk. Then a race against DuckDB. |
| 6 | | [Review lab: faster left joins](review-lab.md) | A teammate's rule makes a question 20 times as fast. Is the answer still right? Required. |

## The gate

- Teach the engine `count(DISTINCT x)`. No lesson shows you how.
- Answer 6,420 random questions like DuckDB does, in seven ways of running.
- Read less than a twentieth of a file for 20 minutes of events.
- Stay within a memory limit, for groups, joins and sorting.
- Plant eight bugs, one at a time. Each must be caught.

[Run the gate](gate/README.md). The review lab has [a gate of its own](gate/review-lab.md): open it after your review.

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Read a query plan, and say which step reads the most and why a join needs a hash table. |
| Intermediate | Find out why a query at work is slow: a wrong guess, a condition that isn't pushed down, too little memory. Then fix the query, the table or the statistics. |
| Senior | Change an engine without changing answers: know which rewrites hold for `NULL` and outer joins, and build the tests that would show it if they didn't. |

## Practice

- Add window functions, turn a subquery into a join, or let a join tell the scan what to skip. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
