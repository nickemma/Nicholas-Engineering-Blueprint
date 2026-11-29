# 01 A first Rust program

> Module: Rust foundations · Time: ~5 h · Builds on: [Core 03](../../03-docker-and-postgres/README.md). Work in the same `klog` package for the whole module.

## The problem

In Core 02 you measured request latency. Here's a bug that hides in every latency report: the empty sample. Ask for the mean of no requests and most languages divide zero by zero and hand you `NaN` ("not a number"). It prints, it goes into a dashboard, and nobody notices until someone asks why the graph has a gap. Nothing stopped the program from producing a meaningless number.

Switchyard's data plane is written in Rust because Rust stops a lot of programs that would run but be wrong. In this lesson you write your first Rust program and see the compiler refuse three mistakes: changing a value you said wouldn't change, mixing number types without saying so, and forgetting a case. By the end, "there were no requests" is a value your code has to handle, not a `NaN` that slips through.

## The mental model

~~~text
 klog/                         you write these
   Cargo.toml                  the package: its name, Rust edition, programs
   src/main.rs                 the program's source: starts at fn main()
                │
                │  cargo build   (cargo run = build, then run)
                ▼
   target/debug/klog           the compiled program: machine code, no runtime needed
~~~

**Cargo** is Rust's build tool and package manager. It reads `Cargo.toml`, calls the compiler `rustc` for you, and puts the result under `target/`. Like Go, Rust compiles ahead of time to one native executable. Unlike Go, it has no garbage collector: the compiler works out when each value is freed, which is what the next lesson is about.

Two ways to hold a list of numbers come up today:

~~~text
 let samples = [12, 15, 11, 250, 14];      an array: five u64 values side by side, fixed length
   samples ┌────┬────┬────┬─────┬────┐
           │ 12 │ 15 │ 11 │ 250 │ 14 │      5 × 8 bytes
           └────┴────┴────┴─────┴────┘
             ▲
 &samples    │  a slice, &[u64]: a pointer to the first value, plus a length (5)
             └── borrowed: it reads the array, it doesn't own or copy it
~~~

## The pattern

**Make the empty case a value.** A function that can't always produce an answer returns `Option<T>`: either `Some(answer)` or `None`. The caller must `match` on it, and the compiler checks that every case has an arm. A missing case is a compile error, not a bug report.

## Build it

### Step 1: Install Rust and start the package

Install Rust with `rustup`, the official installer. It manages the compiler, Cargo, the formatter and the linter. The same command works on Linux, WSL and macOS:

~~~bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
~~~

Accept the default installation. It adds `~/.cargo/bin` to your `PATH` in new shells. For the current shell, run `. "$HOME/.cargo/env"`. Then check:

~~~bash
rustc --version && cargo --version
~~~

~~~text
rustc 1.100.0 (0ef1bc386 2026-11-09)
cargo 1.100.0 (3acc79c0c 2026-11-05)
~~~

Your version numbers may be newer. This module needs 1.89 or newer (lesson 07 uses file locking, added in 1.89). If the command isn't found, open a new terminal.

Make a folder for the package, `~/blueprint/klog`, with a `src` folder inside it, and work there for the whole module. Create `Cargo.toml`:

<!-- file: Cargo.toml -->
~~~toml
[package]
name = "klog"
version = "0.1.0"
edition = "2024"
rust-version = "1.89"
default-run = "klog"
~~~

- `name` is the package's name, and the name of the program Cargo builds from `src/main.rs`.
- `edition = "2024"` picks the version of the language's rules. Editions let Rust change syntax without breaking old code: each package says which one it's written in.
- `rust-version` is the oldest compiler this package supports. An older `cargo` refuses to build it with a clear message instead of a confusing error.
- `default-run` matters from lesson 03, when the package has more than one program: it tells `cargo run` which one to start.

Create `src/main.rs`:

<!-- file: src/main.rs -->
~~~rust
fn main() {
    println!("hello from klog");
}
~~~

`fn main()` is where the program starts. `println!` prints a line. The `!` means it's a **macro**, not a function: it's expanded at compile time, which is how it can check its format string against its arguments before the program ever runs.

~~~bash
cargo run
~~~

<!-- run: cargo run --quiet | grep -qx 'hello from klog' -->

~~~text
   Compiling klog v0.1.0 (/home/ada/blueprint/klog)
    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.37s
     Running `target/debug/klog`
hello from klog
~~~

The first three lines are Cargo talking, on standard error; the last is your program, on standard output. `dev` profile means a debug build: fast to compile, slow to run, with extra checks such as integer overflow. Run it again and the `Compiling` line disappears, because nothing changed. From here on, `cargo run --quiet` hides Cargo's lines.

### Step 2: Bindings, types and a loop

Replace `src/main.rs`. It counts the slow requests in a sample:

<!-- file: src/main.rs -->
~~~rust
fn main() {
    let samples = [12, 15, 11, 250, 14];
    let mut slow = 0;
    for ms in samples {
        if ms > 100 {
            slow += 1;
        }
    }
    println!("{} requests, {slow} slow", samples.len());
}
~~~

~~~bash
cargo run --quiet
~~~

<!-- run: cargo run --quiet | grep -qx '5 requests, 1 slow' -->

~~~text
5 requests, 1 slow
~~~

Read it line by line:

- `let samples = [...]` makes a **binding**: a name for a value. You didn't write a type. The compiler **infers** it: an array of five integers. Every value still has one fixed type, decided at compile time.
- `let mut slow = 0` is a binding you're allowed to change. Without `mut`, a binding can never be reassigned. That's the default, so a reader knows that anything without `mut` stays as it was set.
- `for ms in samples` takes each element in turn. `if` needs a real `bool`: Rust never treats a number as true or false.
- `{}` in `println!` is filled by the next argument; `{slow}` names a variable directly. Only plain names work inside the braces, which is why `samples.len()` goes after the string.

Now see what `mut` protects. Compiler drills live in a `drills` folder, outside `src`, so a file that doesn't compile doesn't stop Cargo from building the package. Create `drills/run.sh`, a helper that compiles one drill file on its own and runs it:

<!-- file: drills/run.sh -->
~~~bash
#!/usr/bin/env bash
# Compile one drill file on its own and run it.
set -euo pipefail
mkdir -p target/drills
name=$(basename "$1" .rs)
rustc --edition=2024 -o "target/drills/$name" "$1"
"target/drills/$name"
~~~

Create `drills/immutable.rs`, which forgets the `mut`:

<!-- file: drills/immutable.rs -->
~~~rust
fn main() {
    let slow = 0;
    slow += 1;
    println!("{slow}");
}
~~~

~~~bash
bash drills/run.sh drills/immutable.rs
~~~

<!-- run: bash drills/run.sh drills/immutable.rs 2>&1 | grep -qF 'error[E0384]: cannot assign twice to immutable variable' -->

~~~text
error[E0384]: cannot assign twice to immutable variable `slow`
 --> drills/immutable.rs:3:5
  |
2 |     let slow = 0;
  |         ---- first assignment to `slow`
3 |     slow += 1;
  |     ^^^^^^^^^ cannot assign twice to immutable variable
  |
help: consider making this binding mutable
  |
2 |     let mut slow = 0;
  |         +++

error: aborting due to 1 previous error

For more information about this error, try `rustc --explain E0384`.
~~~

Learn to read this shape now; every Rust error has it:

1. **The headline:** an error code (`E0384`) and one sentence.
2. **Where:** `drills/immutable.rs:3:5` is file, line 3, column 5.
3. **The story:** the source lines, with `^^^` under the problem and `---` under the lines that explain it ("first assignment to `slow`").
4. **The fix:** `help:` often shows the exact change, with `+++` under what to add.

`rustc --explain E0384` prints a longer explanation with examples. Rust's errors are written to be read. Read them to the end before changing anything.

### Step 3: A function that takes a slice

Here is the bug from the top of the lesson. Create `drills/nan.rs`:

<!-- file: drills/nan.rs -->
~~~rust
fn mean(values: &[u64]) -> f64 {
    let mut sum = 0.0;
    for &value in values {
        sum += value as f64;
    }
    sum / values.len() as f64
}

fn main() {
    let samples = [12, 15, 11, 250, 14];
    let empty: [u64; 0] = [];
    println!("mean of samples: {}", mean(&samples));
    println!("mean of nothing: {}", mean(&empty));
}
~~~

~~~bash
bash drills/run.sh drills/nan.rs
~~~

<!-- run: bash drills/run.sh drills/nan.rs | grep -qx 'mean of nothing: NaN' -->

~~~text
mean of samples: 60.4
mean of nothing: NaN
~~~

This is the new syntax:

- `fn mean(values: &[u64]) -> f64` takes one parameter and returns an `f64`, a 64-bit floating-point number. Parameter and return types are always written out; inference only works inside a function body.
- `u64` is an unsigned 64-bit integer: 0 up to about 1.8 × 10¹⁹. Milliseconds are never negative, so the type says so.
- `&[u64]` is a **slice**: a borrowed view of some `u64` values somewhere else (the drawing at the top). `&samples` lends the array to the function without copying it. Because the parameter is a slice, not an array of length 5, the same function accepts the empty array too.
- `let empty: [u64; 0] = []` writes the type out, `[u64; 0]` (an array of zero `u64`s), because an empty array gives the compiler nothing to infer from.
- `for &value in values`: looping over a slice gives a **reference** to each element, `&u64`. The pattern `&value` takes the number out of the reference, so `value` is a plain `u64`.
- **The last line has no semicolon.** A function returns the value of its last expression. `return` exists, for leaving early, but the usual style is to let the last expression be the result.

And the conversions. `value as f64` and `values.len() as f64` convert explicitly, because Rust never converts between number types for you. Create `drills/no_cast.rs` to see that:

<!-- file: drills/no_cast.rs -->
~~~rust
fn main() {
    let value: u64 = 12;
    let as_float: f64 = value;
    println!("{as_float}");
}
~~~

~~~bash
bash drills/run.sh drills/no_cast.rs
~~~

<!-- run: bash drills/run.sh drills/no_cast.rs 2>&1 | grep -qF 'error[E0308]: mismatched types' -->

~~~text
error[E0308]: mismatched types
 --> drills/no_cast.rs:3:25
  |
3 |     let as_float: f64 = value;
  |                   ---   ^^^^^ expected `f64`, found `u64`
  |                   |
  |                   expected due to this
  |
help: you can cast a `u64` to an `f64`, producing the floating point representation of the integer, rounded if necessary
  |
3 |     let as_float: f64 = value as f64;
  |                               ++++++

error: aborting due to 1 previous error

For more information about this error, try `rustc --explain E0308`.
~~~

Note the help text: "rounded if necessary". An `f64` holds integers exactly only up to 2⁵³. Above that, `as f64` rounds. That's why the conversion has to be written: you're agreeing to the rounding. For milliseconds that's 285,000 years, so it's fine here, but the decision is now visible in the code.

The drill still printed `NaN` for the empty sample. Every type was right, and the program was still wrong. The next step fixes that with a type.

### Step 4: Make the empty case a value

`Option<T>` is a type from Rust's standard library with exactly two possible values: `Some(x)`, holding a value of type `T`, or `None`. A function returning `Option<f64>` says in its signature: "there may be no answer".

**Your turn.** Rewrite `src/main.rs` so that:

- it has a function `mean(values: &[u64]) -> Option<f64>` that returns `None` for an empty slice and `Some(mean)` otherwise;
- `main` keeps the slow count from step 2, then prints `mean: 60.4 ms`, or `no requests` when `mean` returns `None`.

Use `match` to handle the result:

~~~rust
match some_option {
    Some(value) => { /* use value */ }
    None => { /* the other case */ }
}
~~~

Each line inside is an **arm**: a pattern, `=>`, and the code to run. `Some(value)` both checks the case and takes out what's inside.

<details>
<summary>Hint 1</summary>

A slice has `.is_empty()`. Check it first, and `return None;` early. The rest is the drill's body, with the final division wrapped in `Some(...)`.

</details>

<details>
<summary>Hint 2</summary>

`{value:.1}` in a format string prints a float with one decimal place. Since `match` is an expression, each arm can be a `println!` call followed by a comma.

</details>

<details>
<summary>The answer</summary>

The `tests` module at the bottom is for step 6. Type it now, and the next steps explain it.

<!-- file: src/main.rs -->
~~~rust
fn mean(values: &[u64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sum = 0.0;
    for &value in values {
        sum += value as f64;
    }
    Some(sum / values.len() as f64)
}

fn main() {
    let samples = [12, 15, 11, 250, 14];
    let mut slow = 0;
    for ms in samples {
        if ms > 100 {
            slow += 1;
        }
    }
    println!("{} requests, {slow} slow", samples.len());
    match mean(&samples) {
        Some(value) => println!("mean: {value:.1} ms"),
        None => println!("no requests"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mean_handles_empty_input() {
        assert_eq!(mean(&[]), None);
    }

    #[test]
    fn mean_handles_a_nonempty_slice() {
        assert_eq!(mean(&[12, 18]), Some(15.0));
    }
}
~~~

</details>

~~~bash
cargo run --quiet
~~~

<!-- run: cargo run --quiet | grep -qx 'mean: 60.4 ms' -->

~~~text
5 requests, 1 slow
mean: 60.4 ms
~~~

Look at `samples` again. In step 2 nothing said what kind of integer they were. Now they're passed to `mean`, which takes `&[u64]`, so the compiler infers `u64` for all five. It reads the whole function before deciding a type.

The most common slip in this step is a semicolon after the last line, `Some(sum / values.len() as f64);`. A semicolon turns an expression into a **statement**, which produces no value, written `()`, "unit". Create `drills/semicolon.rs` to see the message:

<!-- file: drills/semicolon.rs -->
~~~rust
fn half(value: f64) -> f64 {
    value / 2.0;
}

fn main() {
    println!("{}", half(9.0));
}
~~~

~~~bash
bash drills/run.sh drills/semicolon.rs
~~~

<!-- run: bash drills/run.sh drills/semicolon.rs 2>&1 | grep -qF 'help: remove this semicolon to return this value' -->

~~~text
error[E0308]: mismatched types
 --> drills/semicolon.rs:1:24
  |
1 | fn half(value: f64) -> f64 {
  |    ----                ^^^ expected `f64`, found `()`
  |    |
  |    implicitly returns `()` as its body has no tail or `return` expression
2 |     value / 2.0;
  |                - help: remove this semicolon to return this value

error: aborting due to 1 previous error

For more information about this error, try `rustc --explain E0308`.
~~~

"Expected `f64`, found `()`" nearly always means a stray semicolon on the last line.

### Step 5: Let the compiler check every case

What if someone forgets the `None` arm? Create `drills/non_exhaustive.rs`:

<!-- file: drills/non_exhaustive.rs -->
~~~rust
fn main() {
    let value: Option<u64> = None;
    match value {
        Some(ms) => println!("{ms}"),
    }
}
~~~

~~~bash
bash drills/run.sh drills/non_exhaustive.rs
~~~

~~~text
error[E0004]: non-exhaustive patterns: `None` not covered
 --> drills/non_exhaustive.rs:3:11
  |
3 |     match value {
  |           ^^^^^ pattern `None` not covered
  |
note: `Option<u64>` defined here
 --> /rustc/0ef1bc386059596dada8fb65b50425aab2ea637a/library/core/src/option.rs:598:0
 ::: /rustc/0ef1bc386059596dada8fb65b50425aab2ea637a/library/core/src/option.rs:602:4
  |
  = note: not covered
  = note: the matched value is of type `Option<u64>`
help: ensure that all possible cases are being handled by adding a match arm with a wildcard pattern or an explicit pattern as shown
  |
4 ~         Some(ms) => println!("{ms}"),
5 ~         None => todo!(),
  |

error: aborting due to 1 previous error

For more information about this error, try `rustc --explain E0004`.
~~~

A `match` must be **exhaustive**: every possible value needs an arm. This is the check that makes `Option` worth having. You can't forget the empty case, because the program won't build until you've decided what it does. (The `note:` points into the standard library's source, where `Option` is defined; the `/rustc/...` path is from the machine that built your compiler, so don't look for it locally.)

Each drill so far is meant to fail with one particular error. Create `drills/expect-error.sh`, which checks that, so you (and the later lessons) can rerun all the drills quickly. It passes only if the compiler rejects the file with the expected code:

<!-- file: drills/expect-error.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if rustc --edition=2024 --emit=metadata --out-dir "$work" "$1" > "$work/error" 2>&1; then
  printf 'expected the compiler to reject %s\n' "$1" >&2
  exit 1
fi
grep -F "error[$2]" "$work/error"
~~~

`--emit=metadata` runs the compiler's checks without producing a program, which is faster, and the temporary directory keeps the output out of your folder.

~~~bash
bash drills/expect-error.sh drills/non_exhaustive.rs E0004
~~~

<!-- run: bash drills/expect-error.sh drills/non_exhaustive.rs E0004 -->

~~~text
error[E0004]: non-exhaustive patterns: `None` not covered
~~~

### Step 6: Tests, formatting and lint

The `tests` module at the end of `src/main.rs` is Rust's built-in unit testing:

- `#[cfg(test)]` is an **attribute**: it compiles the module only when testing, so it costs nothing in the real program.
- `mod tests { ... }` is a **module**, a named section of code. `use super::*` brings in everything from the enclosing file, so the tests can call `mean`.
- `#[test]` marks a function as a test. `assert_eq!(left, right)` fails the test if the two differ.

~~~bash
cargo test
~~~

<!-- run: cargo test --quiet -->

~~~text
   Compiling klog v0.1.0 (/home/ada/blueprint/klog)
    Finished `test` profile [unoptimized + debuginfo] target(s) in 0.22s
     Running unittests src/main.rs (target/debug/build/klog/507a80977ac7f94a/out/klog-507a80977ac7f94a)

running 2 tests
test tests::mean_handles_a_nonempty_slice ... ok
test tests::mean_handles_empty_input ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

The hash in the path differs on your machine. Here's what a failing test looks like. This is the same test, with the expected value changed to `Some(16.0)`:

~~~text
running 2 tests
tests::mean_handles_a_nonempty_slice --- FAILED
.
failures:

---- tests::mean_handles_a_nonempty_slice stdout ----

thread 'tests::mean_handles_a_nonempty_slice' (64) panicked at src/main.rs:38:9:
assertion `left == right` failed
  left: Some(15.0)
 right: Some(16.0)
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    tests::mean_handles_a_nonempty_slice

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass `--bin klog`
~~~

`left` is what the code produced and `right` is what the test expected. A failed assertion **panics**: it stops that test's thread with a message. The test runner catches the panic, marks the test failed, and carries on with the others.

Two more tools came with `rustup`. `cargo fmt` formats your code in the one standard style, so formatting never comes up in review. `cargo clippy` is the linter: it knows hundreds of mistakes and clumsy patterns that still compile. Every lesson ends by running all three:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

~~~text
running 2 tests
..
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

`--check` makes `fmt` report instead of rewrite; run `cargo fmt` without it to fix the formatting. `--all-targets` lints the tests too, and `-D warnings` turns every warning into an error, so nothing gets ignored.

## Check it

Change `samples` in `main` to an empty array, `let samples: [u64; 0] = [];`. Predict both lines before you run it.

<details>
<summary>What it prints</summary>

~~~text
0 requests, 0 slow
no requests
~~~

The `None` arm ran. There's no `NaN` anywhere: the empty case went down its own path, because the type made you write one. Restore the five samples afterwards.

</details>

That proves the program handles an empty sample and that the compiler rejects a missing case. It doesn't prove the mean is right for huge values: above 2⁵³, `as f64` rounds, and adding millions of values into one `f64` slowly loses precision. Lesson 03 handles arithmetic that can overflow.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `command not found: cargo` | The shell started before `rustup` changed `PATH` | Open a new terminal, or run `. "$HOME/.cargo/env"` |
| `could not find Cargo.toml in ... or any parent directory` | You're not in the package folder | `cd ~/blueprint/klog`, where `Cargo.toml` is |
| `cannot assign twice to immutable variable` | A binding without `mut` is changed | Add `mut` if it really should change |
| `expected f64, found u64` (or another pair of number types) | Rust doesn't convert numbers for you | Convert with `as`, and think about rounding or truncation |
| `expected f64, found ()` | A semicolon after the last expression | Remove it, so the value is returned |
| `non-exhaustive patterns` | A `match` arm is missing | Add an arm for each case the error names |
| `Diff in src/main.rs` from `cargo fmt --check` | The code isn't in the standard format | Run `cargo fmt` |

Read more: [The Rust Programming Language](https://doc.rust-lang.org/book/), chapters [1.3 Hello, Cargo](https://doc.rust-lang.org/book/ch01-03-hello-cargo.html), [3 Common programming concepts](https://doc.rust-lang.org/book/ch03-00-common-programming-concepts.html), [6.2 match](https://doc.rust-lang.org/book/ch06-02-match.html) and [11.1 Writing tests](https://doc.rust-lang.org/book/ch11-01-writing-tests.html).
