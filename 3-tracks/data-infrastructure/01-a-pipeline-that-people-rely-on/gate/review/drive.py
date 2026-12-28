"""Checks usage.totals of the lab in the current directory, one group at a time. usage: drive.py GROUP"""
import os
import subprocess
import sys
from pathlib import Path

sys.argv, group = ["check.py", "none"], sys.argv[1]
source = Path(os.environ["GATE"], "check.py").read_text()
exec(compile(source[:source.rindex("\n{")], "check.py", "exec"))  # its world, its files and its bill
from usage.build import build, connect  # noqa: E402

FACTS = "select tenant, date_trunc('month', day)::date, count(*), sum(units), sum(amount) from fact_usage group by all order by all"


def update():
    code, out = run("usage.totals")
    if code:
        sys.exit("usage.totals fails: " + out.strip()[-300:])


def compare(what):
    db = connect()
    got = db.execute("select tenant, month, jobs, units from totals order by all").fetchall()
    want = [row[:4] for row in db.execute(FACTS).fetchall()]
    for g, w in zip(got, want):
        if g != w:
            sys.exit(f"{what}: the totals say {g[0]} {g[2]} jobs, {g[3]} units. The facts say {w[0]} {w[2]} jobs, {w[3]} units")
    if len(got) != len(want):
        sys.exit(f"{what}: {len(got)} rows, {len(want)} expected")


def money():
    db = connect()
    kinds = {name: kind for name, kind in db.execute("select column_name, data_type from information_schema.columns where table_name = 'totals'").fetchall()}
    if "amount" not in kinds:
        sys.exit(f"totals has no column amount, in micros. It has {', '.join(kinds)}")
    if kinds["amount"] in ("DOUBLE", "FLOAT"):
        sys.exit(f"amount is a {kinds['amount']}, and money is a whole number of micros")
    if db.execute("select tenant, month, amount from totals order by all").fetchall() != [(*row[:2], row[4]) for row in db.execute(FACTS).fetchall()]:
        sys.exit("the amounts differ from fact_usage")


files()
events = world()
late = [e for e in events if e["type"] == "finished" and e["happened"] < "2026-11-05"][::7] if group == "late" else []
gone = {e["event"] for e in late}
if group == "addresses":
    with open("data/contacts.csv", "a") as f:
        f.write("acme,cfo@example.com\nacme,zoe@example.com\n")
    Path("data/contacts.csv").write_text(Path("data/contacts.csv").read_text().replace("birch,birch@example.com\n", ""))
put(0, [e for e in events if e["event"] not in gone])
db = connect()
build(db)
db.close()
update()
if group == "again":
    compare("after one run")
    update()
    update()
if group == "late":
    put(1, late)
    db = connect()
    build(db)
    db.close()
    update()
if group == "money":
    money()
    sys.exit()
compare({"clock": "a run today, for events of November", "again": "after three runs", "late": "after late jobs", "addresses": "with three addresses for one customer and none for another"}[group])
