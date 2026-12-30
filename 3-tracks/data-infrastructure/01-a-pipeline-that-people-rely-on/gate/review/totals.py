"""Totals for the review lab's gate: right if BROKEN is empty, or wrong in one way."""
import os

import duckdb

WRONG = os.environ.get("BROKEN", "")
SOURCE = """select f.tenant, date_trunc('month', f.day)::date as month, min(c.email) as email, count(*) as jobs, sum(f.units) as units, sum(f.amount) as amount
    from fact_usage f left join {contacts} c using (tenant) {where} group by all"""


def update(db, day=None):
    contacts = "read_csv('data/contacts.csv')" if WRONG == "addresses" else "(select tenant, min(email) as email from read_csv('data/contacts.csv') group by tenant)"
    db.execute("begin")
    db.execute("create table if not exists totals (tenant varchar, month date, email varchar, jobs hugeint, units hugeint, amount hugeint)")
    db.execute("create table if not exists totals_days (day date primary key)")
    if WRONG in ("again", "late"):
        done = db.execute("select 1 from totals_days where day = $day", {"day": day}).fetchall()
        if WRONG == "again" or not done:
            db.execute("insert into totals " + SOURCE.format(contacts=contacts, where="where f.day = $day"), {"day": day})
            db.execute("create or replace table totals as select tenant, month, min(email) as email, sum(jobs) as jobs, sum(units) as units, sum(amount) as amount from totals group by all")
            db.execute("insert into totals_days values ($day) on conflict do nothing", {"day": day})
    else:
        db.execute("delete from totals")
        db.execute("insert into totals " + SOURCE.format(contacts=contacts, where=""))
    db.execute("commit")


if __name__ == "__main__":
    update(duckdb.connect("warehouse.duckdb"))
