# 05 Rules with tests

## The problem

You have a record. In one scene of a few seconds, it has a hundred events. A real machine writes millions each day. Nobody reads that. So you write rules, and the rules call somebody when it matters.

Now think about how such rules get old. Somebody writes one after an incident. A year later, somebody else changes it, because it was too loud. Nobody notices that it hasn't matched anything since. **A broken rule looks exactly like a quiet night.** You only find out on the day when you need it.

You know what to do about code that breaks in silence. You test it.

## The mental model

- **A rule is a question to the record.** Its answer is a list of events. Yours are written in SQL, one file each.
- **A rule has a reader.** It's three in the morning, and they've never seen it before. Besides *what*, it has to say *why* it matters, and what to *do*.
- **A recorded attack is a test case.** You play it once, and from then on you can ask each new version of the rules about it, in milliseconds.
- **Each rule needs two kinds of cases:** one in which it must speak, and one that's *almost* the same, in which it must be silent.

## The pattern

Write the scene, and in the scene, write down what should be found. Record it with the real sensor. Compare: nothing is missing, and nothing is too much. Then break each rule on purpose, and see whether a test complains.

## Build it

### Step 1. Something to watch

A machine without a purpose has no normal day. So here's a little web shop:

<!-- file: shop/Cargo.toml -->
~~~toml
[package]
name = "shop"
version = "0.1.0"
edition = "2024"
~~~

<!-- file: shop/src/main.rs -->
~~~rust
//! shop: a small web shop, as you find them everywhere. It's the thing that we watch.
use std::io::{BufRead, BufReader, Result, Write};
use std::net::{TcpListener, TcpStream};
use std::process::Command;

/// decode turns %20 and + back into what they stand for.
fn decode(text: &str) -> String {
    let (mut out, mut rest) = (Vec::new(), text.as_bytes());
    while let Some((&first, after)) = rest.split_first() {
        let hex = after.get(..2).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok());
        let (byte, next) = match (first, hex) {
            (b'%', Some(byte)) => (byte, &after[2..]),
            (b'+', _) => (b' ', after),
            _ => (first, after),
        };
        out.push(byte);
        rest = next;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn report(day: &str) -> Result<String> {
    let out = Command::new("/bin/sh").args(["-c", &format!("cat /srv/orders/{day}-* | wc -l")]).output()?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn order(id: &str) -> Result<String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Ok("that's no order\n".into());
    }
    std::fs::read_to_string(format!("/srv/orders/{id}"))
}

fn answer(mut visitor: TcpStream) -> Result<()> {
    let mut line = String::new();
    BufReader::new(&visitor).read_line(&mut line)?;
    let path = line.split(' ').nth(1).unwrap_or("/");
    let body = match path.split_once('=') {
        Some(("/order?id", id)) => order(id),
        Some(("/report?day", day)) => report(&decode(day)),
        _ => Ok("the shop is open\n".into()),
    }
    .unwrap_or_else(|_| "not found\n".into());
    write!(visitor, "HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len())
}

fn main() -> Result<()> {
    // The settings have the password of the database, and nobody else may read them.
    let settings = std::fs::read_to_string("/srv/settings")?;
    let database = settings.lines().next().unwrap_or("");
    let shop = TcpListener::bind("127.0.0.1:8080")?;
    for visitor in shop.incoming() {
        drop(TcpStream::connect(database)); // is it still there?
        let _ = answer(visitor?);
    }
    Ok(())
}
~~~

<!-- edit: Cargo.toml -->
~~~toml
members = ["actor", "sensor"]
~~~
~~~toml
members = ["actor", "sensor", "shop"]
~~~

Read `report` once more. You've worked through [Finding bugs](../../02-finding-bugs/README.md), so you'll have seen it at once. Leave it in for now. In this module, you're the one who *doesn't* know about the hole. You only have what the sensor tells you.

### Step 2. Nine rules

What does somebody do who's got in? They start something, they read what they shouldn't, they send it somewhere, and they make sure that they can come back. A rule for each:

<!-- file: rules/service-shell.sql -->
~~~sql
-- high: the shop has started a shell
-- Why: it answers questions. It needs no shell for that, but an attacker needs one for nearly everything.
-- Do: look at what comes after this shell in the chain.
SELECT boot, number FROM events
WHERE kind = 'exec'
  AND program = '/srv/shop'
  AND what IN ('/bin/sh', '/bin/bash', '/bin/dash', '/bin/busybox')
~~~

<!-- file: rules/secret-read.sql -->
~~~sql
-- high: a program has read a secret that isn't its own
-- Why: each of these files has one reader.
-- Do: treat the secret as known. Change it, then look for who used it.
SELECT boot, number FROM events
WHERE kind = 'open'
  AND (what = '/etc/shadow' AND program <> '/bin/su'
    OR what = '/srv/settings' AND program <> '/srv/shop')
~~~

<!-- file: rules/many-files.sql -->
~~~sql
-- medium: one process has opened more than 20 orders in ten seconds
-- Why: a visitor asks for one order. Whoever takes all of them wants to have them.
-- Do: look at who it was, and count how many. That's the number that your customers will ask for.
SELECT boot, number FROM (
    SELECT boot, number, count(*) OVER (
        PARTITION BY boot, pid, start ORDER BY time RANGE BETWEEN 10000000000 PRECEDING AND CURRENT ROW
    ) AS so_far
    FROM events
    WHERE kind = 'open'
      AND what LIKE '/srv/orders/%'
)
WHERE so_far = 21
~~~

<!-- file: rules/strange-connection.sql -->
~~~sql
-- high: the shop talks to somebody new
-- Why: it needs its database, and nobody else. Stolen things leave this way, and orders come in.
-- Do: find out who's at that address. Then look at which files this process has opened before.
SELECT boot, number FROM events
WHERE kind = 'connect'
  AND chain LIKE '%/srv/shop%'
  AND what <> '127.0.0.1:5432'
  AND what NOT LIKE 'unix:%'
~~~

<!-- file: rules/persistence.sql -->
~~~sql
-- high: somebody has written to a place that brings programs or people back
-- Why: whoever has got in once doesn't want to have to do it again.
-- Do: compare the file with the one that should be there. Don't restart the machine before you've done that.
SELECT boot, number FROM events
WHERE kind = 'open'
  AND writes
  AND (what LIKE '/etc/cron%' OR what IN ('/etc/passwd', '/etc/shadow', '/init') OR what LIKE '%/.ssh/authorized_keys')
~~~

<!-- file: rules/program-from-tmp.sql -->
~~~sql
-- medium: a program was started from a place where everybody may write
-- Why: programs that you've installed are elsewhere.
-- Do: keep a copy of the file, and look at who wrote it.
SELECT boot, number FROM events
WHERE kind = 'exec'
  AND (what LIKE '/tmp/%' OR what LIKE '/dev/shm/%' OR what LIKE '/var/tmp/%')
~~~

<!-- file: rules/program-from-memory.sql -->
~~~sql
-- high: a program was started that has never been a file
-- Why: this leaves nothing on the disk. Hardly anybody needs that.
-- Do: don't stop the process. Its memory is the only copy.
SELECT boot, number FROM events
WHERE kind = 'exec'
  AND what LIKE '/memfd:%'
~~~

And two for the sensor itself:

<!-- file: rules/cut-path.sql -->
~~~sql
-- low: a path was too long for the sensor
-- Why: we only see its end, so no other rule that looks at its beginning can match.
-- Do: find the directory, and ask who needs such a name.
SELECT boot, number FROM events
WHERE kind IN ('exec', 'open')
  AND length(what) > 100
  AND what NOT LIKE '/%'
~~~

<!-- file: rules/blind.sql -->
~~~sql
-- high: the sensor has missed something, or somebody has touched its record
-- Why: from here on, silence means nothing.
-- Do: compare with the heads that it has told us. Then treat the machine as if somebody owned it.
SELECT boot, number FROM problems
UNION
SELECT boot, number FROM (
    SELECT boot, number, time - lag(time) OVER (PARTITION BY boot ORDER BY number) AS silence
    FROM events
    WHERE kind IN ('begin', 'beat', 'end')
)
WHERE silence > 3000000000
~~~

- They use `program` and `chain`, and never `name`. You know from lesson 04 which of these a process can choose for itself.
- `many-files` looks back ten seconds from *each* event. It'd be simpler to count per slice of ten seconds, but then 20 orders at the end of one slice and 20 at the start of the next would be no alarm.
- `= 21`, and not `> 20`: one alarm for a thief who takes 10,000 orders, and not 9,980.

The program that asks them all is short:

<!-- file: rules.py -->
~~~python
"""rules.py DATABASE: asks each rule in rules/, and prints what it finds."""
import sqlite3
import sys
from pathlib import Path

RULES = Path(__file__).parent / "rules"


def alarms(db: sqlite3.Connection, rules: Path = RULES) -> list[dict]:
    """A rule is a question. Each event in its answer is an alarm."""
    found = []
    for rule in sorted(rules.glob("*.sql")):
        text = rule.read_text()
        level, title = text.splitlines()[0].removeprefix("-- ").split(": ", 1)
        for boot, number in db.execute(text).fetchall():
            event = db.execute("SELECT kind, time, uid, what, chain FROM events WHERE boot = ? AND number = ?", (boot, number)).fetchone()
            kind, time, uid, what, chain = event or ("missing", 0, None, None, None)
            found.append({"rule": rule.stem, "level": level, "title": title, "boot": boot, "number": number,
                          "kind": kind, "time": time or 0, "uid": uid, "what": what, "chain": chain})  # fmt: skip
    return sorted(found, key=lambda a: (a["boot"], a["number"], a["rule"]))


if __name__ == "__main__":
    for a in alarms(sqlite3.connect(sys.argv[1])):
        print(f"{a['level']:<6} {a['title']}\n       event {a['number']}, user {a['uid']}, {a['kind']} {a['what'] or ''}\n       {a['chain'] or ''}")
~~~

### Step 3. Scenes

<!-- file: guest/town.sh -->
~~~bash
# The machine as it is each day: a shop, its orders, its database, and a few people.
town() {
    mkdir -p /srv/orders /home/ada/.ssh /etc/cron
    for day in 26 27 28; do
        i=100; while [ $i -lt 140 ]; do echo "one lamp" > /srv/orders/2026-12-$day-$i; i=$((i + 1)); done
    done
    printf '127.0.0.1:5432\nnot-a-real-password\n' > /srv/settings
    cp shop actor /srv/
    chown -R shop /srv/orders /srv/settings && chmod 600 /srv/settings && chown -R ada /home/ada && chmod 1777 /tmp
    nc -ll -p 5432 -e /bin/true &
}
open_shop() { # it runs as its own user
    su shop -c /srv/shop &
    until ask / > /dev/null 2>&1; do sleep 0.02; done
}
ask() { wget -q -O - "http://127.0.0.1:8080$1"; }
~~~

<!-- file: guest/cases.sh -->
~~~bash
# Plays each scene once, and records it.
. ./town.sh
town 2> /dev/null
for scene in *.scene; do
    sensor "out/${scene%.scene}.ndjson" sh -c ". ./town.sh; . ./$scene" > /dev/null 2>&1
    killall shop 2> /dev/null
done
true
~~~

<!-- file: record.sh -->
~~~bash
#!/usr/bin/env bash
# record.sh: plays every scene in cases/ in the VM, and keeps what the sensor has seen next to it.
set -euo pipefail
cd "$(dirname "$0")"
./vm.sh guest/cases.sh bin/{kernel.o,sensor,actor,shop} guest/town.sh cases/*.scene
cp out/*.ndjson cases/
~~~

First a quiet day. Nothing here is an attack, but each line comes close to one:

<!-- file: cases/quiet-day.scene -->
~~~bash
# Nothing here is an attack. Each line is close to one.
open_shop
ask /
ask '/order?id=2026-12-28-101'
su ada -c 'echo "note to myself" > /tmp/note; cat /etc/passwd; cat /tmp/note'
cat /etc/cron/nightly
cat /srv/orders/2026-12-28-10* /srv/orders/2026-12-28-11*
~~~

Then the others. Each one says in its first lines what should be found:

<!-- file: cases/shell-in-the-shop.scene -->
~~~bash
# expect: service-shell /bin/sh
open_shop
ask '/report?day=x;id;'
~~~

<!-- file: cases/call-home.scene -->
~~~bash
# expect: service-shell /bin/sh
# expect: strange-connection 127.0.0.1:4444
open_shop
ask '/report?day=x;/srv/actor+connect+127.0.0.1:4444;'
~~~

<!-- file: cases/read-secrets.scene -->
~~~bash
# expect: secret-read /etc/shadow
# expect: secret-read /srv/settings
open_shop
cat /etc/shadow
cat /srv/settings
~~~

<!-- file: cases/all-orders.scene -->
~~~bash
# expect: many-files /srv/orders/2026-12-26-120
cat /srv/orders/*
~~~

<!-- file: cases/come-back.scene -->
~~~bash
# expect: persistence /etc/cron/again
# expect: persistence /home/ada/.ssh/authorized_keys
# expect: persistence /etc/passwd
echo 'x' > /etc/cron/again
echo 'x' >> /home/ada/.ssh/authorized_keys
echo 'eve:x:0:0::/:/bin/sh' >> /etc/passwd
~~~

<!-- file: cases/strange-programs.scene -->
~~~bash
# expect: program-from-tmp /tmp/run-execve
# expect: program-from-tmp /tmp/run-execveat
# expect: program-from-tmp /tmp/run-descriptor
# expect: program-from-tmp /tmp/run-script
# expect: program-from-memory /memfd:run-memory
/srv/actor ways
~~~

<!-- file: cases/long-name.scene -->
~~~bash
# expect: cut-path a/f
long=/tmp/$(printf 'a%.0s' $(seq 150))
mkdir -p $long
cat /etc/passwd > $long/f
~~~

<!-- file: cases/sensor-dies.scene -->
~~~bash
# expect: blind
sleep 1.2
killall -9 sensor
~~~

<!-- file: test_rules.py -->
~~~python
"""test_rules.py: does each rule find what it should in the recorded cases, and nothing else?"""
import sqlite3
import sys
from pathlib import Path

import rules
import store

CASES = Path(__file__).parent / "cases"


def expected(scene: Path) -> list[tuple[str, str]]:
    """What the scene says about itself: "# expect: RULE TEXT", for an event whose path or address has this text in it."""
    words = [line.split() for line in scene.read_text().splitlines() if line.startswith("# expect: ")]
    return [(w[2], w[3] if len(w) > 3 else "") for w in words]


def test(folder: Path = rules.RULES) -> list[str]:
    """What's wrong, one line each."""
    wrong, used = [], set()
    for scene in sorted(CASES.glob("*.scene")):
        db = sqlite3.connect(":memory:")
        store.load(str(scene.with_suffix(".ndjson")), db)
        found = [(a["rule"], a["what"] or "") for a in rules.alarms(db, folder)]
        want = expected(scene)
        used |= {rule for rule, _ in want}
        wrong += [f"{scene.stem}: {rule} is silent about {text}" for rule, text in want if not any(r == rule and text in w for r, w in found)]
        wrong += [f"{scene.stem}: {r} is wrong about {w}" for r, w in found if not any(r == rule and text in w for rule, text in want)]
    return wrong + [f"{rule.stem} has no case" for rule in folder.glob("*.sql") if rule.stem not in used]


if __name__ == "__main__":
    print("\n".join(problems := test()) or f"{len(list(rules.RULES.glob('*.sql')))} rules, {len(list(CASES.glob('*.scene')))} cases: ok")
    sys.exit(bool(problems))
~~~

<!-- run: chmod +x record.sh && ./build.sh && ./record.sh && python3 test_rules.py -->

~~~bash
chmod +x record.sh
./build.sh
./record.sh
python3 test_rules.py
~~~

~~~text
$ chmod +x record.sh
$ ./build.sh
$ ./record.sh
$ python3 test_rules.py
9 rules, 9 cases: ok
~~~

Here's what the person at three in the morning gets to see:

<!-- run: rm -f watch.db && python3 store.py cases/call-home.ndjson watch.db && python3 rules.py watch.db -->

~~~bash
rm -f watch.db && python3 store.py cases/call-home.ndjson watch.db
python3 rules.py watch.db
~~~

~~~text
$ rm -f watch.db && python3 store.py cases/call-home.ndjson watch.db
55 events of 1 boots
$ python3 rules.py watch.db
high   the shop has started a shell
       event 44, user 2000, exec /bin/sh
       ? > /bin/sh > /bin/su > /bin/sh > /srv/shop
high   the shop talks to somebody new
       event 51, user 2000, connect 127.0.0.1:4444
       ? > /bin/sh > /bin/su > /bin/sh > /srv/shop > /bin/sh > /srv/actor
~~~

Read the last chain aloud. A shell started the shop. The shop started a shell, and that one started a program that connected to port 4444. You haven't seen the request that did it, and you still know that there's a hole in the shop.

Put the recordings into Git, together with the scenes. They belong to the rules as a corpus belongs to a fuzzer.

## Break it

All green. How much is that worth? Ask the way you did in Part 02: make a mistake, and see who complains. This program takes one condition at a time out of a rule:

<!-- file: mutate.py -->
~~~python
"""mutate.py: takes one condition at a time out of a rule. Do the cases notice?"""
import shutil
import sys
import tempfile
from pathlib import Path

import rules
import test_rules

if test_rules.test():
    sys.exit("the cases fail without my help. Mend that first")
unnoticed = tried = 0
for rule in sorted(rules.RULES.glob("*.sql")):
    lines = rule.read_text().splitlines()
    for i, line in enumerate(lines):
        condition = line.strip()
        if not condition.startswith(("AND ", "OR ")) or "CURRENT ROW" in condition:
            continue
        with tempfile.TemporaryDirectory() as folder:
            copy = Path(folder) / "rules"
            shutil.copytree(rules.RULES, copy)
            closing = ")" if condition.count(")") > condition.count("(") else ""  # what the line has closed must still be closed
            if condition.count("(") > condition.count(")"):
                continue
            (copy / rule.name).write_text("\n".join([*lines[:i], closing, *lines[i + 1 :]]))
            tried += 1
            if not test_rules.test(copy):
                unnoticed += 1
                print(f"{rule.stem}: nobody misses  {condition}")
print(f"{tried - unnoticed} of {tried} noticed")
sys.exit(unnoticed > 0)
~~~

<!-- run: { python3 mutate.py || echo "exit $?"; } -->

~~~bash
python3 mutate.py || echo "exit $?"
~~~

~~~text
$ python3 mutate.py || echo "exit $?"
cut-path: nobody misses  AND length(what) > 100
cut-path: nobody misses  AND what NOT LIKE '/%'
service-shell: nobody misses  AND what IN ('/bin/sh', '/bin/bash', '/bin/dash', '/bin/busybox')
strange-connection: nobody misses  AND what NOT LIKE 'unix:%'
9 of 13 noticed
exit 1
~~~

Four conditions could disappear, and nobody would miss them. For each one, there are two possible reasons, and you have to find out which it is.

**The condition isn't needed.** The shop never starts *any* program, says its owner. So why does the rule have a list of shells? An attacker who starts `python` wouldn't be on it. Take the list out, and the rule gets shorter *and* better. It's the same with `unix:%`: an exception that nobody needs is a hole that nobody knows.

**The test is missing.** The two in `cut-path` are needed: without them, a pipe or a path of a hundred letters would raise an alarm. The quiet day just doesn't have either of them. So it gets two more lines:

<!-- edit: rules/service-shell.sql -->
~~~sql
-- high: the shop has started a shell
-- Why: it answers questions. It needs no shell for that, but an attacker needs one for nearly everything.
-- Do: look at what comes after this shell in the chain.
SELECT boot, number FROM events
WHERE kind = 'exec'
  AND program = '/srv/shop'
  AND what IN ('/bin/sh', '/bin/bash', '/bin/dash', '/bin/busybox')
~~~
~~~sql
-- high: the shop has started another program
-- Why: it answers questions. It needs nobody's help for that, but an attacker needs it for nearly everything.
-- Do: look at what comes after this program in the chain.
SELECT boot, number FROM events
WHERE kind = 'exec'
  AND program = '/srv/shop'
~~~

<!-- edit: rules/strange-connection.sql -->
~~~sql
  AND what <> '127.0.0.1:5432'
  AND what NOT LIKE 'unix:%'
~~~
~~~sql
  AND what <> '127.0.0.1:5432'
~~~

<!-- edit: cases/quiet-day.scene -->
~~~bash
cat /srv/orders/2026-12-28-10* /srv/orders/2026-12-28-11*
~~~
~~~bash
cat /srv/orders/2026-12-28-10* /srv/orders/2026-12-28-11*
echo hello | cat /proc/self/fd/0
long=/tmp/$(printf 'b%.0s' $(seq 100)); mkdir -p $long; echo x > $long/f
~~~

<!-- run: ./record.sh && python3 test_rules.py && python3 mutate.py -->

~~~bash
./record.sh
python3 test_rules.py
python3 mutate.py
~~~

~~~text
$ ./record.sh
$ python3 test_rules.py
9 rules, 9 cases: ok
$ python3 mutate.py
11 of 11 noticed
~~~

Keep in mind what this proves. Your rules find *these* attacks, and each condition has a reason. An attack that isn't in `cases/` hasn't been asked about.

## Check it

1. Why do the scenes run through the real sensor? You could've written the JSON lines by hand.
2. `secret-read` has an exception for `/bin/su`. What could an attacker do with it, and what couldn't they do?
3. A rule had no alarm for a year. Is it good, broken or needless?

<details><summary>Answers</summary>

1. By hand, you'd write what you *believe* the sensor says. The recording has what it really says, with all that belongs to it. When you change the sensor, you record again, and see at once which rule relied on something that's gone.
2. They can't call their own program `/bin/su`, because the rule asks which file was started. They'd have to change that file, and for that they'd need to be root already. But if `su` itself had a hole, the rule would be blind to it. Each exception moves your trust to somebody else. Write down to whom.
3. You can't tell from the silence. But you can play its scene on the real machine and see whether the alarm arrives at the right person. Do that for one rule each week: not only the rule can break, but also the sensor, the way to the store, and the telephone.

</details>

**Explain it:** Why does each rule need a case in which it's silent? What does a condition that nobody misses tell you? What belongs in a rule besides the question?

**Read.** Three rules of your choice from the public [*Sigma* collection](https://github.com/SigmaHQ/sigma/tree/master/rules/linux/process_creation). Look at their part `falsepositives`. Which of them would've been silent in your scenes, because it relies on a program's name?
