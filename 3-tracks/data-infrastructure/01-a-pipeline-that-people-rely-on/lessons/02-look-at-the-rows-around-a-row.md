# 02 Look at the rows around a row

## The problem

Some questions can't be answered by looking at one row, or by folding many into one. Is this event a copy of one that came earlier? How long did it take since the last submission? How many jobs were running at that moment? Each answer needs a row *and* its neighbours.

You could join the table with itself. For 80,000 events that means pairing each with all others of its group, and writing conditions that nobody can read a month later. Windows do it in one pass.

## The mental model

`GROUP BY` folds rows. A **window function** leaves all rows where they are, and adds a column that's computed from the rows around each one:

~~~sql
sum(units) over (partition by tenant order by happened rows between unbounded preceding and current row)
~~~

- **`partition by`**: which rows belong together. Like `group by`, but nothing is folded.
- **`order by`**: how they're lined up inside the partition.
- **The frame** (`rows between ...`): which of them this row looks at.

| Function | Gives each row |
|---|---|
| `row_number()` | Its place in the line: 1, 2, 3 |
| `lag(x)`, `lead(x)` | `x` from the row before, or after |
| `sum(x)`, `max(x)`, ... | The fold over its frame |

Windows run after `WHERE` and `GROUP BY`, so `WHERE` can't see their results. **`QUALIFY`** can: it's to windows what `HAVING` is to groups. DuckDB, Snowflake and BigQuery have it. PostgreSQL doesn't, and there you wrap the query in another one.

## The pattern

Line the rows up so that the answer is next to the question. Then compare each with its neighbour, or number them and keep number one.

## Build it

### Step 1. Keep one copy

An event that was sent twice has the same `event` id both times. Number the copies in the order in which they arrived, and keep the first. Create `sql/events.sql`:

<!-- file: sql/events.sql -->
~~~sql
create or replace table events as
select * from raw_events
qualify row_number() over (partition by event order by sent) = 1;
~~~

<!-- run: uv run duckdb play.duckdb -f sql/events.sql && uv run duckdb play.duckdb -c "select (select count(*) from raw_events) as arrived, (select count(*) from events) as happened" && uv run duckdb play.duckdb -c "select tenant, sum(units) as units from events where type = 'finished' group by tenant order by units desc limit 3" -->

~~~bash
uv run duckdb play.duckdb -f sql/events.sql
uv run duckdb play.duckdb -c "select (select count(*) from raw_events) as arrived, (select count(*) from events) as happened"
uv run duckdb play.duckdb -c "select tenant, sum(units) as units from events where type = 'finished' group by tenant order by units desc limit 3"
~~~

~~~text
$ uv run duckdb play.duckdb -f sql/events.sql
$ uv run duckdb play.duckdb -c "select (select count(*) from raw_events) as arrived, (select count(*) from events) as happened"
┌─────────┬──────────┐
│ arrived │ happened │
│  int64  │  int64   │
├─────────┼──────────┤
│   84600 │    83718 │
└─────────┴──────────┘
$ uv run duckdb play.duckdb -c "select tenant, sum(units) as units from events where type = 'finished' group by tenant order by units desc limit 3"
┌─────────┬────────┐
│ tenant  │ units  │
│ varchar │ int128 │
├─────────┼────────┤
│ acme    │ 408175 │
│ birch   │ 253731 │
│ cobalt  │ 185478 │
└─────────┴────────┘
~~~

Compare `acme` with lesson 01. The report was wrong by about one percent, and no total in it could have told you.

Why not `select distinct *`? Because the copies differ: each has its own `sent`. Distinct compares whole rows, so it would have kept both.

### Step 2. The last word on each job

What state is each job in at a given moment? Take the events up to then, line up those of one job, newest first, and keep the first. Create `sql/state_at.sql`:

<!-- file: sql/state_at.sql -->
~~~sql
-- What did we know at midnight on 8 November?
with latest as (
    select job, type from events
    where happened < timestamp '2026-11-08'
    qualify row_number() over (partition by job order by happened desc) = 1
)
select type as state, count(*) as jobs from latest group by type order by jobs desc;
~~~

<!-- run: uv run duckdb play.duckdb -f sql/state_at.sql -->

~~~bash
uv run duckdb play.duckdb -f sql/state_at.sql
~~~

~~~text
$ uv run duckdb play.duckdb -f sql/state_at.sql
┌──────────┬───────┐
│  state   │ jobs  │
│ varchar  │ int64 │
├──────────┼───────┤
│ finished │ 13349 │
│ failed   │   556 │
│ started  │     1 │
└──────────┴───────┘
~~~

One job was still running at midnight. It started on one day and finished on the next, so which day should it be billed on? You'll have to decide that in lesson 04.

### Step 3. A hole in the night

Nobody told you about an outage. Can you find one? Put each submission next to the one before it, and look for the longest waits. Create `sql/gaps.sql`:

<!-- file: sql/gaps.sql -->
~~~sql
with waits as (
    select lag(happened) over (order by happened) as last_seen, happened as next_seen
    from events where type = 'submitted'
)
select last_seen, next_seen, next_seen - last_seen as silence
from waits
order by silence desc nulls last limit 4;
~~~

<!-- run: uv run duckdb play.duckdb -f sql/gaps.sql -->

~~~bash
uv run duckdb play.duckdb -f sql/gaps.sql
~~~

~~~text
$ uv run duckdb play.duckdb -f sql/gaps.sql
┌─────────────────────────┬─────────────────────────┬──────────────┐
│        last_seen        │        next_seen        │   silence    │
│        timestamp        │        timestamp        │   interval   │
├─────────────────────────┼─────────────────────────┼──────────────┤
│ 2026-11-05 03:09:55.796 │ 2026-11-05 04:25:11.995 │ 01:15:16.199 │
│ 2026-11-10 13:20:57.007 │ 2026-11-10 13:28:08.131 │ 00:07:11.124 │
│ 2026-11-03 21:58:34.795 │ 2026-11-03 22:05:23.063 │ 00:06:48.268 │
│ 2026-11-05 08:21:43.636 │ 2026-11-05 08:28:24.749 │ 00:06:41.113 │
└─────────────────────────┴─────────────────────────┴──────────────┘
~~~

One silence of over an hour, and then nothing that comes close. You found the outage without a single error message, from what *didn't* arrive. Lesson 09 makes an alarm of this.

### Step 4. How many at once?

Each start adds one running job, and each end takes one away. So line up all starts and ends, and keep a running sum of +1 and -1. The highest value is the peak. Create `sql/busiest.sql`:

<!-- file: sql/busiest.sql -->
~~~sql
with changes as (
    select happened, event, case when type = 'started' then 1 else -1 end as change
    from events where type <> 'submitted'
), running as (
    select happened, sum(change) over (order by happened, event rows between unbounded preceding and current row) as jobs
    from changes
)
select happened, jobs from running order by jobs desc, happened limit 3;
~~~

<!-- run: uv run duckdb play.duckdb -f sql/busiest.sql -->

~~~bash
uv run duckdb play.duckdb -f sql/busiest.sql
~~~

~~~text
$ uv run duckdb play.duckdb -f sql/busiest.sql
┌─────────────────────────┬────────┐
│        happened         │  jobs  │
│        timestamp        │ int128 │
├─────────────────────────┼────────┤
│ 2026-11-09 08:17:18.895 │     10 │
│ 2026-11-09 08:17:18.734 │      9 │
│ 2026-11-09 08:17:26.788 │      9 │
└─────────────────────────┴────────┘
~~~

You'd size the worker pool by that number, not by the average.

## Break it

A running total of units for each day, for one customer. Create `sql/running.sql`. The second column leaves out the frame, as nearly everybody does:

<!-- file: sql/running.sql -->
~~~sql
create or replace temp table small as
    select * from (values (1, 10), (2, 20), (2, 30), (3, 40)) v(day, units);
select day, units,
       sum(units) over (order by day, units rows between unbounded preceding and current row) as one_row_at_a_time,
       sum(units) over (order by day) as no_frame
from small order by day, units;
~~~

Four rows, two of them on day 2. What will `no_frame` say for the first of the two?

<!-- run: uv run duckdb play.duckdb -f sql/running.sql -->

~~~bash
uv run duckdb play.duckdb -f sql/running.sql
~~~

~~~text
$ uv run duckdb play.duckdb -f sql/running.sql
┌───────┬───────┬───────────────────┬──────────┐
│  day  │ units │ one_row_at_a_time │ no_frame │
│ int32 │ int32 │      int128       │  int128  │
├───────┼───────┼───────────────────┼──────────┤
│     1 │    10 │                10 │       10 │
│     2 │    20 │                30 │       60 │
│     2 │    30 │                60 │       60 │
│     3 │    40 │               100 │      100 │
└───────┴───────┴───────────────────┴──────────┘
~~~

Without a frame, SQL uses `range between unbounded preceding and current row`. `range` goes by *value*: all rows with the same `day` are peers, and each peer sees all of them. So both rows of day 2 say 60. The last row is right in both columns, so a test that only looks at the end won't notice.

Two rules come out of this. Write the frame. And **order by something unique**: with ties, `row_number()` is free to number them either way, and may do it differently tomorrow. That's why `busiest.sql` orders by `happened, event`.

## Check it

Two ways to the same answer make a test. A self-join is slow and clumsy, and it can't be wrong in the same way as a window. Create `sql/check_windows.sql`:

<!-- file: sql/check_windows.sql -->
~~~sql
-- Each row is zero if the windows are right.
select 'copies left' as what, count(*) - count(distinct event) as wrong from events
union all
select 'events lost', (select count(distinct event) from raw_events) - count(*) from events
union all
select 'not the first copy', count(*) from events e
    where exists (select 1 from raw_events r where r.event = e.event and r.sent < e.sent)
union all
select 'jobs that end twice', count(*) from (
    select job from events where type in ('finished', 'failed') group by job having count(*) > 1);
~~~

<!-- run: uv run duckdb play.duckdb -f sql/check_windows.sql && test "$(uv run duckdb -csv -noheader play.duckdb -c "$(cat sql/check_windows.sql)" | cut -d, -f2 | sort -u)" = 0 -->

~~~bash
uv run duckdb play.duckdb -f sql/check_windows.sql
test "$(uv run duckdb -csv -noheader play.duckdb -c "$(cat sql/check_windows.sql)" | cut -d, -f2 | sort -u)" = 0
~~~

~~~text
$ uv run duckdb play.duckdb -f sql/check_windows.sql
┌─────────────────────┬───────┐
│        what         │ wrong │
│       varchar       │ int64 │
├─────────────────────┼───────┤
│ copies left         │     0 │
│ events lost         │     0 │
│ not the first copy  │     0 │
│ jobs that end twice │     0 │
└─────────────────────┴───────┘
$ test "$(uv run duckdb -csv -noheader play.duckdb -c "$(cat sql/check_windows.sql)" | cut -d, -f2 | sort -u)" = 0
~~~

**Explain it:** What does a window do that `GROUP BY` can't? Why can't `WHERE` filter by `row_number()`? Why does `select distinct *` keep both copies of an event? What's a peer, and when does it change a running total? Why is "order by something unique" also a rule about running a pipeline twice?

**Read.** PostgreSQL's [tutorial on window functions](https://www.postgresql.org/docs/current/tutorial-window.html), which is short, and then the paragraph on frames in [Window Function Calls](https://www.postgresql.org/docs/current/sql-expressions.html#SYNTAX-WINDOW-FUNCTIONS). Which third kind of frame is there, besides `rows` and `range`?

**On your own:** for each customer, find the day on which it used more than on the day before by the largest factor. You need a fold, and then a window over the folded rows.

So far the events came from one tidy file. In a real system they arrive on a log, all day long, and the program that saves them can die at any time. Lesson 03 collects them.
