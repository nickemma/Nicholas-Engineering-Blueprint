"""Questions about left joins, compared with DuckDB. drive.py ENGINE null|or|order|limit|fast SEED"""
import subprocess
import sys
import tempfile

import colfile
import duckdb

engine, group, seed = sys.argv[1], sys.argv[2], int(sys.argv[3])
FROM = "FROM t0 a LEFT JOIN t1 b ON a.n = b.n"
TWO = "FROM t0 a LEFT JOIN t1 b ON a.n = b.n LEFT JOIN t2 c ON b.id = c.n"
where = {
    "null": [f"{FROM} WHERE {c}" for c in ("b.id IS NULL", "b.x IS NULL AND a.id > 5", "NOT (b.id IS NOT NULL)", "(b.n IS NULL) = (a.n IS NULL)")]
    + [f"{TWO} WHERE {c}" for c in ("c.id IS NULL", "b.id IS NULL AND c.id IS NULL", "b.id > 3 AND c.id IS NULL")],
    "or": [f"{FROM} WHERE {c}" for c in ("a.id < 20 OR b.n > 1", "b.n > 1 OR a.s = 'a'", "NOT (a.id > 20 AND b.n > 1)", "b.n > 1 OR b.id IS NULL", "b.n = 1 OR b.x > 0.5", "(a.id < 20 OR b.n > 1) AND b.id < 90")]
    + [f"{TWO} WHERE {c}" for c in ("a.id < 20 OR c.n > 1", "b.n > 1 OR c.n > 1")],
}


def ask(folder, question, *options):
    out = subprocess.run([engine, folder, question, *options], capture_output=True, text=True)
    if out.returncode:
        sys.exit(f"{question}\n{out.stderr.strip()[-300:]}")
    return out.stdout.splitlines()


def same(db, folder, question):
    theirs = sorted("\t".join("NULL" if v is None else str(v) for v in row) for row in db.sql(question).fetchall())
    for options in ([], ["--memory=0", "--threads=3"]):
        ours = sorted(ask(folder, question, *options)[1:])
        if ours != theirs:
            sys.exit(f"{question}\nyour engine: {len(ours)} rows, {', '.join(r.replace(chr(9), '|') for r in ours[:4])}\nDuckDB:      {len(theirs)} rows, {', '.join(r.replace(chr(9), '|') for r in theirs[:4])}")


with tempfile.TemporaryDirectory() as folder:
    for number in range(seed, seed + 6):
        subprocess.run([engine.removesuffix("engine") + "tables", folder, "random", str(number)], check=True)
        db = duckdb.connect()
        tables = [colfile.File(f"{folder}/t{t}.col").table() for t in range(3)]
        for t, table in enumerate(tables):
            db.register(f"t{t}", table)
        for source in where.get(group, []):
            same(db, folder, f"SELECT a.id, b.id {source}")
        if group == "order":
            for order in ("b.id DESC, a.id", "b.n, a.id", "a.id DESC", "a.n DESC, b.s, a.id", "a.id - b.id, a.id"):
                for rows in (1, 7):
                    same(db, folder, f"SELECT a.id {FROM} ORDER BY {order} LIMIT {rows}")
        if group == "limit":
            for source in (FROM, TWO, f"{FROM} WHERE b.id IS NULL", f"{FROM} WHERE a.id > 30"):
                for rows in (0, 1, 7, 100000):
                    ours, theirs = len(ask(folder, f"SELECT a.id, b.id {source} LIMIT {rows}")) - 1, len(db.sql(f"SELECT a.id, b.id {source} LIMIT {rows}").fetchall())
                    if ours != theirs:
                        sys.exit(f"SELECT a.id, b.id {source} LIMIT {rows}\nyour engine: {ours} rows\nDuckDB:      {theirs} rows")
        if group == "fast":
            for condition in ("b.n > 1", "b.s = 'a' AND a.id < 50", "b.n + a.n > 1", "b.n = 1 OR b.x > 0.5", "NOT b.n > 1"):
                plan = "\n".join(ask(folder, f"SELECT a.id, b.id {FROM} WHERE {condition}", "--explain"))
                if "Left join" in plan:
                    sys.exit(f"no row without a partner passes WHERE {condition}, but the plan still has a left join:\n{plan}")
