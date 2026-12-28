# 05 Late and duplicate events

## The problem

It's the morning of 4 November. You compute the bill for the 3rd. On the 5th, a machine that was offline comes back, and sends events from the 3rd. Your bill is now wrong, and it was right when you made it.

You could compute everything again every morning. With two weeks of data that takes a second. With two years it takes hours, for a handful of late events. You could process only what's new and *add* it to the totals, and then a duplicate gets added too. So which days do you compute again?

## The mental model

Every event has two times:

- **Event time** (`happened`): when it took place. The bill goes by this one.
- **Arrival time** (`sent`, and then the place in the log): when we heard about it. The pipeline works through the log in this order.

New files bring events of today, some of yesterday, and a few that are older. So look into them, and find out **which days they touch**. Then compute those days again, *whole*, and leave all others alone.

A day is never patched. It's replaced. A total that's computed from all of its events is right however often you compute it. A total to which you add something is right only if you add each thing exactly once.

## The pattern

New rows → remove what you already have → which days do they touch → replace those days, all in one transaction, together with the note of which files you've read.

## Build it

### Step 1. How late is late?

Measure before you decide anything:

<!-- run: uv run duckdb warehouse.duckdb -c " select sent::date - day as days_late, count(*) as events, round(100.0 * count(*) / sum(count(*)) over (), 2) as percent from events group by days_late order by days_late" -->

~~~bash
uv run duckdb warehouse.duckdb -c "
  select sent::date - day as days_late, count(*) as events,
         round(100.0 * count(*) / sum(count(*)) over (), 2) as percent
  from events group by days_late order by days_late"
~~~

~~~text
$ uv run duckdb warehouse.duckdb -c "
  select sent::date - day as days_late, count(*) as events,
         round(100.0 * count(*) / sum(count(*)) over (), 2) as percent
  from events group by days_late order by days_late"
┌───────────┬────────┬─────────┐
│ days_late │ events │ percent │
│   int64   │ int64  │ double  │
├───────────┼────────┼─────────┤
│         0 │  83077 │   99.23 │
│         1 │    514 │    0.61 │
│         2 │    127 │    0.15 │
└───────────┴────────┴─────────┘
~~~

Nearly all events are there on the day itself. Fewer than one in a hundred come a day or two later. There's no moment at which you can be *sure* that a day is complete. You can only say how sure you want to be.

### Step 2. The build

Create `usage/build.py`:

<!-- file: usage/build.py -->
~~~python
"""Bring the warehouse up to date with the raw files.

usage: python -m usage.build
"""
from pathlib import Path

import duckdb

from usage.collect import here

COLUMNS = """{event: 'VARCHAR', job: 'BIGINT', tenant: 'VARCHAR', kind: 'VARCHAR',
    type: 'VARCHAR', happened: 'TIMESTAMP', units: 'BIGINT', sent: 'TIMESTAMP'}"""


def connect(path="warehouse.duckdb"):
    db = duckdb.connect(path)
    db.execute(Path("sql/schema.sql").read_text())
    db.execute("create table if not exists loads (file varchar primary key, loaded timestamp)")
    return db


def take_in(db, raw):
    """New raw files into events. Leaves the days that they touch in the table touched."""
    known = {file for (file,) in db.execute("select file from loads").fetchall()}
    new = sorted(str(path) for path in Path(raw).glob("*/*.jsonl") if str(path) not in known)
    db.execute("create or replace temp table touched (day date)")
    if not new:
        return 0
    db.execute(f"""
        create or replace temp table arrived as
        select *, happened::date as day
        from read_json($files, format = 'newline_delimited', columns = {COLUMNS})
        qualify row_number() over (partition by event order by sent) = 1""", {"files": new})
    db.execute("delete from arrived where event in (select event from events)")
    db.execute("insert into touched select distinct day from arrived")
    db.execute("insert into events by name from arrived")
    db.executemany("insert into loads values (?, now()::timestamp)", [[file] for file in new])
    return len(new)


def rebuild(db):
    """Replace all rows of every touched day."""
    db.execute("delete from fact_usage where day in (from touched)")
    here("deleted")
    db.execute("insert into fact_usage from usage_lines where day in (from touched)")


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

Duplicates are removed twice, because there are two kinds. `qualify` handles two copies in the *same* batch, and the `delete` handles a copy of something from an *earlier* one. The files that we've read are noted in `loads`, in the same transaction as the events. It's lesson 03's rule again, and here a real transaction makes it easy.

### Step 3. Live through it

Go back to 1 November, and take the days one at a time. Each morning you produce what was sent since the last one, collect it and build:

~~~bash
rm -rf lake warehouse.duckdb
uv run python -m usage.produce 2026-11-02 > /dev/null
for day in 02 03 04 05 06 07 08 09 10; do
  uv run python -m usage.collect > /dev/null
  printf '%s  ' "11-$day"; uv run python -m usage.build
  uv run duckdb -csv -noheader warehouse.duckdb -c "select '       bill for 11-03: ' || coalesce(sum(amount)::varchar, 'none yet') from fact_usage where day = '2026-11-03'"
  uv run python -m usage.produce 2026-11-$day 2026-11-$(printf '%02d' $((10#$day + 1))) > /dev/null
done
~~~

~~~text
$ rm -rf lake warehouse.duckdb
$ uv run python -m usage.produce 2026-11-02 > /dev/null
$ for day in 02 03 04 05 06 07 08 09 10; do
  uv run python -m usage.collect > /dev/null
  printf '%s  ' "11-$day"; uv run python -m usage.build
  uv run duckdb -csv -noheader warehouse.duckdb -c "select '       bill for 11-03: ' || coalesce(sum(amount)::varchar, 'none yet') from fact_usage where day = '2026-11-03'"
  uv run python -m usage.produce 2026-11-$day 2026-11-$(printf '%02d' $((10#$day + 1))) > /dev/null
done
11-02  3 new files, rebuilt 1 days: 11-01
       bill for 11-03: none yet
11-03  3 new files, rebuilt 2 days: 11-01 11-02
       bill for 11-03: none yet
11-04  3 new files, rebuilt 3 days: 11-01 11-02 11-03
       bill for 11-03: 10375370
11-05  3 new files, rebuilt 3 days: 11-02 11-03 11-04
       bill for 11-03: 10465820
11-06  3 new files, rebuilt 3 days: 11-03 11-04 11-05
       bill for 11-03: 10503890
11-07  3 new files, rebuilt 3 days: 11-04 11-05 11-06
       bill for 11-03: 10503890
11-08  3 new files, rebuilt 3 days: 11-05 11-06 11-07
       bill for 11-03: 10503890
11-09  3 new files, rebuilt 3 days: 11-06 11-07 11-08
       bill for 11-03: 10503890
11-10  3 new files, rebuilt 3 days: 11-07 11-08 11-09
       bill for 11-03: 10503890
~~~

<!-- run: rm -rf lake warehouse.duckdb && uv run python -m usage.produce 2026-11-02 && for day in 02 03 04 05 06; do uv run python -m usage.collect && uv run python -m usage.build || exit 1; uv run python -m usage.produce 2026-11-$day 2026-11-$(printf '%02d' $((10#$day + 1))) || exit 1; done -->

Follow the bill for the 3rd. It's there on the morning of the 4th, grows on the 5th, and once more on the 6th. Every morning rebuilds about three days, whether the warehouse holds a week or a year.

Let the rest arrive at once, and compare with lesson 04, which saw everything together:

<!-- run: uv run python -m usage.produce > /dev/null && rm -rf lake && uv run python -m usage.collect && uv run python -m usage.build && uv run duckdb warehouse.duckdb -f sql/invoice.sql -->

~~~bash
uv run python -m usage.produce > /dev/null && rm -rf lake && uv run python -m usage.collect
uv run python -m usage.build
uv run duckdb warehouse.duckdb -f sql/invoice.sql
~~~

~~~text
$ uv run python -m usage.produce > /dev/null && rm -rf lake && uv run python -m usage.collect
84600 new records
$ uv run python -m usage.build
18 new files, rebuilt 8 days: 11-08 11-09 11-10 11-11 11-12 11-13 11-14 11-15
$ uv run duckdb warehouse.duckdb -f sql/invoice.sql
┌────────────────┬───────┬────────┬─────────┐
│      name      │ jobs  │ units  │ dollars │
│    varchar     │ int64 │ int128 │ varchar │
├────────────────┼───────┼────────┼─────────┤
│ Acme Robotics  │  8029 │ 408175 │ 48.62   │
│ Birch Health   │  4929 │ 253731 │ 30.36   │
│ Cobalt Games   │  3691 │ 185478 │ 21.90   │
│ Delta Maps     │  3160 │ 161780 │ 19.20   │
│ Ember Energy   │  2709 │ 140896 │ 16.86   │
│ Fjord Shipping │  2108 │ 103769 │ 12.23   │
│ Grove Foods    │  1343 │  70920 │ 8.57    │
│ Harbor Bank    │   840 │  43191 │ 5.13    │
└────────────────┴───────┴────────┴─────────┘
~~~

Did you expect only the new days? We deleted `lake`, and the collector cut the files at other places, so all of them have names that `loads` has never seen. The build read everything again, and threw away what it knew. The result is the same, to the last unit. That's worth more than speed.

### Step 4. Kill it

Create `tests/test_build.py`:

<!-- file: tests/test_build.py -->
~~~python
import json
import os
import random
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from usage.build import build, connect
from usage.generate import PRICES, TENANTS, events, table

RESULT = "select day, tenant, kind, count(*), sum(units), sum(amount) from fact_usage group by all order by all"


@pytest.fixture(scope="module")
def every():
    return events(60, seed=11)


@pytest.fixture
def lab(tmp_path, monkeypatch):
    shutil.copytree("sql", tmp_path / "sql")
    (tmp_path / "data").mkdir()
    table(tmp_path / "data/tenants.csv", "tenant,name,country", [t[:3] for t in TENANTS])
    table(tmp_path / "data/prices.csv", "kind,valid_from,micros", PRICES)
    monkeypatch.setenv("PYTHONPATH", os.getcwd())
    monkeypatch.chdir(tmp_path)
    return tmp_path


def put(number, batch):
    path = Path(f"lake/raw/0/{number:03}.jsonl")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(event) + "\n" for event in batch))


def expected(every):
    """The same bill, computed without SQL."""
    seen, bill = set(), {}
    for e in every:
        if e["event"] in seen or e["type"] != "finished":
            continue
        seen.add(e["event"])
        price = [m for kind, since, m in PRICES if kind == e["kind"] and since <= e["happened"][:10]][-1]
        jobs, units, amount = bill.get((e["happened"][:10], e["tenant"], e["kind"]), (0, 0, 0))
        bill[e["happened"][:10], e["tenant"], e["kind"]] = jobs + 1, units + e["units"], amount + e["units"] * price
    return sorted((*key, *value) for key, value in bill.items())


def result(db):
    return [(str(day), *rest) for day, *rest in db.execute(RESULT).fetchall()]


@pytest.mark.parametrize("seed", range(4))
def test_any_cut_and_any_order_give_the_same_bill(lab, every, seed):
    rng, shuffled, db, number = random.Random(seed), list(every), connect(), 0
    rng.shuffle(shuffled)
    while shuffled:
        size = rng.randrange(1, 900)
        batch, shuffled = shuffled[:size], shuffled[size:]
        put(number, batch + rng.sample(batch, len(batch) // 10))  # and some of them twice
        number += 1
        build(db)
    assert result(db) == expected(every)


@pytest.mark.parametrize("point", ["taken", "deleted"])
def test_a_kill_in_the_middle_changes_nothing(lab, every, point):
    put(0, every[:1500])
    build(connect())
    before = result(connect())
    put(1, every[1500:])
    run = subprocess.run([sys.executable, "-m", "usage.build"], env=os.environ | {"FAULT": point})
    assert run.returncode == -9
    db = connect()
    assert result(db) == before
    build(db)
    assert result(db) == expected(every)
~~~

<!-- run: uv run pytest -q -->

~~~bash
uv run pytest -q
~~~

~~~text
$ uv run pytest -q
...........                                                                                            [100%]
11 passed in 3.40s
~~~

`expected` computes the bill a second time, in plain Python, without looking at the SQL. The first test then cuts the events into random pieces, in a random order, with extra copies. If the bill depended on how events arrive, it would find out.

## Break it

SQL has a statement for "insert what's new": `MERGE`. It looks like it handles duplicates, so people drop the `qualify`. Create `sql/merge_wrong.sql`:

<!-- file: sql/merge_wrong.sql -->
~~~sql
create or replace temp table target as select 'a' as event, 1 as units;
create or replace temp table arrived as from (values ('a', 1), ('b', 5), ('b', 5)) v(event, units);
merge into target t using arrived a on t.event = a.event
    when not matched then insert values (a.event, a.units);
from target order by event;
~~~

`a` is known, and `b` is new and came twice. How many rows will there be?

<!-- run: uv run duckdb -f sql/merge_wrong.sql -->

~~~bash
uv run duckdb -f sql/merge_wrong.sql
~~~

~~~text
$ uv run duckdb -f sql/merge_wrong.sql
┌─────────┬───────┐
│  event  │ units │
│ varchar │ int32 │
├─────────┼───────┤
│ a       │     1 │
│ b       │     5 │
│ b       │     5 │
└─────────┴───────┘
~~~

Each arriving row is compared with the table *as it was before* the statement. Neither copy of `b` was there, so both are "not matched", and both go in. `MERGE` protects you from the last batch, and not from this one. It's still a good tool, and dbt will use it in lesson 07. But the source must have one row for each key before you give it to `MERGE`.

## Check it

<!-- run: uv run duckdb warehouse.duckdb -f sql/check_tables.sql && uv run python -m usage.build -->

~~~bash
uv run duckdb warehouse.duckdb -f sql/check_tables.sql
uv run python -m usage.build
~~~

~~~text
$ uv run duckdb warehouse.duckdb -f sql/check_tables.sql
┌──────────────────────────┬───────┐
│           what           │ wrong │
│         varchar          │ int64 │
├──────────────────────────┼───────┤
│ jobs billed twice        │     0 │
│ jobs not billed          │     0 │
│ lines without a price    │     0 │
│ lines without a customer │     0 │
│ periods that overlap     │     0 │
└──────────────────────────┴───────┘
$ uv run python -m usage.build
0 new files, rebuilt 0 days:
~~~

**Explain it:** Which of an event's two times decides the bill, and which decides the order of work? Why is a day replaced and not patched? Which two kinds of duplicates are there? What happens if the process dies after `take_in` and before the commit? When would you stop accepting late events, and who should decide it?

**Read.** Tyler Akidau's [*Streaming 101*](https://www.oreilly.com/radar/the-world-beyond-batch-streaming-101/), from "Event time vs. processing time" up to the first figure of that section. What does he call the distance between the two times?

The bill for the 3rd changed two days later. If you'd already sent the invoice, what then? And what if the *rules* change, for days that are long done? That's lesson 06.
