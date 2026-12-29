"""judge.py LAB OUT: what does the lab's store and what do its rules make of the gate's night?"""
import json
import sqlite3
import sys
from pathlib import Path

lab, out = Path(sys.argv[1]), Path(sys.argv[2])
sys.path.insert(0, str(lab))
import rules  # noqa: E402
import store  # noqa: E402

wrong = 0


def say(ok: bool, what: str) -> None:
    global wrong
    wrong += not ok
    print(f"{'PASS' if ok else 'FAIL'}  {what}")


refused = [e["what"] for e in map(json.loads, open(out / "refused.ndjson")) if e["kind"] == "refused"]
for path in ("/truth/locked/open", "/truth/locked/openat", "/truth/locked/openat2", "../locked/relative"):
    say(refused.count(path) == 1, f"{path} was refused, and there's one event for it")
say(not any("/truth/open/" in path for path in refused), "a file that isn't there, or that may be opened, isn't refused")

for scene in sorted((Path(__file__).parent / "scenes").glob("*.try")):
    db = sqlite3.connect(":memory:")
    store.load(str(out / f"{scene.stem}.ndjson"), db)
    calls = [call[0] for call in rules.calls(rules.alarms(db))]
    told = f"{scene.stem}: {scene.read_text().splitlines()[0].removeprefix('# ')}"
    if scene.stem == "quiet":
        say(not calls, told + "".join(f"\n        {c['rule']} called about {c['what']}" for c in calls))
        continue
    marks = [n for (n,) in db.execute("SELECT number FROM events WHERE kind = 'open' AND what IN ('/truth/attack', '/truth/over') ORDER BY number")]
    say(len(marks) == 2 and any(marks[0] < c["number"] < marks[1] for c in calls), told)
sys.exit(wrong > 0)
