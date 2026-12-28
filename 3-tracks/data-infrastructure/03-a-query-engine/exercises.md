# Exercises · A query engine

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) and [the review lab](review-lab.md) pass. Copy your lab into a new directory for each.

## Exercise 1: windows

In Part 01, `row_number()` and `lag()` answered questions that no `GROUP BY` can. Give them to your engine.

### What you hand in

- **`row_number()`, `lag(x)` and `sum(x) OVER (...)`** with `PARTITION BY` and `ORDER BY`, in the simple engine and the fast one.
- **Random questions** with windows in `compare.py`.
- **`NOTES.md`**: the time for "the first event of each job" on ten million events, beside DuckDB's, and where yours goes.

### Done when

1. 6,000 random questions with windows give DuckDB's answers.
2. It works on all threads, and with `--memory=0`.
3. One customer with half of all events doesn't break it. You know what it costs.

### Hints

Which step do you already have that brings rows of one customer together, and which one puts them in order? The frame of `sum(x) OVER (ORDER BY y)` has a surprise for equal values of `y`: they're all in it. In random questions, make sure that the order is complete, or two right answers will differ.

## Exercise 2: questions inside questions

`WHERE job IN (SELECT job FROM ...)` and `NOT IN` are refused so far.

### What you hand in

- **`IN` and `NOT IN` with a subquery**, turned into joins by the planner. No step may run a subquery once for each row.
- **`EXISTS`**, if the inner question refers to the outer one with `=`.
- **`NOTES.md`**: what `NOT IN` answers if the inner result has one `NULL`, why, and which question people mean.

### Done when

1. Random questions with both forms give DuckDB's answers, with unknown values on both sides.
2. An inner result with a million equal values doesn't multiply rows.
3. `--explain` shows a join.

### Hints

You need two new kinds of join: "has a partner" and "has none". Neither gives out columns of the right side. Write a table for `NOT IN` on paper first: the outer value is known or not, the inner result is empty, has a `NULL`, or doesn't.

## Exercise 3: the join tells the scan

A join with ten customers out of 200 still reads all events. But once the small side is in the hash table, everything is known that the large side needs.

### What you hand in

- **A filter from join to scan**: the lowest and highest key, and a Bloom filter like the one in Part 02.
- **`NOTES.md`**: three questions on which it helps, one on which it costs something, and how the engine tells them apart.

### Done when

1. Joining ten million events with ten customers reads fewer values than before, and takes less than half the time.
2. The question on which it can't help is at most 5 percent slower.
3. All random questions still get the right answers. Include left joins: for which side is this wrong?

### Hints

In what order do your steps start? The scan has to wait until the small side is complete. If events are sorted by time, the bounds of a customer's name skip nothing. What would the table have to look like for them to help?
