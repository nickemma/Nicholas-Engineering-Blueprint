# 01 A fuzzer of your own

## The problem

A colleague has written a decoder for a new, compact job format. Customers will send it over the internet, so anybody can send it anything. It's 70 lines of safe Rust. It has tests, they pass, and two people have reviewed it.

Would you put it on the internet? You could read it a third time. Or you could let a machine try everything that nobody has thought of.

## The mental model

- **A fuzzer is a loop.** Make an input, run the code, see if it breaks. Again, a million times.
- **Blind guessing doesn't get far.** Our format begins with `S`, `Y` and `1`. Only one random input in 16.7 million has the right first three bytes. All others are refused at the door, and never see the code behind it.
- **Coverage is the trick.** The compiler can put a counter on every *edge*, that is, on every way from one piece of code to the next. After each run, the fuzzer looks at the counters. If an input went somewhere new, it's kept, and later inputs are made from it.
- **So one big wall becomes many small steps.** `S` alone opens an edge. From there, `Y` is one byte away. It's no longer 16.7 million to one, but three times about a thousand to one.
- **A corpus** is the collection of inputs that were kept. It's what the fuzzer has learned about your code.

## The pattern

Change an input a little. Run it. If it reached something new, keep it. If it broke something, save it.

## Build it

### Step 1. The code that everybody likes

<!-- file: Cargo.toml -->
~~~toml
[workspace]
members = ["intake", "fuzzer"]
resolver = "3"

[profile.release]
overflow-checks = true  # a sum that doesn't fit is a bug, so stop there
~~~

<!-- file: rustfmt.toml -->
~~~toml
max_width = 140
use_small_heuristics = "Max"
~~~

<!-- file: intake/Cargo.toml -->
~~~toml
[package]
name = "intake"
version = "0.1.0"
edition = "2024"
~~~

<!-- file: intake/src/lib.rs -->
~~~rust
//! Reads a job as customers send it: "SY", a version, and then fields. A field is a tag, a length and that many bytes.

#[derive(Debug, Default, PartialEq)]
pub struct Job {
    pub name: String,
    pub payload: Vec<u8>,
    pub priority: u8,
}

#[derive(Debug, PartialEq)]
pub enum Refused {
    NotAJob,
    Version(u8),
    CutOff,
    NameNotText,
    UnknownField(u8),
    NoName,
}

/// A number in as few bytes as possible: seven bits in each, and the top bit says "there's more".
fn number(input: &[u8], at: &mut usize) -> Result<u64, Refused> {
    let (mut value, mut shift) = (0u64, 0);
    loop {
        let byte = *input.get(*at).ok_or(Refused::CutOff)?;
        *at += 1;
        value |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Ok(value);
        }
        shift += 7;
    }
}

fn field<'a>(input: &'a [u8], at: &mut usize) -> Result<&'a [u8], Refused> {
    let length = number(input, at)? as usize;
    if *at + length > input.len() {
        return Err(Refused::CutOff);
    }
    let bytes = &input[*at..*at + length];
    *at += length;
    Ok(bytes)
}

pub fn decode(input: &[u8]) -> Result<Job, Refused> {
    if input.len() < 3 || input[0] != b'S' || input[1] != b'Y' {
        return Err(Refused::NotAJob);
    }
    if input[2] != 1 {
        return Err(Refused::Version(input[2]));
    }
    let (mut job, mut at) = (Job::default(), 3);
    while at < input.len() {
        let tag = input[at];
        at += 1;
        let bytes = field(input, &mut at)?;
        match tag {
            1 => job.name = String::from_utf8(bytes.to_vec()).map_err(|_| Refused::NameNotText)?,
            2 => job.payload = bytes.to_vec(),
            3 => job.priority = bytes[0],
            tag => return Err(Refused::UnknownField(tag)),
        }
    }
    if job.name.is_empty() { Err(Refused::NoName) } else { Ok(job) }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RESIZE: &[u8] = b"SY\x01\x01\x06resize\x02\x03cat\x03\x01\x07";

    #[test]
    fn reads_a_job() {
        assert_eq!(decode(RESIZE), Ok(Job { name: "resize".into(), payload: b"cat".to_vec(), priority: 7 }));
    }

    #[test]
    fn refuses_what_is_not_a_job() {
        assert_eq!(decode(b"hello"), Err(Refused::NotAJob));
        assert_eq!(decode(b"SY\x02"), Err(Refused::Version(2)));
        assert_eq!(decode(b"SY\x01\x01\x01\xff"), Err(Refused::NameNotText));
        assert_eq!(decode(b"SY\x01\x09\x00"), Err(Refused::UnknownField(9)));
        assert_eq!(decode(b"SY\x01"), Err(Refused::NoName));
    }

    #[test]
    fn refuses_a_job_that_was_cut_off() {
        for end in 4..RESIZE.len() {
            assert!(!matches!(decode(&RESIZE[..end]), Ok(job) if job.priority == 7), "{end}");
        }
    }

    #[test]
    fn reads_a_long_payload() {
        let payload = vec![b'x'; 300];
        let input = [b"SY\x01\x01\x01a\x02\xac\x02".as_slice(), &payload].concat();
        assert_eq!(decode(&input).unwrap().payload, payload);
    }
}
~~~

<!-- file: fuzzer/Cargo.toml -->
~~~toml
[package]
name = "fuzzer"
version = "0.1.0"
edition = "2024"

[dependencies]
intake = { path = "../intake" }
~~~

The length of each field is a *varint*: small numbers need one byte, larger ones need more. 300 is `ac 02`. Protocol Buffers does it in the same way.

**Read the decoder now, for five minutes, as if you had to approve it.** Write down what you'd complain about. You'll compare it with the fuzzer's list.

### Step 2. Ask the compiler which way we went

LLVM, the machinery inside the Rust compiler, can add the counters for us. It calls a function with a fixed name before `main` and says where they are in memory. We only have to write that function:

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

`__sanitizer_cov_8bit_counters_init` is a name that LLVM has chosen, so `no_mangle` keeps it as it is. That's how a compiler and a library from different people find each other: by name, when the linker puts them together.

### Step 3. The loop

First, the small changes. An input gets longer or shorter, or a bit or a byte in it changes:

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

    /// Fewer than `end` bytes, and all of them random.
    pub fn bytes(&mut self, end: usize) -> Vec<u8> {
        (0..self.below(end)).map(|_| self.below(256) as u8).collect()
    }
}

pub fn change(input: &mut Vec<u8>, random: &mut Random) {
    for _ in 0..=random.below(3) {
        let at = random.below(input.len() + 1);
        let byte = random.below(256) as u8;
        match random.below(4) {
            0 if input.len() < 64 => input.insert(at, byte),
            1 if at < input.len() => drop(input.remove(at)),
            2 if at < input.len() => input[at] ^= 1 << random.below(8),
            _ if at < input.len() => input[at] = byte,
            _ => {}
        }
    }
}
~~~

And then the loop itself. A panic in the decoder must not end the fuzzer, so `catch_unwind` stops it:

<!-- file: fuzzer/src/main.rs -->
~~~rust
//! fuzzer [--blind] [--seed=N] [--runs=N]: try inputs until one makes the decoder panic.
mod coverage;
mod mutate;

use mutate::Random;
use std::panic::{self, AssertUnwindSafe};
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let number = |name: &str, otherwise: u64| args.iter().find_map(|a| a.strip_prefix(name)?.parse().ok()).unwrap_or(otherwise);
    let blind = args.iter().any(|a| a == "--blind");
    let (seed, runs) = (number("--seed=", 1), number("--runs=", 20_000_000));

    panic::set_hook(Box::new(|_| {})); // we print the panics ourselves
    let mut random = Random::new(seed);
    let mut corpus: Vec<Vec<u8>> = vec![vec![0; 4]];
    let mut reached: Vec<bool> = Vec::new();
    let start = Instant::now();
    for run in 1..=runs {
        let mut input = if blind { random.bytes(16) } else { corpus[random.below(corpus.len())].clone() };
        mutate::change(&mut input, &mut random);

        let mut result = Ok(());
        let counters = coverage::of(|| {
            result = panic::catch_unwind(AssertUnwindSafe(|| drop(intake::decode(&input))));
        });
        if let Err(panic) = result {
            let why = panic.downcast_ref::<String>().map(String::as_str).or(panic.downcast_ref::<&str>().copied()).unwrap_or("?");
            println!("run {run}, {:.1?}: {why}\n  {}", start.elapsed(), input.escape_ascii());
            std::fs::write("crash", &input).expect("can't save the crash");
            return;
        }

        reached.resize(counters.len(), false);
        let mut new = 0;
        for (seen, &count) in reached.iter_mut().zip(counters) {
            if count > 0 && !*seen {
                *seen = true;
                new += 1;
            }
        }
        if new > 0 && !blind {
            println!("run {run}: {new} new edges\n  {}", input.escape_ascii());
            corpus.push(input);
        }
    }
    println!("{runs} runs, {:.1?}: no panic. {} edges reached", start.elapsed(), reached.iter().filter(|r| **r).count());
}
~~~

The counters need special flags for the compiler. They work with the normal, stable one:

<!-- file: fuzz.sh -->
~~~bash
#!/usr/bin/env bash
# fuzz.sh [OPTIONS]: build the fuzzer with a counter on every edge, and run it.
set -euo pipefail
cd "$(dirname "$0")"
target=$(rustc -vV | sed -n 's/^host: //p')
RUSTFLAGS="-Cpasses=sancov-module -Cllvm-args=-sanitizer-coverage-level=3 -Cllvm-args=-sanitizer-coverage-inline-8bit-counters" \
    cargo build -q --release -p fuzzer --target "$target" --target-dir target/fuzz
exec "target/fuzz/$target/release/fuzzer" "$@"
~~~

`--target` looks useless, because it names the machine that we're on. But it makes Cargo use the flags only for our program, and not for build scripts, which would look for our function and not find it.

<!-- run: chmod +x fuzz.sh && cargo test -q -p intake --lib && ./fuzz.sh --blind --runs=5000000 -->

~~~bash
chmod +x fuzz.sh
cargo test -q -p intake --lib
./fuzz.sh --blind --runs=5000000
~~~

~~~text
$ chmod +x fuzz.sh
$ cargo test -q -p intake --lib

running 4 tests
....
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

$ ./fuzz.sh --blind --runs=5000000
5000000 runs, 3.5s: no panic. 20 edges reached
~~~

All tests pass, and five million random inputs find nothing. Many teams would stop here, and say that they've fuzzed it.

Now let it look at the counters:

<!-- run: ./fuzz.sh --seed=12 -->

~~~bash
./fuzz.sh --seed=12
~~~

~~~text
$ ./fuzz.sh --seed=12
run 1: 15 new edges
  \x00\x00\x82
run 2: 3 new edges
  \x00
run 59: 1 new edges
  S\x91\xee
run 729: 1 new edges
  SY\x919
run 1420: 4 new edges
  SY\x01\x91;\x88
run 1458: 1 new edges
  SY\x01d\x91;\x88
run 1506: 1 new edges
  SY\x01d\x92\x91\xa1;\x88
run 1507: 1 new edges
  SY\x01d\x92\xd1\x91\xa1\x8c;\x88
run 1529: 1 new edges
  SY\x01d\x92\xd1\x91\xa1?\x88
run 1560: 1 new edges
  SY\x01d\x92\xd1r\x91\xa1l;\x88
run 1570: 1 new edges
  SY\x01;\x88
run 1592: 1 new edges
  SY\x01d\x92\xd1\x91\xa1\x88
run 1607: 1 new edges
  SY\x01f\x92\x91\xa1
run 1608: 1 new edges
  SY\x01d\xca\x92\xd1\x91\xa1\x88
run 1657: 1 new edges
  SY\x01f\x91\xa1
run 1680: 1 new edges
  SY\x01d\xca\xeb\x93\xd1\x91\xa1|
run 1696: 1 new edges
  SY\x01l\xca\xeb\x93\xd1\x91\xa1\xc3
run 1751: 1 new edges
  SY\x01f\x92\x91\xa1\xbf
run 1810: 1 new edges
  SY\x01\xd1\x01\x88
run 1951: 1 new edges
  SY\x01f
run 2051: 1 new edges
  SY\x01l\xca\xeb\x93\xd1\x91\xa1\xc3
run 2082: 1 new edges
  SY\x01l\xca\xeb\x93\xd1\x91\xa1\xc3\xdb
run 2521, 1.9ms: attempt to shift left with overflow
  SY\x01l\xca\xee\xeb\x93\xd1\x91\xa1\xc3\xa2\xdb
~~~

Read this from top to bottom. It's a program that learns a file format which nobody has explained to it. First it finds `S`, then `SY`, then the version. Then it learns that a length can have more than one byte, and builds longer and longer ones. And then the decoder panics, after a few thousandths of a second.

**Was that luck?** We ran it with 20 different seeds. All 20 found a bug, the slowest after 122,056 runs. We also ran it blind four times, with 20 million inputs each. None of them found anything.

### Step 4. Behind the scenes

What has the compiler done? Look at the place where the decoder checks for `S`, which is `0x53`:

<!-- run: fuzzer=$(ls target/fuzz/*/release/fuzzer) && objdump -h $fuzzer | grep sancov && objdump -d --no-show-raw-insn -M intel $fuzzer | grep -E 'cmp +BYTE PTR .*,0x5[39]$' && objdump -d --no-show-raw-insn -M intel $fuzzer | grep -m3 'inc .*sancov_cntrs' -->

~~~bash
fuzzer=$(ls target/fuzz/*/release/fuzzer)
objdump -h $fuzzer | grep sancov
objdump -d --no-show-raw-insn -M intel $fuzzer | grep -E 'cmp +BYTE PTR .*,0x5[39]$'
objdump -d --no-show-raw-insn -M intel $fuzzer | grep -m3 'inc .*sancov_cntrs'
~~~

~~~text
$ fuzzer=$(ls target/fuzz/*/release/fuzzer)
$ objdump -h $fuzzer | grep sancov
 29 __sancov_cntrs 00000143  000000000005b730  000000000005b730  00058730  2**0
$ objdump -d --no-show-raw-insn -M intel $fuzzer | grep -E 'cmp +BYTE PTR .*,0x5[39]$'
   18dfb:	cmp    BYTE PTR [rsi],0x53
   18e00:	cmp    BYTE PTR [r13+0x1],0x59
$ objdump -d --no-show-raw-insn -M intel $fuzzer | grep -m3 'inc .*sancov_cntrs'
   16589:	inc    BYTE PTR [rip+0x451a1]        # 5b730 <__start___sancov_cntrs>
   165c0:	inc    BYTE PTR [rip+0x4516d]        # 5b733 <__start___sancov_cntrs+0x3>
   165e0:	inc    BYTE PTR [rip+0x4514c]        # 5b732 <__start___sancov_cntrs+0x2>
~~~

The first line is the table of counters. The third column is its size in hexadecimal, one byte for each counter. Then you see the two comparisons, for `S` and `Y`, and at last three of the counters: `inc` adds one to a byte in the table. That's all there is to it. One small instruction on each edge, and a guess becomes a search.

### Step 5. Repair it, twice

The input ends with a number that goes on and on: each byte says "there's more". After ten bytes, the shift is 70, but a `u64` has only 64 bits. No length needs that many, so refuse it. And the input becomes a test:

<!-- edit: intake/src/lib.rs -->
~~~rust
    NoName,
}
~~~
~~~rust
    NoName,
    NumberTooLong,
}
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
        value |= u64::from(byte & 0x7f) << shift;
~~~
~~~rust
        if shift > 56 {
            return Err(Refused::NumberTooLong);
        }
        value |= u64::from(byte & 0x7f) << shift;
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    #[test]
    fn reads_a_long_payload() {
~~~
~~~rust
    #[test]
    fn refuses_a_number_that_never_ends() {
        let input = [b"SY\x01\x02".as_slice(), &[0xff; 10]].concat();
        assert_eq!(decode(&input), Err(Refused::NumberTooLong));
    }

    #[test]
    fn reads_a_long_payload() {
~~~

<!-- run: ./fuzz.sh --seed=12 | tail -n 2 -->

~~~bash
./fuzz.sh --seed=12 | tail -n 2
~~~

~~~text
$ ./fuzz.sh --seed=12 | tail -n 2
run 57336, 35.4ms: index out of bounds: the len is 0 but the index is 0
  SY\x01\x03\x00\xc8
~~~

It isn't finished with us. `SY`, version 1, then field 3 with a length of 0. The priority is the first byte of nothing. Did you have that one on your list?

<!-- edit: intake/src/lib.rs -->
~~~rust
    NumberTooLong,
}
~~~
~~~rust
    NumberTooLong,
    NoPriority,
}
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
            3 => job.priority = bytes[0],
~~~
~~~rust
            3 => job.priority = *bytes.first().ok_or(Refused::NoPriority)?,
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    #[test]
    fn reads_a_long_payload() {
~~~
~~~rust
    #[test]
    fn refuses_a_priority_without_a_value() {
        assert_eq!(decode(b"SY\x01\x03\x00"), Err(Refused::NoPriority));
    }

    #[test]
    fn reads_a_long_payload() {
~~~

<!-- run: cargo test -q -p intake --lib && ./fuzz.sh --seed=12 | tail -n 1 -->

~~~bash
cargo test -q -p intake --lib
./fuzz.sh --seed=12 | tail -n 1
~~~

~~~text
$ cargo test -q -p intake --lib

running 6 tests
......
test result: ok. 6 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

$ ./fuzz.sh --seed=12 | tail -n 1
20000000 runs, 15.6s: no panic. 65 edges reached
~~~

20 million runs, and no panic. **That isn't a proof.** It means that *this* fuzzer, with *these* small changes and *this* seed, has found nothing more.

What could an attacker have done with these two? Rust checks each access, so nobody could have read or written foreign memory. But a panic ends the task that handles the request, and in some programs the whole process. So anybody on the internet could have done that, with five bytes, as often as they like.

## Break it

Our fuzzer climbs a staircase. What if there are no stairs? Copy the lab, and let the decoder check four bytes at once, as many real formats do:

<!-- run: rm -rf /tmp/wall && mkdir /tmp/wall && cp -r Cargo.toml fuzz.sh intake fuzzer /tmp/wall && sed -i "s/if input.len() < 3 || input\[0\] != b'S' || input\[1\] != b'Y' {/if input.len() < 4 || u32::from_le_bytes(input[..4].try_into().unwrap()) != 0x4a01_5953 {/" /tmp/wall/intake/src/lib.rs && grep -c 0x4a01_5953 /tmp/wall/intake/src/lib.rs && /tmp/wall/fuzz.sh --seed=12 --runs=5000000 | tail -n 1 -->

~~~bash
rm -rf /tmp/wall && mkdir /tmp/wall && cp -r Cargo.toml fuzz.sh intake fuzzer /tmp/wall
sed -i "s/if input.len() < 3 || input\[0\] != b'S' || input\[1\] != b'Y' {/if input.len() < 4 || u32::from_le_bytes(input[..4].try_into().unwrap()) != 0x4a01_5953 {/" /tmp/wall/intake/src/lib.rs
grep -c 0x4a01_5953 /tmp/wall/intake/src/lib.rs
/tmp/wall/fuzz.sh --seed=12 --runs=5000000 | tail -n 1
~~~

~~~text
$ rm -rf /tmp/wall && mkdir /tmp/wall && cp -r Cargo.toml fuzz.sh intake fuzzer /tmp/wall
$ sed -i "s/if input.len() < 3 || input\[0\] != b'S' || input\[1\] != b'Y' {/if input.len() < 4 || u32::from_le_bytes(input[..4].try_into().unwrap()) != 0x4a01_5953 {/" /tmp/wall/intake/src/lib.rs
$ grep -c 0x4a01_5953 /tmp/wall/intake/src/lib.rs
1
$ /tmp/wall/fuzz.sh --seed=12 --runs=5000000 | tail -n 1
5000000 runs, 4.0s: no panic. 18 edges reached
~~~

One comparison, one edge, and no hint that three of four bytes were already right. We're back at one in four billion. Checksums, passwords and long names of commands are walls like this one. In the next lesson you'll use a fuzzer that can see through some of them, and learn what to do about the rest.

## Check it

1. The blind fuzzer and the guided one run the same decoder at about the same speed. Where does the difference come from?
2. Look at `field` again. `*at + length > input.len()`: with a length close to 2^64, this sum doesn't fit. We've never repaired that, and still the fuzzer doesn't find it any more. Why?
3. We compile with `overflow-checks = true`. What would the fuzzer have said about the endless number without it?

<details><summary>Answers</summary>

1. From what it does with an input that got further than the others. The blind one throws it away. The guided one builds on it.
2. Our first repair allows at most nine bytes of seven bits, so no number is larger than 2^63 - 1. Then the sum always fits in 64 bits. One repair has closed two holes. But the second one is closed only by accident: if somebody allows longer numbers later, it's open again. `length > input.len() - *at` can't overflow, whatever the length is. Change it.
3. Nothing. Without the check, the processor shifts by 70 - 64 = 6 bits, and the decoder goes on with a wrong number. A fuzzer only sees what breaks. If a wrong answer looks like a right one, you have to tell it what's right. That's in lesson 03.

</details>

**Explain it:** What's an edge, and why does the fuzzer count edges and not lines? What's in the corpus after a minute, and what would you do with it tomorrow? Why does the same seed find the same bug?

**Read.** Michał Zalewski, [*Pulling JPEGs out of thin air*](https://lcamtuf.blogspot.com/2014/11/pulling-jpegs-out-of-thin-air.html) (2014). His fuzzer, AFL, started with a file that said `hello`, and after about six hours on eight cores it made its first valid picture. Yours works in the same way.
