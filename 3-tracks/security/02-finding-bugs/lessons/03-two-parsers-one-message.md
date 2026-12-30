# 03 Two parsers, one message

## The problem

So far, you've looked for code that breaks. But the worst bugs don't break anything. The program goes on, with a wrong answer. A fuzzer can't see that, because nobody has told it what's right.

And your format is no longer read in only one place. A gateway in Go looks at each job at the front door: is the name allowed, and may this customer use such a high priority? Then it passes the same bytes on to the worker in Rust, which reads them again. Two teams, two languages, two decoders. What if they don't agree?

## The mental model

- **An oracle** is something that can tell a right answer from a wrong one. "It panicked" is the simplest oracle. Better ones are nearly free:
  - **Round trip:** what I write, I can read, and it's the same.
  - **Differential:** two programs that should agree, do.
- **Structure-aware fuzzing** begins with a value, not with bytes. If you want to test the encoder, random bytes are useless. Make random *jobs*.
- **A parser differential** is a message that two programs read in different ways. The one at the door checks what *it* sees. The one behind it does what *it* sees. The attacker lives in the gap between them. This has happened with HTTP requests, with e-mail addresses and with signed certificates.

## The pattern

Find a sentence that must always be true. Make inputs that are nearly right. Look for one that makes the sentence false.

## Build it

### Step 1. What I write, I can read

The clients get an encoder. It squeezes the payload if that makes it smaller. It has a test, too:

<!-- file: intake/src/write.rs -->
~~~rust
//! Writes a job as `decode` reads it.
use crate::Job;

fn number(mut value: usize, out: &mut Vec<u8>) {
    while value > 0x7f {
        out.push(value as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

fn field(tag: u8, value: &[u8], out: &mut Vec<u8>) {
    out.push(tag);
    number(value.len(), out);
    out.extend(value);
}

fn squeeze(payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    for run in payload.chunk_by(|a, b| a == b) {
        out.push(run.len() as u8);
        out.push(run[0]);
    }
    out
}

pub fn encode(job: &Job) -> Vec<u8> {
    let mut out = b"SY\x01".to_vec();
    field(1, job.name.as_bytes(), &mut out);
    let squeezed = squeeze(&job.payload);
    if squeezed.len() < job.payload.len() { field(4, &squeezed, &mut out) } else { field(2, &job.payload, &mut out) }
    if job.priority > 0 {
        field(3, &[job.priority], &mut out);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_written_can_be_read() {
        for payload in [&b""[..], b"cat", b"aaaaaaaaaabbbbbb", &[7; 100]] {
            let job = Job { name: "resize".into(), payload: payload.to_vec(), priority: 3 };
            assert_eq!(crate::decode(&encode(&job)), Ok(job));
        }
    }
}
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
#[derive(Debug, Default, PartialEq)]
pub struct Job {
~~~
~~~rust
mod write;
pub use write::encode;

#[derive(Debug, Default, PartialEq)]
#[cfg_attr(feature = "arbitrary", derive(arbitrary::Arbitrary))]
pub struct Job {
~~~

<!-- file: intake/Cargo.toml -->
~~~toml
[package]
name = "intake"
version = "0.1.0"
edition = "2024"

[dependencies]
arbitrary = { version = "1", features = ["derive"], optional = true }
~~~

**Arbitrary** is a trait that turns the fuzzer's bytes into a value of your type. `cfg_attr` means: derive it only if the feature is on. So your server doesn't carry a library that only a test needs.

<!-- run: cargo test -q -p intake --lib -->

~~~bash
cargo test -q -p intake --lib
~~~

~~~text
$ cargo test -q -p intake --lib

running 9 tests
.........
test result: ok. 9 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
~~~

Now the sentence that must be true: *decode(encode(job)) is the job*.

<!-- edit: fuzz/Cargo.toml -->
~~~toml
intake = { path = "../intake" }
~~~
~~~toml
intake = { path = "../intake", features = ["arbitrary"] }
~~~

<!-- edit: fuzz/Cargo.toml -->
~~~toml
[workspace]
~~~
~~~toml
[[bin]]
name = "roundtrip"
path = "fuzz_targets/roundtrip.rs"
test = false
doc = false
bench = false

[workspace]
~~~

<!-- file: fuzz/fuzz_targets/roundtrip.rs -->
~~~rust
#![no_main]
//! What we write, we must be able to read. libFuzzer's bytes become a job, so nearly every input is a good one.
use intake::Job;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|job: Job| {
    if job.name.is_empty() {
        return;
    }
    assert_eq!(intake::decode(&intake::encode(&job)), Ok(job));
});
~~~

These inputs may be larger:

<!-- run: sed -i 's/-max_len=256/-max_len=1024/' hunt.sh -->

~~~bash
sed -i 's/-max_len=256/-max_len=1024/' hunt.sh
./hunt.sh roundtrip -seed=1 -runs=2000000
grep -aA 400 'Output of `std' hunt.log | grep -E '^\s+[0-9]+,$' | sort | uniq -c | sort -rn | head -3
~~~

~~~text
$ sed -i 's/-max_len=256/-max_len=1024/' hunt.sh
$ ./hunt.sh roundtrip -seed=1 -runs=2000000
#2	INITED cov: 62 ft: 62 corp: 1/1b exec/s: 0 rss: 33Mb
thread '<unnamed>' (2188950) panicked at fuzz_targets/roundtrip.rs:10:5:
==2188950== ERROR: libFuzzer: deadly signal
SUMMARY: libFuzzer: deadly signal
exit 1
$ grep -aA 400 'Output of `std' hunt.log | grep -E '^\s+[0-9]+,$' | sort | uniq -c | sort -rn | head -3
    129 	        255,
      1 	        0,
~~~

The last lines count the bytes of the payload that it has found. One value is there very often. **Stop here, and find the bug yourself.** You have the test that passes with 100 equal bytes, and an input that fails with more.

<details><summary>The bug</summary>

`run.len() as u8`. A run of 128 bytes gives the byte `80`. For a varint, that means "there's more". The decoder takes the next byte, the *value*, as a part of the number. From there on, everything is shifted. And with 256 bytes, `as u8` makes 0 of it, and the picture gets a hole.

</details>

Nothing would have crashed. A customer's picture would have come out wrong, on some days, for some pictures. Without an oracle, you'd hear of it from them.

The number has to be written as a number, and the test gets the edge:

<!-- edit: intake/src/write.rs -->
~~~rust
        out.push(run.len() as u8);
~~~
~~~rust
        number(run.len(), &mut out);
~~~

<!-- edit: intake/src/write.rs -->
~~~rust
        for payload in [&b""[..], b"cat", b"aaaaaaaaaabbbbbb", &[7; 100]] {
~~~
~~~rust
        for payload in [&b""[..], b"cat", b"aaaaaaaaaabbbbbb", &[7; 127], &[7; 128], &[7; 256], &[7; 70_000]] {
~~~

<!-- run: cargo test -q -p intake --lib -->

~~~bash
cargo test -q -p intake --lib
~~~

~~~text
$ cargo test -q -p intake --lib

running 9 tests
.........
test result: ok. 9 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
~~~

~~~bash
./hunt.sh roundtrip -seed=1 -runs=1000000
~~~

~~~text
$ ./hunt.sh roundtrip -seed=1 -runs=1000000
#109	INITED cov: 189 ft: 483 corp: 98/7479b exec/s: 0 rss: 39Mb
#1000000	DONE   cov: 196 ft: 509 corp: 111/12496b lim: 1024 exec/s: 34482 rss: 522Mb
nothing found
~~~

### Step 2. The other decoder

The gateway needs only two of the fields, so its decoder is short. It was written from the same description of the format. Read it, and compare it with yours:

<!-- file: gateway/go.mod -->
~~~text
module gateway

go 1.26
~~~

<!-- file: gateway/main.go -->
~~~go
// The gateway looks at each job before it's queued: who sent it, and may they? Here it reads one job per line, in hex, and prints what it has seen.
package main

import (
	"bufio"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
)

type job struct {
	name     string
	priority byte
}

var errBad = errors.New("not a job")

// decode reads only what the gateway needs. It leaves the payload to the worker.
func decode(b []byte) (job, error) {
	var j job
	if len(b) < 3 || b[0] != 'S' || b[1] != 'Y' || b[2] != 1 {
		return j, errBad
	}
	for b = b[3:]; len(b) > 0; {
		tag := b[0]
		length, n := binary.Uvarint(b[1:])
		if n <= 0 || length > uint64(len(b)-1-n) {
			return j, errBad
		}
		value := b[1+n : 1+n+int(length)]
		b = b[1+n+int(length):]
		switch {
		case tag == 1 && j.name == "":
			j.name = string(value)
		case tag == 3 && j.priority == 0 && len(value) > 0:
			j.priority = value[0]
		}
	}
	if j.name == "" {
		return j, errBad
	}
	return j, nil
}

func main() {
	in, out := bufio.NewScanner(os.Stdin), bufio.NewWriter(os.Stdout)
	for in.Scan() {
		b, err := hex.DecodeString(in.Text())
		if err != nil {
			panic(err)
		}
		if j, err := decode(b); err != nil {
			fmt.Fprintln(out, "refused")
		} else {
			fmt.Fprintf(out, "%x %d\n", j.name, j.priority)
		}
	}
	if err := errors.Join(in.Err(), out.Flush()); err != nil {
		panic(err)
	}
}
~~~

### Step 3. Let them argue

No fuzzer with coverage this time. We make jobs that are *nearly* right, because that's where people disagree: a field that's there twice, a length with a useless zero at its end, a priority with two bytes. Each of them goes to both programs:

<!-- file: versus/Cargo.toml -->
~~~toml
[package]
name = "versus"
version = "0.1.0"
edition = "2024"

[dependencies]
intake = { path = "../intake" }
~~~

<!-- file: versus/src/main.rs -->
~~~rust
//! versus [SEED]: 200,000 jobs that are nearly right, to the gateway in Go and to the worker in Rust. Do they see the same?
#[path = "../../fuzzer/src/mutate.rs"]
#[allow(dead_code)]
mod mutate;

use mutate::Random;
use std::collections::BTreeMap;
use std::io::Write;
use std::process::{Command, Stdio};

/// A length, now and then with a useless zero at its end: 5 can also be written as 85 00.
fn number(mut value: usize, random: &mut Random, out: &mut Vec<u8>) {
    let padded = random.below(20) == 0;
    while value > 0x7f || (padded && value > 0) {
        out.push(value as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

/// One to five fields. Each one alone is mostly fine. What they are together, nobody has planned.
fn job(random: &mut Random) -> Vec<u8> {
    let mut out = b"SY\x01".to_vec();
    for _ in 0..=random.below(5) {
        let tag = [1, 1, 1, 2, 3, 3, 4, 9][random.below(8)];
        let value = match tag {
            1 if random.below(10) > 0 => [&b"resize"[..], b"mail", b""][random.below(3)].to_vec(),
            3 => (0..[1, 1, 1, 0, 2][random.below(5)]).map(|_| random.below(10) as u8).collect(),
            4 => vec![random.below(9) as u8, b'x'],
            _ => random.bytes(4),
        };
        out.push(tag);
        number(value.len(), random, &mut out);
        out.extend(value);
    }
    if random.below(20) == 0 {
        out.pop();
    }
    out
}

fn worker(input: &[u8]) -> String {
    match intake::decode(input) {
        Ok(job) => format!("{} {}", hex(job.name.as_bytes()), job.priority),
        Err(_) => "refused".into(),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn main() {
    let mut random = Random::new(std::env::args().nth(1).map_or(1, |s| s.parse().expect("a number")));
    let jobs: Vec<Vec<u8>> = (0..200_000).map(|_| job(&mut random)).collect();
    let lines: String = jobs.iter().map(|j| hex(j) + "\n").collect();

    let mut child = Command::new("bin/gateway").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().expect("build bin/gateway first");
    let mut stdin = child.stdin.take().unwrap();
    let writer = std::thread::spawn(move || stdin.write_all(lines.as_bytes()));
    let answers = String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap();
    writer.join().unwrap().unwrap();
    assert_eq!(answers.lines().count(), jobs.len());

    let (mut same, mut kinds) = (0, BTreeMap::<&str, (usize, &[u8], String)>::new());
    for (job, gateway) in jobs.iter().zip(answers.lines()) {
        let worker = worker(job);
        let kind = match (gateway, worker.as_str()) {
            (g, w) if g == w => {
                same += 1;
                continue;
            }
            ("refused", _) => "only the worker takes it",
            (_, "refused") => "only the gateway takes it",
            _ => "both take it, and see different jobs",
        };
        let entry = kinds.entry(kind).or_insert((0, job, String::new()));
        entry.0 += 1;
        if entry.2.is_empty() || job.len() < entry.1.len() {
            (entry.1, entry.2) = (job, format!("gateway: {gateway}, worker: {worker}"));
        }
    }
    println!("{same} times the same");
    for (kind, (count, job, answers)) in &kinds {
        println!("{count} times: {kind}\n  {}\n  {answers}", job.escape_ascii());
    }
    std::process::exit(i32::from(!kinds.is_empty()));
}
~~~

<!-- edit: Cargo.toml -->
~~~toml
members = ["intake", "fuzzer"]
~~~
~~~toml
members = ["intake", "fuzzer", "versus"]
~~~

<!-- run: printf '%s\n' bin/ >> .gitignore && mkdir -p bin && (cd gateway && go build -o ../bin/gateway .) && { cargo run -q --release -p versus; test $? = 1; } -->

~~~bash
printf '%s\n' bin/ >> .gitignore
mkdir -p bin
(cd gateway && go build -o ../bin/gateway .)
cargo run -q --release -p versus
~~~

~~~text
$ printf '%s\n' bin/ >> .gitignore
$ mkdir -p bin
$ (cd gateway && go build -o ../bin/gateway .)
$ cargo run -q --release -p versus
132164 times the same
12579 times: both take it, and see different jobs
  SY\x01\x01\x01`\x01\x02l\r
  gateway: 60 0, worker: 6c0d 0
55257 times: only the gateway takes it
  SY\x01\x01\x01\xf5
  gateway: f5 0, worker: refused
exit 1
~~~

For one job in three, they don't see the same. And both have passed their tests. Look at the kinds:

- **Only the gateway takes it.** The job is queued and paid for, and then the worker refuses it. If it tries again and again, one bad job can keep a worker busy for ever.
- **Both take it, and see different jobs.** That's the bad one. In our example it's the name. The gateway takes the first one, and the worker the last.

### Step 4. Use the gap

Say that free customers may use a priority up to 5, and the gateway checks that. What do you send to get 9?

<!-- run: printf 'SY\001\001\001a\003\001\001\003\001\011' | tee /tmp/sneaky | xxd && xxd -p /tmp/sneaky | bin/gateway && mkdir -p intake/examples && printf '%s\n' 'fn main() {' '    println!("{:?}", intake::decode(&std::fs::read(std::env::args().nth(1).unwrap()).unwrap()));' '}' > intake/examples/worker.rs && cargo run -q -p intake --example worker /tmp/sneaky -->

~~~bash
printf 'SY\001\001\001a\003\001\001\003\001\011' | tee /tmp/sneaky | xxd
xxd -p /tmp/sneaky | bin/gateway
mkdir -p intake/examples
printf '%s\n' 'fn main() {' '    println!("{:?}", intake::decode(&std::fs::read(std::env::args().nth(1).unwrap()).unwrap()));' '}' > intake/examples/worker.rs
cargo run -q -p intake --example worker /tmp/sneaky
~~~

~~~text
$ printf 'SY\001\001\001a\003\001\001\003\001\011' | tee /tmp/sneaky | xxd
00000000: 5359 0101 0161 0301 0103 0109            SY...a......
$ xxd -p /tmp/sneaky | bin/gateway
61 1
$ mkdir -p intake/examples
$ printf '%s\n' 'fn main() {' '    println!("{:?}", intake::decode(&std::fs::read(std::env::args().nth(1).unwrap()).unwrap()));' '}' > intake/examples/worker.rs
$ cargo run -q -p intake --example worker /tmp/sneaky
Ok(Job { name: "a", payload: [], priority: 9 })
~~~

The gateway prints the name `a` (61) and priority 1, so it lets the job in. The worker runs it with priority 9. No memory was damaged, no password was guessed, and each program did exactly what its author wanted. **This is the kind of hole that no scanner finds.**

### Step 5. Close it

There are two repairs, and you want both.

**One: there's only one way to write each job.** Whatever is there twice, or is longer than it must be, is refused. By both:

<!-- edit: intake/src/lib.rs -->
~~~rust
    TooLarge,
}
~~~
~~~rust
    TooLarge,
    Twice(u8),
    Padded,
}
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
        if byte & 0x80 == 0 {
            return Ok(value);
        }
~~~
~~~rust
        if byte == 0 && shift > 0 {
            return Err(Refused::Padded);
        }
        if byte & 0x80 == 0 {
            return Ok(value);
        }
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    let (mut job, mut at) = (Job::default(), 3);
~~~
~~~rust
    let (mut job, mut at, mut seen) = (Job::default(), 3, 0);
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
        let bytes = field(input, &mut at)?;
~~~
~~~rust
        let bytes = field(input, &mut at)?;
        let kind = match tag {
            1 | 2 | 3 => 1 << tag,
            4 => 1 << 2, // squeezed or not, it's the payload
            _ => return Err(Refused::UnknownField(tag)),
        };
        if seen & kind != 0 {
            return Err(Refused::Twice(tag));
        }
        seen |= kind;
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
            3 => job.priority = *bytes.first().ok_or(Refused::NoPriority)?,
            4 => job.payload = unsqueeze(bytes)?,
            tag => return Err(Refused::UnknownField(tag)),
~~~
~~~rust
            3 => job.priority = if let [priority] = bytes { *priority } else { return Err(Refused::NoPriority) },
            _ => job.payload = unsqueeze(bytes)?,
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    #[test]
    fn reads_a_long_payload() {
~~~
~~~rust
    #[test]
    fn there_is_one_way_to_write_a_job() {
        assert_eq!(decode(b"SY\x01\x01\x01a\x03\x01\x01\x03\x01\x09"), Err(Refused::Twice(3)));
        assert_eq!(decode(b"SY\x01\x01\x01a\x02\x01x\x04\x02\x05x"), Err(Refused::Twice(4)));
        assert_eq!(decode(b"SY\x01\x01\x81\x00a"), Err(Refused::Padded));
        assert_eq!(decode(b"SY\x01\x01\x01a\x03\x02\x01\x09"), Err(Refused::NoPriority));
    }

    #[test]
    fn reads_a_long_payload() {
~~~

<!-- edit: gateway/main.go -->
~~~go
	for b = b[3:]; len(b) > 0; {
~~~
~~~go
	var seen [4]bool
	for b = b[3:]; len(b) > 0; {
~~~

<!-- edit: gateway/main.go -->
~~~go
		if n <= 0 || length > uint64(len(b)-1-n) {
			return j, errBad
		}
~~~
~~~go
		if n <= 0 || n > 1 && b[n] == 0 || length > uint64(len(b)-1-n) {
			return j, errBad
		}
~~~

<!-- edit: gateway/main.go -->
~~~go
		switch {
		case tag == 1 && j.name == "":
			j.name = string(value)
		case tag == 3 && j.priority == 0 && len(value) > 0:
			j.priority = value[0]
		}
~~~
~~~go
		kind := tag
		if tag == 4 {
			kind = 2 // squeezed or not, it's the payload
		}
		if kind < 1 || kind > 3 || seen[kind] {
			return j, errBad
		}
		seen[kind] = true
		switch {
		case tag == 1 && utf8.Valid(value):
			j.name = string(value)
		case tag == 3 && len(value) == 1:
			j.priority = value[0]
		case tag == 1 || tag == 3:
			return j, errBad
		}
~~~

<!-- edit: gateway/main.go -->
~~~go
	"os"
)
~~~
~~~go
	"os"
	"unicode/utf8"
)
~~~

<!-- run: cargo test -q -p intake --lib && (cd gateway && go vet . && go build -o ../bin/gateway .) && for seed in 1 2 3; do cargo run -q --release -p versus $seed; done -->

~~~bash
cargo test -q -p intake --lib
(cd gateway && go vet . && go build -o ../bin/gateway .)
for seed in 1 2 3; do cargo run -q --release -p versus $seed; done
~~~

~~~text
$ cargo test -q -p intake --lib

running 10 tests
..........
test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s

$ (cd gateway && go vet . && go build -o ../bin/gateway .)
$ for seed in 1 2 3; do cargo run -q --release -p versus $seed; done
200000 times the same
200000 times the same
200000 times the same
~~~

600,000 jobs, and they agree on each of them. `versus` stops with an error if they ever don't, so put it into CI. It takes a second.

**Two: let only one of them decide.** Two decoders that agree today are two decoders that somebody will change tomorrow. So the gateway shouldn't pass on the bytes that it *got*. It should pass on what it has *understood*: read the job, check it, and write it again. Then the worker can only see what the gateway saw. You'll do that in one of the [exercises](../exercises.md).

## Break it

How good is `versus`? Put one of the old mistakes back, and see if it notices:

<!-- run: cp gateway/main.go /tmp/main.go && sed -i 's/ || n > 1 \&\& b\[n\] == 0//' gateway/main.go && (cd gateway && go build -o ../bin/gateway .) && cargo run -q --release -p versus | tail -n 3 && cp /tmp/main.go gateway/main.go && (cd gateway && go build -o ../bin/gateway .) -->

~~~bash
cp gateway/main.go /tmp/main.go
sed -i 's/ || n > 1 \&\& b\[n\] == 0//' gateway/main.go
(cd gateway && go build -o ../bin/gateway .)
cargo run -q --release -p versus | tail -n 3
cp /tmp/main.go gateway/main.go
(cd gateway && go build -o ../bin/gateway .)
~~~

~~~text
$ cp gateway/main.go /tmp/main.go
$ sed -i 's/ || n > 1 \&\& b\[n\] == 0//' gateway/main.go
$ (cd gateway && go build -o ../bin/gateway .)
$ cargo run -q --release -p versus | tail -n 3
1302 times: only the gateway takes it
  SY\x01\x01\x81\x00?
  gateway: 3f 0, worker: refused
$ cp /tmp/main.go gateway/main.go
$ (cd gateway && go build -o ../bin/gateway .)
~~~

It does, because our generator writes a padded length in one field of twenty. That's no accident: **a generator only finds what it can make.** Take that line out, and `versus` would be happy with the mistake. So for each rule of the format, ask whether your generator ever breaks it.

## Check it

1. The gateway doesn't look into the payload. Can the two still disagree about a job? Is that dangerous?
2. Why isn't "be generous in what you accept" good advice for a format that decides about money or rights?
3. `encode` and `decode` were written by the same person, who has misunderstood one thing about the format. What does the round trip say?

<details><summary>Answers</summary>

1. Yes. A squeezed payload that's cut off, or a bomb, is refused only by the worker. The gateway takes it. That isn't a way around the rules, but it's work for nothing, and somebody has to throw the job away for good instead of trying it again. `versus` doesn't make such payloads yet.
2. Each program is generous in its own way. Where they differ, there's a gap, and somebody will use it.
3. Nothing. Both make the same mistake, so it cancels out. Only a second opinion helps: another program, or examples that were written by hand from the description.

</details>

**Explain it:** What's an oracle, and which three have you used so far? Why did we make jobs here, and not bytes? What does an attacker need from two parsers?

**Read.** James Kettle, [*HTTP Desync Attacks: Request Smuggling Reborn*](https://portswigger.net/research/http-desync-attacks-request-smuggling-reborn) (2019). It's this lesson with two web servers, and it worked on some very large sites.
