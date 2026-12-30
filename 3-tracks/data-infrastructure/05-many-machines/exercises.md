# Exercises · Many machines

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) passes. Copy your lab into a new directory for each.

## Exercise 1: sort without a last stop

`ORDER BY` without a limit sends all rows to one task. Then that one sorts alone.

### What you hand in

- **A sort in parts**: the first task gets the smallest values, the next one the next, and so on. Each sorts its own part, and the answers follow each other.
- **A way to find the borders** between the parts, before the rows move.
- **`NOTES.md`**: times for 10 million rows with 1, 2, 4 and 8 workers, and the largest part with borders from 100, 1,000 and 10,000 samples.

### Done when

1. The answer is the same as before, and rows with equal values and unknown values are in the right place.
2. No part has more than twice the average, on `data/shop` and on `data/reads`.
3. You can say what happens if one value alone is a third of all rows.

### Hints

A hash can't help here, since neighbours must stay neighbours. Look at a few rows of each task first. Who decides about the borders, and when? It's the same moment in which lesson 03 decides about skew.

## Exercise 2: count what's different

The gate of [the engine](../03-a-query-engine/gate/README.md) asked for `count(DISTINCT x)`. On many machines, it's harder: the same `x` may be in every task.

### What you hand in

- **An exact answer**, for several distinct counts in one question, next to normal totals.
- **`approx_count(x)`**, which moves a few kilobytes for each task, however many different values there are.
- **`NOTES.md`**: the bytes that move for both, and the error of the second one, with 1,000, 100,000 and three million different values.

### Done when

1. Random questions with distinct counts have DuckDB's answers.
2. The error of `approx_count` stays below 3 percent in 95 of 100 runs with different data.
3. Two halves of an `approx_count` can be put together in any order, and even twice, without changing the result.

### Hints

For the exact one: can you make "count different x by country" out of two normal groupings, one after the other? For the second one, look for *HyperLogLog*. What does the third point tell you about tasks that run twice?

## Exercise 3: send the filter ahead

In a large join, most rows of the left side often have no partner at all. They're still packed, sent, read and unpacked.

### What you hand in

- **A small filter from the right side**, made before the left side is cut: a Bloom filter over its keys, like the ones in [your files](../02-columnar-storage/lessons/04-skip-what-cant-match.md).
- **A rule** for when it's worth it.
- **`NOTES.md`**: megabytes moved and time with and without it, when 1, 10, 50 and 100 percent of the left rows have a partner.

### Done when

1. No answer changes, and left joins and unknown keys are right, too.
2. With 1 percent, at least 90 percent fewer rows of the left side move.
3. With 100 percent, it costs less than a tenth of the time.

### Hints

Which stage has to come first now, and what does that cost if the right side is slow? A filter that says "maybe" too often is useless, and one that says "no" wrongly is a bug. Which of the two can happen with a Bloom filter?
