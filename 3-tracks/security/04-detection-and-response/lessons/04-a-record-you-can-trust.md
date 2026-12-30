# 04 A record you can trust

## The problem

Your sensor prints lines for people. That's nice for watching, but tomorrow you'll want to ask questions: what did this process do before? Who connected to that address last week?

And there's something worse. Look at what your sensor from lesson 03 makes of this file name:

<!-- file: guest/strange-name -->
~~~text
/tmp/x
  0.001 s     1 <- 2    uid 0    sshd       open    all-is-well
~~~

<!-- file: guest/old.sh -->
~~~bash
sensor sh -c 'touch "$(cat strange-name)"' | tail -3
~~~

<!-- run: ./vm.sh guest/old.sh bin/kernel.o bin/sensor guest/strange-name -->

~~~bash
./vm.sh guest/old.sh bin/kernel.o bin/sensor guest/strange-name
~~~

~~~text
$ ./vm.sh guest/old.sh bin/kernel.o bin/sensor guest/strange-name
head 1 7e8a9bed2a3ed24f
Error: Os { code: 2, kind: NotFound, message: "No such file or directory" }
~~~

The `sshd` line never happened. It's part of a file name, because Linux allows a new line in a name. **Somebody who's being watched has just written into your record.** An attacker can use this to invent events, and to make you doubt the real ones.

## The mental model

- **A record is evidence.** People will decide something because of it. So it has to survive somebody who'd like it to say something else.
- **Data and structure need a border.** That's the same mistake as in an SQL injection: a name was put into a text, and the text was read as more than a name.
- **Three things can go wrong with evidence:** something is *added*, something is *changed*, something is *missing*. The last one is the hardest to notice, because you can't see it.
- **Whoever owns the machine owns its files.** No trick inside a file protects it from root. Something has to be *somewhere else*.

## The pattern

One JSON object for each line. Each one carries a number, and a hash of the line before it. A sign of life each second, even if nothing happens. And now and then, say the newest hash aloud to somebody who isn't on this machine.

## Build it

### Step 1. Lines for programs

The event gets two more things: when the parent began, and whether a file was opened for writing.

<!-- edit: kernel/src/event.rs -->
~~~rust
    pub start: u64, // when this process began. With the pid, that's a name that's never used twice
~~~
~~~rust
    pub start: u64, // when this process began. With the pid, that's a name that's never used twice
    pub parent_start: u64,
~~~

<!-- edit: kernel/src/event.rs -->
~~~rust
    pub uid: u32,
~~~
~~~rust
    pub uid: u32,
    pub mode: u32, // of an open file: 1 to read, 2 to write
    pub unused: u32,
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
    start: u64,
~~~
~~~rust
    start: u64,
    parent_start: u64,
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
fn report(kind: u32, fill: impl FnOnce(&mut [u8; 128])) -> i32 {
~~~
~~~rust
fn report(kind: u32, mode: u32, fill: impl FnOnce(&mut [u8; 128])) -> i32 {
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
        (*event).kind = kind;
~~~
~~~rust
        (*event).kind = kind;
        (*event).mode = mode;
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
            (*event).parent = process.parent;
~~~
~~~rust
            (*event).parent = process.parent;
            (*event).parent_start = process.parent_start;
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
static FILE_PATH: u64 = 0;
~~~
~~~rust
static FILE_PATH: u64 = 0;
#[unsafe(no_mangle)]
static FILE_MODE: u64 = 0;
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
    report(EXEC, |what| unsafe {
~~~
~~~rust
    report(EXEC, 0, |what| unsafe {
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
    report(OPEN, |what| unsafe { full_path(ctx.arg(0), what) })
~~~
~~~rust
    let mode = unsafe { *(field(ctx.arg(0), &FILE_MODE) as *const u32) };
    report(OPEN, mode & 3, |what| unsafe { full_path(ctx.arg(0), what) })
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
    report(CONNECT, |what| address(ctx.arg(1), ctx.arg(2), what))
~~~
~~~rust
    report(CONNECT, 0, |what| address(ctx.arg(1), ctx.arg(2), what))
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
    report(CONNECT, |what| address(to, 28, what))
~~~
~~~rust
    report(CONNECT, 0, |what| address(to, 28, what))
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
        let process = Process { start: unsafe { bpf_ktime_get_boot_ns() }, parent: ctx.tgid(), unused: 0 };
~~~
~~~rust
        let parent = ctx.tgid();
        let parent_start = unsafe { PROCESSES.get(&parent) }.map_or(0, |p| p.start);
        let process = Process { start: unsafe { bpf_ktime_get_boot_ns() }, parent_start, parent, unused: 0 };
~~~

Now the file itself:

<!-- file: sensor/Cargo.toml -->
~~~toml
[package]
name = "sensor"
version = "0.1.0"
edition = "2024"

[dependencies]
aya = "=0.16.0"
serde_json = { version = "1", features = ["preserve_order"] }
sha2 = "0.10"
~~~

<!-- file: sensor/src/log.rs -->
~~~rust
//! One line of JSON for each event. Every line has a number, and the hash of the line before it.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{BufWriter, Result, Write};

pub struct Log {
    out: BufWriter<File>,
    boot: String, // a new one each time that the machine starts
    next: u64,
    before: String,
}

impl Log {
    pub fn create(path: &str) -> Result<Log> {
        let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?.trim().to_string();
        Ok(Log { out: BufWriter::new(File::create(path)?), boot, next: 1, before: String::new() })
    }

    pub fn write(&mut self, mut record: Value) -> Result<()> {
        record["boot"] = json!(self.boot);
        record["number"] = json!(self.next);
        record["before"] = json!(self.before);
        let line = record.to_string(); // a name with a new line in it comes out as \n, so it stays in its own line
        self.before = Sha256::digest(&line)[..8].iter().map(|b| format!("{b:02x}")).collect();
        self.next += 1;
        writeln!(self.out, "{line}")
    }

    /// note writes something about the sensor itself. It also says the number and the hash of this line aloud,
    /// on a way that leads off this machine.
    pub fn note(&mut self, mut record: Value) -> Result<()> {
        let uptime = std::fs::read_to_string("/proc/uptime")?;
        let seconds: f64 = uptime.split(' ').next().unwrap_or("").parse().map_err(std::io::Error::other)?;
        record["time"] = json!((seconds * 1e9) as u64);
        self.write(record)?;
        self.flush()?;
        eprintln!("head {} {}", self.next - 1, self.before);
        Ok(())
    }

    pub fn flush(&mut self) -> Result<()> {
        self.out.flush()
    }
}
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
//! sensor [--quiet] COMMAND...: watches the machine while the command runs, and prints what it sees.
mod btf;
#[path = "../../kernel/src/event.rs"]
mod event;
~~~
~~~rust
//! sensor FILE COMMAND...: watches the machine while the command runs, and writes what it sees into the file.
mod btf;
#[path = "../../kernel/src/event.rs"]
mod event;
mod log;
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
use std::error::Error;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::process::Command;
use std::time::Duration;
~~~
~~~rust
use log::Log;
use serde_json::{Value, json};
use std::error::Error;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::process::Command;
use std::time::{Duration, Instant};
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
fn line(e: &Event) -> String {
    let what = match e.kind {
        EXEC => format!("exec    {}", text(&e.what)),
        OPEN => format!("open    {}", text(&e.what)),
        CONNECT => format!("connect {}", address(&e.what)),
        other => format!("what's kind {other}?"),
    };
    format!("{:>7.3} s  {:>4} <- {:<4} uid {:<4} {:<10} {what}", e.time as f64 / 1e9, e.parent, e.pid, e.uid, text(&e.name))
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut command: Vec<String> = std::env::args().skip(1).collect();
    let quiet = command[0] == "--quiet";
    if quiet {
        command.remove(0);
    }
~~~
~~~rust
fn record(e: &Event) -> Value {
    let (kind, what) = match e.kind {
        EXEC => ("exec", text(&e.what)),
        OPEN => ("open", text(&e.what)),
        CONNECT => ("connect", address(&e.what)),
        _ => ("unknown", e.kind.to_string()),
    };
    json!({
        "kind": kind, "time": e.time, "pid": e.pid, "start": e.start, "parent": e.parent, "parent_start": e.parent_start,
        "uid": e.uid, "name": text(&e.name), "what": what, "writes": e.mode & 2 != 0,
    })
}

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [file, command, rest @ ..] = &args[..] else { return Err("sensor FILE COMMAND...".into()) };
    let mut log = Log::create(file)?;
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
        .override_global("FILE_PATH", &btf::place(&layout, "file", "f_path")?, true)
~~~
~~~rust
        .override_global("FILE_PATH", &btf::place(&layout, "file", "f_path")?, true)
        .override_global("FILE_MODE", &btf::place(&layout, "file", "f_mode")?, true)
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
    let mut child = Command::new(&command[0]).args(&command[1..]).spawn()?;
    let (mut seen, mut over) = (0u64, false);
~~~
~~~rust
    let lost = || lost.get(&0, 0).map(|each| each.iter().sum::<u64>());
    log.note(json!({"kind": "begin", "hooks": HOOKS.map(|(_, hook)| hook)}))?;

    let mut child = Command::new(command).args(rest).spawn()?;
    let (mut over, mut beat) = (false, Instant::now());
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
            let event: Event = unsafe { std::ptr::read_unaligned(bytes.as_ptr().cast()) };
            seen += 1;
            if !quiet {
                println!("{}", line(&event));
            }
~~~
~~~rust
            log.write(record(&unsafe { std::ptr::read_unaligned(bytes.as_ptr().cast()) }))?;
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
        over = child.try_wait()?.is_some(); // then look once more
        std::thread::sleep(Duration::from_millis(5));
    }
    println!("{seen} events, {} lost", lost.get(&0, 0)?.iter().sum::<u64>());
    Ok(())
~~~
~~~rust
        if beat.elapsed() > Duration::from_secs(1) {
            log.note(json!({"kind": "beat", "lost": lost()?}))?; // "I'm still here"
            beat = Instant::now();
        }
        log.flush()?;
        over = child.try_wait()?.is_some(); // then look once more
        std::thread::sleep(Duration::from_millis(5));
    }
    log.note(json!({"kind": "end", "lost": lost()?}))?;
    Ok(log.flush()?)
~~~

- `serde_json` writes a new line in a name as `\n`, two harmless letters. You didn't have to think of it. **Let a library that knows the format write the format.**
- `begin` says which hooks are in place, `end` says that the sensor stopped on purpose, and `beat` comes once a second and brings the number of lost events with it.
- `note` also prints `head`, with a number and a hash. In our lab, that goes to the VM's serial line, and so to *your* machine. In a real network, you'd send it to a log server that the watched machine can only write to.

The program that counts the ways read the old lines. It reads the new ones now, and this is a good moment to check that you still see all of them:

<!-- edit: coverage.py -->
~~~python
"""coverage.py: which of the actor's ways has the sensor seen, and has it named the right thing?"""
~~~
~~~python
"""coverage.py: which of the actor's ways has the sensor seen, and has it named the right thing?"""
import json
~~~

<!-- edit: coverage.py -->
~~~python
text = Path("out/seen").read_text()
seen = [tuple(m) for m in re.findall(r"^ +[\d.]+ s .* (exec|open|connect) +(\S.*)$", text, re.M)]
~~~
~~~python
text = Path("out/did").read_text()
events = [json.loads(line) for line in open("out/events.ndjson")]
seen = [(e["kind"], e["what"]) for e in events if "what" in e]
~~~

<!-- file: guest/ways.sh -->
~~~bash
sensor out/events.ndjson actor ways > out/did
~~~

<!-- run: rm guest/{first,second,storm,refused,old}.sh && ./build.sh && ./vm.sh guest/ways.sh bin/kernel.o bin/sensor bin/actor > /dev/null && python3 coverage.py | tail -1 -->

~~~bash
rm guest/{first,second,storm,refused,old}.sh # they were made for the old sensor
./build.sh
./vm.sh guest/ways.sh bin/kernel.o bin/sensor bin/actor > /dev/null
python3 coverage.py | tail -1
~~~

~~~text
$ rm guest/{first,second,storm,refused,old}.sh # they were made for the old sensor
$ ./build.sh
$ ./vm.sh guest/ways.sh bin/kernel.o bin/sensor bin/actor > /dev/null
$ python3 coverage.py | tail -1
14 of 14
~~~

### Step 2. A place for questions

<!-- file: store.py -->
~~~python
"""store.py FILE DATABASE [HEADS]: checks a sensor's file and puts its events into SQLite. Doing it twice changes nothing."""
import hashlib
import json
import re
import sqlite3
import sys

COLUMNS = ["boot", "number", "kind", "time", "pid", "start", "parent", "parent_start", "uid", "name", "what", "writes", "lost"]
SCHEMA = f"""
CREATE TABLE IF NOT EXISTS events ({", ".join(COLUMNS)}, program, chain, PRIMARY KEY (boot, number)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS problems (boot, number, problem, PRIMARY KEY (boot, number, problem)) WITHOUT ROWID;
"""


def check(lines: list[str], heads: str = "") -> list[tuple]:
    """What's wrong with the file itself: a changed, missing or moved line, lost events, or no end."""
    problems = []
    before, number, boot, lost, record = "", 0, None, 0, {}
    for line in lines:
        record = json.loads(line)
        boot = boot or record["boot"]
        if record["number"] != number + 1:
            problems.append((boot, number + 1, f"after line {number} comes line {record['number']}"))
        elif record["before"] != before:
            problems.append((boot, number, "this line was changed after the sensor wrote it"))
        if record.get("lost", 0) > lost:
            problems.append((boot, record["number"], f"the sensor has lost {record['lost'] - lost} events"))
            lost = record["lost"]
        before, number = hashlib.sha256(line.encode()).hexdigest()[:16], record["number"]
    for number_then, hash_then in re.findall(r"^head (\d+) (\w+)$", heads, re.M):  # what the sensor has said to somebody else
        at = int(number_then) - 1
        if at >= len(lines) or hashlib.sha256(lines[at].encode()).hexdigest()[:16] != hash_then:
            problems.append((boot, at + 1, "the sensor told us something else about this line"))
    if record.get("kind") != "end":
        problems.append((boot, number, "the sensor has stopped without a word"))
    return problems


def tell(records: list[dict]) -> None:
    """Which program was it? The name in an event is what the process calls itself. This is the file that the kernel has started."""
    chains: dict[tuple, tuple[str, ...]] = {}
    for r in records:
        if "pid" not in r:
            continue
        me, parent = (r["pid"], r["start"]), (r["parent"], r["parent_start"])
        if me not in chains:  # a new process runs its parent's program, until it starts another
            chains[me] = chains.get(parent, ("?",))
        r["program"], r["chain"] = chains[me][-1], " > ".join(chains[me])
        if r["kind"] == "exec":
            chains[me] += (r["what"],)


def load(path: str, db: sqlite3.Connection, heads: str = "") -> list[tuple]:
    lines = open(path, newline="\n").read().split("\n")[:-1]  # after the last \n comes nothing, or half a line
    records = [json.loads(line) for line in lines]
    tell(records)
    db.executescript(SCHEMA)
    keys = [*COLUMNS, "program", "chain"]
    with db:
        db.executemany(f"INSERT OR IGNORE INTO events VALUES ({', '.join('?' * len(keys))})", [[r.get(k) for k in keys] for r in records])
        db.executemany("INSERT OR IGNORE INTO problems VALUES (?, ?, ?)", problems := check(lines, heads))
    return problems


if __name__ == "__main__":
    db = sqlite3.connect(sys.argv[2])
    heads = open(sys.argv[3]).read() if len(sys.argv) > 3 else ""
    for _, number, problem in load(sys.argv[1], db, heads):
        print(f"line {number}: {problem}")
    print(db.execute("SELECT count(*) || ' events of ' || count(DISTINCT boot) || ' boots' FROM events").fetchone()[0])
~~~

`tell` is the most useful function in this file. The `name` in an event is what a process *calls itself*, and any process can call itself `sshd`. So `tell` doesn't ask it. It follows the starts: this process was started from this file, by a process that was started from that file. The answer is a chain, and nobody can choose their own.

A scene with a bit of everything, and the strange name in the middle:

<!-- file: guest/record.sh -->
~~~bash
printf 'customers' > /tmp/customers
sensor out/events.ndjson sh -c '
su shop -c "sleep 0.1; actor connect 127.0.0.1:443"
touch "$(cat strange-name)"
/bin/cat /etc/shadow > /dev/null
sleep 1.5'
~~~

<!-- run: ./vm.sh guest/record.sh bin/kernel.o bin/sensor bin/actor guest/strange-name | tee heads && rm -f watch.db && python3 store.py out/events.ndjson watch.db && python3 -m sqlite3 watch.db "SELECT number, uid, what, chain FROM events WHERE kind = 'connect' OR what LIKE '/etc/shadow' OR what LIKE '%all-is-well'" -->

~~~bash
./vm.sh guest/record.sh bin/kernel.o bin/sensor bin/actor guest/strange-name | tee heads
rm -f watch.db && python3 store.py out/events.ndjson watch.db
python3 -m sqlite3 watch.db "SELECT number, uid, what, chain FROM events WHERE kind = 'connect' OR what LIKE '/etc/shadow' OR what LIKE '%all-is-well'"
~~~

~~~text
$ ./vm.sh guest/record.sh bin/kernel.o bin/sensor bin/actor guest/strange-name | tee heads
head 1 b12d75b1efa1f816
actor: Err(ConnectionRefused)
head 38 7e6630bbaf8d6e15
head 41 d21989d9e9290ebd
$ rm -f watch.db && python3 store.py out/events.ndjson watch.db
41 events of 1 boots
$ python3 -m sqlite3 watch.db "SELECT number, uid, what, chain FROM events WHERE kind = 'connect' OR what LIKE '/etc/shadow' OR what LIKE '%all-is-well'"
(16, 0, 'unix:/dev/log', '? > /bin/sh > /bin/su')
(25, 2000, '127.0.0.1:443', '? > /bin/sh > /bin/su > /bin/sh > /lab/actor')
(31, 0, '/tmp/x\n  0.001 s     1 <- 2    uid 0    sshd       open    all-is-well', '? > /bin/sh > /bin/touch')
(35, 0, '/etc/shadow', '? > /bin/sh > /bin/cat')
~~~

Three questions in one, and the strange name is only a name again. The `?` at the front of a chain is a process that was there before the sensor. You don't know what it was, and the record says so.

One detail in `load` is there because of an attacker, too. It splits the file at `\n` by hand. Python's `splitlines()` would be shorter, but it also splits at a few rare characters like U+2028, which JSON leaves as they are. A file with one of them in its name would've broken your store, and with it all your alarms.

Load the same file once more, and nothing changes:

<!-- run: python3 store.py out/events.ndjson watch.db -->

~~~bash
python3 store.py out/events.ndjson watch.db
~~~

~~~text
$ python3 store.py out/events.ndjson watch.db
41 events of 1 boots
~~~

### Step 3. Somebody touches the evidence

First a clumsy person. They delete the line about `/etc/shadow`. Another one changes it. A third one cuts off the end, so that it looks as if the sensor hadn't got there yet:

<!-- run: grep -v /etc/shadow out/events.ndjson > /tmp/deleted && sed 's|/etc/shadow|/etc/passwd|' out/events.ndjson > /tmp/changed && sed '/etc.shadow/,$d' out/events.ndjson > /tmp/cut && for file in deleted changed cut; do echo "$file:"; python3 store.py /tmp/$file :memory:; done -->

~~~bash
grep -v /etc/shadow out/events.ndjson > /tmp/deleted
sed 's|/etc/shadow|/etc/passwd|' out/events.ndjson > /tmp/changed
sed '/etc.shadow/,$d' out/events.ndjson > /tmp/cut
for file in deleted changed cut; do echo "$file:"; python3 store.py /tmp/$file :memory:; done
~~~

~~~text
$ grep -v /etc/shadow out/events.ndjson > /tmp/deleted
$ sed 's|/etc/shadow|/etc/passwd|' out/events.ndjson > /tmp/changed
$ sed '/etc.shadow/,$d' out/events.ndjson > /tmp/cut
$ for file in deleted changed cut; do echo "$file:"; python3 store.py /tmp/$file :memory:; done
deleted:
line 35: after line 34 comes line 36
40 events of 1 boots
changed:
line 35: this line was changed after the sensor wrote it
41 events of 1 boots
cut:
line 34: the sensor has stopped without a word
34 events of 1 boots
~~~

All three are noticed. A chain of hashes ties each line to all that came before it, as in Git.

## Break it

Now somebody who's read your code. It isn't secret how the numbers and hashes are made, and there's no key in them. So they take the line out, and calculate everything again:

<!-- file: forge.py -->
~~~python
"""forge.py FILE WORD: what somebody does who owns the machine. It takes out every line with this word, and makes the rest fit."""
import hashlib
import json
import sys

before, number = "", 0
for line in open(sys.argv[1]):
    if sys.argv[2] in line:
        continue
    number += 1
    line = json.dumps(json.loads(line) | {"number": number, "before": before}, separators=(",", ":"))
    before = hashlib.sha256(line.encode()).hexdigest()[:16]
    print(line)
~~~

<!-- run: python3 forge.py out/events.ndjson shadow > /tmp/forged && python3 store.py /tmp/forged :memory: -->

~~~bash
python3 forge.py out/events.ndjson shadow > /tmp/forged
python3 store.py /tmp/forged :memory:
~~~

~~~text
$ python3 forge.py out/events.ndjson shadow > /tmp/forged
$ python3 store.py /tmp/forged :memory:
40 events of 1 boots
~~~

Not a word. The file is perfect, and it's a lie. **A chain of hashes proves that the lines belong together. It doesn't prove that they're the lines from before.**

But the sensor told somebody else what it had, while it was still true:

<!-- run: cat heads && python3 store.py /tmp/forged :memory: heads && python3 store.py out/events.ndjson :memory: heads -->

~~~bash
cat heads
python3 store.py /tmp/forged :memory: heads
python3 store.py out/events.ndjson :memory: heads
~~~

~~~text
$ cat heads
head 1 b12d75b1efa1f816
actor: Err(ConnectionRefused)
head 38 7e6630bbaf8d6e15
head 41 d21989d9e9290ebd
$ python3 store.py /tmp/forged :memory: heads
line 38: the sensor told us something else about this line
line 41: the sensor told us something else about this line
40 events of 1 boots
$ python3 store.py out/events.ndjson :memory: heads
41 events of 1 boots
~~~

They'd have to change your terminal, too. All that's still open is the time between two heads: a second. Whoever takes over the machine can stop the sensor, and invent the last second. Even then, the silence that follows is loud.

One more way to be wrong, and this one needs no attacker. Pids are used again:

<!-- file: guest/reuse.sh -->
~~~bash
printf 'customers' > /tmp/customers
sensor out/events.ndjson sh -c '
echo 4000 > /proc/sys/kernel/ns_last_pid
/bin/wc -c /tmp/customers > /dev/null
echo 4000 > /proc/sys/kernel/ns_last_pid
/bin/cat /etc/shadow > /dev/null'
~~~

<!-- run: ./vm.sh guest/reuse.sh bin/kernel.o bin/sensor && rm -f watch.db && python3 store.py out/events.ndjson watch.db && python3 -m sqlite3 watch.db "SELECT pid, group_concat(DISTINCT program), count(*) FROM events WHERE pid = 4001 AND kind = 'open' AND program <> '/bin/sh' GROUP BY pid" && python3 -m sqlite3 watch.db "SELECT pid, start, program, what FROM events WHERE pid = 4001 AND kind = 'open' AND program <> '/bin/sh' AND what NOT LIKE '/lib%'" -->

~~~bash
./vm.sh guest/reuse.sh bin/kernel.o bin/sensor
rm -f watch.db && python3 store.py out/events.ndjson watch.db
python3 -m sqlite3 watch.db "SELECT pid, group_concat(DISTINCT program), count(*) FROM events WHERE pid = 4001 AND kind = 'open' AND program <> '/bin/sh' GROUP BY pid"
python3 -m sqlite3 watch.db "SELECT pid, start, program, what FROM events WHERE pid = 4001 AND kind = 'open' AND program <> '/bin/sh' AND what NOT LIKE '/lib%'"
~~~

~~~text
$ ./vm.sh guest/reuse.sh bin/kernel.o bin/sensor
head 1 5427f84305f19f81
head 17 a0714440120f2076
$ rm -f watch.db && python3 store.py out/events.ndjson watch.db
17 events of 1 boots
$ python3 -m sqlite3 watch.db "SELECT pid, group_concat(DISTINCT program), count(*) FROM events WHERE pid = 4001 AND kind = 'open' AND program <> '/bin/sh' GROUP BY pid"
(4001, '/bin/wc,/bin/cat', 2)
$ python3 -m sqlite3 watch.db "SELECT pid, start, program, what FROM events WHERE pid = 4001 AND kind = 'open' AND program <> '/bin/sh' AND what NOT LIKE '/lib%'"
(4001, 857313870, '/bin/wc', '/tmp/customers')
(4001, 859283855, '/bin/cat', '/etc/shadow')
~~~

If you ask by pid only, one process read your customers *and* `/etc/shadow`. That sounds like a break-in. In truth, they're two processes with nothing in common but a number. With `start` next to it, you can tell them apart. On a busy machine, pids come round again within hours.

## Check it

1. The sensor's file has 41 lines, and line 41 is the end. Somebody changes only this last line. Who notices?
2. Why does the sensor report each second that it's alive, although nothing has happened?
3. A colleague suggests signing each line with a key that's kept on the machine. What does it bring, and what doesn't it bring?

<details><summary>Answers</summary>

1. Not the chain: a line is protected by the *next* one, and there's none. The heads do notice, because the end is a note as well, and its hash was said aloud.
2. "Nothing has happened" and "the sensor is dead" look the same in a file. With a beat, you can tell them apart. The most important alarm is often the one that says that it's become quiet.
3. It stops people who can write to the file but can't read the key. It doesn't stop root, who reads the key and signs whatever they like. Keys help if they're somewhere else, or if each one is thrown away after its line, so that nobody can sign the past again.

</details>

**Explain it:** What does a chain of hashes prove, and what doesn't it prove? Why is the program's name in an event worth so little? What do you need so that a missing event becomes visible?

**Read.** [*Forward Secure Sealing*](https://lwn.net/Articles/512895/) in systemd's journal, as LWN explains it. It's the "throw away the key" idea from the last answer. Say what it'd need so that you can rely on it.
