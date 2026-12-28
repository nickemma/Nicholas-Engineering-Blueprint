"""Run one group of checks in a copy of the lab. usage: check.py GROUP

collect, bill, invoice, audit, dbt. Exits with 42 if a check fails.
"""
import json
import os
import random
import subprocess
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, ".")
seed = int(os.environ["GATE_SEED"])
rng = random.Random(seed)
KINDS, TENANTS = ("checksum", "compress", "sort"), ("acme", "birch", "cobalt", "iris")
FIRST, NEW_PRICE, MINIMUM = date(2026, 11, 1), date(2026, 11, 8), date(2026, 11, 8)
PRICES = {"checksum": [(date(2026, 1, 1), rng.randrange(20, 60))], "compress": [(date(2026, 1, 1), rng.randrange(60, 100))],
          "sort": [(date(2026, 1, 1), rng.randrange(100, 140)), (NEW_PRICE, rng.randrange(150, 190))]}


def report(ok, what):
    print(f"{'PASS' if ok else 'FAIL'}  {what}", flush=True)
    if not ok:
        os._exit(42)


def world(jobs=700, days=12):
    """Events in the order in which they're sent: some late, some twice, some at midnight sharp."""
    found = []
    for job in range(jobs):
        start = datetime(2026, 11, 1) + timedelta(days=job * days // jobs, seconds=rng.randrange(86_400))
        tenant, kind, units = rng.choice(TENANTS[:3]), rng.choice(KINDS), rng.choice((1, 3, 4, 5, 6, rng.randrange(1, 200)))
        end = start + timedelta(seconds=rng.randrange(1, 400))
        if job % 60 == 7:  # ends exactly when the new price begins, or a day does
            end = datetime(2026, 11, 8) if job % 120 == 7 else datetime.combine(end.date() + timedelta(days=1), datetime.min.time())
        for name, at in (("submitted", start), ("started", start), ("failed" if rng.random() < 0.05 else "finished", end)):
            event = {"event": f"{job}-{name}", "job": job, "tenant": tenant, "kind": kind, "type": name, "happened": at.isoformat(timespec="milliseconds")}
            if name == "finished":
                event["units"] = units
            sent = at + timedelta(seconds=1 if rng.random() < 0.9 else rng.randrange(3_600, 200_000))
            found.append((sent, event))
            if rng.random() < 0.06:
                found.append((sent + timedelta(seconds=rng.choice((0, 2, 90_000))), event))
    found.sort(key=lambda pair: (pair[0], pair[1]["event"]))
    return [event | {"sent": sent.isoformat(timespec="milliseconds")} for sent, event in found]


def files():
    Path("data").mkdir(exist_ok=True)
    Path("data/tenants.csv").write_text("tenant,name,country\n" + "".join(f"{t},{t.title()} Inc,CA\n" for t in TENANTS))
    Path("data/contacts.csv").write_text("tenant,email\n" + "".join(f"{t},{t}@example.com\n" for t in TENANTS))
    Path("data/prices.csv").write_text("kind,valid_from,micros\n" + "".join(f"{k},{since},{m}\n" for k, all_ in PRICES.items() for since, m in all_))


def bill(events):
    """What it should cost, in plain Python: (day, job) -> (tenant, units, amount)."""
    lines = {}
    for e in events:
        if e["type"] == "finished":
            day = date.fromisoformat(e["happened"][:10])
            price = [m for since, m in PRICES[e["kind"]] if since <= day][-1]
            units = max(e["units"], 5) if day >= MINIMUM else e["units"]
            lines[str(day), e["job"]] = e["tenant"], e["units"], units * price
    return sorted((*key, *value) for key, value in lines.items())


def usage(db):
    return [(str(day), *rest) for day, *rest in db.execute("select day, job, tenant, units, amount from fact_usage order by day, job, tenant, units, amount").fetchall()]


def put(number, events):
    path = Path(f"lake/raw/{number % 3}/{number:012}-{number:012}.jsonl")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join((e if isinstance(e, str) else json.dumps(e)) + "\n" for e in events))


def run(*command, fault=""):
    done = subprocess.run([sys.executable, "-m", *command], env=os.environ | {"FAULT": fault}, capture_output=True, text=True)
    return done.returncode, done.stdout + done.stderr


def collect():
    from usage.log import PARTITIONS, FileLog
    log, total = FileLog(), 0
    log.recreate()

    def raw(partition):
        return [line for path in sorted(Path(f"lake/raw/{partition}").glob("*.jsonl")) for line in path.read_bytes().splitlines()]

    for _ in range(4):
        more = rng.randrange(150, 400)
        log.append([(str(rng.randrange(50)).encode(), f'{{"n": {total + n}}}'.encode()) for n in range(more)])
        total += more
        for point in rng.sample(("half", "written", "renamed"), 3):
            run("usage.collect", str(rng.randrange(20, 60)), fault=point)
        code, out = run("usage.collect", str(rng.randrange(20, 60)))
        same = code == 0 and all(raw(p) == log.lines(p) for p in range(PARTITIONS))
        report(same, f"{total} records, after three kills: {'every line once, in order' if same else out.strip()[-120:] if code else 'the files differ from the log'}")
    code, out = run("usage.collect")
    report(code == 0 and out.startswith("0 "), "a run without news saves nothing")
    several = sorted(Path("lake/raw/0").glob("*.jsonl"))
    several[len(several) // 2].unlink()
    report(run("usage.collect")[0] != 0, "a missing file in the middle is noticed")


def bills():
    from usage.build import Held, connect
    from usage.build import build as build_or_raise

    def build(db):
        try:
            build_or_raise(db)
        except Held as reason:
            report(False, f"good events are refused: {reason}")

    files()
    events = world()
    mixed = list(events)
    rng.shuffle(mixed)
    for order, name in ((events, "in order"), (mixed, "shuffled")):
        subprocess.run("rm -rf lake warehouse.duckdb*", shell=True, check=True)
        db = connect()
        at = number = 0
        while at < len(order):
            size = rng.randrange(1, 500)
            batch = order[at:at + size]
            put(number, batch + [e | {"sent": e["sent"][:-1] + "9"} for e in rng.sample(batch, len(batch) // 8)])
            build(db)
            at, number = at + size, number + 1
        report(usage(db) == bill(events), f"{len(events)} events {name}, in {number} pieces: every job once, at the price of its day")
        if name == "in order":
            db.close()  # before its file is deleted
    before = usage(db)
    db.execute("delete from loads")
    build(db)
    report(usage(db) == before, "loading everything again changes nothing")
    db.close()
    late = {"event": "late", "job": 10**6, "tenant": "iris", "kind": "sort", "type": "finished", "happened": "2026-11-02T08:00:00.000", "units": 2, "sent": "2026-11-13T00:00:00.000"}
    put(900, [late])
    for point in ("taken", "deleted"):
        code, _ = run("usage.build", fault=point)
        report(code == -9 and usage(connect()) == before, f"a kill at '{point}' leaves the old numbers")
    code, out = run("usage.build")
    report(code == 0 and usage(connect()) == bill([*events, late]), "the next run brings the late job, on its own day")


def invoice():
    from usage.build import build, connect
    files()
    events = world()
    late = [e for e in events if e["type"] == "finished" and e["happened"] < "2026-11-05"][::7]
    put(0, [e for e in events if e not in late and e["event"] not in {x["event"] for x in late}])
    db = connect()
    build(db)
    close = Path("sql/close_first_week.sql").read_text()
    db.execute(close)
    told = db.execute("from invoiced order by all").fetchall()
    put(1, late)
    build(db)
    db.execute(close)
    report(db.execute("from invoiced order by all").fetchall() == told, "an invoice stays as it was sent, even if the week is closed again")
    missing = sum(amount for day, _, _, _, amount in bill(late))
    found = db.execute("select coalesce(sum(amount), 0) from adjustments").fetchone()[0]
    report(found == missing, f"{len(late)} late jobs: adjustments of {found}, {missing} expected")
    db.close()
    schema = Path("sql/schema.sql")
    old = schema.read_text()
    schema.write_text(old.replace("greatest(e.units, 5)", "greatest(e.units, 50)"))
    before = usage(connect())
    code, out = run("usage.backfill")
    report(code == 0 and "2026-11-09" in out and "2026-11-03" not in out and usage(connect()) == before, "a new rule: the backfill shows the days, and publishes nothing")
    code, _ = run("usage.backfill", "--publish", fault="dropped")
    report(code == -9 and usage(connect()) == before, "a kill during the swap leaves the old table")
    run("usage.backfill", "--publish")
    report(usage(connect()) != before and "0 days change" in run("usage.backfill")[1], "after publishing, table and rules agree")


def audit():
    from usage.build import connect
    files()
    events = world(jobs=2400)

    def sent(start, end):
        return [e for e in events if start <= e["sent"] < end]

    put(0, sent("", "2026-11-09"))
    code, out = run("usage.build", "--now", "2026-11-09")
    report(code == 0, f"an ordinary week is published ({out.strip().splitlines()[-1][:60]})")
    before = usage(connect())
    day = sent("2026-11-09", "2026-11-10")
    spoiled = {
        "a renamed field": [{("work" if k == "units" else k): v for k, v in e.items()} for e in day],
        "units in thousandths": [e | ({"units": e["units"] * 10**5} if "units" in e else {}) for e in day],
        "broken lines": [json.dumps(e)[:-9] if n % 9 == 0 else e for n, e in enumerate(day)],
        "a type that's gone": [{k: v for k, v in e.items() if k != "type"} if n % 9 == 0 else e for n, e in enumerate(day)],
        "a third of a day": sent("2026-11-09", "2026-11-09T08"),
    }
    for number, (name, lines) in enumerate(spoiled.items(), 1):
        put(number, lines)
        code, out = run("usage.build", "--now", "2026-11-10")
        same = usage(connect()) == before
        report(code not in (0, -9) and "HELD" in out and same, f"{name}: {out.strip().splitlines()[-1][:110]}" if same else f"{name}: the table has changed")
        Path(f"lake/raw/{number % 3}/{number:012}-{number:012}.jsonl").unlink()
    put(9, [*day, "one broken line"])
    code, out = run("usage.build", "--now", "2026-11-10")
    db = connect()
    report(code == 0 and db.execute("select count(*) from quarantine").fetchone()[0] == 1, "one bad line in a good day is put aside, and the day is published")
    report(usage(db) == bill(sent("", "2026-11-10")), "the numbers are right")


def dbt():
    import duckdb
    files()
    events = world()

    def build(*options):
        done = subprocess.run([str(Path(sys.executable).parent / "dbt"), "--quiet", "build", *options], cwd="dbt", capture_output=True, text=True)
        return done.returncode, done.stdout

    def table():
        with duckdb.connect("models.duckdb", read_only=True) as db:
            return usage(db)

    cuts = [0, *sorted(rng.sample(range(300, len(events) - 100), 2)), len(events)]
    for number, (a, b) in enumerate(zip(cuts, cuts[1:])):
        put(number, events[a:b])
        code, out = build()
        good = table() == bill(events[:b])
        report(good and code == 0, f"dbt, step {number + 1} of {len(cuts) - 1}: {'the same bill, and the tests pass' if good else 'jobs are missing or wrong'}{'' if code == 0 else ' (its own tests complain)'}")
    steps = table()
    build("--full-refresh")
    report(table() == steps, "small steps and a full refresh give the same rows")


{"collect": collect, "bill": bills, "invoice": invoice, "audit": audit, "dbt": dbt}[sys.argv[1]]()
