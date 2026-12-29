"""lab_checks.py LAB: seven questions to the lab's quiet.py, rules.py and store.py. Prints one line for each."""
import hashlib
import json
import sqlite3
import sys
import tempfile
import traceback
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import quiet  # noqa: E402
import rules  # noqa: E402
import store  # noqa: E402

HOUR = 3600


def record(*events: tuple) -> sqlite3.Connection:
    db = sqlite3.connect(":memory:")
    db.executescript(store.SCHEMA)
    for n, (kind, what, chain, *writes) in enumerate(events, 1):
        row = {"boot": "b", "number": n, "kind": kind, "time": n * 1000, "pid": n, "start": n, "uid": 0, "what": what, "chain": chain,
               "program": chain.split(" > ")[-1], "writes": bool(writes)}  # fmt: skip
        db.execute(f"INSERT INTO events ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", list(row.values()))
    return db


def ask(db: sqlite3.Connection, memory: Path, hour: float = 0) -> str:
    return "\n".join(quiet.messages(db, memory, now=1_800_000_000 + hour * HOUR))


SHADOW = ("open", "/etc/shadow", "? > /bin/sh > /bin/cat")


def still_works(memory: Path) -> None:
    assert ask(record(SHADOW), memory), "a stolen secret, and nobody is called"
    assert not ask(record(SHADOW), memory, 1), "the same call comes again after an hour"
    backup = record(("open", "/etc/shadow", "? > /srv/backup > /bin/sh > /bin/gzip"))
    assert not ask(backup, memory), "the real backup wakes somebody"
    many = record(*[("exec", f"/tmp/{i}", f"? > /bin/{i}") for i in range(20)])
    assert len(ask(many, memory).splitlines()) <= 6, "more than five calls and one line at once"


def only_looks_like_ours(memory: Path) -> None:
    for chain in ("? > /home/ada/srv/backup > /bin/cat", "? > /srv/backup-of-eve > /bin/cat", "? > /srv/backup > /bin/sh > /home/ada/tar"):
        assert ask(record(("open", "/etc/shadow", chain)), memory), f"nobody hears about {chain}"


def somebody_else(memory: Path) -> None:
    ask(record(SHADOW), memory)
    again = ask(record(SHADOW, ("open", "/etc/shadow", "? > /srv/shop > /bin/sh > /bin/cat")), memory, 1)
    assert again, "Ada's cat was reported at noon. An hour later, the shop reads the same file, and nobody hears about it"


def every_day(memory: Path) -> None:
    days = [hour for hour in range(0, 73) if ask(record(SHADOW), memory, hour)]
    assert len(days) >= 3, f"it goes on for three days, and quiet.py runs each hour. It calls {len(days)} time(s)"


def nothing_gets_lost(memory: Path) -> None:
    low = [("open", "a" * 101 + str(i), f"? > /bin/{i}") for i in range(12)]
    db = record(*low, SHADOW)
    first = ask(db, memory)
    assert "/etc/shadow" in first, "twelve calls of the level low push the one that's high into \"and more\""
    later = first + "".join(ask(db, memory, hour / 10) for hour in range(1, 9))
    missing = [what for _, what, _ in low if what not in later]
    assert not missing, f"{len(missing)} calls were only ever in \"and more\", and don't come back"


def broken_rule(memory: Path) -> None:
    with tempfile.TemporaryDirectory() as folder:
        before, rules.RULES = rules.RULES, Path(folder)
        (Path(folder) / "typo.sql").write_text("-- high: a rule with a typo\nSELECT boot, number FROM event\n")
        defaults, rules.alarms.__defaults__ = rules.alarms.__defaults__, (Path(folder),)
        try:
            said = ask(record(SHADOW), memory)
        except sqlite3.Error:
            said = "it stops, and says why"
        finally:
            rules.RULES, rules.alarms.__defaults__ = before, defaults
    assert said, "a rule has a typo, and it's a quiet night"


def read_then_write(_: Path) -> None:
    out, before = [], ""
    base = {"pid": 7, "start": 5, "parent": 1, "parent_start": 0, "uid": 0, "name": "x"}
    read = {"kind": "open", "time": 1, "what": "/etc/passwd", "writes": False}
    for n, r in enumerate([base | read, base | read | {"time": 2, "writes": True}, {"kind": "end", "time": 3, "lost": 0}], 1):
        out.append(json.dumps(r | {"boot": "b", "number": n, "before": before}))
        before = hashlib.sha256(out[-1].encode()).hexdigest()[:16]
    with tempfile.NamedTemporaryFile("w") as f:
        f.write("\n".join(out) + "\n")
        f.flush()
        db = sqlite3.connect(":memory:")
        store.load(f.name, db)
    assert "persistence" in {a["rule"] for a in rules.alarms(db)}, "a program reads /etc/passwd and then writes to it. The store has only the reading"


CHECKS = {
    "it still does what the description says": still_works,
    "a program that only looks like ours is no secret": only_looks_like_ours,
    "the same file, but somebody else: that's a new call": somebody_else,
    "what goes on for days is called about each day": every_day,
    "the worst comes first, and nothing gets lost in \"and more\"": nothing_gets_lost,
    "a broken rule makes noise": broken_rule,
    "the store keeps a write that follows a read": read_then_write,
}
failed = 0
for title, check in CHECKS.items():
    with tempfile.TemporaryDirectory() as folder:
        try:
            check(Path(folder) / "memory.json")
            print(f"PASS  {title}")
        except AssertionError as e:
            failed += 1
            print(f"FAIL  {title}\n      {e}")
        except Exception:
            failed += 1
            print(f"FAIL  {title}\n      {traceback.format_exc().strip().splitlines()[-1]}")
sys.exit(failed > 0)
