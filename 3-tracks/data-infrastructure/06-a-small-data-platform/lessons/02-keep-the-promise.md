# 02 Keep the promise

## The problem

Yesterday evening you crossed the days off too early, and one was missing in the lake. The build was happy, the shipping was happy, and Airflow would have shown a green square. If a customer's bill is missing, green squares don't help. Nobody had said what the platform *promises*, so no program could notice that the promise was broken.

And a second question comes with it. Things will go wrong. How often is still fine?

## The mental model

- **Promise a result, not a run.** "The job succeeds every night" is about us. "**Every morning at six, yesterday's bill is in the lake, and it adds up**" is about them. That's a reliability target, an **SLO**, like the ones you know from [Distributed systems fundamentals](../../../../2-core/07-distributed-systems-fundamentals/README.md).
- **Look from the outside.** The check asks the lake, through the workers, with SQL, like a user. If the workers are broken, the check fails, too, and that's right.
- **Data can be late, missing or wrong.** A web server is up or down. A table can be up, fast and wrong. So the check compares: lines against totals, finished jobs against paid ones, the lake against the warehouse.
- **Two kinds of news.** If the promise is broken, wake somebody. If something is strange, but the promise holds, write it on a list for this week. If you mix them, people learn to sleep through both.
- **A budget for bad mornings.** 100 percent isn't possible. We allow one bad morning in 30 days. As long as the budget lasts, build new things. When it's used up, make the old ones safer.

## The pattern

Write the promise down as a question that a program can ask. Ask it from outside, every time. Count the bad answers, and let the count decide what you work on.

## Build it

### Step 1. Look from the outside

<!-- file: pipeline/usage/health.py -->
~~~python
"""Is the promise kept? Yesterday's bill is in the lake, and it's right.

usage: python -m usage.health --now MOMENT     looks, and writes the result down. Exits with 1 if the promise is broken
       python -m usage.health --report         how many mornings were good
"""
import json
import sys
import time
from datetime import date, timedelta
from pathlib import Path

from usage.build import connect
from usage.collect import RAW, files
from usage.lake import ask, lake
from usage.log import PARTITIONS, open_log

MORNINGS = Path("mornings.jsonl")
ALLOWED = 1 / 30  # one bad morning a month


def broken(now):
    """Reasons why the promise isn't kept. Asks the lake through the cluster, as our users do."""
    yesterday = str(date.fromisoformat(now) - timedelta(days=1))
    days = {day: (int(jobs), int(amount)) for day, jobs, amount in ask("SELECT day, jobs, amount FROM days")}
    if yesterday not in days:
        yield f"the bill of {yesterday} isn't there"
    lines = {day: (int(jobs), int(amount)) for day, jobs, amount in ask("SELECT day, count(*), sum(amount) FROM usage GROUP BY day")}
    for day in sorted(days.keys() | lines.keys()):
        if days.get(day) != lines.get(day):
            yield f"{day}: the lines and the total don't agree"
    finished = {day: int(jobs) for day, jobs in ask("SELECT day, count(*) FROM events WHERE type = 'finished' GROUP BY day")}
    if finished != {day: jobs for day, (jobs, _) in days.items()}:
        yield "there are finished jobs that nobody pays for"
    ours = {str(day): (jobs, int(amount)) for day, jobs, amount in connect().execute("select day, count(*), sum(amount) from fact_usage group by day").fetchall()}
    if ours != days:
        yield "the lake and the warehouse don't agree"


def strange():
    """Nobody has to get up for these. Somebody should look at them this week."""
    log = open_log()
    for partition in range(PARTITIONS):
        done = files(RAW / str(partition))
        waiting = log.end(partition) - (done[-1][1] + 1 if done else 0)
        if waiting:
            yield f"{waiting} records of partition {partition} haven't been collected"
    if waiting := connect().execute("select count(distinct day) from to_ship").fetchone()[0]:
        yield f"{waiting} days wait to be shipped"
    for table in ("events", "usage", "days"):
        versions, small = len(lake("log", table).splitlines()), len(lake("files", table).splitlines())
        if versions > 50 or small > 50:
            yield f"{table} has {versions} versions and {small} files"


def report():
    mornings = [json.loads(line) for line in MORNINGS.read_text().splitlines()]
    bad = [m for m in mornings if m["broken"]]
    print(f"{len(mornings) - len(bad)} of {len(mornings)} mornings were good, {len(bad)} bad ones used {len(bad) / (30 * ALLOWED):.0%} of this month's budget")
    for morning in bad:
        print(f"  {morning['now']}: {'; '.join(morning['broken'])}")
    print(f"looking took {max(m['seconds'] for m in mornings):.1f} s at most")


def main():
    if "--report" in sys.argv:
        return report()
    now, start = sys.argv[sys.argv.index("--now") + 1], time.monotonic()
    try:
        reasons = list(broken(now))
    except Exception as error:  # if we can't look, that's a broken promise, too
        reasons = [f"can't look: {error}"]
    with open(MORNINGS, "a") as f:
        f.write(json.dumps({"now": now, "broken": reasons, "seconds": round(time.monotonic() - start, 2)}) + "\n")
    for reason in reasons:
        print("WAKE SOMEBODY:", reason)
    try:
        for reason in strange():
            print("this week:", reason)
    except Exception as error:
        print("this week: can't look at the rest:", error)
    sys.exit(bool(reasons))


if __name__ == "__main__":
    main()
~~~

`broken` is the promise. `strange` is the list for this week. Notice the `except` in `main`: a check that can't look must never say "fine".

<!-- run: cd pipeline && uv run -q python -m usage.health --now 2026-11-06 && echo "kept" -->

~~~bash
cd pipeline
uv run -q python -m usage.health --now 2026-11-06 && echo "kept"
~~~

~~~text
$ cd pipeline
$ uv run -q python -m usage.health --now 2026-11-06 && echo "kept"
kept
~~~

Is it able to say no? A check that has never failed is only a hope. Spoil the lake in three ways:

<!-- run: cd pipeline && lake() { ../target/release/lake lake/tables "$@" > /dev/null; } && again() { uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"; uv run -q python -m usage.ship > /dev/null; } && echo "a day is missing:"; lake delete days "day = '2026-11-05'"; uv run -q python -m usage.health --now 2026-11-06 || again && echo "one job is missing:"; lake delete usage "job = 777"; uv run -q python -m usage.health --now 2026-11-06 || again && echo "no workers:"; PROGRAMS=/nowhere uv run -q python -m usage.health --now 2026-11-06 | cut -c1-90 && rm mornings.jsonl -->

~~~bash
cd pipeline
lake() { ../target/release/lake lake/tables "$@" > /dev/null; }
again() { uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"; uv run -q python -m usage.ship > /dev/null; }
echo "a day is missing:"; lake delete days "day = '2026-11-05'"; uv run -q python -m usage.health --now 2026-11-06 || again
echo "one job is missing:"; lake delete usage "job = 777"; uv run -q python -m usage.health --now 2026-11-06 || again
echo "no workers:"; PROGRAMS=/nowhere uv run -q python -m usage.health --now 2026-11-06 | cut -c1-90
rm mornings.jsonl
~~~

~~~text
$ cd pipeline
$ lake() { ../target/release/lake lake/tables "$@" > /dev/null; }
$ again() { uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"; uv run -q python -m usage.ship > /dev/null; }
$ echo "a day is missing:"; lake delete days "day = '2026-11-05'"; uv run -q python -m usage.health --now 2026-11-06 || again
a day is missing:
WAKE SOMEBODY: the bill of 2026-11-05 isn't there
WAKE SOMEBODY: 2026-11-05: the lines and the total don't agree
WAKE SOMEBODY: there are finished jobs that nobody pays for
WAKE SOMEBODY: the lake and the warehouse don't agree
$ echo "one job is missing:"; lake delete usage "job = 777"; uv run -q python -m usage.health --now 2026-11-06 || again
one job is missing:
WAKE SOMEBODY: 2026-11-01: the lines and the total don't agree
$ echo "no workers:"; PROGRAMS=/nowhere uv run -q python -m usage.health --now 2026-11-06 | cut -c1-90
no workers:
WAKE SOMEBODY: can't look: [Errno 2] No such file or directory: '/nowhere/cluster'
this week: can't look at the rest: [Errno 2] No such file or directory: '/nowhere/lake'
$ rm mornings.jsonl
~~~

### Step 2. Fourteen nights

You can't wait for fourteen real nights, and the accidents that you're afraid of may not come. So rehearse them. Each step may die at each of its points, with a chance of 40 percent, and is tried three times, like in Airflow:

<!-- file: pipeline/usage/rehearse.py -->
~~~python
"""Fourteen nights with accidents. Each step may die at any of its points, and is tried again, as Airflow would do.

usage: python -m usage.rehearse SEED [CHANCE] [TRIES]
"""
import os
import random
import subprocess
import sys
from datetime import date, timedelta

STEPS = {  # each step, and where it may die
    "collect": ["half", "written", "renamed"],
    "build": ["taken", "deleted"],
    "ship": ["shipped-events", "shipped-usage", "shipped-days", "lost-reply"],
}


def step(name, *words, fault=""):
    env = os.environ | {"FAULT": fault} | ({"LOSE_REPLY": "1"} if fault == "lost-reply" else {})
    return subprocess.run([sys.executable, "-m", f"usage.{name}", *words], env=env, capture_output=True, text=True)


def main():
    seed, chance, tries = int(sys.argv[1]), float((sys.argv[2:] or [0.4])[0]), int((sys.argv[3:] or [3])[0])
    rng, before = random.Random(seed), ""
    for night in range(14):
        now = str(date(2026, 11, 2) + timedelta(days=night))
        step("produce", *([before] if before else []), now)
        before, story = now, []
        for name, points in STEPS.items():
            words = ["--now", now] if name == "build" else []
            for _ in range(tries):
                fault = rng.choice(points) if rng.random() < chance else ""
                run = step(name, *words, fault=fault)
                if run.returncode == 0:
                    break
                story.append(f"{name} died at {fault}" if run.returncode == -9 else f"{name}: {run.stderr.strip().splitlines()[-1]}")
            else:
                story.append(f"{name} gave up")
                break
        health = step("health", "--now", now)
        print(now, "good" if health.returncode == 0 else "BAD ", " | ".join(story + health.stdout.splitlines()), flush=True)


if __name__ == "__main__":
    main()
~~~

<!-- run: cd pipeline && rm -rf lake warehouse.duckdb mornings.jsonl && uv run -q python -m usage.rehearse 5 && uv run -q python -m usage.health --report -->

~~~bash
cd pipeline
rm -rf lake warehouse.duckdb mornings.jsonl
uv run -q python -m usage.rehearse 5
uv run -q python -m usage.health --report
~~~

~~~text
$ cd pipeline
$ rm -rf lake warehouse.duckdb mornings.jsonl
$ uv run -q python -m usage.rehearse 5
2026-11-02 good
2026-11-03 good
2026-11-04 good collect died at written | build died at taken
2026-11-05 good build died at taken | ship died at shipped-usage
2026-11-06 BAD  collect died at written | collect died at half | collect died at renamed | collect gave up | WAKE SOMEBODY: the bill of 2026-11-05 isn't there | this week: 1984 records of partition 1 haven't been collected | this week: 1827 records of partition 2 haven't been collected
2026-11-07 good build died at taken | build died at taken | ship died at shipped-usage | ship died at shipped-usage
2026-11-08 good build died at taken
2026-11-09 good collect died at written | ship died at shipped-days | ship died at shipped-events
2026-11-10 good build died at deleted
2026-11-11 good collect died at written | build died at deleted | ship died at shipped-days
2026-11-12 good collect died at written | collect died at renamed
2026-11-13 good ship died at shipped-usage
2026-11-14 good build died at deleted
2026-11-15 BAD  collect died at renamed | build died at deleted | build died at taken | build died at deleted | build gave up | WAKE SOMEBODY: the bill of 2026-11-14 isn't there
$ uv run -q python -m usage.health --report
12 of 14 mornings were good, 2 bad ones used 200% of this month's budget
  2026-11-06: the bill of 2026-11-05 isn't there
  2026-11-15: the bill of 2026-11-14 isn't there
looking took 0.2 s at most
~~~

Read the good nights first. Step after step dies, in the middle of a file or of a transaction, and in the morning the bill is there. Nobody had to do anything.

On two mornings it isn't. In the night to November 6, the collector died three times in a row. In the last one, the build did. The next night made up for the first: on November 7, everything is there again, also the day that had been missing. That's worth a lot. But at six in the morning of November 6, the promise was broken, and that's what counts. We've used twice the budget of a month.

### Step 3. How many tries?

With a chance of 0.4, three tries in a row fail with 0.4 × 0.4 × 0.4 = 6.4 percent. There are three steps each night, so about 18 percent of all nights go wrong, or two and a half in fourteen. The budget allows less than half a one. Now calculate it for six tries, before you look:

<!-- run: cd pipeline && rm -rf lake warehouse.duckdb mornings.jsonl && uv run -q python -m usage.rehearse 5 0.4 6 | cut -c1-150 && uv run -q python -m usage.health --report -->

~~~bash
cd pipeline
rm -rf lake warehouse.duckdb mornings.jsonl
uv run -q python -m usage.rehearse 5 0.4 6 | cut -c1-150
uv run -q python -m usage.health --report
~~~

~~~text
$ cd pipeline
$ rm -rf lake warehouse.duckdb mornings.jsonl
$ uv run -q python -m usage.rehearse 5 0.4 6 | cut -c1-150
2026-11-02 good
2026-11-03 good
2026-11-04 good collect died at written | build died at taken
2026-11-05 good build died at taken | ship died at shipped-usage
2026-11-06 good collect died at written | collect died at half | collect died at renamed | build died at taken | build died at taken | ship died at sh
2026-11-07 good build died at taken
2026-11-08 good collect died at written | ship died at shipped-days | ship died at shipped-events
2026-11-09 good build died at deleted
2026-11-10 good collect died at written | build died at deleted | ship died at shipped-days
2026-11-11 good collect died at written | collect died at renamed
2026-11-12 good ship died at shipped-usage
2026-11-13 good build died at deleted
2026-11-14 good collect died at renamed | build died at deleted | build died at taken | build died at deleted | ship died at shipped-events | ship die
2026-11-15 good build died at deleted | build died at taken | build died at deleted | build died at deleted
$ uv run -q python -m usage.health --report
14 of 14 mornings were good, 0 bad ones used 0% of this month's budget
looking took 0.2 s at most
~~~

0.4 to the power of six is 0.4 percent, or about one bad night in 80. More tries are cheap here, because each step can be repeated. That was the work of the first module, and it pays off now. For a step that *can't* be repeated, more tries would make everything worse.

Nobody's machine dies in 40 percent of all steps, of course. But the calculation is the same for your real numbers.

### Step 4. A machine dies while somebody asks

The nights are safe. What about the days? Take one of the workers away while a question is running:

<!-- run: cd pipeline && question="SELECT e.tenant, count(*), sum(u.amount) FROM events e JOIN usage u ON e.job = u.job WHERE e.type = 'submitted' GROUP BY e.tenant ORDER BY 2 DESC LIMIT 3" && ../target/release/cluster --lake lake/tables "$question" --local=3 > /tmp/right.txt && workers="" && { for i in 1 2 3; do LAG=60 ../target/release/worker 127.0.0.1:713$i > /dev/null & workers+=,127.0.0.1:713$i; done; sleep 0.3; } && { (sleep 0.35; kill -9 $!) & } && ../target/release/cluster --lake lake/tables "$question" --workers=${workers:1} | diff - /tmp/right.txt && cat /tmp/right.txt && { kill $(jobs -p) 2> /dev/null || true; } -->

~~~bash
cd pipeline
question="SELECT e.tenant, count(*), sum(u.amount) FROM events e JOIN usage u ON e.job = u.job WHERE e.type = 'submitted' GROUP BY e.tenant ORDER BY 2 DESC LIMIT 3"
../target/release/cluster --lake lake/tables "$question" --local=3 > /tmp/right.txt
workers=""
for i in 1 2 3; do LAG=60 ../target/release/worker 127.0.0.1:713$i > /dev/null & workers+=,127.0.0.1:713$i; done; sleep 0.3
(sleep 0.35; kill -9 $!) &
../target/release/cluster --lake lake/tables "$question" --workers=${workers:1} | diff - /tmp/right.txt && cat /tmp/right.txt
kill $(jobs -p) 2> /dev/null || true
~~~

~~~text
$ cd pipeline
$ question="SELECT e.tenant, count(*), sum(u.amount) FROM events e JOIN usage u ON e.job = u.job WHERE e.type = 'submitted' GROUP BY e.tenant ORDER BY 2 DESC LIMIT 3"
$ ../target/release/cluster --lake lake/tables "$question" --local=3 > /tmp/right.txt
$ workers=""
$ for i in 1 2 3; do LAG=60 ../target/release/worker 127.0.0.1:713$i > /dev/null & workers+=,127.0.0.1:713$i; done; sleep 0.3
$ (sleep 0.35; kill -9 $!) &
$ ../target/release/cluster --lake lake/tables "$question" --workers=${workers:1} | diff - /tmp/right.txt && cat /tmp/right.txt
127.0.0.1:7133 is gone
bash: line 20: 3876038 Killed                  LAG=60 ../target/release/worker 127.0.0.1:713$i > /dev/null
tenant	count(*)	sum(u.amount)
acme	8018	48577980
birch	4923	30368450
cobalt	3682	21880190
$ kill $(jobs -p) 2> /dev/null || true
~~~

(`LAG=60` makes every request to the lake take 60 milliseconds longer, as if the bucket were far away. Else the question would be over before anybody can die.)

## Break it

Many teams watch their *jobs*: did each one end without an error? Do that with the mistake from lesson 01:

<!-- run: cd pipeline && cp usage/ship.py /tmp/ship.py && printf '%s\n' 'path = "usage/ship.py"' 'text = open(path).read()' 'line = '\''    db.execute("delete from to_ship where number <= ?", [last])\n'\''' 'text = text.replace(line, "").replace("    days.sort()\n", "    days.sort()\n" + line)' 'open(path, "w").write(text)' | (python3 -) && rm -rf lake warehouse.duckdb mornings.jsonl && uv run -q python -m usage.rehearse 5 0.4 6 | cut -c1-150 && uv run -q python -m usage.health --report | head -1 && cp /tmp/ship.py usage/ship.py -->

~~~bash
cd pipeline
cp usage/ship.py /tmp/ship.py
python3 - <<'E'
path = "usage/ship.py"
text = open(path).read()
line = '    db.execute("delete from to_ship where number <= ?", [last])\n'
text = text.replace(line, "").replace("    days.sort()\n", "    days.sort()\n" + line)
open(path, "w").write(text)
E
rm -rf lake warehouse.duckdb mornings.jsonl
uv run -q python -m usage.rehearse 5 0.4 6 | cut -c1-150
uv run -q python -m usage.health --report | head -1
cp /tmp/ship.py usage/ship.py
~~~

~~~text
$ cd pipeline
$ cp usage/ship.py /tmp/ship.py
$ python3 - <<'E'
path = "usage/ship.py"
text = open(path).read()
line = '    db.execute("delete from to_ship where number <= ?", [last])\n'
text = text.replace(line, "").replace("    days.sort()\n", "    days.sort()\n" + line)
open(path, "w").write(text)
E
$ rm -rf lake warehouse.duckdb mornings.jsonl
$ uv run -q python -m usage.rehearse 5 0.4 6 | cut -c1-150
2026-11-02 good
2026-11-03 good
2026-11-04 good collect died at written | build died at taken
2026-11-05 BAD  build died at taken | ship died at shipped-usage | WAKE SOMEBODY: the bill of 2026-11-04 isn't there | WAKE SOMEBODY: 2026-11-02: the
2026-11-06 BAD  collect died at written | collect died at half | collect died at renamed | build died at taken | build died at taken | ship died at sh
2026-11-07 BAD  ship died at shipped-usage | WAKE SOMEBODY: the bill of 2026-11-06 isn't there | WAKE SOMEBODY: 2026-11-02: the lines and the total do
2026-11-08 BAD  build died at deleted | WAKE SOMEBODY: 2026-11-02: the lines and the total don't agree | WAKE SOMEBODY: 2026-11-03: the lines and the
2026-11-09 BAD  collect died at written | collect died at renamed | WAKE SOMEBODY: 2026-11-02: the lines and the total don't agree | WAKE SOMEBODY: 20
2026-11-10 BAD  collect died at written | WAKE SOMEBODY: 2026-11-02: the lines and the total don't agree | WAKE SOMEBODY: 2026-11-03: the lines and th
2026-11-11 BAD  build died at deleted | ship died at shipped-days | WAKE SOMEBODY: 2026-11-02: the lines and the total don't agree | WAKE SOMEBODY: 20
2026-11-12 BAD  collect died at written | collect died at renamed | WAKE SOMEBODY: 2026-11-02: the lines and the total don't agree | WAKE SOMEBODY: 20
2026-11-13 BAD  ship died at shipped-usage | WAKE SOMEBODY: the bill of 2026-11-12 isn't there | WAKE SOMEBODY: 2026-11-02: the lines and the total do
2026-11-14 BAD  build died at deleted | WAKE SOMEBODY: 2026-11-02: the lines and the total don't agree | WAKE SOMEBODY: 2026-11-03: the lines and the
2026-11-15 BAD  collect died at renamed | build died at deleted | build died at taken | build died at deleted | ship died at shipped-events | WAKE SOM
$ uv run -q python -m usage.health --report | head -1
3 of 14 mornings were good, 11 bad ones used 1100% of this month's budget
$ cp /tmp/ship.py usage/ship.py
~~~

In every one of these nights, the last try of every step ended without an error. Who only watches jobs sees fourteen green nights.

## Check it

<!-- run: cd pipeline && rm -rf lake warehouse.duckdb mornings.jsonl && uv run -q python -m usage.rehearse 11 0.4 6 > /tmp/nights.txt && uv run -q python -m usage.health --report && printf '%s\n' 'import json' 'from usage.generate import PRICES' 'from usage.lake import ask' '' 'seen, bill = set(), {}' 'for line in open("data/events.jsonl"):' '    e = json.loads(line)' '    if e["sent"] < "2026-11-15" and e["type"] == "finished" and e["event"] not in seen:' '        seen.add(e["event"])' '        price = [micros for kind, since, micros in PRICES if kind == e["kind"] and since <= e["happened"][:10]][-1]' '        units = max(e["units"], 5) if e["happened"] >= "2026-11-08" else e["units"]' '        bill[e["tenant"]] = bill.get(e["tenant"], 0) + units * price' 'theirs = {tenant: int(amount) for tenant, amount in ask("SELECT tenant, sum(amount) FROM usage GROUP BY tenant")}' 'print(len(bill), "customers,", sum(bill.values()), "millionths of a dollar, and the lake says the same" if bill == theirs else theirs)' | (uv run -q python -) -->

~~~bash
cd pipeline
rm -rf lake warehouse.duckdb mornings.jsonl
uv run -q python -m usage.rehearse 11 0.4 6 > /tmp/nights.txt
uv run -q python -m usage.health --report
uv run -q python - <<'E'
import json
from usage.generate import PRICES
from usage.lake import ask

seen, bill = set(), {}
for line in open("data/events.jsonl"):
    e = json.loads(line)
    if e["sent"] < "2026-11-15" and e["type"] == "finished" and e["event"] not in seen:
        seen.add(e["event"])
        price = [micros for kind, since, micros in PRICES if kind == e["kind"] and since <= e["happened"][:10]][-1]
        units = max(e["units"], 5) if e["happened"] >= "2026-11-08" else e["units"]
        bill[e["tenant"]] = bill.get(e["tenant"], 0) + units * price
theirs = {tenant: int(amount) for tenant, amount in ask("SELECT tenant, sum(amount) FROM usage GROUP BY tenant")}
print(len(bill), "customers,", sum(bill.values()), "millionths of a dollar, and the lake says the same" if bill == theirs else theirs)
E
~~~

~~~text
$ cd pipeline
$ rm -rf lake warehouse.duckdb mornings.jsonl
$ uv run -q python -m usage.rehearse 11 0.4 6 > /tmp/nights.txt
$ uv run -q python -m usage.health --report
14 of 14 mornings were good, 0 bad ones used 0% of this month's budget
looking took 0.2 s at most
$ uv run -q python - <<'E'
import json
from usage.generate import PRICES
from usage.lake import ask

seen, bill = set(), {}
for line in open("data/events.jsonl"):
    e = json.loads(line)
    if e["sent"] < "2026-11-15" and e["type"] == "finished" and e["event"] not in seen:
        seen.add(e["event"])
        price = [micros for kind, since, micros in PRICES if kind == e["kind"] and since <= e["happened"][:10]][-1]
        units = max(e["units"], 5) if e["happened"] >= "2026-11-08" else e["units"]
        bill[e["tenant"]] = bill.get(e["tenant"], 0) + units * price
theirs = {tenant: int(amount) for tenant, amount in ask("SELECT tenant, sum(amount) FROM usage GROUP BY tenant")}
print(len(bill), "customers,", sum(bill.values()), "millionths of a dollar, and the lake says the same" if bill == theirs else theirs)
E
8 customers, 162893300 millionths of a dollar, and the lake says the same
~~~

The last check uses nothing that we've built: no SQL, no warehouse, no file format. It reads the events and adds them up. When you compare two of your own programs, they may share a mistake. This one can't.

**Explain it:** Why is "the job was green" not a promise? Which failures would `health` not notice? (There are some. Think about what the warehouse and the lake have in common.) What belongs on the list for this week? How did you get from "40 percent" to a number of tries? What would you do in a month whose budget is used up on the 10th?

**Read.** The chapter [*Data Processing Pipelines*](https://sre.google/workbook/data-processing/) in Google's *Site Reliability Workbook*. Which of its kinds of promises fit our bill, and which one fits the events?

The promise holds. In [lesson 03](03-what-it-costs.md), you find out what it costs, and whether it had to be this complicated.
