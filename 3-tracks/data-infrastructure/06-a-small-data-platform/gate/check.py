"""One group of the gate's checks: check.py nights|health|backfill|readers|forget. Runs in a copy of pipeline/.

GATE_SEED decides about the events and the accidents. Exits with 42 if something isn't as it should be.
"""
import os
import random
import subprocess
import sys
import threading
import time
from datetime import date, timedelta
from pathlib import Path

import duckdb

sys.path.insert(0, os.getcwd())
from usage.generate import PRICES, TENANTS, events, table  # noqa: E402

GROUP, SEED = sys.argv[1], int(os.environ["GATE_SEED"])
PROGRAMS, STORE = os.environ["PROGRAMS"] + "/", "lake/tables"
rng = random.Random(f"{SEED}-{GROUP}")
POINTS = {"collect": ["half", "written", "renamed"], "build": ["taken", "deleted"], "ship": ["shipped-events", "shipped-usage", "shipped-days", "lost-reply"]}
JOBS = 150


def fail(what, seen=""):
    print(f"FAIL  {what}\n      {str(seen)[:700]}")
    sys.exit(42)


def step(name, *words, fault="", after=None):
    """Runs one step. `after`: kills it so many seconds later."""
    env = os.environ | {"FAULT": fault} | ({"LOSE_REPLY": "1"} if fault == "lost-reply" else {})
    run = subprocess.Popen([sys.executable, "-m", f"usage.{name}", *words], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        run.communicate(timeout=after or 60)
    except subprocess.TimeoutExpired:
        run.kill()
        run.communicate()
        if not after:
            fail(f"{name} ends", "it still ran after 60 seconds")
    return run.returncode


def must(name, *words):
    """Runs a step without an accident."""
    env = {k: v for k, v in os.environ.items() if k not in ("FAULT", "LOSE_REPLY")}
    run = subprocess.run([sys.executable, "-m", f"usage.{name}", *words], env=env, capture_output=True, text=True, timeout=120)
    if run.returncode:
        fail(f"{name} works without an accident", (run.stdout + run.stderr)[-700:])
    return run.stdout


def ask(question):
    run = subprocess.run([PROGRAMS + "cluster", "--lake", STORE, question, "--local=2"], capture_output=True, text=True, timeout=60)
    if run.returncode:
        fail("the cluster answers questions about the lake", f"{question}: {run.stderr}")
    return [tuple(line.split("\t")) for line in run.stdout.splitlines()[1:]]


def lake(*words):
    subprocess.run([PROGRAMS + "lake", STORE, *words], check=True, capture_output=True)


def prepare():
    every = events(JOBS, seed=SEED)
    Path("data").mkdir()
    import json
    with open("data/events.jsonl", "w") as f:
        f.writelines(json.dumps(event) + "\n" for event in every)
    table(Path("data/tenants.csv"), "tenant,name,country", [t[:3] for t in TENANTS])
    table(Path("data/contacts.csv"), "tenant,email", [(t[0], mail) for t in TENANTS for mail in t[4]])
    table(Path("data/prices.csv"), "kind,valid_from,micros", PRICES)
    return every


def expected(every, until, without=None):
    """What the lake must say, added up without any of your programs."""
    seen, bill, counts = set(), {}, {}
    for e in every:
        if e["sent"] >= until or e["event"] in seen or e["tenant"] == without:
            continue
        seen.add(e["event"])
        day = e["happened"][:10]
        total = counts.setdefault((day, e["type"]), [0, 0])
        total[0] += 1
        total[1] += "units" in e
        if e["type"] == "finished":
            price = [micros for kind, since, micros in PRICES if kind == e["kind"] and since <= day][-1]
            units = max(e["units"], 5) if day >= "2026-11-08" else e["units"]
            jobs, amount = bill.get((day, e["tenant"]), (0, 0))
            bill[day, e["tenant"]] = jobs + 1, amount + units * price
    return bill, {key: tuple(value) for key, value in counts.items()}


def compare(every, until, what, without=None):
    bill, counts = expected(every, until, without)
    theirs = {(day, tenant): (int(jobs), int(amount)) for day, tenant, jobs, amount in ask("SELECT day, tenant, count(*), sum(amount) FROM usage GROUP BY day, tenant")}
    if theirs != bill:
        fail(what, f"the bill is wrong for {sorted(k for k in bill.keys() | theirs.keys() if bill.get(k) != theirs.get(k))[:5]}")
    found = {(day, kind): (int(n), int(units)) for day, kind, n, units in ask("SELECT day, type, count(*), count(units) FROM events GROUP BY day, type")}
    if found != counts:
        fail(what, f"the events are wrong for {sorted(k for k in counts.keys() | found.keys() if counts.get(k) != found.get(k))[:5]}")
    days = {}
    for (day, _), (jobs, amount) in bill.items():
        days[day] = days.get(day, (0, 0))[0] + jobs, days.get(day, (0, 0))[1] + amount
    told = {day: (int(jobs), int(amount)) for day, jobs, amount in ask("SELECT day, jobs, amount FROM days")}
    if told != days:
        fail(what, f"the totals of the days are wrong: {sorted(k for k in days.keys() | told.keys() if days.get(k) != told.get(k))[:5]}")


def night(number, accidents=True):
    """One night. Each step is tried until it works, and dies some times before."""
    before, now = (str(date(2026, 11, 1) + timedelta(days=number + i)) for i in (0, 1))
    must("produce", *([before] if number else []), now)
    for name, points in POINTS.items():
        words = ["--now", now, "--accept"] if name == "build" else []
        for _ in range(rng.choice([0, 1, 1, 2]) if accidents else 0):
            if rng.random() < 0.7:
                step(name, *words, fault=rng.choice(points))
            else:
                step(name, *words, after=rng.uniform(0.05, 0.5))
        must(name, *words)
    return now


def nights():
    every = prepare()
    for number in range(14):
        now = night(number)
        if number in (3, 8, 13):
            compare(every, now, f"after {number + 1} nights with accidents, the lake has the right bill")
        run = subprocess.run([sys.executable, "-m", "usage.health", "--now", now], capture_output=True, text=True)
        if run.returncode:
            fail("after each night, the health check finds the promise kept", run.stdout + run.stderr)


def health():
    prepare()
    for number in range(4):
        now = night(number, accidents=False)

    def looks(programs=None):
        env = os.environ | ({"PROGRAMS": programs} if programs else {})
        return subprocess.run([sys.executable, "-m", "usage.health", "--now", now], env=env, capture_output=True, text=True, timeout=60).returncode

    def repair():
        must("ship")
        duckdb.connect("warehouse.duckdb").execute("insert into to_ship (day) select distinct day from fact_usage")
        must("ship")

    if looks():
        fail("a healthy lake is healthy")
    [(job, day, amount)] = ask("SELECT job, day, amount FROM usage ORDER BY amount DESC, job LIMIT 1")
    [(jobs, total)] = ask(f"SELECT jobs, amount FROM days WHERE day = '{day}'")

    def forgotten_job():  # gone from all three tables, so that they agree with each other
        lake("delete", "usage", f"job = {job}")
        lake("delete", "events", f"job = {job}")
        lake("delete", "days", f"day = '{day}'")
        rows = subprocess.run([PROGRAMS + "tocol", "one.col", "day:text", "jobs:int", "amount:int"], input=f"{day}\t{int(jobs) - 1}\t{int(total) - int(amount)}\n", text=True)
        rows.check_returncode()
        lake("append", "days", "one.col")

    for what, spoil in {
        "yesterday is missing": lambda: lake("delete", "days", "day = '2026-11-04'"),
        "a line of the bill is missing": lambda: lake("delete", "usage", f"job = {job}"),
        "a finished job is missing": lambda: lake("delete", "events", f"job = {job}"),
        "the lake agrees with itself, but not with the warehouse": forgotten_job,
    }.items():
        spoil()
        if not looks():
            fail("the health check notices when something's wrong", what)
        repair()
        if looks():
            fail("shipping again repairs it", what)
    if not looks("/nowhere"):
        fail("a check that can't look doesn't say that all is well")


def backfill():
    """The rules change for old days, too. The lake has to hear about it."""
    prepare()
    for number in range(3):
        night(number, accidents=False)
    schema = Path("sql/schema.sql")
    text = schema.read_text()
    old = "date '2026-11-08' then greatest(e.units, 5)"
    if old not in text:
        fail("sql/schema.sql has the rule from module 01", f"this is missing: {old}")
    schema.write_text(text.replace(old, "date '2026-11-02' then greatest(e.units, 50)"))
    must("backfill", "--publish")
    must("ship")
    ours = duckdb.connect("warehouse.duckdb").execute("select day::varchar, sum(amount)::bigint from fact_usage group by day order by day").fetchall()
    theirs = [(day, int(amount)) for day, amount in ask("SELECT day, sum(amount) FROM usage GROUP BY day ORDER BY day")]
    if ours != theirs:
        fail("a backfill reaches the lake", f"warehouse {ours}, lake {theirs}")


def readers():
    """While days are replaced again and again, everybody who asks sees whole days. And one of the workers dies."""
    every = prepare()
    for number in range(3):
        now = night(number, accidents=False)
    bill, _ = expected(every, now)
    right = [(str(sum(jobs for jobs, _ in bill.values())), str(sum(amount for _, amount in bill.values())))]
    stop, wrong = threading.Event(), []

    def look():
        while not stop.is_set():
            if (got := ask("SELECT count(*), sum(amount) FROM usage")) != right:
                wrong.append(got)

    threads = [threading.Thread(target=look) for _ in range(3)]
    for thread in threads:
        thread.start()
    for _ in range(12):
        duckdb.connect("warehouse.duckdb").execute("insert into to_ship (day) select distinct day from fact_usage")
        must("ship")
    stop.set()
    for thread in threads:
        thread.join()
    if wrong:
        fail("whoever asks while a day is replaced sees it whole", f"{wrong[0]}, and {right} is right")
    question = "SELECT e.tenant, count(*), sum(u.amount) FROM events e JOIN usage u ON e.job = u.job GROUP BY e.tenant ORDER BY 1"
    right = ask(question)
    for _ in range(3):
        workers = [subprocess.Popen([PROGRAMS + "worker", "127.0.0.1:0"], stdout=subprocess.PIPE, text=True, env=os.environ | {"LAG": "40"}) for _ in range(3)]
        addresses = ",".join(w.stdout.readline().strip() for w in workers)
        threading.Timer(rng.uniform(0, 0.6), workers[rng.randrange(3)].kill).start()
        run = subprocess.run([PROGRAMS + "cluster", "--lake", STORE, question, f"--workers={addresses}"], capture_output=True, text=True, timeout=60)
        for w in workers:
            w.kill()
        if [tuple(line.split("\t")) for line in run.stdout.splitlines()[1:]] != right:
            fail("a worker that dies changes no answer about the lake", run.stdout + run.stderr)


def forget():
    """A customer leaves, and wants to be forgotten."""
    every = prepare()
    who = rng.choice(["birch", "cobalt", "delta", "ember", "fjord"])
    for number in range(9):
        now = night(number, accidents=False)
    db = duckdb.connect("warehouse.duckdb")
    db.execute("insert into quarantine values ('x', ?, 'not JSON')", [f'{{"tenant": "{who}", "event": '])
    db.execute(Path("sql/close_first_week.sql").read_text())
    invoiced = db.execute("select * from invoiced order by all").fetchall()
    db.close()
    for _ in range(6):
        step("forget", who, after=rng.uniform(0.05, 1.5))
    must("forget", who)

    def gone(when):
        for folder in ("lake/raw", STORE):
            for path in Path(folder).rglob("*"):
                if path.is_file() and who.encode() in path.read_bytes():
                    fail(f"nothing of the customer is left {when}", f"{path} still has {who}")
        db = duckdb.connect("warehouse.duckdb")
        for name in ("events", "fact_usage", "quarantine", "adjustments"):
            if rows := db.execute(f"select count(*) from {name} t where t::varchar like ?", [f"%{who}%"]).fetchone()[0]:
                fail(f"nothing of the customer is left {when}", f"{rows} rows in {name}")
        if db.execute("select * from invoiced order by all").fetchall() != invoiced:
            fail("invoices that were sent stay as they are")
        db.close()

    gone("after forget")
    compare(every, now, "all others still have the right bill", without=who)
    for number in range(9, 14):
        now = night(number)
        if number in (9, 13):
            gone(f"after {number - 8} more nights")
    compare(every, now, "and so it is after five more nights", without=who)
    if subprocess.run([sys.executable, "-m", "usage.health", "--now", now], capture_output=True).returncode:
        fail("the health check finds the promise kept", must("health", "--now", now))


{"nights": nights, "health": health, "backfill": backfill, "readers": readers, "forget": forget}[GROUP]()
print("fine")
