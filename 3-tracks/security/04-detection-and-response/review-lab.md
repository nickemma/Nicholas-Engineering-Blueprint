# Review lab: let people sleep

> Module: Detection and response · Time: ~5 h · Builds on: lessons 04 to 08 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

Your rules are in use, and the people on call are tired. One of them has written something against that. It sends each call only once, leaves out your own programs, and never sends more than a handful. Everybody wants it by tonight, and you may be the only one who still reads it.

A change like this one is dangerous in a special way. If it's wrong, **nothing happens**. No error, no complaint. It only gets a little quieter than it should.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its test passes.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate on it. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first, if you haven't yet. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#57 Let people sleep**
>
> Last week, I was woken eleven times, and nine of them were the same thing. `quiet.py` sits between the rules and the telephone:
>
> - **Our own programs are known:** nobody is called about the backup or the installer.
> - **Nothing twice:** the same call is sent again after a day at the earliest. This is remembered in `sent.json`, so it survives a restart.
> - **Never more than five at once.** Then it only says how many more there are.
> - **It goes on:** one broken rule doesn't stop the others any more.
> - **A smaller store:** an event that says the same as an earlier one of the same process isn't kept.
>
> It's started once each hour.
>
> **Testing:** `test_quiet.py` tests the first three, and the smaller store. `test_rules.py` is happy, too.

The diff, against the lab that lessons 00–08 leave you with. If you've done the module's gate already and a part of it doesn't apply, type that part yourself.

<!-- file: pr-57.patch -->
~~~diff
diff --git a/quiet.py b/quiet.py
new file mode 100644
--- /dev/null
+++ b/quiet.py
@@ -0,0 +1,46 @@
+"""quiet.py DATABASE: sends the calls that are worth waking somebody for, and nothing twice."""
+import json
+import sqlite3
+import sys
+import time
+from pathlib import Path
+
+import rules
+
+HERE = Path(__file__).parent
+KNOWN = ("/srv/backup", "/srv/new-version")  # our own programs. We know what they do
+AGAIN = 24 * 3600  # seconds until the same call may be sent again
+AT_MOST = 5  # calls at once. Nobody reads more than that at night
+
+
+def thin(records: list[dict]) -> list[dict]:
+    """What the store doesn't need: an event that says the same as an earlier one of this process."""
+    seen, kept = set(), []
+    for r in records:
+        same = (r.get("pid"), r.get("start"), r["kind"], r.get("what"))
+        if "pid" not in r or same not in seen:
+            kept.append(r)
+        seen.add(same)
+    return kept
+
+
+def messages(db: sqlite3.Connection, memory: Path, now: float | None = None) -> list[str]:
+    """The texts to send now. The memory is a file with what was sent before, and when."""
+    now = now or time.time()
+    sent = json.loads(memory.read_text()) if memory.exists() else {}
+    calls = [c for c in rules.calls(rules.alarms(db)) if not any(k in (c[0]["chain"] or "") for k in KNOWN)]
+    new = []
+    for call in calls:
+        key = f"{call[0]['rule']} {call[0]['what']}"
+        if now - sent.get(key, 0) > AGAIN:
+            new.append(call)
+        sent[key] = now
+    memory.write_text(json.dumps(sent))
+    texts = [f"{c[0]['level']}: {c[0]['title']} (event {c[0]['number']}, {c[0]['kind']} {c[0]['what'] or ''})" for c in new]
+    if len(texts) > AT_MOST:
+        texts = [*texts[:AT_MOST], f"and {len(texts) - AT_MOST} more"]
+    return texts
+
+
+if __name__ == "__main__":
+    print("\n".join(messages(sqlite3.connect(sys.argv[1]), HERE / "sent.json")) or "nothing new")
diff --git a/rules.py b/rules.py
--- a/rules.py
+++ b/rules.py
@@ -12,7 +12,11 @@ def alarms(db: sqlite3.Connection, rules: Path = RULES) -> list[dict]:
     for rule in sorted(rules.glob("*.sql")):
         text = rule.read_text()
         level, title = text.splitlines()[0].removeprefix("-- ").split(": ", 1)
-        for boot, number in db.execute(text).fetchall():
+        try:
+            answer = db.execute(text).fetchall()
+        except sqlite3.Error:
+            continue  # one broken rule mustn't keep the others from calling
+        for boot, number in answer:
             event = db.execute("SELECT kind, time, uid, what, chain FROM events WHERE boot = ? AND number = ?", (boot, number)).fetchone()
             kind, time, uid, what, chain = event or ("missing", 0, None, None, None)
             found.append({"rule": rule.stem, "level": level, "title": title, "boot": boot, "number": number,
diff --git a/store.py b/store.py
--- a/store.py
+++ b/store.py
@@ -5,6 +5,8 @@ import re
 import sqlite3
 import sys
 
+from quiet import thin
+
 COLUMNS = ["boot", "number", "kind", "time", "pid", "start", "parent", "parent_start", "uid", "name", "what", "writes", "lost"]
 SCHEMA = f"""
 CREATE TABLE IF NOT EXISTS events ({", ".join(COLUMNS)}, program, chain, PRIMARY KEY (boot, number)) WITHOUT ROWID;
@@ -54,10 +56,11 @@ def load(path: str, db: sqlite3.Connection, heads: str = "") -> list[tuple]:
     lines = open(path, newline="\n").read().split("\n")[:-1]  # after the last \n comes nothing, or half a line
     records = [json.loads(line) for line in lines]
     tell(records)
+    kept = thin(records)
     db.executescript(SCHEMA)
     keys = [*COLUMNS, "program", "chain"]
     with db:
-        db.executemany(f"INSERT OR IGNORE INTO events VALUES ({', '.join('?' * len(keys))})", [[r.get(k) for k in keys] for r in records])
+        db.executemany(f"INSERT OR IGNORE INTO events VALUES ({', '.join('?' * len(keys))})", [[r.get(k) for k in keys] for r in kept])
         db.executemany("INSERT OR IGNORE INTO problems VALUES (?, ?, ?)", problems := check(lines, heads))
     return problems
 
diff --git a/test_quiet.py b/test_quiet.py
new file mode 100644
--- /dev/null
+++ b/test_quiet.py
@@ -0,0 +1,48 @@
+"""test_quiet.py: people get the calls that they need, and only once."""
+import sqlite3
+import tempfile
+from pathlib import Path
+
+import quiet
+import store
+
+SHOP = "? > /bin/su > /bin/sh > /srv/shop"
+
+
+def record(*events: tuple) -> sqlite3.Connection:
+    """A store with these events in it: kind, what, chain, and whether it writes."""
+    db = sqlite3.connect(":memory:")
+    db.executescript(store.SCHEMA)
+    for n, (kind, what, chain, *writes) in enumerate(events, 1):
+        row = {"boot": "b", "number": n, "kind": kind, "time": n * 1000, "pid": n, "start": n, "uid": 0, "what": what, "chain": chain,
+               "program": chain.split(" > ")[-1], "writes": bool(writes)}  # fmt: skip
+        db.execute(f"INSERT INTO events ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", list(row.values()))
+    return db
+
+
+def test_once(memory: Path) -> None:
+    db = record(("open", "/etc/shadow", "? > /bin/cat"))
+    assert len(quiet.messages(db, memory, now=100_000)) == 1
+    assert quiet.messages(db, memory, now=100_060) == []
+
+
+def test_backup_is_known(memory: Path) -> None:
+    assert quiet.messages(record(("open", "/etc/shadow", "? > /srv/backup > /bin/sh > /bin/gzip")), memory) == []
+
+
+def test_not_too_many(memory: Path) -> None:
+    db = record(*[("exec", f"/tmp/{i}", f"? > /bin/{i}") for i in range(20)])
+    assert quiet.messages(db, memory)[-1].startswith("and ")
+
+
+def test_thin(_: Path) -> None:
+    event = {"kind": "open", "pid": 1, "start": 1, "what": "/etc/passwd"}
+    assert len(quiet.thin([event, event, event])) == 1
+
+
+if __name__ == "__main__":
+    for name, test in list(globals().items()):
+        if name.startswith("test_"):
+            with tempfile.TemporaryDirectory() as folder:
+                test(Path(folder) / "sent.json")
+    print("quiet: ok")
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. Commit what you have first:

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 04 finished" -->

~~~bash
git add -A && git commit -m "Part 04 finished"
~~~

Save the diff above as `pr-57.patch` at the top of your lab (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-57 && git apply pr-57.patch && rm pr-57.patch -->

~~~bash
git switch -c pr-57
git apply --check pr-57.patch && git apply pr-57.patch && rm pr-57.patch
git status --short
~~~
~~~text
Switched to a new branch 'pr-57'
 M rules.py
 M store.py
?? quiet.py
?? test_quiet.py
~~~

Run the tests that the author ran:

<!-- run: python3 test_quiet.py && python3 test_rules.py -->

~~~bash
python3 test_quiet.py
python3 test_rules.py
~~~
~~~text
quiet: ok
9 rules, 10 cases: ok
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Let people sleep (PR #57)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. For each promise, ask it from the other side: **you've got in, and you want it to stay quiet. What do you do?**

- "Our own programs are known." How does the code recognise them? Can you make something that it takes for one?
- "Nothing twice." What's "the same call"? Which two calls have the same key, although a person would want to hear of both?
- "Again after a day." When does the day begin? What happens if it's asked each hour?
- "Never more than five." Which five? What happens to the sixth?
- "One broken rule doesn't stop the others." And who hears about the broken one?
- "Says the same as an earlier one." What's in the comparison, and what isn't?

To try things out without a VM, this makes a store with a few events, and asks `quiet.py` about it at an hour of your choice:

<!-- file: say.py -->
~~~python
"""say.py HOUR KIND WHAT CHAIN [KIND WHAT CHAIN]...: a store with these events, and what quiet.py sends at this hour. + before KIND: it writes."""
import sqlite3
import sys
from pathlib import Path

import quiet
from test_quiet import record

hour, *words = sys.argv[1:]
events = [(kind.lstrip("+"), what, chain, *[True] * (kind[0] == "+")) for kind, what, chain in zip(*[iter(words)] * 3)]
print("\n".join(quiet.messages(record(*events), Path("/tmp/sent.json"), now=1_800_000_000 + float(hour) * 3600)) or "nothing new")
~~~

<!-- run: rm -f /tmp/sent.json && python3 say.py 0 open /etc/shadow '? > /bin/cat' | grep secret && python3 say.py 1 open /etc/shadow '? > /bin/cat' | grep 'nothing new' -->

~~~bash
rm -f /tmp/sent.json
python3 say.py 0 open /etc/shadow '? > /bin/cat'
python3 say.py 1 open /etc/shadow '? > /bin/cat'
~~~
~~~text
high: a program has read a secret that isn't its own (event 1, open /etc/shadow)
nothing new
~~~

Write your findings into `REVIEW.md` at the top of your lab, in the format that [How to review a change](../../../review-labs/README.md) shows.

## Step 3: Run the gate on the pull request

~~~bash
bash "$blueprint/3-tracks/security/04-detection-and-response/gate/review-lab.sh" "$PWD"
~~~
~~~text
PASS  REVIEW.md: 7 findings (6 blocking, 1 nit), each with a location and a reproduction
PASS  it still does what the description says
FAIL  a program that only looks like ours is no secret
      nobody hears about ? > /home/ada/srv/backup > /bin/cat
FAIL  the same file, but somebody else: that's a new call
      Ada's cat was reported at noon. An hour later, the shop reads the same file, and nobody hears about it
FAIL  what goes on for days is called about each day
      it goes on for three days, and quiet.py runs each hour. It calls 1 time(s)
FAIL  the worst comes first, and nothing gets lost in "and more"
      twelve calls of the level low push the one that's high into "and more"
FAIL  a broken rule makes noise
      a rule has a typo, and it's a quiet night
FAIL  the store keeps a write that follows a read
      a program reads /etc/passwd and then writes to it. The store has only the reading
PASS  your own tests pass
FAIL  test_quiet.py notices seven broken versions
      not caught: a program that only has our name in its path
      not caught: a memory that doesn't know who it was
      not caught: a day that begins again with each look
      not caught: calls that disappear in "and more"
      not caught: low calls that push a high one aside
      not caught: a broken rule that nobody hears about
      not caught: a store that drops the write after a read
~~~

Did it find something that you didn't? Go back and reproduce it yourself before you fix anything.

## Step 4: Fix it

Now you may read [the gate's page](gate/review-lab.md). It lists what has to stay the same.

The idea is worth keeping. People who sleep make better decisions. For each finding, ask: *who hears about it when this leaves something out?* There's a big difference between "not now" and "never".

Fix the test too. It has to fail for each problem that you found.

~~~text
PASS  REVIEW.md: 7 findings (6 blocking, 1 nit), each with a location and a reproduction
PASS  it still does what the description says
PASS  a program that only looks like ours is no secret
PASS  the same file, but somebody else: that's a new call
PASS  what goes on for days is called about each day
PASS  the worst comes first, and nothing gets lost in "and more"
PASS  a broken rule makes noise
PASS  the store keeps a write that follows a read
PASS  your own tests pass
PASS  test_quiet.py notices seven broken versions
~~~

## Step 5: Compare

Open this when your gate passes.

<details><summary>A worked review</summary>

**Review of #57.** The night needs this, and the idea is right. But each way of being quiet can be used by the person who wants it quiet: a directory with the right name, noise before the attack, or simply not stopping. And nobody hears about what was left out. Request changes.

#### 1. [blocking] quiet.py:31 Whoever has "/srv/backup" in their path is one of us

`k in chain` looks for a piece of text. `/tmp/srv/backup` has it in it, and everybody may create that. It's the exception by name from lesson 06, in new clothes.

Why the tests pass: they only ask whether the real backup is silent.

Reproduce:

```bash
python3 say.py 0 open /etc/shadow '? > /tmp/srv/backup > /bin/cat'
```
~~~text
nothing new
~~~

Fix: compare whole programs of the chain, and ask that all that comes after them is one of the system's programs.

#### 2. [blocking] quiet.py:34 Ada's mistake at noon hides the attack in the evening

The memory knows the rule and the file, but not who it was. So the first harmless call for `/etc/shadow` makes all others silent for a day.

Reproduce:

```bash
rm -f /tmp/sent.json
python3 say.py 0 open /etc/shadow '? > /bin/sh > /bin/cat'
python3 say.py 1 open /etc/shadow '? > /srv/shop > /bin/sh > /bin/cat'
```
~~~text
high: a program has read a secret that isn't its own (event 1, open /etc/shadow)
nothing new
~~~

Fix: the chain belongs in the key.

#### 3. [blocking] quiet.py:37 What never stops is called about once, and never again

`sent[key] = now` runs for *each* call, also for one that wasn't sent. So with a look each hour, the 24 hours begin again each hour. The description says "again after a day".

Reproduce:

```bash
rm -f /tmp/sent.json
for hour in $(seq 0 72); do python3 say.py $hour open /etc/shadow '? > /bin/cat'; done | sort | uniq -c
```
~~~text
      1 high: a program has read a secret that isn't its own (event 1, open /etc/shadow)
     72 nothing new
~~~

Fix: note the time only when it's sent.

#### 4. [blocking] quiet.py:41 Noise pushes the attack into "and more", and it never comes back

The first five are sent, in the order of time. Everything is noted as sent, though. Somebody who starts five harmless programs from `/tmp` first has a free night.

Reproduce:

```bash
rm -f /tmp/sent.json
noise=(); for i in 1 2 3 4 5; do noise+=(exec "/tmp/$i" "? > /bin/$i"); done
python3 say.py 0 "${noise[@]}" open /etc/shadow '? > /bin/cat' | tail -2
python3 say.py 1 "${noise[@]}" open /etc/shadow '? > /bin/cat'
```
~~~text
medium: a program was started from a place where everybody may write (event 5, exec /tmp/5)
and 1 more
nothing new
~~~

Fix: the level `high` goes first, and only what somebody has seen counts as sent.

#### 5. [blocking] rules.py:17 A broken rule is a quiet night

`except sqlite3.Error: continue`. Lesson 05 began with this sentence: a broken rule looks exactly like a quiet night. This line makes it true again. It's right that one rule mustn't stop the others. But somebody has to hear about it.

Reproduce:

```bash
rm -f /tmp/sent.json
sed -i.bak 's/FROM events/FROM event/' rules/secret-read.sql
python3 say.py 0 open /etc/shadow '? > /bin/cat'
mv rules/secret-read.sql.bak rules/secret-read.sql
```
~~~text
nothing new
~~~

Fix: make the error a call of its own, with the level `high`.

#### 6. [blocking] quiet.py:20 The store forgets the write

"The same event" means the same process, kind and path here. Whether it *writes* isn't part of it. A program that reads `/etc/passwd` first and then changes it leaves only the reading. That's the mistake of lesson 07 once more, a floor higher.

Reproduce:

```bash
python3 -c '
import quiet
event = {"kind": "open", "pid": 7, "start": 5, "what": "/etc/passwd"}
print(len(quiet.thin([event | {"writes": False}, event | {"writes": True}])))'
```
~~~text
1
~~~

Fix: `writes` belongs in the key. Better still: don't throw anything away here. The sensor already leaves out what's repeated, and the record is evidence.

#### 7. [nit] quiet.py:38 Half a memory

If the machine stops while `sent.json` is being written, the file is broken, and from then on each run ends with an error. At least that's loud. Write it next to the old one, then replace it, as in [Replacing a file safely](../../../review-labs/README.md#replacing-a-file-safely).

Reproduce:

```bash
echo '{"rule' > /tmp/sent.json
python3 say.py 0 open /etc/shadow '? > /bin/cat' 2>&1 | tail -1
rm /tmp/sent.json
```
~~~text
json.decoder.JSONDecodeError: Invalid control character at: line 1 column 7 (char 6)
~~~

**What's good:** the backup is silent, there's a limit, `messages` takes the time as an argument, so it can be tested without waiting a day, and the description says exactly what's promised. That's why it was possible to check it.

</details>
