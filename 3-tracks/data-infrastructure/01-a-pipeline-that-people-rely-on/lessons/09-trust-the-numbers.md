# 09 Trust the numbers

## The problem

On Friday, another team renames a field. `units` is now called `work_units`. Their tests pass. Your collector copies the bytes, your build finds no `units`, and a `NULL` adds nothing to a sum. The night is green, and Friday's invoices are zero.

Everything so far protected the numbers from *your* failures. This lesson protects them from everybody else's.

## The mental model

- A **contract** says what an event must look like: which fields, which types, which values. It's written down in one place, and a program checks it.
- A bad line isn't thrown away, and it doesn't stop the good ones. It goes into **quarantine**, with the reason. You'll need it when you ask the other team about it.
- A few bad lines are normal. **Many are a sign** that something changed, and then the *batch* is suspicious, the lines that look fine included.
- Some faults aren't in any line. If half the events are missing, each one that did arrive is perfect. You only see that by comparing with **what's usual**: how many, how fresh, how long the silence.
- **Audit before you publish.** The build writes, the audit looks, and only then comes the commit. If the audit says no, everybody keeps reading yesterday's numbers. Old and right beats new and wrong.

## The pattern

Stop for what would make the numbers wrong. Warn about what's only strange. And give a person a way to say "I've looked, go on".

## Build it

### Step 1. The contract

Create `sql/contract.sql`:

<!-- file: sql/contract.sql -->
~~~sql
-- Every line that arrived, typed, and the reason why it can't be used. No reason: it's fine.
create or replace temp table checked as
with lines as (
    select filename as file, unnest(string_split(rtrim(content, chr(10)), chr(10))) as line
    from read_text($files)
), parsed as (
    select file, line, case when json_valid(line) then line::json end as j from lines
), typed as (
    select file, line, j,
           j->>'event' as event, try_cast(j->>'job' as bigint) as job, j->>'tenant' as tenant, j->>'kind' as kind,
           j->>'type' as type, try_cast(j->>'happened' as timestamp) as happened,
           try_cast(j->>'units' as bigint) as units, try_cast(j->>'sent' as timestamp) as sent
    from parsed
)
select * exclude (j), happened::date as day, case
    when j is null then 'not JSON'
    when event is null or job is null or happened is null or sent is null then 'a field is missing or has the wrong type'
    when coalesce(type, '') not in ('submitted', 'started', 'finished', 'failed') then 'unknown type'
    when coalesce(kind, '') not in (select kind from dim_price) then 'unknown kind'
    when coalesce(tenant, '') not in (select tenant from dim_tenant) then 'unknown customer'
    when type = 'finished' and units is null then 'finished without units'
    when units not between 1 and 10000 then 'units out of range'
    when happened > sent + interval 1 minute then 'happened after it was sent'
end as reason
from typed;
~~~

- **`read_text`** instead of `read_json`: one broken line would have stopped the whole file. `try_cast` gives `NULL` where a cast would give an error.
- **`coalesce(type, '')`**: remember lesson 01. `NULL not in (...)` is "not known", so without it a line with no type at all would pass.
- **`units not between 1 and 10000`** has a guess in it. The largest job we've ever seen had 200. If somebody starts to count in thousandths, this line finds out.

Let the build use it. Add a table for the quarantine to the schema:

<!-- append: sql/schema.sql -->
~~~sql
-- Lines that broke the contract, just as they came.
create table if not exists quarantine (file varchar, line varchar, reason varchar);
~~~

<!-- edit: usage/build.py -->
~~~python
    db.execute(f"""
        create or replace temp table arrived as
        select *, happened::date as day
        from read_json($files, format = 'newline_delimited', columns = {COLUMNS})
        qualify row_number() over (partition by event order by sent) = 1""", {"files": new})
~~~
~~~python
    db.execute(Path("sql/contract.sql").read_text(), {"files": new})
    db.execute("insert into quarantine select file, line, reason from checked where reason is not null")
    db.execute("""
        create or replace temp table arrived as
        select * exclude (file, line, reason) from checked where reason is null
        qualify row_number() over (partition by event order by sent) = 1""")
~~~

<!-- edit: usage/build.py -->
~~~python
COLUMNS = """{event: 'VARCHAR', job: 'BIGINT', tenant: 'VARCHAR', kind: 'VARCHAR',
    type: 'VARCHAR', happened: 'TIMESTAMP', units: 'BIGINT', sent: 'TIMESTAMP'}"""


def connect
~~~
~~~python
def connect
~~~

### Step 2. The audit

Create `usage/audit.py`. Each check gives a list of messages:

<!-- file: usage/audit.py -->
~~~python
"""Look at the warehouse before it's published. Runs inside the build's transaction."""
from pathlib import Path


def stops(db, now):
    """Reasons not to publish."""
    if db.execute("select count(*) from duckdb_tables() where table_name = 'checked'").fetchone()[0]:
        lines, bad = db.execute("select count(*), count(reason) from checked").fetchone()
        if bad > lines / 100:
            reason = db.execute("select reason from checked where reason is not null group by reason order by count(*) desc").fetchone()[0]
            yield f"{bad} of {lines} new lines can't be used, mostly: {reason}"
    for what, wrong in db.execute(Path("sql/check_tables.sql").read_text()).fetchall():
        if wrong:
            yield f"{wrong} {what}"
    if now:
        # Yesterday, compared with the median of the seven days before it.
        jobs, usual = db.execute("""
            with days as (select day, count(*) as jobs from events where type = 'submitted' group by day)
            select coalesce(max(jobs) filter (day = $now::date - 1), 0),
                   median(jobs) filter (day between $now::date - 8 and $now::date - 2) from days""", {"now": now}).fetchone()
        if usual and jobs < usual / 2:
            yield f"yesterday had {jobs} jobs, and {usual:.0f} are usual"


def warnings(db, now):
    """Strange, but no reason to stop."""
    if not now:
        return
    age = db.execute("select date_diff('minute', max(happened), $now::timestamp) from events", {"now": now}).fetchone()[0]
    if age is None or age > 120:
        yield f"the newest event is {age} minutes old"
    for start, minutes in db.execute("""
            select last_seen, date_diff('minute', last_seen, happened) from (
                select happened, lag(happened) over (order by happened, event) as last_seen from events
                where type = 'submitted' and day >= $now::date - 2)
            where happened - last_seen > interval 30 minute order by 1""", {"now": now}).fetchall():
        yield f"nobody submitted a job for {minutes} minutes from {start:%m-%d %H:%M}"
~~~

It says "yesterday" and "old". But a task must not use the clock, so `now` is a parameter. Airflow will pass its logical date. Now put the audit between the work and the commit:

<!-- edit: usage/build.py -->
~~~python
def build(db, raw="lake/raw"):
    db.execute("begin")
    files = take_in(db, raw)
    here("taken")
    rebuild(db)
    days = [str(day) for (day,) in db.execute("from touched order by day").fetchall()]
    db.execute("commit")
    return files, days


if __name__ == "__main__":
    files, days = build(connect())
    print(f"{files} new files, rebuilt {len(days)} days:", *(day[5:] for day in days))
~~~
~~~python
class Held(Exception):
    """The audit found a reason not to publish."""


def build(db, raw="lake/raw", now=None, accept=False):
    db.execute("begin")
    db.execute("drop table if exists temp.checked")
    files = take_in(db, raw)
    here("taken")
    rebuild(db)
    days = [str(day) for (day,) in db.execute("from touched order by day").fetchall()]
    for message in warnings(db, now):
        print("warning:", message, flush=True)
    if (reasons := list(stops(db, now))) and not accept:
        db.execute("rollback")
        raise Held("; ".join(reasons))
    db.execute("commit")
    return files, days


if __name__ == "__main__":
    options = argparse.ArgumentParser()
    options.add_argument("--now", help="the moment this run is for, for example 2026-11-05")
    options.add_argument("--accept", action="store_true", help="publish in spite of the audit")
    options = options.parse_args()
    try:
        files, days = build(connect(), now=options.now, accept=options.accept)
    except Held as reasons:
        sys.exit(f"HELD, nothing was published: {reasons}")
    print(f"{files} new files, rebuilt {len(days)} days:", *(day[5:] for day in days))
~~~

<!-- edit: usage/build.py -->
~~~python
"""Bring the warehouse up to date with the raw files.

usage: python -m usage.build
"""
from pathlib import Path

import duckdb

from usage.collect import here
~~~
~~~python
"""Bring the warehouse up to date with the raw files, if the audit agrees.

usage: python -m usage.build [--now MOMENT] [--accept]
"""
import argparse
import sys
from pathlib import Path

import duckdb

from usage.audit import stops, warnings
from usage.collect import here
~~~

Two small changes around it. The DAG passes the date, and the producer can read another file, so that you can be the other team in a moment:

<!-- edit: airflow/dags/usage_daily.py -->
~~~python
bash_command=LAB + "usage.build",
~~~
~~~python
bash_command=LAB + "usage.build --now {{ ds }}",
~~~

<!-- edit: usage/produce.py -->
~~~python
    with open("data/events.jsonl", "rb") as f:
~~~
~~~python
    with open(os.environ.get("EVENTS", "data/events.jsonl"), "rb") as f:
~~~

<!-- edit: usage/produce.py -->
~~~python
import json
import sys
~~~
~~~python
import json
import os
import sys
~~~

<!-- run: uv run pytest -q && source airflow/env.sh && airflow tasks render usage_daily build 2026-11-08 2> /dev/null | grep usage.build -->

~~~bash
uv run pytest -q
source airflow/env.sh && airflow tasks render usage_daily build 2026-11-08 2> /dev/null | grep usage.build
~~~

~~~text
$ uv run pytest -q
..............                                                                                         [100%]
14 passed in 6.74s
$ source airflow/env.sh && airflow tasks render usage_daily build 2026-11-08 2> /dev/null | grep usage.build
cd "$USAGE_LAB" && uv run python -m usage.build --now 2026-11-08
~~~

### Step 3. Ordinary nights

<!-- run: rm -rf lake warehouse.duckdb && uv run python -m usage.produce 2026-11-05 > /dev/null && uv run python -m usage.collect && uv run python -m usage.build --now 2026-11-05 && uv run python -m usage.produce 2026-11-05 2026-11-06 > /dev/null && uv run python -m usage.collect && uv run python -m usage.build --now 2026-11-06 -->

~~~bash
rm -rf lake warehouse.duckdb && uv run python -m usage.produce 2026-11-05 > /dev/null
uv run python -m usage.collect && uv run python -m usage.build --now 2026-11-05
uv run python -m usage.produce 2026-11-05 2026-11-06 > /dev/null
uv run python -m usage.collect && uv run python -m usage.build --now 2026-11-06
~~~

~~~text
$ rm -rf lake warehouse.duckdb && uv run python -m usage.produce 2026-11-05 > /dev/null
$ uv run python -m usage.collect && uv run python -m usage.build --now 2026-11-05
24196 new records
6 new files, rebuilt 4 days: 11-01 11-02 11-03 11-04
$ uv run python -m usage.produce 2026-11-05 2026-11-06 > /dev/null
$ uv run python -m usage.collect && uv run python -m usage.build --now 2026-11-06
5801 new records
warning: nobody submitted a job for 76 minutes from 11-05 03:09
3 new files, rebuilt 3 days: 11-03 11-04 11-05
~~~

There's the outage that you found by hand in lesson 02. It's a warning: the numbers are right, and somebody may want to know.

### Step 4. The field with the new name

It's 6 November, and the other team has released:

~~~bash
mkdir -p tmp
sed -E '/"sent": "2026-11-06/s/"units"/"work_units"/' data/events.jsonl > tmp/renamed.jsonl
EVENTS=tmp/renamed.jsonl uv run python -m usage.produce 2026-11-06 2026-11-07
uv run python -m usage.collect
uv run python -m usage.build --now 2026-11-07
uv run duckdb warehouse.duckdb -c "select max(day) as newest_day, sum(amount) as amount from fact_usage" -c "select count(*) from quarantine"
~~~

~~~text
$ mkdir -p tmp
$ sed -E '/"sent": "2026-11-06/s/"units"/"work_units"/' data/events.jsonl > tmp/renamed.jsonl
$ EVENTS=tmp/renamed.jsonl uv run python -m usage.produce 2026-11-06 2026-11-07
6066 records sent to FileLog
$ uv run python -m usage.collect
6066 new records
$ uv run python -m usage.build --now 2026-11-07
warning: nobody submitted a job for 76 minutes from 11-05 03:09
HELD, nothing was published: 1951 of 6066 new lines can't be used, mostly: finished without units
exit 1
$ uv run duckdb warehouse.duckdb -c "select max(day) as newest_day, sum(amount) as amount from fact_usage" -c "select count(*) from quarantine"
┌────────────┬──────────┐
│ newest_day │  amount  │
│    date    │  int128  │
├────────────┼──────────┤
│ 2026-11-05 │ 52108560 │
└────────────┴──────────┘
┌──────────────┐
│ count_star() │
│    int64     │
├──────────────┤
│            0 │
└──────────────┘
~~~

<!-- run: mkdir -p tmp && sed -E '/"sent": "2026-11-06/s/"units"/"work_units"/' data/events.jsonl > tmp/renamed.jsonl && EVENTS=tmp/renamed.jsonl uv run python -m usage.produce 2026-11-06 2026-11-07 && uv run python -m usage.collect && ! uv run python -m usage.build --now 2026-11-07 -->

Nothing was published. Not the good lines, not the quarantine, not the note that the files were read. People see the numbers up to the 5th, and Airflow sees a failed task. It'll retry twice, fail the same way, and then somebody gets called. That's right: no retry can fix this.

You call the other team. They fix their release and send the day again, with the same event ids. That's all that you have to ask of them:

<!-- run: uv run python -m usage.produce 2026-11-06 2026-11-07 > /dev/null && uv run python -m usage.collect && { uv run python -m usage.build --now 2026-11-07 || true; } && uv run python -m usage.build --now 2026-11-07 --accept && uv run duckdb warehouse.duckdb -c "select reason, count(*) as lines from quarantine group by reason" -->

~~~bash
uv run python -m usage.produce 2026-11-06 2026-11-07 > /dev/null && uv run python -m usage.collect
uv run python -m usage.build --now 2026-11-07 || true
uv run python -m usage.build --now 2026-11-07 --accept
uv run duckdb warehouse.duckdb -c "select reason, count(*) as lines from quarantine group by reason"
~~~

~~~text
$ uv run python -m usage.produce 2026-11-06 2026-11-07 > /dev/null && uv run python -m usage.collect
6066 new records
$ uv run python -m usage.build --now 2026-11-07 || true
warning: nobody submitted a job for 76 minutes from 11-05 03:09
HELD, nothing was published: 1951 of 12132 new lines can't be used, mostly: finished without units
$ uv run python -m usage.build --now 2026-11-07 --accept
warning: nobody submitted a job for 76 minutes from 11-05 03:09
6 new files, rebuilt 3 days: 11-04 11-05 11-06
$ uv run duckdb warehouse.duckdb -c "select reason, count(*) as lines from quarantine group by reason"
┌────────────────────────┬───────┐
│         reason         │ lines │
│        varchar         │ int64 │
├────────────────────────┼───────┤
│ finished without units │  1951 │
└────────────────────────┴───────┘
~~~

The bad lines are still in the raw files, so the audit objects again. This time you know why, and `--accept` is your signature. The good copies filled the gap, and the bad ones stay in quarantine for whoever asks.

### Step 5. Half a day

One more. At ten in the morning of the 7th, a network link breaks. Every event that arrived is perfect:

<!-- run: uv run python -m usage.produce 2026-11-07 2026-11-07T10 > /dev/null && uv run python -m usage.collect && { uv run python -m usage.build --now 2026-11-08 || true; } && uv run python -m usage.produce 2026-11-07T10 2026-11-08 > /dev/null && uv run python -m usage.collect && uv run python -m usage.build --now 2026-11-08 -->

~~~bash
uv run python -m usage.produce 2026-11-07 2026-11-07T10 > /dev/null && uv run python -m usage.collect
uv run python -m usage.build --now 2026-11-08 || true
uv run python -m usage.produce 2026-11-07T10 2026-11-08 > /dev/null && uv run python -m usage.collect
uv run python -m usage.build --now 2026-11-08
~~~

~~~text
$ uv run python -m usage.produce 2026-11-07 2026-11-07T10 > /dev/null && uv run python -m usage.collect
2459 new records
$ uv run python -m usage.build --now 2026-11-08 || true
warning: the newest event is 841 minutes old
HELD, nothing was published: yesterday had 803 jobs, and 2000 are usual
$ uv run python -m usage.produce 2026-11-07T10 2026-11-08 > /dev/null && uv run python -m usage.collect
3576 new records
$ uv run python -m usage.build --now 2026-11-08
6 new files, rebuilt 3 days: 11-05 11-06 11-07
~~~

No contract could have found that, because there's nothing wrong with any line. When the link came back, the next run went through by itself, with no signature needed.

## Break it

How fine is this net? Let your biggest customer disappear for a day. Acme has 30 percent of all jobs:

<!-- run: grep -v '"acme"' data/events.jsonl > tmp/no-acme.jsonl && EVENTS=tmp/no-acme.jsonl uv run python -m usage.produce 2026-11-08 2026-11-09 > /dev/null && uv run python -m usage.collect && uv run python -m usage.build --now 2026-11-09 && uv run duckdb warehouse.duckdb -c "select day, count(*) filter (tenant = 'acme') as acme, count(*) as jobs from fact_usage where day >= '2026-11-06' group by day order by day" -->

~~~bash
grep -v '"acme"' data/events.jsonl > tmp/no-acme.jsonl
EVENTS=tmp/no-acme.jsonl uv run python -m usage.produce 2026-11-08 2026-11-09 > /dev/null && uv run python -m usage.collect
uv run python -m usage.build --now 2026-11-09
uv run duckdb warehouse.duckdb -c "select day, count(*) filter (tenant = 'acme') as acme, count(*) as jobs from fact_usage where day >= '2026-11-06' group by day order by day"
~~~

~~~text
$ grep -v '"acme"' data/events.jsonl > tmp/no-acme.jsonl
$ EVENTS=tmp/no-acme.jsonl uv run python -m usage.produce 2026-11-08 2026-11-09 > /dev/null && uv run python -m usage.collect
4268 new records
$ uv run python -m usage.build --now 2026-11-09
3 new files, rebuilt 3 days: 11-06 11-07 11-08
$ uv run duckdb warehouse.duckdb -c "select day, count(*) filter (tenant = 'acme') as acme, count(*) as jobs from fact_usage where day >= '2026-11-06' group by day order by day"
┌────────────┬───────┬───────┐
│    day     │ acme  │ jobs  │
│    date    │ int64 │ int64 │
├────────────┼───────┼───────┤
│ 2026-11-06 │   570 │  1930 │
│ 2026-11-07 │   570 │  1928 │
│ 2026-11-08 │     0 │  1345 │
└────────────┴───────┴───────┘
~~~

It went through. 70 percent is more than half, and nobody was alarmed that the largest invoice of the day is zero. You could compare each customer with its own past. But a small one has quiet days for good reasons, and an alarm that rings every week gets switched off. Every check has a limit like this one. Know it, and write it down. This one is yours to improve, in the [exercises](../exercises.md).

## Check it

Bring the rest of the events, and compare the end with what a single run gives:

<!-- run: uv run python -m usage.produce 2026-11-08 2026-11-17 > /dev/null && uv run python -m usage.collect && uv run python -m usage.build --now 2026-11-15 && uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f" && rm -rf lake warehouse.duckdb && uv run python -m usage.produce > /dev/null && uv run python -m usage.collect > /dev/null && uv run python -m usage.build && uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f" -->

~~~bash
uv run python -m usage.produce 2026-11-08 2026-11-17 > /dev/null && uv run python -m usage.collect
uv run python -m usage.build --now 2026-11-15
uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
rm -rf lake warehouse.duckdb && uv run python -m usage.produce > /dev/null && uv run python -m usage.collect > /dev/null && uv run python -m usage.build
uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
~~~

~~~text
$ uv run python -m usage.produce 2026-11-08 2026-11-17 > /dev/null && uv run python -m usage.collect
42503 new records
$ uv run python -m usage.build --now 2026-11-15
9 new files, rebuilt 11 days: 11-03 11-06 11-07 11-08 11-09 11-10 11-11 11-12 11-13 11-14 11-15
$ uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
26810,162973580,10666589167047038612
$ rm -rf lake warehouse.duckdb && uv run python -m usage.produce > /dev/null && uv run python -m usage.collect > /dev/null && uv run python -m usage.build
18 new files, rebuilt 15 days: 11-01 11-02 11-03 11-04 11-05 11-06 11-07 11-08 11-09 11-10 11-11 11-12 11-13 11-14 11-15
$ uv run duckdb -csv -noheader warehouse.duckdb -c "select count(*), sum(amount), bit_xor(hash(f)) from fact_usage f"
26810,162973580,10666589167047038612
~~~

A renamed field, a broken link, a missing customer, duplicates and late events, and the same rows as in a perfect world.

**Explain it:** Why does a bad line go into quarantine and not into the bin? Why does a batch stop even if two thirds of its lines are fine? Which faults can't a contract find? Why must the audit run before the commit? Why does `now` come from outside? When is `--accept` the wrong answer?

**Read.** Google's SRE workbook, [*Data Processing Pipelines*](https://sre.google/workbook/data-processing/), the section "Pipeline Best Practices". Which of its points have you built, and which one is still missing here?

Now run the [gate](../gate/README.md), and then the [review lab](../review-lab.md). After that, [Columnar storage](../../02-columnar-storage/README.md) opens the box that you've been using all along: how can a database add up millions of rows in a blink?
