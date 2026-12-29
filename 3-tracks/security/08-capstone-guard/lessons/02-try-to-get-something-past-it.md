# 02 Try to get something past it

## The problem

Your tests know the tricks that you know. And you've written both, the reader and the tests, with the same head. If you've misunderstood something, you've misunderstood it twice.

There's a second question, and it's worse. Say the reader is perfect. Everything that leaves is a proper reading. Can somebody *still* get the recipe out?

## The mental model

- **A judge that shares nothing with the guard.** It's written in another language, with a big JSON library, and it answers the same question. If the two disagree, one of them is wrong.
- **Two kinds of attempts.** The fuzzer finds strange bytes that nobody would think of. A program that makes up nearly good messages finds wrong meanings. Neither finds what the other does.
- **A good message can carry a bad secret.** If a machine may say "104 bar", it may say "104, 105". In ASCII, that's "hi". You can't refuse that. You can only make it slow. Security people call it a **covert channel**.
- **You can calculate the worst case.** How many different frames can leave? The logarithm of that is the number of bits, whatever trick somebody uses.

## The pattern

Two judges, two kinds of attempts. Then count what's left, and make it small.

## Build it

### Step 1. Your fuzzer, with another job

In Finding bugs, you wrote a fuzzer that looks for a panic. Here, a panic isn't the interesting thing. We're looking for a **yes** that should have been a no. So this one writes down every message with a yes, and somebody else looks at them.

<!-- edit: Cargo.toml -->
~~~toml
overflow-checks = true
~~~
~~~toml
overflow-checks = true

[workspace]
members = ["fuzzer"]
~~~

<!-- file: fuzzer/Cargo.toml -->
~~~toml
[package]
name = "fuzzer"
version = "0.1.0"
edition = "2024"

[dependencies]
guard = { path = ".." }
~~~

These two you know. In `mutate.rs`, a message can now be longer, and one function that we don't need is gone:

<!-- file: fuzzer/src/coverage.rs -->
~~~rust
//! Which code did the last run reach? The compiler keeps one counter per edge, and tells us at the start where they are.
use std::slice;
use std::sync::atomic::{AtomicPtr, AtomicUsize, Ordering::Relaxed};

static FIRST: AtomicPtr<u8> = AtomicPtr::new(std::ptr::null_mut());
static COUNT: AtomicUsize = AtomicUsize::new(0);

/// Called before main, once for each compiled piece, and always with the same range: the linker has put all counters together.
#[unsafe(no_mangle)]
extern "C" fn __sanitizer_cov_8bit_counters_init(first: *mut u8, end: *mut u8) {
    FIRST.store(first, Relaxed);
    COUNT.store(end.addr() - first.addr(), Relaxed);
}

/// Set all counters to zero, run the target, and give back what it has counted.
pub fn of(target: impl FnOnce()) -> &'static [u8] {
    let (first, count) = (FIRST.load(Relaxed), COUNT.load(Relaxed));
    assert!(count > 0, "no counters: build with ./fuzz.sh");
    // SAFETY: the range comes from the linker and lives as long as the program. There's one thread, and nobody keeps the last slice while this one is written.
    unsafe { first.write_bytes(0, count) };
    target();
    unsafe { slice::from_raw_parts(first, count) }
}
~~~

<!-- file: fuzzer/src/mutate.rs -->
~~~rust
//! Small random changes to an input.

/// Xorshift: three shifts per number. Good enough here, and the same seed always gives the same run. Never use it for secrets.
pub struct Random(u64);

impl Random {
    pub fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1)
    }

    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    pub fn below(&mut self, end: usize) -> usize {
        ((self.next() >> 32) % end as u64) as usize
    }
}

pub fn change(input: &mut Vec<u8>, random: &mut Random) {
    for _ in 0..=random.below(3) {
        let at = random.below(input.len() + 1);
        let byte = random.below(256) as u8;
        match random.below(4) {
            0 if input.len() < 220 => input.insert(at, byte),
            1 if at < input.len() => drop(input.remove(at)),
            2 if at < input.len() => input[at] ^= 1 << random.below(8),
            _ if at < input.len() => input[at] = byte,
            _ => {}
        }
    }
}
~~~

<!-- file: fuzzer/src/main.rs -->
~~~rust
//! fuzzer LIST OUT [SEED] [RUNS]: look for messages that reach new code, and write down every message that the guard says yes to.
mod coverage;
mod mutate;

use guard::{Machines, Reading, read};
use mutate::Random;
use std::fs::{File, read_to_string};
use std::io::{BufWriter, Write};

const NOW: i64 = 1_767_000_000;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let number = |place: usize, otherwise: u64| args.get(place).and_then(|a| a.parse().ok()).unwrap_or(otherwise);
    let (seed, runs) = (number(3, 1), number(4, 5_000_000));
    let machines = Machines::new(&read_to_string(&args[1]).expect("a list of machines")).expect("a good list");
    let mut out = BufWriter::new(File::create(&args[2]).expect("a file for the yeses"));

    let mut random = Random::new(seed);
    let mut corpus: Vec<Vec<u8>> = [
        r#"{"machine":"press-01","kind":"pressure","value":71.3,"at":1767000000}"#,
        r#"{ "at": 1766999990, "value": -12.25, "kind": "temperature", "machine": "oven-02" }"#,
    ]
    .map(|line| line.as_bytes().to_vec())
    .to_vec();
    let mut reached: Vec<bool> = Vec::new();
    let mut yeses = 0;
    for _ in 0..runs {
        let mut input = corpus[random.below(corpus.len())].clone();
        if random.below(4) == 0 {
            splice(&mut input, &corpus[random.below(corpus.len())], &mut random);
        }
        mutate::change(&mut input, &mut random);
        input.retain(|&b| b != b'\n'); // a line has none

        let mut answer = None;
        let counters = coverage::of(|| answer = read(&input, &machines, NOW).ok());
        if let Some(reading) = answer {
            yeses += 1;
            write_down(&mut out, &input, &reading, &machines);
        }
        reached.resize(counters.len(), false);
        let mut new = false;
        for (seen, &count) in reached.iter_mut().zip(counters) {
            new |= count > 0 && !*seen;
            *seen |= count > 0;
        }
        if new {
            corpus.push(input);
        }
    }
    println!("{runs} messages, {} in the corpus, {} edges, {yeses} times yes", corpus.len(), reached.iter().filter(|r| **r).count());
}

/// The beginning of one message and the end of another.
fn splice(input: &mut Vec<u8>, other: &[u8], random: &mut Random) {
    input.truncate(random.below(input.len() + 1));
    input.extend_from_slice(&other[random.below(other.len() + 1)..]);
}

fn write_down(out: &mut impl Write, input: &[u8], reading: &Reading, machines: &Machines) {
    out.write_all(input).and_then(|()| write!(out, "\n{}", reading.write(NOW, machines))).expect("can't write");
}
~~~

New is `splice`: the beginning of one message and the end of another. That's how doubled fields come about.

<!-- file: fuzz.sh -->
~~~bash
#!/usr/bin/env bash
# fuzz.sh ARGUMENTS: build the fuzzer with a counter on every edge, and run it.
set -euo pipefail
cd "$(dirname "$0")"
target=$(rustc -vV | sed -n 's/^host: //p')
RUSTFLAGS="-Cpasses=sancov-module -Cllvm-args=-sanitizer-coverage-level=3 -Cllvm-args=-sanitizer-coverage-inline-8bit-counters" \
    cargo build -q --release -p fuzzer --target "$target" --target-dir target/fuzz
exec "target/fuzz/$target/release/fuzzer" "$@"
~~~

### Step 2. The judge

<!-- file: judge.py -->
~~~python
"""judge.py yeses FILE...: was each yes of the guard right? This program shares no line with the guard.
judge.py ask [N]: makes up N messages, good ones and nearly good ones, and compares the guard's answers with its own."""
import json
import random
import re
import subprocess
import sys
from decimal import Decimal
from math import floor

NOW = 1_767_000_000
MACHINES = open("machines.txt").read().split()
TENTH = Decimal("0.1")
RANGE = {"pressure": (0, 400, TENTH), "speed": (0, 6000, TENTH), "temperature": (-40, 900, TENTH)}
OURS = re.compile(r'\{"at":(\d{10}),"machine":"([a-z0-9-]+)","kind":"([a-z]+)","value":(-?(?:0|[1-9]\d*)\.\d)\}')


def pairs(found):
    assert len(found) == len(dict(found)), "a field is there twice"
    return dict(found)


def what_it_says(line):
    """What a message says, or an error if it's not one of ours."""
    m = json.loads(line, object_pairs_hook=pairs, parse_float=Decimal, parse_int=Decimal)
    assert sorted(m) == ["at", "kind", "machine", "value"], "other fields"
    assert m["machine"] in MACHINES and m["kind"] in RANGE, "a stranger"
    assert isinstance(m["value"], Decimal) and isinstance(m["at"], Decimal), "not a number"
    assert NOW - 60 <= m["at"] <= NOW + 5 and m["at"] == int(m["at"]), "another time"
    low, high, step = RANGE[m["kind"]]
    assert low <= m["value"] <= high, "out of range"
    return m["machine"], m["kind"], low + step * floor((m["value"] - low) / step + Decimal("0.5"))


def compare(line, answer):
    """Nothing if the yes is right, or what's wrong with it."""
    try:
        want = what_it_says(line)
    except (AssertionError, ValueError, TypeError) as error:
        return f"{line!r} should have stayed here: {error or type(error).__name__}"
    got = OURS.fullmatch(answer)
    if not got or got[1] != str(NOW) or (got[2], got[3], Decimal(got[4])) != want:
        return f"{line!r} became {answer!r}"


def yeses(files):
    wrong, count = [], 0
    for name in files:
        lines = open(name, encoding="latin-1", newline="\n").read().split("\n")[:-1]
        for line, answer in zip(lines[::2], lines[1::2], strict=True):
            count += 1
            wrong += filter(None, [compare(line, answer)])
    print(f"{count} times yes, {len(wrong)} of them wrong")
    return wrong


def make_up(r):
    kind = r.choice(list(RANGE))
    value = str(round(r.uniform(RANGE[kind][0] - 1, RANGE[kind][1] + 1), r.randrange(4)))
    fields = [("machine", json.dumps(r.choice(MACHINES))), ("kind", json.dumps(kind)), ("value", value), ("at", str(NOW + r.randint(-62, 7)))]
    r.shuffle(fields)
    if r.random() < 0.5:  # one thing is strange
        i = r.randrange(4)
        name, text = fields[i]
        strange = [("note", '"hi"'), (name, text.upper()), (name, text + "0"), (name, f"[{text}]"), (name, "null"), (name, "1e2"), (name, text + " "), (name.upper(), text)]
        r.choice([lambda: fields.insert(i, r.choice(strange)), lambda: fields.__setitem__(i, r.choice(strange)), lambda: fields.pop(i), lambda: fields.append(fields[i])])()
    gap = r.choice(["", " ", "  "])
    return "{" + f"{gap},{gap}".join(f'"{name}"{gap}:{gap}{text}' for name, text in fields) + "}" + r.choice(["", "", "", "", " ", "}", ",", "\t"])


def ask(count):
    r = random.Random(7)
    lines = [make_up(r) for _ in range(count)]
    out = subprocess.run(["cargo", "run", "-q", "--release", "--bin", "try", "--", "machines.txt", str(NOW)], input="\n".join(lines) + "\n", text=True, stdout=subprocess.PIPE, check=True)
    answers = out.stdout.splitlines()
    wrong, yes, strict = [], 0, {}
    for line, answer in zip(lines, answers, strict=True):
        if answer.startswith("yes "):
            yes += 1
            wrong += filter(None, [compare(line, answer[4:])])
            continue
        try:
            what_it_says(line)
        except (AssertionError, ValueError, TypeError):
            continue
        strict.setdefault(answer[4:], []).append(line)
    print(f"{count} messages, {yes} times yes, {len(wrong)} of them wrong")
    for why, those in sorted(strict.items()):
        print(f"stricter than it has to be, {len(those)} times: {why}\n  {those[0]!r}")
    return wrong


if __name__ == "__main__":
    wrong = yeses(sys.argv[2:]) if sys.argv[1] == "yeses" else ask(int(sys.argv[2]) if len(sys.argv) > 2 else 200_000)
    print(*wrong[:5], sep="\n", end="\n" if wrong else "")
    sys.exit(bool(wrong))
~~~

`what_it_says` is what the lesson before says in words, once more and in another way. It uses Python's JSON library, which accepts much more than we do. That's right for a judge: *whatever* this library can read out of a message has to be what the guard has read, too.

<!-- run: chmod +x fuzz.sh && ./fuzz.sh machines.txt target/yeses 1 && python3 judge.py yeses target/yeses && python3 judge.py ask -->

~~~bash
chmod +x fuzz.sh
./fuzz.sh machines.txt target/yeses 1
python3 judge.py yeses target/yeses
python3 judge.py ask
~~~

~~~text
$ chmod +x fuzz.sh
$ ./fuzz.sh machines.txt target/yeses 1
5000000 messages, 82 in the corpus, 148 edges, 5582 times yes
$ python3 judge.py yeses target/yeses
5582 times yes, 0 of them wrong
$ python3 judge.py ask
200000 messages, 49345 times yes, 0 of them wrong
stricter than it has to be, 130 times: a number that we don't take
  '{"value" : 374.2650 , "kind" : "pressure" , "machine" : "pump-03" , "at" : 1766999975}'
stricter than it has to be, 25527 times: something after the end
  '{"kind" : "speed" , "value" : 1276.1 , "machine" : "pump-02" , "at" : 1766999971}\t'
~~~


Is it any good, though? A judge that always says "fine" would print the same. So make a mistake. This one looks harmless: we round to tenths *before* we look whether the value is in range.

<!-- run: cp src/lib.rs target/lib.rs && sed -i 's/if !(i64::from(least) \* 100..=i64::from(most) \* 100).contains(&value)/if !(least..=most).contains(\&((value + 50).div_euclid(100) as i32))/' src/lib.rs && python3 judge.py ask | cut -c1-150 -->

~~~bash
cp src/lib.rs target/lib.rs
sed -i 's/if !(i64::from(least) \* 100..=i64::from(most) \* 100).contains(&value)/if !(least..=most).contains(\&((value + 50).div_euclid(100) as i32))/' src/lib.rs
python3 judge.py ask | cut -c1-150
~~~

~~~text
$ cp src/lib.rs target/lib.rs
$ sed -i 's/if !(i64::from(least) \* 100..=i64::from(most) \* 100).contains(&value)/if !(least..=most).contains(\&((value + 50).div_euclid(100) as i32))/' src/lib.rs
$ python3 judge.py ask | cut -c1-150
200000 messages, 49345 times yes, 0 of them wrong
stricter than it has to be, 130 times: a number that we don't take
  '{"value" : 374.2650 , "kind" : "pressure" , "machine" : "pump-03" , "at" : 1766999975}'
stricter than it has to be, 25527 times: something after the end
  '{"kind" : "speed" , "value" : 1276.1 , "machine" : "pump-02" , "at" : 1766999971}\t'
~~~

**None of them wrong?** But they are. Try it by hand:

<!-- run: echo '{"machine":"press-01","kind":"pressure","value":400.04,"at":1767000000}' | cargo run -q --release --bin try -- machines.txt 1767000000 -->

~~~bash
echo '{"machine":"press-01","kind":"pressure","value":400.04,"at":1767000000}' | cargo run -q --release --bin try -- machines.txt 1767000000
~~~

~~~text
$ echo '{"machine":"press-01","kind":"pressure","value":400.04,"at":1767000000}' | cargo run -q --release --bin try -- machines.txt 1767000000
yes {"at":1767000000,"machine":"press-01","kind":"pressure","value":400.0}
~~~

400.04 bar isn't allowed, and it has left as 400.0. The judge knows better, but nobody has asked it: in 200,000 messages, there wasn't a single one that was good in everything else and had a value so close to the edge. (We were surprised, too. We had written the sentence "and the judge finds it" before we ran it.) A judge is only as good as the questions. So ask more often where mistakes live:

<!-- edit: judge.py -->
~~~python
    value = str(round(r.uniform(RANGE[kind][0] - 1, RANGE[kind][1] + 1), r.randrange(4)))
~~~
~~~python
    low, high, _ = RANGE[kind]
    anywhere, edge = r.uniform(low - 1, high + 1), r.choice([low, high]) + r.uniform(-0.1, 0.1)
    value = str(round(r.choice([anywhere, edge]), r.randrange(4)))  # that's where mistakes live: right at the edge
~~~

<!-- run: python3 judge.py ask | grep -E 'messages|became' | cut -c1-150 && cp target/lib.rs src/lib.rs && touch src/lib.rs && python3 judge.py ask | grep messages -->

~~~bash
python3 judge.py ask | grep -E 'messages|became' | cut -c1-150
cp target/lib.rs src/lib.rs && touch src/lib.rs
python3 judge.py ask | grep messages
~~~

~~~text
$ python3 judge.py ask | grep -E 'messages|became' | cut -c1-150
200000 messages, 44870 times yes, 2859 of them wrong
$ cp target/lib.rs src/lib.rs && touch src/lib.rs
$ python3 judge.py ask | grep messages
200000 messages, 42011 times yes, 0 of them wrong
~~~

Now it sees it. You've just tested a test, and it had failed. That happens more often than you'd think, and it's the reason why the gate at the end makes mistakes on purpose.

### Step 3. A secret in good messages

<!-- run: python3 -c 'for c in "recipe": print("{\"machine\":\"press-01\",\"kind\":\"pressure\",\"value\":%d,\"at\":1767000000}" % ord(c))' > messages.txt && cargo run -q --release --bin try -- machines.txt 1767000000 < messages.txt | tee target/out.txt && python3 -c 'import json; print("".join(chr(int(json.loads(line[4:])["value"])) for line in open("target/out.txt")))' -->

~~~bash
python3 -c 'for c in "recipe": print("{\"machine\":\"press-01\",\"kind\":\"pressure\",\"value\":%d,\"at\":1767000000}" % ord(c))' > messages.txt
cargo run -q --release --bin try -- machines.txt 1767000000 < messages.txt | tee target/out.txt
python3 -c 'import json; print("".join(chr(int(json.loads(line[4:])["value"])) for line in open("target/out.txt")))'
~~~

~~~text
$ python3 -c 'for c in "recipe": print("{\"machine\":\"press-01\",\"kind\":\"pressure\",\"value\":%d,\"at\":1767000000}" % ord(c))' > messages.txt
$ cargo run -q --release --bin try -- machines.txt 1767000000 < messages.txt | tee target/out.txt
yes {"at":1767000000,"machine":"press-01","kind":"pressure","value":114.0}
yes {"at":1767000000,"machine":"press-01","kind":"pressure","value":101.0}
yes {"at":1767000000,"machine":"press-01","kind":"pressure","value":99.0}
yes {"at":1767000000,"machine":"press-01","kind":"pressure","value":105.0}
yes {"at":1767000000,"machine":"press-01","kind":"pressure","value":112.0}
yes {"at":1767000000,"machine":"press-01","kind":"pressure","value":101.0}
$ python3 -c 'import json; print("".join(chr(int(json.loads(line[4:])["value"])) for line in open("target/out.txt")))'
recipe
~~~

Six perfectly good readings, and your guard has let a word out. There's no check that finds this. A machine that has been taken over can always do it, and it doesn't have to be so clumsy.

But you can calculate how much gets out at most. For that, ask the office what they need. Do they need to know whether the oven has 180.1 or 180.2 degrees? No. Then don't tell them.

<!-- edit: src/lib.rs -->
~~~rust
    /// The smallest and the largest value that makes sense, in tenths.
    pub fn range(self) -> (i32, i32) {
        match self {
            Kind::Pressure => (0, 4_000),
            Kind::Speed => (0, 60_000),
            Kind::Temperature => (-400, 9_000),
        }
~~~
~~~rust
    /// The smallest value that makes sense, the largest, and the steps between them, in tenths. The office gets no finer steps than these.
    pub fn range(self) -> (i32, i32, i32) {
        match self {
            Kind::Pressure => (0, 4_000, 10),
            Kind::Speed => (0, 60_000, 500),
            Kind::Temperature => (-400, 9_000, 10),
        }
    }
    /// All values that can leave.
    pub fn values(self) -> i32 {
        let (least, most, step) = self.range();
        (most - least) / step + 1
~~~

<!-- edit: src/lib.rs -->
~~~rust
    let (least, most) = kind.range();
    if !(i64::from(least) * 100..=i64::from(most) * 100).contains(&value) {
        return Err(No("a value that can't be"));
    }
    let tenths = (value + 50).div_euclid(100) as i32;
~~~
~~~rust
    let (least, most, step) = kind.range();
    let above = value - i64::from(least) * 100;
    if !(0..=i64::from(most - least) * 100).contains(&above) {
        return Err(No("a value that can't be"));
    }
    let steps = (above + i64::from(step) * 50) / (i64::from(step) * 100);
    let tenths = least + steps as i32 * step;
~~~

<!-- file: src/bin/leak.rs -->
~~~rust
//! leak LIST: how much could somebody hide in the readings, at most, whatever they try?
use guard::{Kind, Machines};
use std::error::Error;

fn main() -> Result<(), Box<dyn Error>> {
    let list = std::env::args().nth(1).ok_or("leak LIST")?;
    let machines = Machines::new(&std::fs::read_to_string(list)?).map_err(|no| no.0)?;
    let mut bits = 0.0;
    for kind in Kind::ALL {
        let each = f64::from(kind.values() + 1).log2(); // one more, because a reading can be missing
        println!("{kind:?}: {} values, {each:.1} bits", kind.values());
        bits += each * machines.len() as f64;
    }
    println!("{} machines: {bits:.0} bits each time", machines.len());
    for every in [1, 10, 60, 3600] {
        println!("a frame every {every} s: {:.0} minutes for a page of 3,000 letters", 3000.0 * 8.0 / bits * f64::from(every) / 60.0);
    }
    Ok(())
}
~~~

The test and the judge have to know the steps, too:

<!-- edit: tests/reader.rs -->
~~~rust
    let ours = "{\"at\":1767000000,\"machine\":\"press-01\",\"kind\":\"pressure\",\"value\":71.3}\n";
~~~
~~~rust
    let ours = "{\"at\":1767000000,\"machine\":\"press-01\",\"kind\":\"pressure\",\"value\":71.0}\n";
~~~

<!-- edit: tests/reader.rs -->
~~~rust
        [("0", "0.0"), ("-0", "0.0"), ("-0.04", "0.0"), ("-39.96", "-40.0"), ("899.949", "899.9"), ("7.05", "7.1"), ("-7.05", "-7.0")]
~~~
~~~rust
        [("0", "0.0"), ("-0", "0.0"), ("-0.499", "0.0"), ("-39.6", "-40.0"), ("71.46", "71.0"), ("71.5", "72.0"), ("900", "900.0")]
~~~

<!-- edit: judge.py -->
~~~python
TENTH = Decimal("0.1")
RANGE = {"pressure": (0, 400, TENTH), "speed": (0, 6000, TENTH), "temperature": (-40, 900, TENTH)}
~~~
~~~python
RANGE = {"pressure": (0, 400, 1), "speed": (0, 6000, 50), "temperature": (-40, 900, 1)}
~~~

<!-- run: set -o pipefail && cargo test -q --test reader 2>&1 | tail -3 && python3 judge.py ask | grep messages && cargo run -q --release --bin leak machines.txt -->

~~~bash
cargo test -q --test reader 2>&1 | tail -3
python3 judge.py ask | grep messages
cargo run -q --release --bin leak machines.txt
~~~

~~~text
$ cargo test -q --test reader 2>&1 | tail -3
....
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

$ python3 judge.py ask | grep messages
200000 messages, 42011 times yes, 0 of them wrong
$ cargo run -q --release --bin leak machines.txt
Pressure: 401 values, 8.7 bits
Speed: 121 values, 6.9 bits
Temperature: 941 values, 9.9 bits
8 machines: 204 bits each time
a frame every 1 s: 2 minutes for a page of 3,000 letters
a frame every 10 s: 20 minutes for a page of 3,000 letters
a frame every 60 s: 118 minutes for a page of 3,000 letters
a frame every 3600 s: 7070 minutes for a page of 3,000 letters
~~~

With tenths everywhere, it was 328 bits each time, so the steps have saved more than a third. But look at the last four lines: **time is the stronger lever.** From once a second to once a minute, that's sixty times less, and nobody in the office needs a new temperature every second to plan next week's repairs.

Whatever you choose, it isn't zero. Write the number into your `DESIGN.md`, and let somebody sign it who's allowed to. "At most one page in two hours, if a machine is taken over" is a sentence with which one can work. "Nothing can leave" would be wrong.

## Break it

We round once, from the exact value to the step. Somebody finds it more natural to round to tenths first, like before, and then to the step:

<!-- run: cp src/lib.rs target/lib.rs && sed -i 's/    let above = value - i64::from(least) \* 100;/    let above = (value + 50).div_euclid(100) * 100 - i64::from(least) * 100;/' src/lib.rs && python3 judge.py ask 20000 | cut -c1-170 | tail -5 && cp target/lib.rs src/lib.rs && touch src/lib.rs -->

~~~bash
cp src/lib.rs target/lib.rs
sed -i 's/    let above = value - i64::from(least) \* 100;/    let above = (value + 50).div_euclid(100) * 100 - i64::from(least) * 100;/' src/lib.rs
python3 judge.py ask 20000 | cut -c1-170 | tail -5
cp target/lib.rs src/lib.rs && touch src/lib.rs
~~~

~~~text
$ cp src/lib.rs target/lib.rs
$ sed -i 's/    let above = value - i64::from(least) \* 100;/    let above = (value + 50).div_euclid(100) * 100 - i64::from(least) * 100;/' src/lib.rs
$ python3 judge.py ask 20000 | cut -c1-170 | tail -5
'{"value" : -40.024 , "kind" : "temperature" , "machine" : "press-02" , "at" : 1766999944}' should have stayed here: out of range
'{"at":1767000002,"machine":"oven-02","value":-0.03,"kind":"speed"}' should have stayed here: out of range
'{"kind" : "pressure" , "value" : 400.019 , "at" : 1766999959 , "machine" : "oven-02"}' should have stayed here: out of range
'{"machine" : "press-01" , "value" : 775.48 , "kind" : "temperature" , "at" : 1766999947}' became '{"at":1767000000,"machine":"press-01","kind":"temperature","value":776.
'{"kind":"temperature","machine":"pump-02","value":-40.04,"at":1766999989}' should have stayed here: out of range
$ cp target/lib.rs src/lib.rs && touch src/lib.rs
~~~

Rounding twice isn't rounding. It's the kind of mistake that no review finds, because each of the two lines is right.

## Check it

1. The judge says that the guard is "stricter than it has to be" in many cases. Is that a bug?
2. The fuzzer has found no wrong yes in five million messages. What does that prove?
3. `leak` counts one value more for each kind than there are. Why?
4. You could add a little random noise to each value, so that the letters can't be read any more. Would that help?

<details><summary>Answers</summary>

1. No. A yes that should have been a no is a hole. A no that could have been a yes is a question for the people who build the machines, and there, "send it in the agreed form" is a fair answer. But look at the list from time to time: if a real machine is on it, you'll get a call at night.
2. That it hasn't found one. The number of edges tells you that it has been nearly everywhere in the code. It doesn't tell you that it has tried everything there. That's why the second kind of attempts exists.
3. Because a reading can be missing, and that's a message, too: "sent" or "not sent".
4. A bit. The sender can repeat each letter until the noise averages out. Noise makes the channel slower, like a coarser step does, but the step is easier to calculate and doesn't tell the office wrong values.

</details>

**Explain it:** To a security officer who asks: "So is it tight, or not?" You have two sentences.

Commit your work.

**Read.** [A note on the confinement problem](https://doi.org/10.1145/362375.362389), by Butler Lampson, 1973. Four pages. That's where covert channels got their name.
