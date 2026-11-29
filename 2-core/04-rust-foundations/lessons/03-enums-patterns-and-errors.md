# 03 Enums, patterns, and errors

> Module: Rust foundations · Time: ~5 h · Builds on: 02

## The problem

Switchyard's configuration says things like `timeout = "250ms"`. Somebody will write `"250"`, `"2h"`, `""`, or a number so large that multiplying it by 60 doesn't fit. In Go, `strconv` hands you an `error` you're free to ignore, and the overflow wraps around silently: a timeout of a billion minutes becomes a few seconds. In Python, the bad value travels until something far away raises an exception.

A parser for `klog`'s data plane has to do better on three counts. Every way the input can be wrong needs a name the caller can act on. The caller mustn't be able to ignore a failure by accident. And arithmetic that doesn't fit must be an error, not a wrong answer. Rust's enums give you the first two, and checked arithmetic the third.

## The mental model

~~~text
 enum ParseError {               a value is exactly ONE of these variants,
     Empty,                      and each variant can carry its own data
     MissingUnit(String),
     UnknownUnit(String),        size: big enough for the largest variant,
     BadNumber(String),          plus a tag saying which one it is
 }

 Result<Duration, ParseError>    the standard library's enum for "it worked, or it didn't":
     Ok(Duration)                    the answer
     Err(ParseError)                 why not

 let n = number.parse()?;        ? = if it's Err, return that error from this function now;
                                     if it's Ok, take the value out and carry on
~~~

## The pattern

**Errors are values with types.** A function that can fail returns `Result<T, E>`, with an error enum `E` that names each way it can fail. Callers `match` on the variants they care about, and pass the rest up with `?`. Arithmetic on untrusted input uses the `checked_` methods, which return `None` instead of overflowing.

## Build it

### Step 1: Structs and enums

You've used two standard types, `Option` and `String`. Now define your own. Create `drills/enums.rs`:

<!-- file: drills/enums.rs -->
~~~rust
struct Job {
    id: u64,
    state: JobState,
}

enum JobState {
    Queued,
    Running { worker: u32 },
    Failed(String),
}

impl Job {
    fn describe(&self) -> String {
        match &self.state {
            JobState::Queued => format!("job {} is waiting", self.id),
            JobState::Running { worker } => format!("job {} runs on worker {worker}", self.id),
            JobState::Failed(reason) => format!("job {} failed: {reason}", self.id),
        }
    }
}

fn main() {
    let jobs = [
        Job { id: 1, state: JobState::Queued },
        Job { id: 2, state: JobState::Running { worker: 7 } },
        Job { id: 3, state: JobState::Failed(String::from("disk full")) },
    ];
    for job in &jobs {
        println!("{}", job.describe());
    }
}
~~~

~~~bash
bash drills/run.sh drills/enums.rs
~~~

<!-- run: bash drills/run.sh drills/enums.rs | grep -qx 'job 3 failed: disk full' -->

~~~text
job 1 is waiting
job 2 runs on worker 7
job 3 failed: disk full
~~~

- A **struct** groups named fields: every `Job` has an `id` **and** a `state`. You make one with `Job { id: 1, state: ... }`, and read a field with `job.id`.
- An **enum** is one of several **variants**: a `JobState` is `Queued` **or** `Running` **or** `Failed`, never two at once. Each variant can carry different data: none, named fields (`Running { worker: u32 }`), or unnamed ones (`Failed(String)`). Go has no type like this; you'd use a status field plus fields that are only meaningful for some statuses, and nothing stops you reading the wrong one.
- `impl Job { ... }` attaches **methods** to `Job`. `&self` means the method borrows the job it's called on, as in lesson 02: `job.describe()` reads the job and gives it back.
- In `match &self.state`, each arm's pattern both picks the variant and binds its data: `Running { worker }` names the field `worker` for that arm. You can only reach a variant's data inside an arm that matched it.
- `format!` works like `println!` but returns a `String` instead of printing.
- `for job in &jobs` borrows each job in turn. Without the `&`, the loop would move the jobs out of the array.

### Step 2: Result and the `?` operator

`Result<T, E>` is the enum for operations that can fail: `Ok(value)` or `Err(error)`. Turning text into a number can fail, so `"21".parse()` returns a `Result`. Create `drills/results.rs`:

<!-- file: drills/results.rs -->
~~~rust
use std::num::ParseIntError;

fn double(text: &str) -> Result<u64, ParseIntError> {
    let n: u64 = text.parse()?;
    Ok(n * 2)
}

fn main() {
    for input in ["21", "abc", "-5"] {
        match double(input) {
            Ok(value) => println!("{input:>4} -> {value}"),
            Err(err) => println!("{input:>4} -> error: {err}"),
        }
    }
    let n: u64 = "abc".parse().unwrap();
    println!("never printed: {n}");
}
~~~

~~~bash
bash drills/run.sh drills/results.rs
~~~

<!-- run: bash drills/run.sh drills/results.rs 2>&1 | grep -qF 'called `Result::unwrap()` on an `Err` value' -->

~~~text
  21 -> 42
 abc -> error: invalid digit found in string
  -5 -> error: invalid digit found in string

thread 'main' (64) panicked at drills/results.rs:15:32:
called `Result::unwrap()` on an `Err` value: ParseIntError { kind: InvalidDigit }
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace
~~~

- `use std::num::ParseIntError;` brings a name from the standard library into scope, like Go's `import`.
- `text.parse()` can produce many types. `let n: u64` tells it which one, so it knows `"-5"` is invalid: `u64` has no minus sign.
- `?` after an expression that returns a `Result` means: if it's `Err`, **return that error from `double` right now**; if it's `Ok`, give me the value. That's Go's `if err != nil { return err }` in one character. It only works in a function that itself returns a `Result` (or an `Option`).
- `{input:>4}` right-aligns the input in four columns.
- `.unwrap()` on an `Err` **panics**. The program stops with exit code 101 and the message, and the last line never runs. Use `unwrap` only where failure is a bug, such as in a test. The parser below never calls it.

You can't use the `u64` inside a `Result` without deciding what happens on `Err`: by matching, by `?`, or by visibly choosing to `unwrap`. Ignoring an error is not one of the choices.

### Step 3: Overflow is a wrong answer, not an error

Before writing the parser, see the third problem from the top of the lesson. Create `drills/overflow.rs`:

<!-- file: drills/overflow.rs -->
~~~rust
fn minutes_to_seconds(minutes: u64) -> u64 {
    minutes * 60
}

fn main() {
    let minutes: u64 = std::env::args()
        .nth(1)
        .unwrap_or(String::from("3"))
        .parse()
        .unwrap();
    println!("{minutes} minutes = {} seconds", minutes_to_seconds(minutes));
}
~~~

`std::env::args()` is the command-line arguments; `.nth(1)` is the first one after the program's name, an `Option<String>`, and `.unwrap_or(...)` supplies `"3"` when there isn't one. Run it with a small number, then with a huge one:

~~~bash
bash drills/run.sh drills/overflow.rs
target/drills/overflow 307445734561825861
~~~

<!-- run: bash drills/run.sh drills/overflow.rs | grep -qx '3 minutes = 180 seconds' && ! target/drills/overflow 307445734561825861 2>/dev/null -->

~~~text
3 minutes = 180 seconds

thread 'main' (94) panicked at drills/overflow.rs:2:5:
attempt to multiply with overflow
~~~

A `u64` holds at most 18,446,744,073,709,551,615, and 60 times that number doesn't fit. A debug build checks every arithmetic operation and panics. Now build it the way you'd ship it, with optimisations (`-O`), and run it again:

~~~bash
rustc --edition=2024 -O -o target/drills/overflow-release drills/overflow.rs
target/drills/overflow-release 307445734561825861
~~~

<!-- run: rustc --edition=2024 -O -o target/drills/overflow-release drills/overflow.rs && target/drills/overflow-release 307445734561825861 | grep -qx '307445734561825861 minutes = 44 seconds' -->

~~~text
307445734561825861 minutes = 44 seconds
~~~

No panic: an optimised build skips the check for speed, and the multiplication **wraps** around, past the maximum and back from zero. The answer is confidently wrong, the bug from the top of the lesson. The fix is to ask for the check yourself: `minutes.checked_mul(60)` returns `Some(product)`, or `None` if it doesn't fit, in every build. The parser will use that.

### Step 4: A typed error for the parser

The parser lives in the library. Create `src/duration.rs` with its error type, and the start of `parse`:

<!-- file: src/duration.rs -->
~~~rust
use std::fmt;
use std::time::Duration;

/// Everything that can be wrong with a duration's text.
#[derive(Debug, PartialEq, Eq)]
pub enum ParseError {
    Empty,
    MissingUnit(String),
    UnknownUnit(String),
    BadNumber(String),
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ParseError::Empty => write!(f, "duration is empty"),
            ParseError::MissingUnit(text) => {
                write!(f, "duration {text:?} has no unit (use ms, s or m)")
            }
            ParseError::UnknownUnit(unit) => write!(f, "unknown unit {unit:?} (use ms, s or m)"),
            ParseError::BadNumber(number) => write!(f, "{number:?} is not a whole number in range"),
        }
    }
}

impl std::error::Error for ParseError {}

/// Parses a whole number followed by a unit: ms, s or m.
pub fn parse(text: &str) -> Result<Duration, ParseError> {
    let text = text.trim();
    if text.is_empty() {
        return Err(ParseError::Empty);
    }
    todo!("split {text:?} into a number and a unit")
}
~~~

Add it to `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod duration;
~~~

There's a lot in the error type, so take it a line at a time:

- `/// ...` is a **doc comment**: documentation attached to the item below it, which `cargo doc` turns into web pages.
- `#[derive(Debug, PartialEq, Eq)]` asks the compiler to write three standard abilities for you: `Debug` printing with `{:?}`, and comparison with `==`, which `assert_eq!` needs in the tests.
- `impl fmt::Display for ParseError` writes the message a **user** reads, the text `{}` prints. It's a **trait** implementation: `Display` is a standard behaviour that many types provide in their own way, and `println!` uses it. Lesson 04 is about traits. For now, the shape is always the same: one `fmt` method that `write!`s text to a formatter.
- `{text:?}` prints the string with quotes, so an empty or space-padded input is visible in the message.
- `impl std::error::Error for ParseError {}` marks it as a proper error type. The empty braces mean the defaults are enough.
- In `parse`, `text.trim()` makes a new borrowed `&str` without the leading and trailing spaces, under the same name. Reusing a name like this is called **shadowing**.
- `todo!()` compiles anywhere and panics if it runs. It lets you build the rest before this part is finished.

~~~bash
cargo build
~~~

<!-- run: cargo build --quiet -->

It compiles. The parser just can't parse yet.

### Step 5: Finish the parser

**Your turn.** Replace the `todo!` so that `parse`:

- splits the text at the first character that isn't a digit: `"250ms"` becomes `"250"` and `"ms"`. No such character means `MissingUnit`, holding the whole text;
- turns the digits into a `u64`. If that fails (`"ms"` has no digits, and `"-5s"` starts with a minus), it's `BadNumber`, holding the digits part;
- returns `Duration::from_millis(n)` for `ms`, `Duration::from_secs(n)` for `s`, and for `m`, seconds times 60 with `checked_mul`, where overflow is `BadNumber`. Any other unit is `UnknownUnit`.

Then add the tests in the answer below to the end of the file, and make them pass.

<details>
<summary>Hint 1</summary>

`text.find(|c: char| !c.is_ascii_digit())` returns the byte position of the first non-digit as an `Option<usize>`. The `|c: char| ...` part is a **closure**, a small function written inline (lesson 04 covers these). `text.split_at(i)` returns the two halves as a pair: `let (number, unit) = text.split_at(i);`.

</details>

<details>
<summary>Hint 2</summary>

You have an `Option` where you need a `Result`: `.ok_or_else(|| SomeError)` turns `None` into `Err(SomeError)`, and then `?` works. `.map_err(|_| SomeError)` replaces the error inside a `Result`; `|_|` ignores the original. You can `match` on a `&str` directly: `match unit { "ms" => ..., other => ... }`. `checked_mul` gives an `Option`; `.map(Duration::from_secs)` converts what's inside a `Some`.

</details>

<details>
<summary>The answer</summary>

This is the whole file, with the tests at the end:

<!-- file: src/duration.rs -->
~~~rust
use std::fmt;
use std::time::Duration;

/// Everything that can be wrong with a duration's text.
#[derive(Debug, PartialEq, Eq)]
pub enum ParseError {
    Empty,
    MissingUnit(String),
    UnknownUnit(String),
    BadNumber(String),
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ParseError::Empty => write!(f, "duration is empty"),
            ParseError::MissingUnit(text) => {
                write!(f, "duration {text:?} has no unit (use ms, s or m)")
            }
            ParseError::UnknownUnit(unit) => write!(f, "unknown unit {unit:?} (use ms, s or m)"),
            ParseError::BadNumber(number) => write!(f, "{number:?} is not a whole number in range"),
        }
    }
}

impl std::error::Error for ParseError {}

/// Parses a whole number followed by a unit: ms, s or m.
pub fn parse(text: &str) -> Result<Duration, ParseError> {
    let text = text.trim();
    if text.is_empty() {
        return Err(ParseError::Empty);
    }
    let split = text
        .find(|c: char| !c.is_ascii_digit())
        .ok_or_else(|| ParseError::MissingUnit(text.to_string()))?;
    let (number, unit) = text.split_at(split);
    let n: u64 = number
        .parse()
        .map_err(|_| ParseError::BadNumber(number.to_string()))?;
    match unit {
        "ms" => Ok(Duration::from_millis(n)),
        "s" => Ok(Duration::from_secs(n)),
        "m" => n
            .checked_mul(60)
            .map(Duration::from_secs)
            .ok_or_else(|| ParseError::BadNumber(number.to_string())),
        other => Err(ParseError::UnknownUnit(other.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_durations() {
        assert_eq!(parse("250ms"), Ok(Duration::from_millis(250)));
        assert_eq!(parse(" 2s "), Ok(Duration::from_secs(2)));
        assert_eq!(parse("3m"), Ok(Duration::from_secs(180)));
    }

    #[test]
    fn invalid_durations() {
        assert_eq!(parse(""), Err(ParseError::Empty));
        assert_eq!(parse("250"), Err(ParseError::MissingUnit("250".into())));
        assert_eq!(parse("2h"), Err(ParseError::UnknownUnit("h".into())));
        assert_eq!(parse("ms"), Err(ParseError::BadNumber("".into())));
        assert_eq!(parse("-5s"), Err(ParseError::BadNumber("".into())));
    }

    #[test]
    fn overflow_is_an_error_not_a_wrong_answer() {
        let huge = format!("{}m", u64::MAX);
        assert!(matches!(parse(&huge), Err(ParseError::BadNumber(_))));
    }

    #[test]
    fn errors_explain_themselves() {
        assert_eq!(
            parse("2h").unwrap_err().to_string(),
            "unknown unit \"h\" (use ms, s or m)"
        );
    }
}
~~~

</details>

~~~bash
cargo test duration
~~~

<!-- run: cargo test --quiet duration 2>&1 | grep -q '4 passed' -->

~~~text
running 4 tests
test duration::tests::errors_explain_themselves ... ok
test duration::tests::invalid_durations ... ok
test duration::tests::overflow_is_an_error_not_a_wrong_answer ... ok
test duration::tests::valid_durations ... ok

test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s
~~~

Read `parse` as a pipeline that stops at the first problem. Each `?` is an exit with a named error, and the final `match` on the unit covers every case: `other` catches whatever isn't `ms`, `s` or `m`. Three things in the tests are new:

- `"250".into()` converts a `&str` into the `String` that `MissingUnit` holds. `into` converts to whatever type is expected.
- `matches!(value, pattern)` is `true` if the value fits the pattern. `Err(ParseError::BadNumber(_))` uses `_`, which matches anything, because the test doesn't care about the exact text.
- `unwrap_err()` is `unwrap` for the error side: it takes the `Err` value out, and panics on `Ok`.

`overflow_is_an_error_not_a_wrong_answer` is the drill from step 3, turned into a test: the same huge number, now refused in every build.

### Step 6: A program that uses the parser

A package can hold several programs. Each file in `src/bin/` becomes one, named after the file. Create `src/bin/parse-duration.rs`:

<!-- file: src/bin/parse-duration.rs -->
~~~rust
use std::process::ExitCode;

fn main() -> ExitCode {
    let input = std::env::args().nth(1).unwrap_or_default();
    match klog::duration::parse(&input) {
        Ok(value) => {
            println!("{} ms", value.as_millis());
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        }
    }
}
~~~

- `klog::duration::parse` is a **path**: the library (named after the package), its module, the function. Programs in `src/bin/` use the library exactly as any other user of it would, so only `pub` items are reachable.
- `main` can return an `ExitCode`. A program that fails should say so to its caller, and in the shell that's the exit status.
- `eprintln!` prints to standard error, where error messages belong.
- `unwrap_or_default()` gives the type's default for `None`: an empty `String`, which the parser reports as empty.

~~~bash
cargo run --quiet --bin parse-duration -- 3m
~~~

<!-- run: cargo run --quiet --bin parse-duration -- 3m | grep -qx '180000 ms' -->

~~~text
180000 ms
~~~

Everything after `--` goes to your program, not to Cargo. Now the failures, each followed by its exit status:

~~~bash
cargo run --quiet --bin parse-duration -- 2h; echo "exit $?"
cargo run --quiet --bin parse-duration -- 250; echo "exit $?"
cargo run --quiet --bin parse-duration -- 307445734561825861m; echo "exit $?"
cargo run --quiet --bin parse-duration; echo "exit $?"
~~~

<!-- run: ! cargo run --quiet --bin parse-duration -- 2h -->
<!-- run: ! cargo run --quiet --bin parse-duration -- 307445734561825861m -->

~~~text
unknown unit "h" (use ms, s or m)
exit 1
duration "250" has no unit (use ms, s or m)
exit 1
"307445734561825861" is not a whole number in range
exit 1
duration is empty
exit 1
~~~

Each message comes from `Display`, and each says what to do. That's why `Display` and `Debug` are separate: `Debug` (`BadNumber("307445734561825861")`) is for you, `Display` is for whoever runs the program.

With two programs in the package, `default-run` from lesson 01 starts to matter. Without it, plain `cargo run` stops:

~~~text
error: `cargo run` could not determine which binary to run. Use the `--bin` option to specify a binary, or the `default-run` manifest key.
available binaries: klog, parse-duration
~~~

With it, `cargo run` still starts `klog`. Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. A caller wants to treat an empty value as "use the default timeout", but any other error as fatal. Write the `match` on `parse(text)` with exactly three arms. Which pattern goes last?
2. In `parse`, `"m"` uses `checked_mul`, but `"s"` and `"ms"` don't multiply at all. Can `Duration::from_secs(n)` overflow for any `u64`? (Look at what a `Duration` stores in its documentation.)

<details>
<summary>Answers</summary>

1. `Ok(d) => d`, `Err(ParseError::Empty) => default`, and last `Err(other) => return Err(other)` (or a panic, or a message). The specific `Empty` arm has to come before the catch-all, or it would never be reached: arms are tried top to bottom.
2. No. A `Duration` stores whole seconds as a `u64` plus nanoseconds, so any `u64` number of seconds fits. Only the multiplication by 60 can overflow, so only it needs a check.

</details>

This proves every documented bad input gives a named error and a failing exit status, in debug and release builds. It doesn't prove the parser accepts everything people will write: `1.5s` is rejected, and so is `250 ms` with a space. Whether to accept those is a decision for the format, and the error tells the user what is accepted.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| ``the `?` operator can only be used in a function that returns `Result` or `Option` `` | `?` in a function returning something else, often `main` | Return a `Result` from the function, or `match` instead |
| ``type mismatch resolving `<u64 as FromStr>::Err == ParseError` `` at a `?` | The error types differ: `parse` fails with `ParseIntError`, but the function returns `ParseError` | Convert first with `.map_err(...)` |
| `Option` where a `Result` is needed (`expected Result, found Option`) | Methods like `find` return `Option` | `.ok_or_else(\|\| your_error)` |
| `non-exhaustive patterns: &_ not covered` | A `match` on a `&str` without a catch-all arm | Add `other => ...` (or `_ => ...`) last |
| `attempt to multiply with overflow` panic in tests | Unchecked arithmetic on a big value | Use `checked_mul` / `checked_add` and handle `None` |
| The program prints `BadNumber("...")` | It printed with `{:?}` (`Debug`) | Print errors for users with `{}` (`Display`) |
| `could not determine which binary to run` | Several programs and no `default-run` | Pass `--bin NAME`, or set `default-run` in `Cargo.toml` |

Read more: [The Rust Programming Language](https://doc.rust-lang.org/book/), chapters [5 Structs](https://doc.rust-lang.org/book/ch05-00-structs.html), [6 Enums and pattern matching](https://doc.rust-lang.org/book/ch06-00-enums.html) and [9 Error handling](https://doc.rust-lang.org/book/ch09-00-error-handling.html).
