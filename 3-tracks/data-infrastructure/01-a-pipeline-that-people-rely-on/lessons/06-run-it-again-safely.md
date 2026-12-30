# 06 Run it again safely

## The problem

Three things will happen to your pipeline this year. A job dies halfway, and somebody starts it again. Somebody finds a mistake in the rules, and all of October has to be computed again. And a late event changes the bill for a day whose invoice has already been paid.

In each case, the same question decides whether you sleep well: **what happens if I run this again?**

## The mental model

- A step is **idempotent** if running it twice leaves the same result as running it once. Replacing a day is idempotent. Adding to a total isn't.
- A **backfill** computes old days again, because the rules or the inputs changed. It's the same step, for many days.
- **Compare before you publish.** Build the new version next to the old one, look at the difference, and swap them in one transaction. People who read the table see the old one or the new one, and never half of each.
- **What we believe and what we said are two tables.** A fact table shows what we know *now*, so it changes. An invoice is a statement that somebody made on a certain day, so it never does. The difference between the two goes onto the next invoice.

## The pattern

Build beside, compare, swap. And freeze what has left the house.

## Build it

### Step 1. A fingerprint

To see whether two runs agree, you need something shorter than 26,000 rows. Create `sql/fingerprint.sql`:

<!-- file: sql/fingerprint.sql -->
~~~sql
-- Changes if any value in any row changes. Doesn't depend on the order of the rows.
select count(*) as lines, sum(amount) as amount, bit_xor(hash(f)) as fingerprint from fact_usage f;
~~~

Forget which files were loaded, and build again. That's what a restart after a disaster looks like:

<!-- run: uv run duckdb warehouse.duckdb -f sql/fingerprint.sql && uv run duckdb warehouse.duckdb -c "delete from loads" -c "delete from events where day = '2026-11-05'" && uv run python -m usage.build && uv run duckdb warehouse.duckdb -f sql/fingerprint.sql -->

~~~bash
uv run duckdb warehouse.duckdb -f sql/fingerprint.sql
uv run duckdb warehouse.duckdb -c "delete from loads" -c "delete from events where day = '2026-11-05'"
uv run python -m usage.build
uv run duckdb warehouse.duckdb -f sql/fingerprint.sql
~~~

~~~text
$ uv run duckdb warehouse.duckdb -f sql/fingerprint.sql
┌───────┬───────────┬─────────────────────┐
│ lines │  amount   │     fingerprint     │
│ int64 │  int128   │       uint64        │
├───────┼───────────┼─────────────────────┤
│ 26809 │ 162873180 │ 8453740163759671341 │
└───────┴───────────┴─────────────────────┘
$ uv run duckdb warehouse.duckdb -c "delete from loads" -c "delete from events where day = '2026-11-05'"
$ uv run python -m usage.build
18 new files, rebuilt 1 days: 11-05
$ uv run duckdb warehouse.duckdb -f sql/fingerprint.sql
┌───────┬───────────┬─────────────────────┐
│ lines │  amount   │     fingerprint     │
│ int64 │  int128   │       uint64        │
├───────┼───────────┼─────────────────────┤
│ 26809 │ 162873180 │ 8453740163759671341 │
└───────┴───────────┴─────────────────────┘
~~~

Same fingerprint. It rebuilt only the day that had lost its events. That works because nothing in the result depends on *when* it ran. Three things break it, and all three look harmless:

| In the query | Why the second run differs |
|---|---|
| `insert` without a `delete` for the same days | Every row is there twice |
| `now()` or `current_date` in a column or a filter | A rerun on Friday of Monday's job works on Friday |
| `row_number()` with ties in its order | Either copy may win |

### Step 2. A new rule

The finance team has a new contract: **every job is billed for at least 5 units.** That's one line. Change the view in `sql/schema.sql`:

<!-- edit: sql/schema.sql -->
~~~sql
select e.day, e.job, e.tenant, e.kind, e.units, p.micros as price, e.units * p.micros as amount
~~~
~~~sql
select e.day, e.job, e.tenant, e.kind, e.units, p.micros as price, greatest(e.units, 5) * p.micros as amount
~~~

What's in `fact_usage` after the next build? Old amounts, for all days but the ones that a late event happens to touch. Those get the new rule. So now the table follows two rules, and which one applies depends on the weather. A new rule needs a backfill.

Create `usage/backfill.py`:

<!-- file: usage/backfill.py -->
~~~python
"""Compute all days again with the rules as they are now, compare, and publish on request.

usage: python -m usage.backfill [--publish]
"""
import sys

from usage.build import connect
from usage.collect import here

DIFFERENCE = """
    with old as (select day, count(*) as lines, sum(amount) as amount from fact_usage group by day),
         new as (select day, count(*) as lines, sum(amount) as amount from next_usage group by day)
    select day, coalesce(new.lines, 0) - coalesce(old.lines, 0) as lines,
           coalesce(new.amount, 0) - coalesce(old.amount, 0) as amount,
           day in (select day from invoiced) as invoiced
    from old full join new using (day)
    where old.lines is distinct from new.lines or old.amount is distinct from new.amount
    order by day"""


def main():
    db = connect()
    db.execute("begin")
    db.execute("create or replace table next_usage as from usage_lines")
    changes = db.execute(DIFFERENCE).fetchall()
    for day, lines, amount, invoiced in changes:
        print(f"{day}  lines {lines:+}  amount {amount:+}{'  ALREADY INVOICED' if invoiced else ''}")
    print(len(changes), "days change")
    if "--publish" not in sys.argv:
        db.execute("rollback")
        return
    db.execute("drop table fact_usage")
    here("dropped")
    db.execute("alter table next_usage rename to fact_usage")
    db.execute("commit")
    print("published")


if __name__ == "__main__":
    main()
~~~

`full join` keeps days that exist on one side only. A day that disappears altogether is the worst difference of all, and an inner join would never show it.

### Step 3. Freeze what was sent

`invoiced` doesn't exist yet. Add it to the schema, and with it the view that finds what changed afterwards:

<!-- append: sql/schema.sql -->
~~~sql
-- What we told the customers: one row for each invoiced day and customer. Never updated.
create table if not exists invoiced (day date, tenant varchar, amount hugeint, primary key (day, tenant));

-- What we know now and didn't know then. This goes onto the next invoice.
create or replace view adjustments as
select i.day, i.tenant, coalesce(f.amount, 0) - i.amount as amount
from invoiced i
left join (select day, tenant, sum(amount) as amount from fact_usage group by all) f using (day, tenant)
where coalesce(f.amount, 0) <> i.amount;
~~~

<!-- file: sql/close_first_week.sql -->
~~~sql
insert into invoiced
select d.day, t.tenant, coalesce(sum(f.amount), 0)
from (select unnest(generate_series(date '2026-11-01', date '2026-11-07', interval 1 day))::date as day) d
cross join dim_tenant t
left join fact_usage f on f.day = d.day and f.tenant = t.tenant
group by all
on conflict do nothing;
~~~

Every customer gets a row for every day, even if it's a zero. If Iris Optics turns out to have used something on the 3rd, there has to be a zero to compare with. `on conflict do nothing` makes it safe to close a week twice: the first statement stands.

<!-- run: uv run python -c "from usage.build import connect; connect()" && uv run duckdb warehouse.duckdb -f sql/close_first_week.sql -c "select count(*) as statements, sum(amount) as amount from invoiced" && uv run python -m usage.backfill -->

~~~bash
uv run python -c "from usage.build import connect; connect()"
uv run duckdb warehouse.duckdb -f sql/close_first_week.sql -c "select count(*) as statements, sum(amount) as amount from invoiced"
uv run python -m usage.backfill
~~~

~~~text
$ uv run python -c "from usage.build import connect; connect()"
$ uv run duckdb warehouse.duckdb -f sql/close_first_week.sql -c "select count(*) as statements, sum(amount) as amount from invoiced"
┌────────────┬──────────┐
│ statements │  amount  │
│   int64    │  int128  │
├────────────┼──────────┤
│         63 │ 73366880 │
└────────────┴──────────┘
$ uv run python -m usage.backfill
2026-11-01  lines +0  amount +12000  ALREADY INVOICED
2026-11-02  lines +0  amount +11760  ALREADY INVOICED
2026-11-03  lines +0  amount +12320  ALREADY INVOICED
2026-11-04  lines +0  amount +13120  ALREADY INVOICED
2026-11-05  lines +0  amount +12280  ALREADY INVOICED
2026-11-06  lines +0  amount +12200  ALREADY INVOICED
2026-11-07  lines +0  amount +13240  ALREADY INVOICED
2026-11-08  lines +0  amount +11800
2026-11-09  lines +0  amount +13840
2026-11-10  lines +0  amount +13120
2026-11-11  lines +0  amount +12480
2026-11-12  lines +0  amount +12480
2026-11-13  lines +0  amount +14000
2026-11-14  lines +0  amount +10680
14 days change
~~~

Read the list before you go on. Is this what the finance team asked for?

The contract is new. It can't change what customers were told about the first week. But the rule in the view has no date, so it does, and the word `ALREADY INVOICED` is the only thing that stands between you and seven angry phone calls. A rule has a period of validity, just like a price:

<!-- edit: sql/schema.sql -->
~~~sql
greatest(e.units, 5) * p.micros as amount
~~~
~~~sql
       case when e.day >= date '2026-11-08' then greatest(e.units, 5) else e.units end * p.micros as amount
~~~

<!-- run: uv run python -m usage.backfill --publish && uv run python -m usage.backfill && uv run duckdb warehouse.duckdb -c "select count(*) as adjustments from adjustments" -->

~~~bash
uv run python -m usage.backfill --publish
uv run python -m usage.backfill
uv run duckdb warehouse.duckdb -c "select count(*) as adjustments from adjustments"
~~~

~~~text
$ uv run python -m usage.backfill --publish
2026-11-08  lines +0  amount +11800
2026-11-09  lines +0  amount +13840
2026-11-10  lines +0  amount +13120
2026-11-11  lines +0  amount +12480
2026-11-12  lines +0  amount +12480
2026-11-13  lines +0  amount +14000
2026-11-14  lines +0  amount +10680
7 days change
published
$ uv run python -m usage.backfill
0 days change
$ uv run duckdb warehouse.duckdb -c "select count(*) as adjustments from adjustments"
┌─────────────┐
│ adjustments │
│    int64    │
├─────────────┤
│           0 │
└─────────────┘
~~~

The first week no longer changes. The second `backfill` finds nothing: that's how you check that the table and the rules agree, and you can run it every night.

### Step 4. The event that comes after the invoice

A machine at Harbor Bank was offline for two weeks. It now reports a job from the 3rd. Put it on the log and run the pipeline as always:

<!-- run: echo '{"event": "9000001-finished", "job": 9000001, "tenant": "harbor", "kind": "sort", "type": "finished", "happened": "2026-11-03T09:00:00.000", "units": 100, "sent": "2026-11-16T08:00:00.000"}' >> data/events.jsonl && uv run python -m usage.produce 2026-11-16 2026-11-17 && uv run python -m usage.collect && uv run python -m usage.build && uv run duckdb warehouse.duckdb -c "from adjustments" -c "select amount from invoiced where day = '2026-11-03' and tenant = 'harbor'" -->

~~~bash
echo '{"event": "9000001-finished", "job": 9000001, "tenant": "harbor", "kind": "sort", "type": "finished", "happened": "2026-11-03T09:00:00.000", "units": 100, "sent": "2026-11-16T08:00:00.000"}' >> data/events.jsonl
uv run python -m usage.produce 2026-11-16 2026-11-17
uv run python -m usage.collect
uv run python -m usage.build
uv run duckdb warehouse.duckdb -c "from adjustments" -c "select amount from invoiced where day = '2026-11-03' and tenant = 'harbor'"
~~~

~~~text
$ echo '{"event": "9000001-finished", "job": 9000001, "tenant": "harbor", "kind": "sort", "type": "finished", "happened": "2026-11-03T09:00:00.000", "units": 100, "sent": "2026-11-16T08:00:00.000"}' >> data/events.jsonl
$ uv run python -m usage.produce 2026-11-16 2026-11-17
13 records sent to FileLog
$ uv run python -m usage.collect
13 new records
$ uv run python -m usage.build
3 new files, rebuilt 1 days: 11-03
$ uv run duckdb warehouse.duckdb -c "from adjustments" -c "select amount from invoiced where day = '2026-11-03' and tenant = 'harbor'"
┌────────────┬─────────┬────────┐
│    day     │ tenant  │ amount │
│    date    │ varchar │ int128 │
├────────────┼─────────┼────────┤
│ 2026-11-03 │ harbor  │  12000 │
└────────────┴─────────┴────────┘
┌────────┐
│ amount │
│ int128 │
├────────┤
│ 258020 │
└────────┘
~~~

(The other twelve records were on the log already. Now they're there twice, and nobody notices.)

The fact table has the job, on its true day and at the price of that day. The invoice says what it said. The difference is a row that somebody can put on the next invoice, with a reason.

## Break it

`fact_usage` disappears for a moment in `backfill.py`. What if the process dies exactly there?

<!-- run: uv run duckdb warehouse.duckdb -f sql/fingerprint.sql && { FAULT=dropped uv run python -m usage.backfill --publish || true; } && uv run duckdb warehouse.duckdb -f sql/fingerprint.sql -->

~~~bash
uv run duckdb warehouse.duckdb -f sql/fingerprint.sql
FAULT=dropped uv run python -m usage.backfill --publish || true
uv run duckdb warehouse.duckdb -f sql/fingerprint.sql
~~~

~~~text
$ uv run duckdb warehouse.duckdb -f sql/fingerprint.sql
┌───────┬───────────┬──────────────────────┐
│ lines │  amount   │     fingerprint      │
│ int64 │  int128   │        uint64        │
├───────┼───────────┼──────────────────────┤
│ 26810 │ 162973580 │ 10666589167047038612 │
└───────┴───────────┴──────────────────────┘
$ FAULT=dropped uv run python -m usage.backfill --publish || true
$ uv run duckdb warehouse.duckdb -f sql/fingerprint.sql
┌───────┬───────────┬──────────────────────┐
│ lines │  amount   │     fingerprint      │
│ int64 │  int128   │        uint64        │
├───────┼───────────┼──────────────────────┤
│ 26810 │ 162973580 │ 10666589167047038612 │
└───────┴───────────┴──────────────────────┘
~~~

Nothing happened, because of `begin` and `commit`. In DuckDB and PostgreSQL, dropping and renaming tables is part of a transaction like everything else. In MySQL and Oracle it isn't: each such statement commits at once, and you'd need another way to swap. Always test this on the database that you have.

## Check it

Create `tests/test_backfill.py`:

<!-- file: tests/test_backfill.py -->
~~~python
import sys

import usage.backfill
from tests.test_build import every, lab, put, result  # noqa: F401
from usage.build import build, connect


def test_an_invoice_never_changes(lab, every, capsys, monkeypatch):  # noqa: F811
    late = [e for e in every if e["type"] == "finished" and e["happened"] < "2026-11-04"][::5]
    put(0, [e for e in every if e not in late])
    db = connect()
    build(db)
    db.execute(open("sql/close_first_week.sql").read())
    before = db.execute("from invoiced order by all").fetchall()
    put(1, late)
    build(db)
    assert db.execute("from invoiced order by all").fetchall() == before
    paid, now = (db.execute(f"select sum(amount) from {table} where day <= '2026-11-07'").fetchone()[0]
                 for table in ("invoiced", "fact_usage"))
    assert now > paid
    assert db.execute("select sum(amount) from adjustments").fetchone()[0] == now - paid


def test_a_backfill_without_a_change_changes_nothing(lab, every, capsys, monkeypatch):  # noqa: F811
    put(0, every)
    db = connect()
    build(db)
    before = result(db)
    db.close()
    monkeypatch.setattr(sys, "argv", ["backfill", "--publish"])
    usage.backfill.main()
    assert "0 days change" in capsys.readouterr().out
    assert result(connect()) == before
~~~

`expected` in `test_build.py` still computes the old bill, so it now fails. The new rule belongs there too, written a second time and by hand:

<!-- edit: tests/test_build.py -->
~~~python
        jobs, units, amount = bill.get((e["happened"][:10], e["tenant"], e["kind"]), (0, 0, 0))
        bill[e["happened"][:10], e["tenant"], e["kind"]] = jobs + 1, units + e["units"], amount + e["units"] * price
~~~
~~~python
        paid = max(e["units"], 5) if e["happened"] >= "2026-11-08" else e["units"]
        jobs, units, amount = bill.get((e["happened"][:10], e["tenant"], e["kind"]), (0, 0, 0))
        bill[e["happened"][:10], e["tenant"], e["kind"]] = jobs + 1, units + e["units"], amount + paid * price
~~~

<!-- file: tests/__init__.py -->
~~~python
~~~

<!-- run: uv run pytest -q -->

~~~bash
uv run pytest -q
~~~

~~~text
$ uv run pytest -q
.............                                                                                          [100%]
13 passed in 4.32s
~~~

**Explain it:** What does idempotent mean, and which line of `rebuild` makes it so? Why does a changed rule need a backfill even if you only care about new days? Why `full join`? Why does the invoice table get zeros? Where would you put a refund for a job that never should have run?

**Read.** Maxime Beauchemin, [*Functional Data Engineering*](https://maximebeauchemin.medium.com/functional-data-engineering-a-modern-paradigm-for-batch-data-processing-2327ec32c42a), from the start through "Rebuilding affected partitions" or about half of it. He wrote the first version of Airflow. Which of his rules did this lesson follow, and which did it break?

Your SQL now lives in several files that must run in the right order, and only you know it. Lesson 07 hands that to a tool.
