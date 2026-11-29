# 04 Traits, generics, and collections

> Module: Rust foundations · Time: ~6 h · Builds on: 03

## The problem

Switchyard measures latency in two places. The load generator has plain numbers of milliseconds; the data plane has sample records with more fields. You want one `slow` function and one histogram for both, not two copies that drift apart the first time someone fixes a bug in only one of them.

And the histogram has to print in the same order every time. If it doesn't, a test that compares output fails one run in five, a diff between two reports is all noise, and someone wastes an afternoon on a "flaky" test that is really a map with no fixed order.

In Go you'd reach for an interface and then sort the map's keys by hand before printing. Rust has the same two ideas, a shared behaviour and an ordered collection, built in, with the compiler checking both.

## The mental model

~~~text
 trait Measurement { fn millis(&self) -> u64; }      the behaviour: "can tell you its milliseconds"
        ▲                         ▲
 impl for Sample              impl for u64            each type provides it its own way

 fn slow<T: Measurement>(samples: &[T], ...)          generic: works for ANY T that has the behaviour
        │
        │  compile time: one copy per type actually used
        ▼
   slow::<Sample>(...)     slow::<u64>(...)           no lookup at run time: as fast as hand-written code

 samples.iter() → .map(...) → .filter(...) → .collect()
   a lazy pipeline: nothing runs until collect() pulls values through it
~~~

## The pattern

**Generic over a small trait, ordered where order is part of the contract.** Put the smallest trait bound you need on the function that needs it, borrow the input, and build the result with an iterator chain. When output order matters, use a collection whose order is guaranteed: `BTreeMap` (sorted by key), not `HashMap`.

## Build it

### Step 1: A trait and two types

A **trait** names a behaviour that types can provide: here, "can report its milliseconds". Create `src/summary.rs`:

<!-- file: src/summary.rs -->
~~~rust
pub trait Measurement {
    fn millis(&self) -> u64;
}

pub struct Sample {
    pub elapsed_ms: u64,
}

impl Measurement for Sample {
    fn millis(&self) -> u64 {
        self.elapsed_ms
    }
}

impl Measurement for u64 {
    fn millis(&self) -> u64 {
        *self
    }
}

pub fn slow<T: Measurement>(samples: &[T], cutoff: u64) -> Vec<u64> {
    samples
        .iter()
        .map(Measurement::millis)
        .filter(|&ms| ms > cutoff)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_types_can_use_the_same_summary() {
        let samples = [Sample { elapsed_ms: 12 }, Sample { elapsed_ms: 29 }];
        assert_eq!(slow(&samples, 20), slow(&[12, 29], 20));
    }
}
~~~

Add it to `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod summary;
~~~

- `pub trait Measurement { fn millis(&self) -> u64; }` declares the behaviour: one method, with no body.
- `impl Measurement for Sample { ... }` provides it for `Sample`: the milliseconds are a field. `pub` on the struct and on its field lets code outside the module build a `Sample`.
- `impl Measurement for u64` provides it for plain numbers. You can add your own trait to a type you didn't write, even a built-in one. (The reverse is limited: you can't implement someone else's trait for someone else's type.)
- Inside that impl, `self` is a `&u64`, a borrow. `*self` **dereferences** it: it follows the reference to the number. Because `u64` is Copy, that hands back a copy.
- `fn slow<T: Measurement>(...)` is **generic**: `T` stands for any type, and `T: Measurement` is the **bound**: only types that have the behaviour. The body may only use what the bound promises, which is `millis`.

You met traits already without the name: `Display` and `Drop` are traits, and `impl Display for ParseError` provided one.

~~~bash
cargo test summary
~~~

<!-- run: cargo test --quiet summary 2>&1 | grep -q '1 passed' -->

~~~text
running 1 test
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 6 filtered out; finished in 0.00s
~~~

The test calls `slow` with an array of `Sample`s, then with an array of numbers, and checks they agree. One function, two types.

### Step 2: What the bound protects

What if you pass a type that doesn't have the behaviour? Create `drills/bounds.rs`, a small copy of the idea:

<!-- file: drills/bounds.rs -->
~~~rust
trait Measurement {
    fn millis(&self) -> u64;
}

impl Measurement for u64 {
    fn millis(&self) -> u64 {
        *self
    }
}

fn total<T: Measurement>(samples: &[T]) -> u64 {
    let mut sum = 0;
    for sample in samples {
        sum += sample.millis();
    }
    sum
}

fn main() {
    println!("{}", total(&[12_u64, 30]));
    println!("{}", total(&["12ms", "30ms"]));
}
~~~

`12_u64` is a literal with its type attached; the `_` is only for readability.

~~~bash
bash drills/run.sh drills/bounds.rs
~~~

<!-- run: bash drills/expect-error.sh drills/bounds.rs E0277 -->

~~~text
error[E0277]: the trait bound `&str: Measurement` is not satisfied
  --> drills/bounds.rs:21:26
   |
21 |     println!("{}", total(&["12ms", "30ms"]));
   |                    ----- ^^^^^^^^^^^^^^^^^ the trait `Measurement` is not implemented for `&str`
   |                    |
   |                    required by a bound introduced by this call
   |
help: the trait `Measurement` is implemented for `u64`
  --> drills/bounds.rs:5:1
   |
 5 | impl Measurement for u64 {
   | ^^^^^^^^^^^^^^^^^^^^^^^^
note: required by a bound in `total`
  --> drills/bounds.rs:11:13
   |
11 | fn total<T: Measurement>(samples: &[T]) -> u64 {
   |             ^^^^^^^^^^^ required by this bound in `total`
~~~

The error names all three parties: the call that passed `&str`, the types that do have the trait, and the bound that requires it. Rust checks the bound where you call the function, so a generic function that compiles can't fail later because of a type someone else passes in.

How does `total` run for different types? The compiler makes a separate copy of a generic function for each type it's actually used with, `total::<u64>` and so on, and compiles each as if you'd written it by hand. That's called **monomorphisation**. Calls are direct, with no lookup at run time. The price is a slightly bigger program.

### Step 3: Iterators and closures

`slow` doesn't loop: it builds a pipeline. Before reading it, see how a pipeline runs. Create `drills/lazy.rs`:

<!-- file: drills/lazy.rs -->
~~~rust
fn main() {
    let samples = [24, 10, 21];
    let cutoff = 20;
    let slow = samples.iter().map(|&ms| {
        println!("  looking at {ms}");
        ms
    });
    println!("nothing has run yet");
    let kept: Vec<u64> = slow.filter(|&ms| ms > cutoff).collect();
    println!("kept {kept:?}");
}
~~~

Predict the order of the lines, then run it:

~~~bash
bash drills/run.sh drills/lazy.rs
~~~

<!-- run: bash drills/run.sh drills/lazy.rs | head -1 | grep -qx 'nothing has run yet' -->

~~~text
nothing has run yet
  looking at 24
  looking at 10
  looking at 21
kept [24, 21]
~~~

- `samples.iter()` makes an **iterator**: something that hands out the elements one at a time, as borrows (`&u64`).
- `.map(...)` and `.filter(...)` are **adapters**: each wraps the iterator before it in a new one. Building them does no work at all, which is why `nothing has run yet` printed first. Iterators are **lazy**.
- `.collect()` is a **consumer**: it pulls values through the whole chain, one at a time, and gathers them into a collection. `let kept: Vec<u64>` tells it which collection.
- `|&ms| { ... }` is a **closure**: a function written inline, with its parameters between the bars. Closures can use variables from around them: the filter uses `cutoff` without it being passed in. That's called **capturing**.
- The `&ms` pattern is the same trick as `for &value` in lesson 01: the closure receives a reference and takes the number out.

Each value went through `map` and then straight on to `filter` before the next value started. There's no temporary list between the steps, so a chain costs the same as the hand-written loop. Now read `slow` in `src/summary.rs`:

~~~rust
samples
    .iter()                     // each sample, borrowed
    .map(Measurement::millis)   // ask each for its milliseconds
    .filter(|&ms| ms > cutoff)  // keep the slow ones
    .collect()                  // into the Vec<u64> the signature promises
~~~

`Measurement::millis` names the trait's method as a plain function, so `map` can call it on each sample without writing a closure.

### Step 4: Collections, and which order you get

`Vec<T>` (lesson 02) is the growable list. For keys and values there are two maps, and they differ in one way that matters here. Create `drills/maps.rs`:

<!-- file: drills/maps.rs -->
~~~rust
use std::collections::{BTreeMap, HashMap};

fn main() {
    let mut hashed = HashMap::new();
    let mut sorted = BTreeMap::new();
    for word in ["queue", "lease", "frame", "crc", "sync"] {
        hashed.insert(word, word.len());
        sorted.insert(word, word.len());
    }
    println!("HashMap:  {hashed:?}");
    println!("BTreeMap: {sorted:?}");
}
~~~

Run it three times:

~~~bash
bash drills/run.sh drills/maps.rs
target/drills/maps
target/drills/maps
~~~

<!-- run: bash drills/run.sh drills/maps.rs | grep -qxF 'BTreeMap: {"crc": 3, "frame": 5, "lease": 5, "queue": 5, "sync": 4}' -->

~~~text
HashMap:  {"lease": 5, "frame": 5, "sync": 4, "queue": 5, "crc": 3}
BTreeMap: {"crc": 3, "frame": 5, "lease": 5, "queue": 5, "sync": 4}
HashMap:  {"queue": 5, "crc": 3, "sync": 4, "frame": 5, "lease": 5}
BTreeMap: {"crc": 3, "frame": 5, "lease": 5, "queue": 5, "sync": 4}
HashMap:  {"lease": 5, "queue": 5, "frame": 5, "sync": 4, "crc": 3}
BTreeMap: {"crc": 3, "frame": 5, "lease": 5, "queue": 5, "sync": 4}
~~~

Your `HashMap` lines will be in different orders again. Every Rust process picks a random secret for its `HashMap` hashing. That protects servers from attackers who send keys chosen to all land in the same slot, which would turn every lookup into a slow scan. The side effect is that the order changes from run to run, by design. A `BTreeMap` keeps its keys sorted, so its order is part of its contract. It's a little slower for lookups, and that's the trade.

| Collection | Owns | Order | Use it when |
|---|---|---|---|
| `Vec<T>` | a growable list | the order you pushed | you have a sequence |
| `HashMap<K, V>` | keys to values | none, changes per run | you only look things up |
| `BTreeMap<K, V>` | keys to values | sorted by key | you print, compare or iterate in order |

### Step 5: A histogram with stable order

**Your turn.** Add `buckets` to `src/summary.rs`: given samples of any `Measurement` type, count how many fall in each 10 ms bucket, so 0–9 ms count under `0`, 10–19 ms under `10`, and so on. Return a `BTreeMap<u64, usize>` from bucket to count. Then add the test in the answer below.

<details>
<summary>Hint 1</summary>

Integer division rounds down: `24 / 10 * 10` is `20`. `usize` is the unsigned integer type Rust uses for counts and sizes. Put `use std::collections::BTreeMap;` at the top of the file.

</details>

<details>
<summary>Hint 2</summary>

`counts.entry(bucket)` finds the slot for a key, whether or not it exists yet, and `.or_insert(0)` fills an empty slot with `0`. Together they return a `&mut usize`, a mutable borrow of the count inside the map. `*` follows that borrow so `+= 1` changes the count in place: `*counts.entry(bucket).or_insert(0) += 1;`.

</details>

<details>
<summary>The answer</summary>

The whole file:

<!-- file: src/summary.rs -->
~~~rust
use std::collections::BTreeMap;

pub trait Measurement {
    fn millis(&self) -> u64;
}

pub struct Sample {
    pub elapsed_ms: u64,
}

impl Measurement for Sample {
    fn millis(&self) -> u64 {
        self.elapsed_ms
    }
}

impl Measurement for u64 {
    fn millis(&self) -> u64 {
        *self
    }
}

pub fn slow<T: Measurement>(samples: &[T], cutoff: u64) -> Vec<u64> {
    samples
        .iter()
        .map(Measurement::millis)
        .filter(|&ms| ms > cutoff)
        .collect()
}

pub fn buckets<T: Measurement>(samples: &[T]) -> BTreeMap<u64, usize> {
    let mut counts = BTreeMap::new();
    for sample in samples {
        let bucket = sample.millis() / 10 * 10;
        *counts.entry(bucket).or_insert(0) += 1;
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_types_can_use_the_same_summary() {
        let samples = [Sample { elapsed_ms: 12 }, Sample { elapsed_ms: 29 }];
        assert_eq!(slow(&samples, 20), slow(&[12, 29], 20));
    }

    #[test]
    fn bucket_order_is_stable() {
        let counts = buckets(&[24, 10, 21, 12, 9]);
        assert_eq!(
            counts.into_iter().collect::<Vec<_>>(),
            [(0, 1), (10, 2), (20, 2)]
        );
    }
}
~~~

</details>

~~~bash
cargo test summary
~~~

<!-- run: cargo test --quiet summary 2>&1 | grep -q '2 passed' -->

~~~text
running 2 tests
test summary::tests::bucket_order_is_stable ... ok
test summary::tests::two_types_can_use_the_same_summary ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 6 filtered out; finished in 0.00s
~~~

The test turns the map back into a list to compare it: `counts.into_iter()` iterates the map's `(key, value)` pairs in sorted order, and moves them out, because `into_iter` consumes the map. `collect::<Vec<_>>()` says which collection to build: a `Vec` of whatever the items are (`_` lets the compiler fill it in). The `::<...>` after a method is called the **turbofish**; you need it when nothing else says which type to collect into.

The test passes with the keys in the wrong order in the input, every time. With a `HashMap` it would fail on some runs and pass on others.

### Step 6: A program for the summary

Create `src/bin/summarize.rs`:

<!-- file: src/bin/summarize.rs -->
~~~rust
fn main() {
    let samples = [24, 10, 21, 12, 9];
    println!("slow: {:?}", klog::summary::slow(&samples, 20));
    println!("buckets: {:?}", klog::summary::buckets(&samples));
}
~~~

~~~bash
cargo run --quiet --bin summarize
~~~

<!-- run: cargo run --quiet --bin summarize | grep -qxF 'buckets: {0: 1, 10: 2, 20: 2}' -->

~~~text
slow: [24, 21]
buckets: {0: 1, 10: 2, 20: 2}
~~~

`samples` here are inferred as `u64`, because `slow` and `buckets` need a `Measurement`, and `u64` is the integer type that has one. Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. Add a third measurement type, `Retry { first_ms: u64, retry_ms: u64 }`, whose milliseconds are the two added together, and a test that `slow` and `buckets` work on it without changing either function.
2. Which steps of `slow` allocate memory on the heap, and how many times?

<details>
<summary>Answers</summary>

1. Define the struct (with `pub` fields), then `impl Measurement for Retry { fn millis(&self) -> u64 { self.first_ms + self.retry_ms } }`. Neither function changes, and that's the point of the bound.
2. Only `collect()`, which builds the `Vec<u64>`. It may grow it more than once while values arrive. `iter`, `map` and `filter` just wrap one iterator in another, without allocating.

</details>

This proves the summary works for any measurement type and prints in a stable order. It doesn't prove the bucket width suits real data: 10 ms buckets are useless for requests that take seconds. Core 02's latency work used percentiles for that reason.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `the trait bound X: Measurement is not satisfied` (E0277) | A type without the trait was passed to a generic function | Implement the trait for that type, or pass a type that has it |
| ``no method named `millis` found for reference `&T` `` inside a generic function | The bound is missing: `fn f<T>` instead of `fn f<T: Measurement>` | Add the bound |
| `type annotations needed` at `collect()` | Nothing says which collection to build | Annotate the variable (`let v: Vec<u64>`) or use the turbofish (`collect::<Vec<_>>()`) |
| ``expected `&&u64`, found `u64` `` in a `filter` closure | Iterating borrowed data hands out references, and `filter` passes a reference to each item, so there can be two | Take them off in the pattern (`\|&&ms\|`), or `map` to plain numbers first, as `slow` does |
| Output order changes between runs | A `HashMap` | Use a `BTreeMap`, or sort before printing |
| A `map` closure never runs | Nothing consumed the iterator | End the chain with `collect`, `count`, `sum` or a `for` loop |

Read more: [The Rust Programming Language](https://doc.rust-lang.org/book/), chapters [8 Common collections](https://doc.rust-lang.org/book/ch08-00-common-collections.html), [10 Generic types, traits and lifetimes](https://doc.rust-lang.org/book/ch10-00-generics.html) (10.1 and 10.2) and [13 Iterators and closures](https://doc.rust-lang.org/book/ch13-00-functional-features.html).
