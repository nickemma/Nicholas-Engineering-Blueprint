# 00 Before you start

Switchyard runs jobs for its customers, and every job leaves a trail of events: submitted, started, finished. Somebody has to turn that trail into an invoice. If a number on it is wrong, a customer finds out before you do.

That's the work of a **data engineer**: programs that collect records, clean them, and turn them into tables that other people build on. The queries are rarely hard. The hard part is that events come late, come twice, or don't come at all, that programs die halfway, and that last month's prices were different. In this module you'll build such a pipeline and make it trustworthy, one failure at a time.

You need the core up to [Docker and Postgres](../../../../2-core/03-docker-and-postgres/README.md) and the [Event streams](../../../shared-units/event-streams/README.md) unit. You've seen a little SQL there. This module starts with joins and groups, and goes on from there.

## The tools

| Tool | What it does here |
|---|---|
| **DuckDB** | A database made for questions about many rows. It's one file and one program, with no server to run |
| **Kafka** | The log that events arrive on (lesson 03) |
| **dbt** | Runs a folder of SQL queries in the right order, and tests the results (lesson 07) |
| **Airflow** | Runs the pipeline every day, retries, and catches up (lesson 08) |

You could rent all of this as a service. Here everything runs on your laptop, so you can look inside each part, and kill it.

## Set up the lab

~~~bash
export blueprint=$(pwd)
mkdir -p ~/usage-lab && cd ~/usage-lab
~~~

Create `pyproject.toml` and `.gitignore`:

<!-- file: pyproject.toml -->
~~~toml
[project]
name = "usage-lab"
version = "0.1.0"
requires-python = ">=3.14,<3.15"
dependencies = [
    "confluent-kafka==2.16.0",
    "dbt-core==1.12.8",
    "dbt-duckdb==1.12.0",
    "duckdb==2.0.1",
    "duckdb-cli==2.0.1",
    "pytest==9.1.1",
]

[tool.uv]
package = false

[tool.pytest.ini_options]
pythonpath = ["."]
testpaths = ["tests"]
~~~

<!-- file: .gitignore -->
~~~text
.venv/
__pycache__/
.pytest_cache/
/data/
/lake/
/tmp/
*.duckdb
*.duckdb.wal
~~~

<!-- run: uv sync -q && uv run duckdb -c "select version()" -->

~~~bash
uv sync -q
uv run duckdb -c "select version()"
~~~

## Make the events

You need events that behave badly in the ways that real ones do, and the same ones as in this guide, so that you can compare numbers. Create `usage/__init__.py` as an empty file, and then `usage/generate.py`:

<!-- file: usage/__init__.py -->
~~~python
~~~

<!-- file: usage/generate.py -->
~~~python
"""Two weeks of Switchyard's job events, the same on every machine.

usage: python -m usage.generate [FOLDER] [JOBS_PER_DAY]

Events are written in the order in which they arrive. That isn't the order in
which they happened: some come hours late, and some come twice.
"""
import json
import random
import sys
from datetime import datetime, timedelta
from pathlib import Path

START, DAYS = datetime(2026, 11, 1), 14
OUTAGE = datetime(2026, 11, 5, 3, 10), datetime(2026, 11, 5, 4, 25)  # nobody could submit
KINDS = {"checksum": (1, 20), "compress": (5, 60), "sort": (20, 200)}  # units of work, from and to
TENANTS = [  # id, name, country, share of all jobs, e-mail addresses
    ("acme", "Acme Robotics", "CA", 30, ["ops@acme.example", "finance@acme.example"]),
    ("birch", "Birch Health", "CA", 18, ["it@birch.example"]),
    ("cobalt", "Cobalt Games", "US", 14, ["build@cobalt.example", "cto@cobalt.example", "bills@cobalt.example"]),
    ("delta", "Delta Maps", "US", 12, ["data@delta.example"]),
    ("ember", "Ember Energy", "DE", 10, ["ops@ember.example"]),
    ("fjord", "Fjord Shipping", "NO", 8, ["it@fjord.example", "bills@fjord.example"]),
    ("grove", "Grove Foods", "US", 5, ["it@grove.example"]),
    ("harbor", "Harbor Bank", "CA", 3, ["risk@harbor.example"]),
    ("iris", "Iris Optics", "JP", 0, ["hello@iris.example"]),  # signed up, never ran a job
]
PRICES = [  # kind, valid from, millionths of a dollar for one unit
    ("checksum", "2026-01-01", 40), ("compress", "2026-01-01", 90),
    ("sort", "2026-01-01", 120), ("sort", "2026-11-08", 150),
]


def stamp(t):
    return t.isoformat(timespec="milliseconds")


def events(jobs_per_day, seed=7):
    """All events, in the order in which they arrive."""
    rng, found = random.Random(seed), []
    names, shares = [t[0] for t in TENANTS], [t[3] for t in TENANTS]
    for number in range(DAYS * jobs_per_day):
        day = START + timedelta(days=number // jobs_per_day)
        submitted = day + timedelta(milliseconds=rng.randrange(86_400_000))
        tenant, kind = rng.choices(names, shares)[0], rng.choice(list(KINDS))
        units = rng.randint(*KINDS[kind])
        if OUTAGE[0] <= submitted < OUTAGE[1]:
            continue
        started = submitted + timedelta(milliseconds=rng.randrange(50, 20_000))
        ended = started + timedelta(milliseconds=units * rng.randrange(900, 1_500))
        last = "failed" if rng.random() < 0.04 else "finished"
        for kind_of_event, at in (("submitted", submitted), ("started", started), (last, ended)):
            event = {"event": f"{number:07}-{kind_of_event}", "job": number, "tenant": tenant, "kind": kind,
                     "type": kind_of_event, "happened": stamp(at)}
            if kind_of_event == "finished":
                event["units"] = units
            chance = rng.random()
            sent = at + timedelta(milliseconds=rng.randrange(5, 900))
            if chance < 0.01:  # the machine was offline for a while
                sent = at + timedelta(minutes=rng.randrange(60, 40 * 60))
            found.append((sent, event))
            if chance > 0.99:  # sent again, because nobody confirmed it
                found.append((sent + timedelta(minutes=rng.randrange(1, 60)), event))
    found.sort(key=lambda pair: (pair[0], pair[1]["event"]))
    return [event | {"sent": stamp(sent)} for sent, event in found]


def table(path, header, rows):
    path.write_text("\n".join([header, *(",".join(map(str, row)) for row in rows)]) + "\n")


def main():
    folder = Path(sys.argv[1] if len(sys.argv) > 1 else "data")
    folder.mkdir(parents=True, exist_ok=True)
    every = events(int(sys.argv[2]) if len(sys.argv) > 2 else 2_000)
    with open(folder / "events.jsonl", "w") as f:
        f.writelines(json.dumps(event) + "\n" for event in every)
    table(folder / "tenants.csv", "tenant,name,country", [t[:3] for t in TENANTS])
    table(folder / "contacts.csv", "tenant,email", [(t[0], mail) for t in TENANTS for mail in t[4]])
    table(folder / "prices.csv", "kind,valid_from,micros", PRICES)
    print(f"{len(every)} events in {folder}/events.jsonl")


if __name__ == "__main__":
    main()
~~~

<!-- run: uv run python -m usage.generate && sha256sum data/events.jsonl && head -3 data/events.jsonl -->

~~~bash
uv run python -m usage.generate
sha256sum data/events.jsonl
head -3 data/events.jsonl
~~~
~~~text
$ uv run python -m usage.generate
84600 events in data/events.jsonl
$ sha256sum data/events.jsonl
b6664e868748866635c76846adb4550535d546c1865d8d660b6bc1c45b6a4a97  data/events.jsonl
$ head -3 data/events.jsonl
{"event": "0000285-submitted", "job": 285, "tenant": "birch", "kind": "sort", "type": "submitted", "happened": "2026-11-01T00:02:05.129", "sent": "2026-11-01T00:02:05.374"}
{"event": "0000574-submitted", "job": 574, "tenant": "birch", "kind": "sort", "type": "submitted", "happened": "2026-11-01T00:02:07.003", "sent": "2026-11-01T00:02:07.145"}
{"event": "0000574-started", "job": 574, "tenant": "birch", "kind": "sort", "type": "started", "happened": "2026-11-01T00:02:09.158", "sent": "2026-11-01T00:02:09.717"}
~~~

Your hash should be the same as ours. If it isn't, look for a typo in the generator before you go on.

An event says what happened (`type`), to which job, and when (`happened`). `sent` is when it reached us. Only `finished` events have `units`, the work that the customer pays for. A failed job costs nothing.

Make the directory a Git repository, and commit as you finish each lesson.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. All counts and amounts should match ours exactly. Times won't: ours come from an 8-core AMD Ryzen 7 PRO 5850U laptop, under WSL.
