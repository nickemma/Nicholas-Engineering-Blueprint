# 01 Only readings leave

## The problem

A machine sends this:

~~~json
{"machine":"press-01","kind":"pressure","value":71.4,"at":1767000000}
~~~

That may leave. But what about this one?

~~~json
{"machine":"press-01","kind":"pressure","value":71.4,"at":1767000000,"note":"step 4: 210 degrees for 90 s"}
~~~

A list of bad words won't help you: there are more bad messages than you can think of. And if your guard copies what it doesn't know, you've built a very careful letterbox.

## The mental model

- **Say what's allowed, and refuse the rest.** One form. Four fields. A list of machines, three kinds, a range for each value.
- **Don't clean a message. Read it, throw it away, and write a new one.** If not one byte of the old message is in the new one, then nothing can travel along that you've overlooked.
- **After reading, there's no text left.** A reading is a machine's *place on our list*, a kind, and a number. Where would you hide a sentence in that?
- **Be strict, even when it's not needed.** Two programs that read the same strange message differently are a hole. You've seen that in [Two parsers, one message](../../02-finding-bugs/lessons/03-two-parsers-one-message.md). So we refuse whatever has more than one way to be read.

## The pattern

Bytes → a strict reader → a value that can only hold good things → a writer that knows nothing about the bytes.

## Build it

### Step 1. The reader

<!-- file: Cargo.toml -->
~~~toml
[package]
name = "guard"
version = "0.1.0"
edition = "2024"

[profile.release]
panic = "abort"           # when in doubt, stop
overflow-checks = true
~~~

There's no JSON library. It would accept far more than we want: exponents, escapes, nested lists, the same field twice. Ours accepts one form, and it's short enough to read in one sitting.

<!-- file: src/lib.rs -->
~~~rust
//! What may leave the factory: readings, and nothing else.

/// Which machines there are. A name that isn't on this list doesn't leave.
pub struct Machines(Vec<String>);

impl Machines {
    pub fn new(list: &str) -> Result<Machines, No> {
        let names: Vec<String> = list.strip_suffix('\n').unwrap_or(list).split('\n').map(str::to_string).collect();
        let good = |n: &String| (4..=16).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        let twice = (1..names.len()).any(|i| names[..i].contains(&names[i]));
        if twice || names.len() > 300 || !names.iter().all(good) {
            return Err(No("the list of machines is strange"));
        }
        Ok(Machines(names))
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Pressure,
    Speed,
    Temperature,
}

impl Kind {
    pub const ALL: [Kind; 3] = [Kind::Pressure, Kind::Speed, Kind::Temperature];

    fn name(self) -> &'static str {
        match self {
            Kind::Pressure => "pressure",
            Kind::Speed => "speed",
            Kind::Temperature => "temperature",
        }
    }
    /// The smallest and the largest value that makes sense, in tenths.
    pub fn range(self) -> (i32, i32) {
        match self {
            Kind::Pressure => (0, 4_000),
            Kind::Speed => (0, 60_000),
            Kind::Temperature => (-400, 9_000),
        }
    }
}

/// All that's left of a message. There's no text in it, so there's no place in which one could hide.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Reading {
    machine: u16, // its place on the list
    kind: Kind,
    tenths: i32,
}

/// Why a message doesn't leave.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct No(pub &'static str);

pub const LONGEST: usize = 200;

struct Text<'a>(&'a [u8]);

impl<'a> Text<'a> {
    fn spaces(&mut self) {
        while let [b' ', rest @ ..] = self.0 {
            self.0 = rest;
        }
    }
    fn sign(&mut self, sign: u8) -> Result<(), No> {
        self.spaces();
        match self.0 {
            [first, rest @ ..] if *first == sign => {
                self.0 = rest;
                Ok(())
            }
            _ => Err(No("this isn't the form that we've agreed on")),
        }
    }
    fn word(&mut self) -> Result<&'a [u8], No> {
        self.sign(b'"')?;
        let end = self.0.iter().position(|&b| b == b'"').ok_or(No("a text without an end"))?;
        let (word, rest) = self.0.split_at(end);
        self.0 = &rest[1..];
        if word.iter().all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') {
            Ok(word)
        } else {
            Err(No("a strange letter in a text"))
        }
    }
    /// A number like -12 or 71.25, in thousandths, so nothing is lost. No 7e1, no 007, no 1. and no more than three digits after the point.
    fn number(&mut self) -> Result<i64, No> {
        self.spaces();
        let minus = matches!(self.0, [b'-', ..]);
        if minus {
            self.0 = &self.0[1..];
        }
        let whole = self.digits(10)?;
        if whole.len() > 1 && whole[0] == b'0' {
            return Err(No("a number that begins with 0"));
        }
        let mut after: &[u8] = b"";
        if let [b'.', rest @ ..] = self.0 {
            self.0 = rest;
            after = self.digits(3)?;
        }
        let all = whole.iter().chain(after).fold(0, |n, digit| n * 10 + i64::from(digit - b'0'));
        let thousandths = all * [1000, 100, 10, 1][after.len()];
        Ok(if minus { -thousandths } else { thousandths })
    }
    fn digits(&mut self, most: usize) -> Result<&'a [u8], No> {
        let end = self.0.iter().position(|b| !b.is_ascii_digit()).unwrap_or(self.0.len());
        let (digits, rest) = self.0.split_at(end);
        self.0 = rest;
        if (1..=most).contains(&digits.len()) { Ok(digits) } else { Err(No("a number that we don't take")) }
    }
}

/// Reads one message. `now` is our own clock: a reading has to be from the last minute.
pub fn read(line: &[u8], machines: &Machines, now: i64) -> Result<Reading, No> {
    if line.len() > LONGEST {
        return Err(No("too long"));
    }
    let mut text = Text(line);
    let (mut machine, mut kind, mut value, mut at) = (None, None, None, None);
    text.sign(b'{')?;
    loop {
        let name = text.word()?;
        text.sign(b':')?;
        let twice = match name {
            b"machine" => {
                let word = text.word()?;
                let place = machines.0.iter().position(|m| m.as_bytes() == word).ok_or(No("we don't know this machine"))?;
                machine.replace(place as u16).is_some()
            }
            b"kind" => {
                let word = text.word()?;
                kind.replace(Kind::ALL.into_iter().find(|k| k.name().as_bytes() == word).ok_or(No("we don't know this kind"))?).is_some()
            }
            b"value" => value.replace(text.number()?).is_some(),
            b"at" => at.replace(text.number()?).is_some(),
            _ => return Err(No("a field that nobody has agreed on")),
        };
        if twice {
            return Err(No("a field is there twice"));
        }
        text.spaces();
        match text.0 {
            [b',', rest @ ..] => text.0 = rest,
            [b'}'] => break,
            _ => return Err(No("something after the end")),
        }
    }
    let (Some(machine), Some(kind), Some(value), Some(at)) = (machine, kind, value, at) else {
        return Err(No("a field is missing"));
    };
    if at % 1000 != 0 || !(now - 60..=now + 5).contains(&(at / 1000)) {
        return Err(No("not from the last minute"));
    }
    let (least, most) = kind.range();
    if !(i64::from(least) * 100..=i64::from(most) * 100).contains(&value) {
        return Err(No("a value that can't be"));
    }
    let tenths = (value + 50).div_euclid(100) as i32;
    Ok(Reading { machine, kind, tenths })
}

impl Reading {
    /// Writes it anew. The time is ours. Not one byte is copied from the message.
    pub fn write(&self, at: i64, machines: &Machines) -> String {
        let (sign, t) = (if self.tenths < 0 { "-" } else { "" }, self.tenths.unsigned_abs());
        format!(
            "{{\"at\":{at},\"machine\":\"{}\",\"kind\":\"{}\",\"value\":{sign}{}.{}}}\n",
            machines.0[self.machine as usize],
            self.kind.name(),
            t / 10,
            t % 10
        )
    }
}
~~~

Read it like somebody who wants to get past it. Some places are worth a stop:

- `Reading` can't be made outside of this file: its fields are private. The only way to get one is `read`.
- `word` accepts no backslash. So `"pr\u0065ss-01"`, which is the same text for a JSON library, isn't one for us.
- `number` calculates in whole thousandths. There's no floating point here, so there's no `NaN`, no infinity, and nothing that's rounded without anybody knowing.
- `[b'}'] => break` means: a brace, **and then nothing**. Not even a space.
- The time in the message is only checked. What we write is our own time.
- `Machines::new` refuses a list that looks strange. A guard without a good list doesn't start.

### Step 2. A program to try it

<!-- file: src/bin/try.rs -->
~~~rust
//! try LIST NOW: reads messages from the standard input, one per line, and says what the guard makes of each.
use std::error::Error;
use std::io::{BufRead, Write, stdin, stdout};

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().collect();
    let [_, list, now] = &args[..] else { return Err("try LIST NOW".into()) };
    let machines = guard::Machines::new(&std::fs::read_to_string(list)?).map_err(|no| no.0)?;
    let now = now.parse()?;
    let mut out = stdout().lock();
    for line in stdin().lock().split(b'\n') {
        match guard::read(&line?, &machines, now) {
            Ok(reading) => write!(out, "yes {}", reading.write(now, &machines))?,
            Err(no) => writeln!(out, "no  {}", no.0)?,
        }
    }
    Ok(())
}
~~~

<!-- run: printf '%s\n' '{"machine":"press-01","kind":"pressure","value":71.25,"at":1767000000}' '{ "at" : 1766999990 , "value" : 0 , "machine" : "pump-04" , "kind" : "speed" }' '{"machine":"press-01","kind":"pressure","value":71.25,"at":1767000000,"note":"step 4"}' '{"machine":"press-01","kind":"pressure","value":71.25,"at":1767000000} step 4' '{"machine":"step-4-210-degrees","kind":"pressure","value":71.25,"at":1767000000}' > messages.txt && cargo run -q --release --bin try -- machines.txt 1767000000 < messages.txt -->

~~~bash
printf '%s\n' '{"machine":"press-01","kind":"pressure","value":71.25,"at":1767000000}' \
    '{ "at" : 1766999990 , "value" : 0 , "machine" : "pump-04" , "kind" : "speed" }' \
    '{"machine":"press-01","kind":"pressure","value":71.25,"at":1767000000,"note":"step 4"}' \
    '{"machine":"press-01","kind":"pressure","value":71.25,"at":1767000000} step 4' \
    '{"machine":"step-4-210-degrees","kind":"pressure","value":71.25,"at":1767000000}' > messages.txt
cargo run -q --release --bin try -- machines.txt 1767000000 < messages.txt
~~~

~~~text
$ printf '%s\n' '{"machine":"press-01","kind":"pressure","value":71.25,"at":1767000000}' \
    '{ "at" : 1766999990 , "value" : 0 , "machine" : "pump-04" , "kind" : "speed" }' \
    '{"machine":"press-01","kind":"pressure","value":71.25,"at":1767000000,"note":"step 4"}' \
    '{"machine":"press-01","kind":"pressure","value":71.25,"at":1767000000} step 4' \
    '{"machine":"step-4-210-degrees","kind":"pressure","value":71.25,"at":1767000000}' > messages.txt
$ cargo run -q --release --bin try -- machines.txt 1767000000 < messages.txt
yes {"at":1767000000,"machine":"press-01","kind":"pressure","value":71.3}
yes {"at":1767000000,"machine":"pump-04","kind":"speed","value":0.0}
no  a field that nobody has agreed on
no  something after the end
no  we don't know this machine
~~~

The first two look different, but what we write always has the same form. In the last one, somebody has tried to hide the text in the machine's name.

### Step 3. Write down what must never leave

<!-- file: tests/reader.rs -->
~~~rust
use guard::{Machines, No, read};

const NOW: i64 = 1_767_000_000;

fn say(line: &str) -> Result<String, No> {
    let machines = Machines::new("press-01\noven-02\n").unwrap();
    read(line.as_bytes(), &machines, NOW).map(|reading| reading.write(NOW, &machines))
}

fn value(value: &str) -> Result<String, No> {
    say(&format!(r#"{{"machine":"oven-02","kind":"temperature","value":{value},"at":{NOW}}}"#))
}

#[test]
fn a_reading_is_written_anew() {
    let ours = "{\"at\":1767000000,\"machine\":\"press-01\",\"kind\":\"pressure\",\"value\":71.3}\n";
    for theirs in [
        r#"{"machine":"press-01","kind":"pressure","value":71.3,"at":1767000000}"#,
        r#"{ "at" : 1766999990 , "value" : 71.25 , "kind" : "pressure" , "machine" : "press-01" }"#,
    ] {
        assert_eq!(say(theirs).unwrap(), ours);
    }
}

#[test]
fn numbers_have_one_form() {
    for (theirs, ours) in
        [("0", "0.0"), ("-0", "0.0"), ("-0.04", "0.0"), ("-39.96", "-40.0"), ("899.949", "899.9"), ("7.05", "7.1"), ("-7.05", "-7.0")]
    {
        assert!(value(theirs).unwrap().contains(&format!(r#""value":{ours}}}"#)), "{theirs}");
    }
    for theirs in ["7e1", "007", "+7", "1.", ".5", "-", "0x7", "NaN", "\"7\"", "900.001", "-40.001", "9999999999", "10000000000", "1.0000"]
    {
        assert!(value(theirs).is_err(), "{theirs}");
    }
}

#[test]
fn everything_else_stays_here() {
    let good = r#"{"machine":"press-01","kind":"pressure","value":71.3,"at":1767000000}"#;
    for (from, to, why) in [
        ("press-01", "press-09", "we don't know this machine"),
        ("press-01", "PRESS-01", "a strange letter in a text"),
        ("press-01", r"pr\u0065ss-01", "a strange letter in a text"),
        ("\"pressure\"", "\"recipe\"", "we don't know this kind"),
        ("71.3", "71.3,\"note\":\"hello\"", "a field that nobody has agreed on"),
        ("71.3", "71.3,\"value\":71.4", "a field is there twice"),
        (",\"at\":1767000000", "", "a field is missing"),
        ("1767000000", "1766999939", "not from the last minute"),
        ("1767000000", "1767000006", "not from the last minute"),
        ("1767000000", "1767000000.5", "not from the last minute"),
        ("}", "}}", "something after the end"),
        ("}", "} ", "something after the end"),
        ("{", "[", "this isn't the form that we've agreed on"),
        ("71.3", "[71.3]", "a number that we don't take"),
        ("71.3", "400.1", "a value that can't be"),
        ("{", &format!("{{{}", " ".repeat(200)), "too long"),
    ] {
        assert_eq!(say(&good.replacen(from, to, 1)), Err(No(why)), "{to}");
    }
    assert!(say(good).is_ok());
}

#[test]
fn a_strange_list_is_no_list() {
    for list in ["", "press-01\n\n", "press 01", "press-01\r\n", "a", "a-name-that-is-too-long", "press-01\npress-01"] {
        assert!(Machines::new(list).is_err(), "{list:?}");
    }
}
~~~

<!-- run: set -o pipefail && cargo test -q --test reader 2>&1 | tail -4 && cargo clippy -q --all-targets -- -D warnings -->

~~~bash
cargo test -q --test reader 2>&1 | tail -4
cargo clippy -q --all-targets -- -D warnings
~~~

~~~text
$ cargo test -q --test reader 2>&1 | tail -4
running 4 tests
....
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

$ cargo clippy -q --all-targets -- -D warnings
~~~

Look at `everything_else_stays_here`. It takes one good message and changes one thing each time. That way you know *why* it was refused. If you write bad messages from scratch, they're often refused for another reason than the one you had in mind, and your test is worth nothing.

## Break it

Take the check for doubled fields away:

<!-- run: sed -i.bak 's/        if twice {/        if false \&\& twice {/' src/lib.rs && echo '{"machine":"press-01","kind":"pressure","value":71,"value":399,"at":1767000000}' | cargo run -q --release --bin try -- machines.txt 1767000000 && python3 -c 'import json; print(json.loads("{\"value\":71,\"value\":399}"))' && mv src/lib.rs.bak src/lib.rs && touch src/lib.rs -->

~~~bash
sed -i.bak 's/        if twice {/        if false \&\& twice {/' src/lib.rs
echo '{"machine":"press-01","kind":"pressure","value":71,"value":399,"at":1767000000}' | cargo run -q --release --bin try -- machines.txt 1767000000
python3 -c 'import json; print(json.loads("{\"value\":71,\"value\":399}"))'
mv src/lib.rs.bak src/lib.rs && touch src/lib.rs
~~~

~~~text
$ sed -i.bak 's/        if twice {/        if false \&\& twice {/' src/lib.rs
$ echo '{"machine":"press-01","kind":"pressure","value":71,"value":399,"at":1767000000}' | cargo run -q --release --bin try -- machines.txt 1767000000
yes {"at":1767000000,"machine":"press-01","kind":"pressure","value":399.0}
$ python3 -c 'import json; print(json.loads("{\"value\":71,\"value\":399}"))'
{'value': 399}
$ mv src/lib.rs.bak src/lib.rs && touch src/lib.rs
~~~

Ours and Python take the last one. Others take the first. If a program behind the guard sees another value than the guard has checked, the check was for nothing. Here, it's not that bad, because we write the message anew. But "not that bad because of something else" is how holes get old. So: refuse it.

## Check it

1. Why does the guard check the time of a message, if it writes its own time anyway?
2. A colleague wants the log line `refused: {"machine":"press-01","note":"..."}` so that they can find mistakes faster. The log is read in the office. What do you say?
3. Why does `LONGEST` exist, if the reader stops at the first strange thing?

<details><summary>Answers</summary>

1. An old message could be a recording that somebody plays again, or a queue that has been stuck for an hour. In both cases, "71 bar, now" would be a lie. And a field that can hold anything is a hiding place, even if we don't pass it on: it's better to know that somebody tries.
2. No. The log would be a second way out, with whatever text the sender likes. The guard's log stays on the high side, and it says *why* and *how many*, never *what*.
3. For the work before that. Without it, somebody can send a gigabyte of spaces, and we'd read them all. It will also tell us in lesson 03 how much to read when no newline comes.

</details>

**Explain it:** To a manager who asks why you don't just use a JSON library and remove the bad fields.

Commit your work.

**Read.** [Parse, don't validate](https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/). The examples are in Haskell, but you'll recognise `Reading`.
