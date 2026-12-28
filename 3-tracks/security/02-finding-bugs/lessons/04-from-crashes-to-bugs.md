# 04 From 24,000 crashes to three bugs

## The problem

A fuzzer that has run for a night doesn't give you a bug. It gives you a directory with thousands of files. Most of them are the same few bugs, again and again. If you send that to a team, they'll read the first one and close the rest.

So somebody has to answer three questions: how many bugs are there, how do they work, and which one is repaired first? That work is called **triage**. It's what a security engineer does on a normal Tuesday.

## The mental model

- **Same place, same bug.** That's the first guess. Crashes are put together by where they happen, and not by their message or their input. It's a good guess, but it isn't always right.
- **A small input explains itself.** If nine bytes are enough, then each of the nine is there for a reason. If you have 200, you have to guess.
- **Shrinking is a loop, too.** Take a piece out. Does it still break in the same place? Then leave it out. If not, put it back.
- **How often isn't how bad.** The fuzzer finds the bug near the door ten thousand times, and the one in the cellar once. An attacker needs it once.

## The pattern

Group. Shrink. Understand. Rate. Only then repair.

## Build it

### Step 1. Another feature

Customers want labels on their jobs, so that they can find them again. They're written as in a web address: `team=mail&city=S%C3%A3o+Paulo`. Read it, and write down what you see. By now, you've had some practice:

<!-- file: intake/src/labels.rs -->
~~~rust
//! Labels as in a web address: "team=mail&city=S%C3%A3o+Paulo".
use crate::Refused;

/// %41 is A, and + is a space.
fn plain(text: &str) -> Result<String, Refused> {
    let mut out = Vec::new();
    let mut at = 0;
    while at < text.len() {
        match text.as_bytes()[at] {
            b'%' => {
                let digits = &text[at + 1..at + 3];
                out.push(u8::from_str_radix(digits, 16).unwrap());
                at += 3;
            }
            byte => {
                out.push(if byte == b'+' { b' ' } else { byte });
                at += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| Refused::LabelNotText)
}

pub fn read(bytes: &[u8]) -> Result<Vec<(String, String)>, Refused> {
    let text = std::str::from_utf8(bytes).map_err(|_| Refused::LabelNotText)?;
    let mut labels = Vec::new();
    for label in text.split('&') {
        let equals = label.find('=').unwrap();
        labels.push((plain(&label[..equals])?, plain(&label[equals + 1..])?));
    }
    Ok(labels)
}

pub fn write(labels: &[(String, String)]) -> String {
    let safe = |text: &str| {
        text.bytes().map(|b| if b.is_ascii_alphanumeric() { char::from(b).to_string() } else { format!("%{b:02x}") }).collect::<String>()
    };
    labels.iter().map(|(key, value)| format!("{}={}", safe(key), safe(value))).collect::<Vec<_>>().join("&")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_labels() {
        let labels = read(b"team=mail&city=S%C3%A3o+Paulo").unwrap();
        assert_eq!(labels, [("team".into(), "mail".into()), ("city".into(), "São Paulo".into())]);
        assert_eq!(read(b"a=%ff"), Err(Refused::LabelNotText));
    }
}
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
mod write;
~~~
~~~rust
mod labels;
mod write;
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    pub priority: u8,
}
~~~
~~~rust
    pub priority: u8,
    pub labels: Vec<(String, String)>,
}
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    Padded,
}
~~~
~~~rust
    Padded,
    LabelNotText,
}
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
            1 | 2 | 3 => 1 << tag,
~~~
~~~rust
            1 | 2 | 3 | 5 => 1 << tag,
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
            _ => job.payload = unsqueeze(bytes)?,
~~~
~~~rust
            5 => job.labels = labels::read(bytes)?,
            _ => job.payload = unsqueeze(bytes)?,
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
priority: 7 }));
~~~
~~~rust
priority: 7, labels: vec![] }));
~~~

<!-- edit: intake/src/write.rs -->
~~~rust
    if squeezed.len() < job.payload.len() { field(4, &squeezed, &mut out) } else { field(2, &job.payload, &mut out) }
    if job.priority > 0 {
        field(3, &[job.priority], &mut out);
~~~
~~~rust
    if squeezed.len() < job.payload.len() {
        field(4, &squeezed, &mut out)
    } else {
        field(2, &job.payload, &mut out)
    }
    if job.priority > 0 {
        field(3, &[job.priority], &mut out);
    }
    if !job.labels.is_empty() {
        field(5, crate::labels::write(&job.labels).as_bytes(), &mut out);
~~~

<!-- edit: intake/src/write.rs -->
~~~rust
            let job = Job { name: "resize".into(), payload: payload.to_vec(), priority: 3 };
~~~
~~~rust
            let job = Job { name: "resize".into(), payload: payload.to_vec(), priority: 3, labels: vec![("a=b".into(), "100 %".into())] };
~~~

<!-- run: cargo test -q -p intake --lib -->

~~~bash
cargo test -q -p intake --lib
~~~

~~~text
$ cargo test -q -p intake --lib

running 11 tests
...........
test result: ok. 11 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
~~~

### Step 2. Don't stop at the first one

Your fuzzer gets an option to save a crash and go on:

<!-- edit: fuzzer/src/main.rs -->
~~~rust
//! fuzzer [--blind] [--seed=N] [--runs=N]: try inputs until one makes the decoder panic.
~~~
~~~rust
//! fuzzer [--blind] [--seed=N] [--runs=N] [--keep=DIR]: try inputs until one makes the decoder panic. With --keep, save it and go on.
~~~

<!-- edit: fuzzer/src/main.rs -->
~~~rust
    let mut reached: Vec<bool> = Vec::new();
~~~
~~~rust
    let mut reached: Vec<bool> = Vec::new();
    let keep = args.iter().find_map(|a| a.strip_prefix("--keep="));
    let mut kept = 0;
~~~

<!-- edit: fuzzer/src/main.rs -->
~~~rust
        });
~~~
~~~rust
        });
        if let (Err(_), Some(directory)) = (&result, keep) {
            kept += 1;
            std::fs::write(format!("{directory}/{kept:05}"), &input).expect("can't save the crash");
            continue;
        }
~~~

<!-- edit: fuzzer/src/main.rs -->
~~~rust
            println!("run {run}: {new} new edges\n  {}", input.escape_ascii());
            corpus.push(input);
        }
    }
    println!("{runs} runs, {:.1?}: no panic. {} edges reached", start.elapsed(), reached.iter().filter(|r| **r).count());
~~~
~~~rust
            if keep.is_none() {
                println!("run {run}: {new} new edges\n  {}", input.escape_ascii());
            }
            corpus.push(input);
        }
    }
    println!("{runs} runs, {:.1?}: {kept} panics. {} edges reached", start.elapsed(), reached.iter().filter(|r| **r).count());
~~~

<!-- run: echo crashes/ >> .gitignore && mkdir -p crashes && ./fuzz.sh --seed=1 --runs=5000000 --keep=crashes && ls crashes | tail -n 1 && for n in 00001 10000 20000; do xxd crashes/$n | head -n 1; done -->

~~~bash
echo crashes/ >> .gitignore
mkdir -p crashes
./fuzz.sh --seed=1 --runs=5000000 --keep=crashes
ls crashes | tail -n 1
for n in 00001 10000 20000; do xxd crashes/$n | head -n 1; done
~~~

~~~text
$ echo crashes/ >> .gitignore
$ mkdir -p crashes
$ ./fuzz.sh --seed=1 --runs=5000000 --keep=crashes
5000000 runs, 9.2s: 23946 panics. 146 edges reached
$ ls crashes | tail -n 1
23946
$ for n in 00001 10000 20000; do xxd crashes/$n | head -n 1; done
00000000: 5359 0105 04c5 b84c 03                   SY.....L.
00000000: 5359 0105 0425 4c3d 11                   SY...%L=.
00000000: 5359 0105 043e 2e4c 3b3d                 SY...>.L;=
~~~

There's your night's work, in ten seconds. Would you like to read them one by one?

### Step 3. Group and shrink

Rust tells a *panic hook* the file and line where it happened. That's the name we give to a bug. For each name, the tool keeps the shortest input that it has seen, and then makes it shorter:

<!-- edit: Cargo.toml -->
~~~toml
members = ["intake", "fuzzer", "versus"]
~~~
~~~toml
members = ["intake", "fuzzer", "versus", "triage"]
~~~

<!-- file: triage/Cargo.toml -->
~~~toml
[package]
name = "triage"
version = "0.1.0"
edition = "2024"

[dependencies]
intake = { path = "../intake" }
~~~

<!-- file: triage/src/main.rs -->
~~~rust
//! triage DIR: which bugs are behind these crashes? One line for each place that panics, and the smallest input for it.
use std::collections::BTreeMap;
use std::panic;
use std::sync::Mutex;

static PLACE: Mutex<String> = Mutex::new(String::new());

/// Where does this input make the decoder panic? None, if it doesn't.
fn place(input: &[u8]) -> Option<String> {
    let result = panic::catch_unwind(|| drop(intake::decode(input)));
    result.is_err().then(|| PLACE.lock().unwrap().clone())
}

/// Take pieces out, first large ones and then small ones, as long as it's still the same bug. Then make the rest plain.
fn smallest(mut input: Vec<u8>, bug: &str) -> Vec<u8> {
    let same = |input: &[u8]| place(input).as_deref() == Some(bug);
    let mut size = input.len().next_power_of_two();
    while size > 0 {
        let (mut at, before) = (0, input.len());
        while at < input.len() {
            let mut less = input.clone();
            less.drain(at..input.len().min(at + size));
            if same(&less) { input = less } else { at += size }
        }
        if size > 1 || input.len() == before {
            size /= 2;
        }
    }
    for at in 0..input.len() {
        let old = std::mem::replace(&mut input[at], b'a');
        if !same(&input) {
            input[at] = old;
        }
    }
    input
}

fn main() {
    panic::set_hook(Box::new(|info| {
        let at = info.location().unwrap();
        *PLACE.lock().unwrap() = format!("{}:{}", at.file(), at.line());
    }));
    let directory = std::env::args().nth(1).expect("which directory?");
    let mut bugs = BTreeMap::<String, (usize, Vec<u8>)>::new();
    for file in std::fs::read_dir(directory).expect("can't read it") {
        let input = std::fs::read(file.unwrap().path()).unwrap();
        if let Some(bug) = place(&input) {
            let entry = bugs.entry(bug).or_insert((0, input.clone()));
            entry.0 += 1;
            if input.len() < entry.1.len() {
                entry.1 = input;
            }
        }
    }
    for (bug, (count, input)) in bugs {
        let before = input.len();
        let small = smallest(input, &bug);
        println!("{count:6} times  {bug}\n        {before} -> {} bytes: {}", small.len(), small.escape_ascii());
    }
}
~~~

At the end, `smallest` tries to turn each byte that's left into an `a`. What stays as it was *has* to be like that.

<!-- run: cargo run -q --release -p triage crashes -->

~~~bash
cargo run -q --release -p triage crashes
~~~

~~~text
$ cargo run -q --release -p triage crashes
   149 times  intake/src/labels.rs:11
        9 -> 9 bytes: SY\x01\x05\x04%a=a
    36 times  intake/src/labels.rs:12
        9 -> 9 bytes: SY\x01\x05\x04%aL=
 23761 times  intake/src/labels.rs:28
        5 -> 5 bytes: SY\x01\x05\x00
~~~

Nearly 24,000 files, and three places. Now you can read them:

- **Line 28**, five bytes: a field 5 with nothing in it. There's no `=`, and `unwrap` panics.
- **Line 11**, `%a=`: after the `%` there's only one more character before the `=`. The code wants two.
- **Line 12**, `%aL`: two characters, but `L` isn't a hexadecimal digit.

Look at the first column, too. One bug has 99 % of the crashes. If you'd taken 20 files at random, you'd probably have seen only that one, and said "it's one bug".

`cargo fuzz tmin` does the same shrinking for libFuzzer's crashes, and `cargo fuzz cmin`, which you've used in lesson 02, does it for a whole corpus.

### Step 4. Rate them

Which comes first? Ask these questions about each one:

| Question | Our three |
|---|---|
| Who can do it? | Anybody who can send a job. If the gateway is in front, then only customers |
| What does it take? | One message of nine bytes. No luck, no timing |
| What do they get? | The task panics. No data is read or changed. If the worker runs all jobs in one process that ends on a panic, all customers wait |
| Can they do it again? | As often as they like. If the queue sends a failed job again, once is enough |
| Is there a way around until it's repaired? | Yes: let the gateway refuse field 5 |

So all three are the same: **bad for availability, harmless for data**. They're one report and not three, because it's one feature, one way in and one afternoon. Compare the bomb from lesson 02: also availability, but it can take the whole machine with it. That one goes first.

Many teams write a number for this, with a system called CVSS. The number helps to sort a thousand reports. It knows nothing about *your* service. The table does.

### Step 5. The obvious repair

Line 11 is easy, isn't it? The text is too short, so check the length:

<!-- edit: intake/src/labels.rs -->
~~~rust
                let digits = &text[at + 1..at + 3];
~~~
~~~rust
                if at + 3 > text.len() {
                    return Err(Refused::BadLabel);
                }
                let digits = &text[at + 1..at + 3];
~~~

<!-- edit: intake/src/labels.rs -->
~~~rust
        let equals = label.find('=').unwrap();
~~~
~~~rust
        let equals = label.find('=').ok_or(Refused::BadLabel)?;
~~~

<!-- edit: intake/src/labels.rs -->
~~~rust
                out.push(u8::from_str_radix(digits, 16).unwrap());
~~~
~~~rust
                out.push(u8::from_str_radix(digits, 16).map_err(|_| Refused::BadLabel)?);
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    LabelNotText,
}
~~~
~~~rust
    LabelNotText,
    BadLabel,
}
~~~

<!-- run: rm crashes/* && ./fuzz.sh --seed=1 --runs=5000000 --keep=crashes && cargo run -q --release -p triage crashes -->

~~~bash
rm crashes/*
./fuzz.sh --seed=1 --runs=5000000 --keep=crashes
cargo run -q --release -p triage crashes
~~~

~~~text
$ rm crashes/*
$ ./fuzz.sh --seed=1 --runs=5000000 --keep=crashes
5000000 runs, 7.9s: 8 panics. 173 edges reached
$ cargo run -q --release -p triage crashes
     8 times  intake/src/labels.rs:14
        10 -> 10 bytes: SY\x01\x05\x05=%a\xce\x83
~~~

It's still there, in the same statement, which is now in line 14! **There were two bugs in one place**, and the more frequent one was hiding the other. Look at the input: after the `%` comes a character that isn't ASCII. In UTF-8 it has several bytes, and `&text[..]` may not cut through the middle of a character. Rust panics rather than give you half a letter.

So "same place, same bug" was wrong here. That's why the last step of triage comes after the repair: **run it again.**

The real mistake was to cut *text* where the format speaks of *bytes*. Work with bytes, and all three reasons are gone at once:

<!-- edit: intake/src/labels.rs -->
~~~rust
                if at + 3 > text.len() {
                    return Err(Refused::BadLabel);
                }
                let digits = &text[at + 1..at + 3];
                out.push(u8::from_str_radix(digits, 16).map_err(|_| Refused::BadLabel)?);
                at += 3;
~~~
~~~rust
                let digit = |at: usize| text.as_bytes().get(at).and_then(|&b| char::from(b).to_digit(16)).ok_or(Refused::BadLabel);
                out.push((digit(at + 1)? * 16 + digit(at + 2)?) as u8);
                at += 3;
~~~

And what the triage has found becomes a test, with the small inputs:

<!-- edit: intake/src/labels.rs -->
~~~rust
        assert_eq!(read(b"a=%ff"), Err(Refused::LabelNotText));
    }
~~~
~~~rust
        assert_eq!(read(b"a=%ff"), Err(Refused::LabelNotText));
    }

    #[test]
    fn refuses_labels_that_are_not_whole() {
        for bad in ["", "a", "%a=a", "a=%", "a=%aL", "a=%é", "a=%aé", "a=%+5"] {
            assert_eq!(read(bad.as_bytes()), Err(Refused::BadLabel), "{bad}");
        }
    }
~~~

<!-- run: cargo test -q -p intake --lib && rm -f crashes/* && ./fuzz.sh --seed=1 --runs=5000000 --keep=crashes -->

~~~bash
cargo test -q -p intake --lib
rm -f crashes/*
./fuzz.sh --seed=1 --runs=5000000 --keep=crashes
~~~

~~~text
$ cargo test -q -p intake --lib

running 12 tests
............
test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s

$ rm -f crashes/*
$ ./fuzz.sh --seed=1 --runs=5000000 --keep=crashes
5000000 runs, 7.6s: 0 panics. 169 edges reached
~~~

## Break it

How much does the shrinking depend on "in the same place"? Let the tool accept *any* panic, and give it the first version of the labels again:

<!-- run: rm -rf /tmp/slip && mkdir /tmp/slip && cp -r Cargo.toml Cargo.lock intake fuzzer versus triage /tmp/slip && { sed -i "s/let digit = .*/let digits = \&text[at + 1..at + 3];/; s/out.push((digit(at + 1).*/out.push(u8::from_str_radix(digits, 16).unwrap());/; s/find('=').ok_or(Refused::BadLabel)?/find('=').unwrap()/" /tmp/slip/intake/src/labels.rs; } && mkdir /tmp/slip/crashes && printf 'SY\001\005\020team=mail&x=1%%2z' > /tmp/slip/crashes/one && (cd /tmp/slip && cargo run -q --release -p triage crashes) && sed -i 's/place(input).as_deref() == Some(bug)/place(input).is_some()/' /tmp/slip/triage/src/main.rs && (cd /tmp/slip && cargo run -q --release -p triage crashes) -->

~~~bash
rm -rf /tmp/slip && mkdir /tmp/slip && cp -r Cargo.toml Cargo.lock intake fuzzer versus triage /tmp/slip
sed -i "s/let digit = .*/let digits = \&text[at + 1..at + 3];/; s/out.push((digit(at + 1).*/out.push(u8::from_str_radix(digits, 16).unwrap());/; s/find('=').ok_or(Refused::BadLabel)?/find('=').unwrap()/" /tmp/slip/intake/src/labels.rs
mkdir /tmp/slip/crashes && printf 'SY\001\005\020team=mail&x=1%%2z' > /tmp/slip/crashes/one
(cd /tmp/slip && cargo run -q --release -p triage crashes)
sed -i 's/place(input).as_deref() == Some(bug)/place(input).is_some()/' /tmp/slip/triage/src/main.rs
(cd /tmp/slip && cargo run -q --release -p triage crashes)
~~~

~~~text
$ rm -rf /tmp/slip && mkdir /tmp/slip && cp -r Cargo.toml Cargo.lock intake fuzzer versus triage /tmp/slip
$ sed -i "s/let digit = .*/let digits = \&text[at + 1..at + 3];/; s/out.push((digit(at + 1).*/out.push(u8::from_str_radix(digits, 16).unwrap());/; s/find('=').ok_or(Refused::BadLabel)?/find('=').unwrap()/" /tmp/slip/intake/src/labels.rs
$ mkdir /tmp/slip/crashes && printf 'SY\001\005\020team=mail&x=1%%2z' > /tmp/slip/crashes/one
$ (cd /tmp/slip && cargo run -q --release -p triage crashes)
     1 times  intake/src/labels.rs:12
        21 -> 21 bytes: SY\x01\x05\x10aaaa=aaaaaaaa%az
$ sed -i 's/place(input).as_deref() == Some(bug)/place(input).is_some()/' /tmp/slip/triage/src/main.rs
$ (cd /tmp/slip && cargo run -q --release -p triage crashes)
warning: unused variable: `bug`
  --> triage/src/main.rs:15:33
   |
15 | fn smallest(mut input: Vec<u8>, bug: &str) -> Vec<u8> {
   |                                 ^^^ help: if this is intentional, prefix it with an underscore: `_bug`
   |
   = note: `#[warn(unused_variables)]` (part of `#[warn(unused)]`) on by default

     1 times  intake/src/labels.rs:12
        21 -> 21 bytes: SY\x01\x05\x10aaaaaaaaaaaaaaaa
~~~

The second answer is shorter, and it's *wrong*. While it was shrinking, the input has slipped from one bug into another one. The report would name line 12 and show an input that never gets there. This is called **slippage**, and it happens with real tools, too. So always run the small input again, and look at where it breaks.

## Check it

1. Two crashes have different places. Are they two bugs?
2. The old code used `u8::from_str_radix`. The test above has `%+5`. What did the old code make of it, and why would no fuzzer have told you?
3. A crash happens once in a night, and when you run the same input again, nothing happens. Do you throw it away?

<details><summary>Answers</summary>

1. Not always. If one function gets a wrong length, then all its callers may break, each in its own line. One repair closes them all. That's why you look for the *cause* and don't stop at the place.
2. `from_str_radix` accepts a sign, so `+5` is 5. No panic, only a second way to write the same label. After the last lesson, you know why that's not harmless. A round trip doesn't see it either, because `write` never writes a `+` there. You only find it if you read the documentation, or compare with a second decoder.
3. No. The code depends on something that isn't in the input: time, another thread, memory that was never set, or what an earlier input has left behind. These are often the worst ones. Keep the input, and write down what else you know.

</details>

**Explain it:** Why do we group by place, and when does that go wrong? What does it tell you if a byte of the smallest input can't be replaced? How would you explain to a product manager that the bug with 36 crashes is as urgent as the one with 23,761?

**Read.** Andreas Zeller and others, [*The Fuzzing Book*, the chapter on reducing failure-inducing inputs](https://www.fuzzingbook.org/html/Reducer.html). Your `smallest` is a simple form of what's called *delta debugging* there.
