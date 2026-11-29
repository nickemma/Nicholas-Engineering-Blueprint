# 05 Publish data with atomics

> Module: Rust for systems · Time: ~6 h · Builds on: 04

## The problem

Lesson 04's channel moved records between threads, with a lock and a wait inside it that you never saw. The ring buffer in lesson 06 does the same job **without** a lock, and that means doing by hand what the channel did for you: one thread writes a record into a slot, then raises a flag, and another thread sees the flag and reads the record.

That sounds like two simple steps, and it's one of the most misunderstood things in systems programming. Neither the compiler nor the CPU promises that another thread sees your writes **in the order you wrote them**. Both may reorder memory operations to go faster, as long as your own thread can't tell. Another thread can. It may see the flag raised and then read the slot as it was **before** the record arrived. On a laptop it happens almost never; on a server under load, on a different CPU, it happens at 3 a.m.

Rust stops the crude version of this bug at compile time. This lesson is about the subtle version that compiles: **atomics**, and the **ordering** you choose for each one, which decides what other threads are guaranteed to see.

## The mental model

~~~text
 producer thread                              consumer thread
 ───────────────                              ───────────────
 payload.store(42, Relaxed)    ─┐
 ready.store(true, Release) ────┼──── reads true ────▶ ready.load(Acquire) == true
                                │                             │
        everything BEFORE the   │                             │  everything AFTER the
        Release store ...       └─── happens-before ────────▶ │  Acquire load sees it
                                                              ▼
                                                     payload.load(Relaxed) == 42   guaranteed

 with Relaxed on the flag: no arrow. The consumer may see ready == true and still read payload == 0.
~~~

Two separate properties:

- **Atomicity:** an operation on one variable happens all at once. No thread ever sees half of it, and two `fetch_add`s never lose a count. Every ordering, even `Relaxed`, gives you this.
- **Ordering:** what a thread may conclude about **other** memory after seeing an atomic's value. Only paired orderings give you this: a `Release` store read by an `Acquire` load creates a **happens-before** edge (the arrow).

## The pattern

**Use Relaxed for values that stand alone; pair Release with Acquire at every hand-off.** A counter nobody draws conclusions from can be `Relaxed`. A flag that says "the data is ready" is written with `Release` **after** the data, and read with `Acquire` **before** the data. Write down, next to each pair, what the Acquire side is allowed to assume.

## Build it

### Step 1: Rust won't share a plain value between threads

Try the naive version: one thread sets a flag, the other reads it. Create `drills/plain_flag.rs`:

<!-- file: drills/plain_flag.rs -->
~~~rust
use std::thread;

fn main() {
    let mut ready = false;
    thread::scope(|scope| {
        scope.spawn(|| ready = true);
        scope.spawn(|| println!("ready? {ready}"));
    });
}
~~~

~~~bash
bash drills/run.sh drills/plain_flag.rs
~~~

<!-- run: bash drills/expect-error.sh drills/plain_flag.rs E0502 -->

~~~text
error[E0502]: cannot borrow `ready` as immutable because it is also borrowed as mutable
 --> drills/plain_flag.rs:7:21
  |
5 |     thread::scope(|scope| {
  |                    ----- has type `&'1 Scope<'1, '_>`
6 |         scope.spawn(|| ready = true);
  |         ----------------------------
  |         |           |  |
  |         |           |  first borrow occurs due to use of `ready` in closure
  |         |           mutable borrow occurs here
  |         argument requires that `ready` is borrowed for `'1`
7 |         scope.spawn(|| println!("ready? {ready}"));
  |                     ^^                   ----- second borrow occurs due to use of `ready` in closure
  |                     |
  |                     immutable borrow occurs here
~~~

It's Core 04 lesson 02's borrow rule again: one writer **or** many readers. The first thread holds `&mut ready` for as long as it might run, so the second can't hold `&ready` at the same time. A **data race**, two threads touching the same memory at once with at least one writing, can't be written in safe Rust. In C or Go it compiles, and is undefined behaviour or a race detector report.

### Step 2: Atomic operations

The `std::sync::atomic` types (`AtomicBool`, `AtomicU64`, `AtomicUsize` and so on) **can** be shared between threads by plain `&` reference, because every operation on them is a single, indivisible hardware instruction. Being able to read and write through `&` is what makes them special. But "each operation is atomic" isn't the same as "your algorithm is". Create `drills/lost_updates.rs`:

<!-- file: drills/lost_updates.rs -->
~~~rust
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;

fn main() {
    let split = AtomicU64::new(0);
    let fetch_add = AtomicU64::new(0);
    thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                for _ in 0..100_000 {
                    // load, then store: two separate atomic steps
                    let seen = split.load(Ordering::Relaxed);
                    split.store(seen + 1, Ordering::Relaxed);
                    // one indivisible read-modify-write
                    fetch_add.fetch_add(1, Ordering::Relaxed);
                }
            });
        }
    });
    println!("load + store: {}", split.load(Ordering::Relaxed));
    println!("fetch_add:    {}", fetch_add.load(Ordering::Relaxed));
}
~~~

Each `load`, `store` and `fetch_add` takes an `Ordering`; for now, `Relaxed`, the weakest.

~~~bash
bash drills/run.sh drills/lost_updates.rs
~~~

<!-- run: bash drills/run.sh drills/lost_updates.rs | grep -qx 'fetch_add:    400000' -->

~~~text
load + store: 195264
fetch_add:    400000
~~~

Your first number will be different, and different again every run, but it won't be 400,000. Two threads load the same value, say 7, both store 8, and one increment is gone. Each step was atomic; the gap **between** them wasn't. `fetch_add` reads, adds and writes as one instruction, so no other thread can slip in, and every one of the 400,000 increments counts. This is why atomic types have `fetch_add`, `swap` and `compare_exchange`: any read-modify-write must be one operation.

### Step 3: Publish data with Release and Acquire

Now the hand-off from the top of the lesson. Create `src/bin/publish.rs`:

<!-- file: src/bin/publish.rs -->
~~~rust
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;

fn main() {
    let payload = AtomicUsize::new(0);
    let ready = AtomicBool::new(false);
    thread::scope(|scope| {
        scope.spawn(|| {
            payload.store(42, Ordering::Relaxed);
            ready.store(true, Ordering::Release);
        });
        scope.spawn(|| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            while !ready.load(Ordering::Acquire) {
                assert!(
                    std::time::Instant::now() < deadline,
                    "publication timed out"
                );
                thread::yield_now();
            }
            assert_eq!(payload.load(Ordering::Relaxed), 42);
        });
    });
    println!("release/acquire published 42");
}
~~~

~~~bash
cargo run --quiet --bin publish
~~~

<!-- run: cargo run --quiet --bin publish | grep -qx 'release/acquire published 42' -->

~~~text
release/acquire published 42
~~~

Read the two threads against the drawing:

- The producer writes the payload, **then** stores `true` to `ready` with `Release`. A `Release` store means: every memory write this thread made before it is visible to whoever **acquires** this value.
- The consumer spins until it loads `true` with `Acquire`. An `Acquire` load that reads a value written by a `Release` store **synchronizes with** that store: from then on, this thread sees everything the producer wrote before the store. So `payload.load` must return 42. The guarantee covers the payload even though its own operations are `Relaxed`, because the flag carries the ordering for it.
- The deadline makes a bug fail loudly instead of hanging for ever, and `thread::yield_now()` gives the CPU to other threads while waiting, rather than burning it.

The payload is an `AtomicUsize` here only so the drill stays free of data races even if you weaken the flag. In lesson 06 the payload is a plain value in a slot, and then the Release/Acquire pair is the **only** thing that makes reading it sound.

### Step 4: A test that passes proves nothing

Weaken the flag to `Relaxed` and see if anything breaks. Create `drills/relaxed_flag.rs`, which runs the hand-off 20,000 times and counts the bad outcome:

<!-- file: drills/relaxed_flag.rs -->
~~~rust
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;

fn main() {
    let mut stale = 0;
    for _ in 0..20_000 {
        let payload = AtomicUsize::new(0);
        let ready = AtomicBool::new(false);
        thread::scope(|scope| {
            scope.spawn(|| {
                payload.store(42, Ordering::Relaxed);
                ready.store(true, Ordering::Relaxed);
            });
            scope.spawn(|| {
                if ready.load(Ordering::Relaxed) && payload.load(Ordering::Relaxed) != 42 {
                    stale += 1;
                }
            });
        });
    }
    println!("saw ready without the payload: {stale} times in 20000 runs");
}
~~~

Build it optimised, as real code would be, and run it (it takes several seconds, mostly starting 40,000 threads):

~~~bash
rustc --edition=2024 -O -o target/drills/relaxed_flag drills/relaxed_flag.rs
target/drills/relaxed_flag
~~~

<!-- run: rustc --edition=2024 -O -o target/drills/relaxed_flag drills/relaxed_flag.rs -->

~~~text
saw ready without the payload: 0 times in 20000 runs
~~~

Zero. The broken version passed 20,000 times, on an x86-64 machine. That's not because it's correct. x86 CPUs happen to keep stores in order with other stores, so this particular reordering almost never shows up there. On ARM servers and phones, the hardware is allowed to make the reader see the flag first, and does. And the **compiler** may reorder two `Relaxed` stores on any CPU, so a future compiler version or a change of optimisation could break it even on x86.

So for orderings, "I ran it a lot and it worked" is close to worthless evidence. What you need instead is a tool that explores the orderings the language **allows**, not the ones your machine happened to produce. Lesson 07 runs Loom, which does exactly that, and finds this bug in the ring buffer.

### Step 5: Choose an ordering

Every atomic operation takes one of these. Pick the weakest one that's correct, and write down why:

| Ordering | Guarantees | Use it for |
|---|---|---|
| `Relaxed` | Atomicity of this one variable only | Counters and statistics that no one uses to reason about other data |
| `Release` (stores) | Earlier writes are visible to an `Acquire` load that reads this value | Publishing: "the data before me is ready" |
| `Acquire` (loads) | Later reads see what was written before the matching `Release` | Consuming: "if I see the flag, I can read the data" |
| `AcqRel` | Both, for one read-modify-write | A `fetch_add` or `compare_exchange` that both takes and hands over |
| `SeqCst` | Acquire/Release, plus one total order of all `SeqCst` operations that every thread agrees on | When you can't yet explain the weaker choice. It's the safe default, slightly slower |

`Arc` from lesson 04 uses `Relaxed` to add to its count, because nothing depends on it, but `Release` to subtract and `Acquire` before freeing. The last owner must see everything every other owner did before it frees the value.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

For each line, which ordering, and what may the reader assume?

1. A request counter, shown on a dashboard once a minute.
2. A ring buffer's `tail` index, which the producer advances after writing a slot, and the consumer reads before reading the slot.
3. A `shutdown` flag that a worker checks between jobs, where shutting down needs no other data.

<details>
<summary>Answers</summary>

1. `fetch_add(1, Relaxed)`: no one reasons about other memory from the count, and a slightly stale value on a dashboard is fine.
2. The producer stores `tail` with `Release`, after writing the slot; the consumer loads it with `Acquire`, before reading the slot. The consumer may assume every slot before the `tail` it read is fully written. That's lesson 06's ring.
3. `Relaxed` is enough if the flag only means "stop soon" and no data travels with it. If the worker must also see, say, a final configuration written before the flag, it's a publication: `Release` and `Acquire`.

</details>

This proves you can tell atomicity from ordering, pair Release with Acquire, and distrust a stress test. It doesn't prove any particular piece of lock-free code is correct. That takes a model checker, which lesson 07 adds.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `cannot borrow ... as immutable because it is also borrowed as mutable` with threads | A plain value shared between threads | Use an atomic, a `Mutex`, or send it through a channel |
| A total comes out too low | Separate `load` and `store` for one update | Use one read-modify-write: `fetch_add`, `swap`, or a `compare_exchange` loop |
| The publication timed out | The producer never set the flag, or set a different one | Check that the store happens and that both sides use the same atomic |
| A Relaxed hand-off "works" in tests | x86 rarely shows the reordering, and tests don't explore orderings | Pair Release and Acquire; check with Loom (lesson 07) |
| Unsure which ordering to use | Reasoning not written down yet | Use `SeqCst` until you can write the happens-before edge, then weaken it |

Read more: [The Rustonomicon, atomics](https://doc.rust-lang.org/nomicon/atomics.html), and Mara Bos's *Rust Atomics and Locks* (O'Reilly, free online at [marabos.nl/atomics](https://marabos.nl/atomics/)), chapters 2 and 3.
