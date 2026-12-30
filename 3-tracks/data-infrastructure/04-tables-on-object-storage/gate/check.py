"""The gate's checks. check.py DIRECTORY-WITH-PROGRAMS GROUP SEED. Exits with 42 if a table is wrong."""
import os
import random
import re
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BIN, GROUP, rng = sys.argv[1], sys.argv[2], random.Random(int(sys.argv[3]))
COLUMNS = ["id:int", "word:text", "score:float", "tag:text"]


def wrong(text):
    print("FAIL ", text)
    sys.exit(42)


class Lake:
    def __init__(self, folder, columns=COLUMNS):
        self.folder, self.files = f"{folder}/lake{rng.random()}", 0
        self.ok("create", "t", *columns)

    def run(self, *words, **env):
        return subprocess.run([f"{BIN}/lake", self.folder, *map(str, words)], capture_output=True, text=True, env=os.environ | {k: str(v) for k, v in env.items()})

    def ok(self, *words, **env):
        out = self.run(*words, **env)
        if out.returncode:
            wrong(f"lake {' '.join(map(str, words))[:120]}: {out.stderr.strip()[-300:]}")
        return out.stdout

    def file(self, rows, columns=COLUMNS):
        """A .col file with these rows."""
        name = f"{self.folder}-{rng.random()}.col"
        text = "".join("\t".join("\\N" if v is None else str(v) for v in row) + "\n" for row in rows)
        subprocess.run([f"{BIN}/tocol", name, *columns], input=text, text=True, check=True)
        return name

    def rows(self, *options, columns="id, word, score, tag"):
        lines = self.ok("sql", f"SELECT {columns} FROM t", *options).splitlines()[1:]
        return sorted(tuple(line.split("\t")) for line in lines)

    def data(self):
        return {re.split(r"\s+", line)[0] for line in self.ok("files", "t").splitlines()}


def show(value):
    return "NULL" if value is None else repr(value) if isinstance(value, float) else str(value)


def shown(rows):
    return sorted(tuple(map(show, row)) for row in rows)


def row(key):
    score = rng.choice([None, float("inf"), rng.randrange(-40, 40) / 7, 0.1 + 0.2, float(rng.randrange(5))])
    return (key, rng.choice(["", "a", "zebra", "ü", None]), score, f"tag{rng.randrange(9)}")


def same(ours, theirs, after):
    theirs = shown(theirs)
    if ours != theirs:
        extra, missing = [r for r in ours if r not in theirs][:3], [r for r in theirs if r not in ours][:3]
        wrong(f"after {after}: {len(ours)} rows, and {len(theirs)} would be right. Too much: {extra}. Missing: {missing}")


def history(folder):
    """One writer, many changes. After each, the table and an older version are compared with a list."""
    lake, model, old, name, step = Lake(folder), {}, {}, 0, 0
    lake.ok("append", "t", lake.file([row(k) for k in range(0, 60)]), lake.file([row(k) for k in range(60, 90)]))
    before = lake.rows()
    model = {int(r[0]): r for r in before}
    while step < 28:
        step += 1
        what = rng.choice(["append", "upsert", "upsert", "delete", "compact", "expire", "clean", "column"])
        if what == "append":
            keys = range(max(model, default=0) + 1, max(model, default=0) + rng.randrange(2, 40))
            new = [row(k) for k in keys]
            lake.ok("append", "t", lake.file(new))
        elif what == "upsert":
            keys = rng.sample(range(max(model, default=0) + 20), rng.randrange(1, 15))
            new = [row(k) for k in keys]
            half = rng.randrange(len(new))
            lake.ok("upsert", "t", "id", *[lake.file(part) for part in (new[:half], new[half:]) if part])
        elif what == "delete":
            new, (condition, test) = [], rng.choice([
                (f"id < {(n := rng.randrange(30))}", lambda r: int(r[0]) < n),
                ("score > 2.5", lambda r: r[2] != "NULL" and float(r[2]) > 2.5),
                ("NOT word = 'a'", lambda r: r[1] not in ("NULL", "a")),
                (f"tag = 'tag{(g := rng.randrange(9))}'", lambda r: r[3] == f"tag{g}")])
            lake.ok("delete", "t", condition)
            model = {k: r for k, r in model.items() if not test(r)}
        elif what == "column":
            name += 1
            lake.ok("add", "t", f"c{name}:int")
            key = max(model, default=0) + 1  # one row has a value there. Then the column is dropped, and must never come back
            lake.ok("append", "t", lake.file([(key, name)], ["id:int", f"c{name}:int"]))
            new = [(key, None, None, None)]
            lake.ok("drop", "t", f"c{name}")
            lake.ok("add", "t", "more:int")
            if any(r[0] != "NULL" for r in lake.rows(columns="more")):
                wrong("a column that was just added has values already")
            lake.ok("drop", "t", "more")
        else:
            new = []
            lake.ok(what, "t", *{"compact": [rng.choice([50, 1000])], "expire": [rng.choice([1, 3])], "clean": [0]}[what])
            old = {} if what == "expire" else old
        model |= {r[0]: tuple(map(show, r)) for r in new}
        ours = lake.rows()
        same(ours, [], what) if not model else None
        if ours != sorted(model.values()):
            theirs = sorted(model.values())
            wrong(f"after {what}: {len(ours)} rows, and {len(theirs)} would be right. Too much: {[r for r in ours if r not in theirs][:3]}. Missing: {[r for r in theirs if r not in ours][:3]}")
        for version, rows in rng.sample(sorted(old.items()), min(2, len(old))):
            if lake.rows(f"--version={version}") != rows:
                wrong(f"version {version} has other rows than it had, after {what}")
        old[int(lake.ok("log", "t").splitlines()[-1].split()[1][:-1])] = ours


def writers(folder):
    """Several upserts of the same keys at the same time."""
    lake = Lake(folder)
    lake.ok("append", "t", lake.file([(k, "start", 0.5, "x") for k in range(40)]))
    files = [lake.file([(k, f"w{w}", float(w), "x") for k in [*rng.sample(range(40), 8), *range(100, 106), 200 + w]]) for w in range(5)]
    with ThreadPoolExecutor(5) as pool:
        list(pool.map(lambda name: lake.ok("upsert", "t", "id", name, LAG=8), files))
    rows = lake.rows()
    keys = sorted(int(r[0]) for r in rows)
    if len(set(keys)) < len(keys):
        wrong(f"five upserts at the same time: key {next(k for k in keys if keys.count(k) > 1)} is there {max(keys.count(k) for k in keys)} times")
    if keys != [*range(40), *range(100, 106), *range(200, 205)]:
        wrong(f"five upserts at the same time: {len(keys)} keys, not 51")
    if any(r[1] != "start" and float(r[2]) != float(r[1][1:]) for r in rows):
        wrong("a row is a mix of two others")
    if len({r[1] for r in rows if 100 <= int(r[0]) < 106}) > 1:
        wrong("six new keys come from two different upserts, although each upsert had all six")


def crowd(folder):
    """Upserts, a loader that never stops, and a compaction."""
    lake = Lake(folder)
    lake.ok("append", "t", *[lake.file([(k, "start", 0.5, "x") for k in range(n * 10, n * 10 + 10)]) for n in range(8)])
    loads = [lake.file([(1000 + n, "load", 1.5, "y")]) for n in range(25)]
    changes = [lake.file([(k, f"u{n}", 2.5, "z") for k in range(n, 80, 4)]) for n in range(4)]
    with ThreadPoolExecutor(6) as pool:
        jobs = [pool.submit(lambda: [lake.ok("append", "t", name, LAG=4) for name in loads]), pool.submit(lambda: [lake.ok("compact", "t", 100000, LAG=6) for _ in range(3)])]
        jobs += [pool.submit(lambda name=name: lake.ok("upsert", "t", "id", name, LAG=6)) for name in changes]
        [job.result() for job in jobs]
    same(lake.rows(), [(k, f"u{k % 4}", 2.5, "z") for k in range(80)] + [(1000 + n, "load", 1.5, "y") for n in range(25)], "upserts, appends and compactions at the same time")


def killed(folder):
    """Power cuts. Then a table is as before, or as after."""
    lake = Lake(folder)
    lake.ok("append", "t", *[lake.file([(k, "0", 0.5, "x") for k in range(n * 10, n * 10 + 10)]) for n in range(4)])
    for n in range(1, 16):
        upsert, before = lake.file([(k, str(n), 1.5, "x") for k in range(0, 40, 3)]), lake.rows()
        process = subprocess.Popen([f"{BIN}/lake", lake.folder, "upsert", "t", "id", upsert], env=os.environ | {"LAG": "5"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(rng.random() * 0.1)
        process.kill()
        process.wait()
        after = [(int(r[0]), str(n), 1.5, "x") if int(r[0]) % 3 == 0 else (int(r[0]), r[1], float(r[2]), r[3]) for r in before]
        if (now := lake.rows()) not in (before, shown(after)):
            wrong(f"after a power cut in an upsert, the table is neither old nor new: {len(now)} rows")
    lake.ok("upsert", "t", "id", lake.file([(k, "end", 1.5, "x") for k in range(0, 45)]), LOSE_REPLY=1)
    same(lake.rows(), [(k, "end", 1.5, "x") for k in range(45)], "an upsert whose answer got lost")
    lake.ok("expire", "t", 1), lake.ok("clean", "t", 0)
    there = {f"data/{f.name}" for f in Path(lake.folder, "t/data").iterdir() if f.suffix == ".col"}
    if there != lake.data():
        wrong(f"after expire and clean, {len(there)} data files are left, and the table needs {len(lake.data())}")
    lake.ok("append", "t", lake.file([(500, "a", 1.5, "x")]), LOSE_REPLY=1)
    if len(lake.rows()) != 46:
        wrong("an append whose answer got lost isn't there exactly once")


def careful(folder):
    """What an upsert touches, what it refuses, and a clean-up beside a slow loader."""
    lake = Lake(folder)
    lake.ok("append", "t", *[lake.file([(k, "0", 0.5, "x") for k in range(n * 10, n * 10 + 10)]) for n in range(20)])
    before = lake.data()
    lake.ok("upsert", "t", "id", lake.file([(k, "1", 0.5, "x") for k in (41, 43, 44)]))
    if len(lost := before - lake.data()) != 1:
        wrong(f"an upsert of three keys from one file replaced {len(lost)} files")
    rows, versions = lake.rows(), len(lake.ok("log", "t").splitlines())
    for what, bad in (("the same key twice", [(5, "1", 1.0, "x"), (5, "2", 1.0, "x")]), ("a row without a key", [(None, "1", 1.0, "x")])):
        if lake.run("upsert", "t", "id", lake.file(bad)).returncode == 0:
            wrong(f"an upsert with {what} wasn't refused")
    if lake.rows() != rows or len(lake.ok("log", "t").splitlines()) != versions:
        wrong("a refused upsert has changed the table")
    slow = subprocess.Popen([f"{BIN}/lake", lake.folder, "append", "t", lake.file([(900, "slow", 0.5, "x")])], env=os.environ | {"LAG": "150"}, stdout=subprocess.DEVNULL)
    time.sleep(0.62)
    lake.ok("clean", "t", 60)
    slow.wait()
    if len(lake.rows()) != 201:
        wrong("a clean-up of objects older than a minute has hurt a loader that was at work")


with tempfile.TemporaryDirectory(dir="/dev/shm") as folder:
    globals()[GROUP](folder)
