# 16 What the processor does behind your back

> About 6 hours · Builds on [lesson 04](04-perf-the-whole-machines-view.md) and the ring from [Core 05, lesson 06](../../05-rust-for-systems/lessons/06-build-an-spsc-ring.md)

## The problem

In lesson 04, a program with fewer instructions took twice as long, because it waited for memory. You saw it in the counters, but not what's behind them.

This lesson is about three things that no line of your code shows, and that can make it five or a hundred times slower:

- **Where the data is.** One read can take 1.6 nanoseconds or 160.
- **What the processor guesses.** It runs ahead of your `if`, and a wrong guess is work thrown away.
- **Who else uses the same cache line.** Your ring from Core 05 is correct, has no lock, and spends most of its time on this. You'll make it five times as fast, without changing what it does.

## The mental model

~~~text
  core 0                core 1
 ┌─────────────┐       ┌─────────────┐
 │ guesses     │       │ guesses     │     runs what comes after an `if` before the `if` is decided
 │ L1   32 KiB │       │ L1   32 KiB │  ┐
 │ L2  512 KiB │       │ L2  512 KiB │  │  memory moves in lines of 64 bytes, never less.
 └──────┬──────┘       └──────┬──────┘  │  To WRITE to a line, a core must be the only one that has it
        └───── L3 16 MiB ─────┘         ┘
                  │
               memory
~~~

The last rule is the important one. Many cores can *read* the same line at the same time. Before a core *writes*, all other copies must go. If two cores write to one line in turn, the line travels between them each time. The processor doesn't know or care which of the 64 bytes each core wanted.

## The pattern

**Predict, count, change one thing, measure.** Time says *that* something is slow, and a counter says *why*. Keep a change only if both agree.

## Build it

### Step 1: Your machine

~~~bash
lscpu -C
~~~

~~~text
NAME ONE-SIZE ALL-SIZE WAYS TYPE        LEVEL  SETS PHY-LINE COHERENCY-SIZE
L1d       32K     256K    8 Data            1    64        1             64
L1i       32K     256K    8 Instruction     1    64        1             64
L2       512K       4M    8 Unified         2  1024        1             64
L3        16M      16M   16 Unified         3 16384        1             64
~~~

`ONE-SIZE` is for one core, and `COHERENCY-SIZE` is the size of a line. Our laptop has eight cores (a Ryzen 7 5850U, under WSL2), and one L3 for all of them. Write your own sizes down: you'll find them again in a moment, without asking for them.

### Step 2: How far away is the data?

This program goes from line to line, and each line says which one is next. So the processor can't start a read before the last one is done, and you measure one read at a time.

<!-- file: wire/klog/examples/ladder.rs -->
~~~rust
//! ladder: how long one read takes, with more and more memory.

use std::{hint::black_box, time::Instant};

/// One cache line. It says which line to visit next.
#[repr(align(64))]
#[derive(Clone)]
struct Line(usize);

fn random(state: &mut u64) -> u64 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    *state
}

/// Nanoseconds for each step on a round trip through all lines.
fn walk(bytes: usize, shuffled: bool) -> f64 {
    let count = bytes / size_of::<Line>();
    let mut order: Vec<usize> = (0..count).collect();
    if shuffled {
        let mut seed = 42;
        for i in (1..count).rev() {
            order.swap(i, (random(&mut seed) % (i as u64 + 1)) as usize);
        }
    }
    let mut lines = vec![Line(0); count];
    for (i, &line) in order.iter().enumerate() {
        lines[line].0 = order[(i + 1) % count];
    }
    // The first round only brings the lines in, and isn't measured.
    let mut at = 0;
    for _ in 0..count {
        at = lines[at].0;
    }
    let steps = 10_000_000;
    let start = Instant::now();
    for _ in 0..steps {
        at = lines[at].0;
    }
    let time = start.elapsed();
    black_box(at);
    time.as_nanos() as f64 / steps as f64
}

fn main() {
    println!("   memory  in order  at random");
    for power in 4..=18 {
        let kib = 1 << power;
        let size = if kib < 1024 {
            format!("{kib} KiB")
        } else {
            format!("{} MiB", kib / 1024)
        };
        println!(
            "{size:>9}  {:>5.1} ns   {:>5.1} ns",
            walk(kib * 1024, false),
            walk(kib * 1024, true)
        );
    }
}
~~~

- `#[repr(align(64))]` makes each `Line` as large as a cache line, and puts it at the start of one.
- `order` is a round trip through all lines: from front to back, or shuffled. Both visit every line, with exactly the same instructions.
- `black_box` tells the compiler that somebody needs the result. Without it, the compiler could remove the whole loop.

**Predict first.** At which sizes will the time go up? How much slower is a shuffled trip through 256 MiB than one from front to back? Write it down, then run it. `taskset -c 2` keeps the program on one processor:

~~~bash
cd wire/klog
cargo build --release --examples
taskset -c 2 target/release/examples/ladder
~~~

~~~text
   memory  in order  at random
   16 KiB    1.6 ns     1.6 ns
   32 KiB    1.6 ns     1.6 ns
   64 KiB    1.6 ns     3.6 ns
  128 KiB    1.6 ns     3.6 ns
  256 KiB    1.6 ns     3.7 ns
  512 KiB    1.6 ns     5.9 ns
    1 MiB    1.6 ns    13.0 ns
    2 MiB    1.7 ns    15.1 ns
    4 MiB    1.6 ns    14.2 ns
    8 MiB    1.6 ns    26.8 ns
   16 MiB    3.8 ns   108.5 ns
   32 MiB    4.3 ns   124.8 ns
   64 MiB    6.2 ns   146.3 ns
  128 MiB    5.7 ns   148.1 ns
  256 MiB    4.3 ns   159.1 ns
~~~

Read the right column from top to bottom. Up to 32 KiB, everything is in L1. Then come L2, up to about 512 KiB, and L3, up to about 8 MiB. After that, every read goes to memory, and takes **a hundred times** as long as the first ones. The steps aren't sharp, and L3 seems smaller than its 16 MiB, because other programs use it too. With much memory, the processor must also look up where each page is, and those lookups miss as well.

Now the left column. It's the same number of reads from the same memory, but the next line is always the neighbour. The processor notices, and fetches lines before you ask. That's called **prefetching**, and it's why a scan through an array is so hard to beat.

So Big-O counts steps, and here one step costs between 1.6 and 160 ns. It also explains lesson 04: a set jumps around in memory, and sorting mostly walks.

### Step 3: What the processor guesses

A processor works on many instructions at once. When it comes to an `if`, it often can't know the answer yet. It doesn't wait: it guesses which way it goes, and runs on. If the guess was right, nothing was lost. If not, it throws the work away and starts again from the `if`.

This program adds up the lengths of all large frames, in two ways:

<!-- file: wire/klog/examples/guess.rs -->
~~~rust
//! guess random|sorted if|math [HOW MANY]: adds up the frames of 500 bytes or more, again and again.

use std::{env, hint::black_box, time::Instant};

fn random(state: &mut u64) -> u64 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    *state
}

fn with_if(lengths: &[u32]) -> u64 {
    let mut sum = 0;
    for &length in lengths {
        if length >= 500 {
            sum += u64::from(black_box(length));
        }
    }
    sum
}

/// `length >= 500` is 1 or 0, so there's nothing to decide.
fn with_math(lengths: &[u32]) -> u64 {
    let mut sum = 0;
    for &length in lengths {
        sum += u64::from(length >= 500) * u64::from(black_box(length));
    }
    sum
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let [order, how, rest @ ..] = &args[..] else {
        panic!("guess random|sorted if|math [HOW MANY]")
    };
    let count = rest
        .first()
        .map_or(1 << 16, |text| text.parse().expect("a number"));
    let mut seed = 42;
    let mut lengths: Vec<u32> = (0..count)
        .map(|_| (random(&mut seed) % 1000) as u32)
        .collect();
    if order == "sorted" {
        lengths.sort_unstable();
    }
    let sum = if how == "if" { with_if } else { with_math };
    let rounds = 300_000_000 / count;
    let start = Instant::now();
    let mut total = 0;
    for _ in 0..rounds {
        total += sum(black_box(&lengths));
    }
    let time = start.elapsed().as_nanos() as f64 / (rounds * count) as f64;
    println!("{order} {how}, {count} lengths: {time:.2} ns each (sum {total})");
}
~~~

**Predict:** the same 65,536 lengths, once in random order and once sorted. The same additions, the same result. Which is faster, and by how much?

~~~bash
for how in "random if" "sorted if" "random math"; do
  taskset -c 2 target/release/examples/guess $how
done
~~~

~~~text
random if, 65536 lengths: 2.94 ns each (sum 112626957589)
sorted if, 65536 lengths: 0.54 ns each (sum 112626957589)
random math, 65536 lengths: 0.55 ns each (sum 112626957589)
~~~

Five times as fast, only because the data is sorted. The counters say why. The `perftools` image is the one from lesson 04. `--privileged` gives the container the powers of root on your whole machine, so run it only on a machine you own:

~~~bash
perf_() { docker run --rm --privileged -v "$PWD:$PWD" -w "$PWD" perftools perf stat "$@"; }
perf_ -e cycles:u,instructions:u,branches:u,branch-misses:u taskset -c 2 target/release/examples/guess random if
perf_ -e cycles:u,instructions:u,branches:u,branch-misses:u taskset -c 2 target/release/examples/guess sorted if
~~~

| | random, `if` | sorted, `if` | random, math |
|---|---|---|---|
| Instructions | 2.40 billion | 2.41 billion | 2.70 billion |
| Cycles | **3.37 billion** | 0.62 billion | 0.61 billion |
| Instructions per cycle | 0.71 | 3.89 | 4.45 |
| Wrong guesses | **122 million** | 67 thousand | 13 thousand |

The first two run the same instructions. The only difference is 122 million wrong guesses, and they cost 2.76 billion cycles: about **23 cycles for each**. Sorted, the answer is "no" for the first half and "yes" for the second, and that's easy to guess. The third one has nothing to guess, so the order doesn't matter to it. It runs *more* instructions, and it's as fast as the sorted one.

Now the trap. Do it again with fewer lengths. They're just as random:

~~~bash
for count in 1000 4000 16000 32000 65536 1000000; do
  taskset -c 2 target/release/examples/guess random if $count
done
~~~

~~~text
random if, 1000 lengths: 0.88 ns each (sum 107437200000)
random if, 4000 lengths: 0.95 ns each (sum 110577300000)
random if, 16000 lengths: 1.08 ns each (sum 110558175000)
random if, 32000 lengths: 2.50 ns each (sum 111936581250)
random if, 65536 lengths: 3.04 ns each (sum 112626957589)
random if, 1000000 lengths: 3.34 ns each (sum 112289993400)
~~~

With 16,000 random lengths, the wrong guesses are nearly gone. The program goes through the same list again and again, and **the processor has learned the list by heart**. Your real frames come only once. So a benchmark that repeats a small input can hide exactly the cost that you'll have in production.

Don't start to replace every `if` with arithmetic now. Nearly all of them are easy to guess: "is this an error?" is nearly always no. Look at `branch-misses` first. If it's below 1%, there's nothing to win.

### Step 4: Measure your ring

Your ring has one producer and one consumer, no lock, and no system calls. How long does one value take?

<!-- file: wire/klog/examples/ring.rs -->
~~~rust
//! ring one|two [PAUSE] [HOW MANY]: how long one value needs through the ring, with one thread or with two.
//! Who finds the ring full or empty waits for PAUSE turns before asking again.

use std::{env, hint::spin_loop, thread, time::Instant};

use klog::spsc::channel;

fn wait(pause: u64) {
    for _ in 0..pause {
        spin_loop();
    }
}

fn one(count: u64) {
    let (mut tx, mut rx) = channel::<u64, 1024>();
    for value in 0..count {
        tx.try_push(value).expect("there's room");
        assert_eq!(rx.try_pop(), Some(value));
    }
}

fn two(count: u64, pause: u64) {
    let (mut tx, mut rx) = channel::<u64, 1024>();
    thread::scope(|scope| {
        scope.spawn(move || {
            for value in 0..count {
                while tx.try_push(value).is_err() {
                    wait(pause);
                }
            }
        });
        scope.spawn(move || {
            for value in 0..count {
                let got = loop {
                    match rx.try_pop() {
                        Some(got) => break got,
                        None => wait(pause),
                    }
                };
                assert_eq!(got, value);
            }
        });
    });
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let number = |place: usize, usual| {
        args.get(place)
            .map_or(usual, |text| text.parse().expect("a number"))
    };
    let (pause, count) = (number(1, 1), number(2, 20_000_000));
    let mut times: Vec<f64> = (0..9)
        .map(|_| {
            let start = Instant::now();
            if args[0] == "one" {
                one(count)
            } else {
                two(count, pause)
            }
            start.elapsed().as_nanos() as f64 / count as f64
        })
        .collect();
    times.sort_by(f64::total_cmp);
    println!(
        "{}, pause {pause}: {:.1} ns for each value ({:.1} to {:.1})",
        args[0], times[4], times[0], times[8]
    );
}
~~~

`spin_loop` tells the processor that we're only waiting. With two threads, `PAUSE` says how many of them to do before asking the ring again.

**Predict:** with one thread that pushes and pops, and with two threads that work at the same time. Will two be faster?

~~~bash
cargo build --release --examples
cp target/release/examples/ring target/ring-before
target/ring-before one
taskset -c 2,4 target/ring-before two
~~~

~~~text
one, pause 1: 1.8 ns for each value (1.8 to 2.0)
two, pause 1: 16.8 ns for each value (12.5 to 17.1)
~~~

Two threads are **nine times slower** than one. No lock is waiting, and no instruction is slow. To see what it is, count how many lines come from another core's cache. The name of this counter is AMD's. On Intel, look for one with `snoop` or `xsnp` in `perf list`:

~~~bash
perf_ -e instructions:u,cycles:u,ls_dmnd_fills_from_sys.int_cache:u taskset -c 2,4 target/ring-before two
~~~

~~~text
two, pause 1: 17.6 ns for each value (13.6 to 18.4)
       21877966500      cycles:u
        6488577262      instructions:u                   #    0.30  insn per cycle
         202548071      ls_dmnd_fills_from_sys.int_cache:u
~~~

The run moved 180 million values, and 203 million lines: **more than one line for each value**. Look at your own struct again:

~~~text
 struct Inner { slots, read: AtomicUsize, write: AtomicUsize }

   one line of 64 bytes:   [ read │ write │ … slots … ]
                              ▲       ▲
              the consumer writes     the producer writes
~~~

The two counters are neighbours. The producer never writes `read`, and the consumer never writes `write`, but each write takes the whole line away from the other. This is **false sharing**: they share a line, and not the data. The [query engine lesson on threads](../../../3-tracks/data-infrastructure/03-a-query-engine/lessons/08-many-threads.md) of the data track shows it in its purest form, with eight counters.

### Step 5: A line for each counter

Each counter gets lines of its own. We take two, 128 bytes, because many processors fetch a line together with its neighbour:

<!-- edit: wire/klog/src/spsc.rs -->
~~~rust
use crate::ring_sync::{Arc, AtomicUsize, Ordering, Slot};

struct Inner<T, const N: usize> {
    slots: [Slot<T>; N],
    read: AtomicUsize,
    write: AtomicUsize,
}
~~~
~~~rust
use crate::ring_sync::{Arc, AtomicUsize, Ordering, Slot};
use std::ops::Deref;

/// Something with cache lines of its own. Two of them, because many processors fetch a line together with its neighbour.
#[repr(align(128))]
struct Alone<T>(T);

impl<T> Deref for Alone<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

struct Inner<T, const N: usize> {
    slots: [Slot<T>; N],
    read: Alone<AtomicUsize>,
    write: Alone<AtomicUsize>,
}
~~~

`Deref` lets `self.0.read.load(…)` work as before, so only the place where the counters are made changes:

<!-- edit: wire/klog/src/spsc.rs -->
~~~rust
        read: AtomicUsize::new(start),
        write: AtomicUsize::new(start),
~~~
~~~rust
        read: Alone(AtomicUsize::new(start)),
        write: Alone(AtomicUsize::new(start)),
~~~

Nobody sees such a layout in a review, and a small change can undo it. So write a test for it. A test of the *time* would fail on a busy machine, but one of the *layout* never does:

<!-- edit: wire/klog/src/spsc.rs -->
~~~rust
mod tests {
    use super::*;
~~~
~~~rust
mod tests {
    use super::*;
    use std::mem::offset_of;

    #[test]
    fn each_counter_has_cache_lines_of_its_own() {
        type Ring = Inner<u64, 8>;
        let (read, write, slots) = (
            offset_of!(Ring, read),
            offset_of!(Ring, write),
            offset_of!(Ring, slots),
        );
        let line = |place: usize| place / 128;
        assert_ne!(line(read), line(write), "both counters are on one line");
        assert_ne!(line(read), line(slots), "read shares a line with the slots");
        assert_ne!(
            line(write),
            line(slots),
            "write shares a line with the slots"
        );
    }
~~~

~~~bash
cargo test spsc --lib
cargo build --release --examples
cp target/release/examples/ring target/ring-padded
taskset -c 2,4 target/ring-padded two
~~~

<!-- run: cd wire/klog && cargo test --quiet spsc::tests --lib | grep -q '2 passed' -->

~~~text
two, pause 1: 10.7 ns for each value (9.6 to 12.6)
~~~

From 16.8 ns to 10.7. That's better, but one thread alone still needs only 1.8. And the counter says that there's still about one line for each value. So false sharing was only a part of it.

### Step 6: Don't ask when you know the answer

What's left is *true* sharing: the consumer really must read `write`, and the producer really writes it. But must it read it **every time**?

If the consumer saw 100 values in the ring, it can take 100 before it has to look again. So each side remembers what it last saw:

<!-- edit: wire/klog/src/spsc.rs -->
~~~rust
pub struct Producer<T, const N: usize>(Arc<Inner<T, N>>);
pub struct Consumer<T, const N: usize>(Arc<Inner<T, N>>);
~~~
~~~rust
/// The number is the other side's counter, as we last saw it.
pub struct Producer<T, const N: usize>(Arc<Inner<T, N>>, usize);
pub struct Consumer<T, const N: usize>(Arc<Inner<T, N>>, usize);
~~~

<!-- edit: wire/klog/src/spsc.rs -->
~~~rust
    (Producer(Arc::clone(&inner)), Consumer(inner))
~~~
~~~rust
    (Producer(Arc::clone(&inner), start), Consumer(inner, start))
~~~

In `try_push`:

<!-- edit: wire/klog/src/spsc.rs -->
~~~rust
        let read = self.0.read.load(Ordering::Acquire);
        if write.wrapping_sub(read) >= N {
            return Err(value);
        }
~~~
~~~rust
        if write.wrapping_sub(self.1) >= N {
            self.1 = self.0.read.load(Ordering::Acquire);
            if write.wrapping_sub(self.1) >= N {
                return Err(value);
            }
        }
~~~

And in `try_pop`:

<!-- edit: wire/klog/src/spsc.rs -->
~~~rust
        let write = self.0.write.load(Ordering::Acquire);
        if read == write {
            return None;
        }
~~~
~~~rust
        if read == self.1 {
            self.1 = self.0.write.load(Ordering::Acquire);
            if read == self.1 {
                return None;
            }
        }
~~~

Is that still safe? An old value of the other side's counter can only be too *small*. The producer then thinks that the ring is fuller than it is, and looks again. It never thinks that a slot is free when it isn't. And the `Acquire` that saw the counter covers everything the other side did before, also when we use the number later.

That's an argument, and Core 05 taught you not to stop there. The model checker from its lesson 07 runs this very file:

~~~bash
cargo test --quiet --manifest-path checks/loom/Cargo.toml
~~~

<!-- run: cd wire/klog && cargo test --quiet --manifest-path checks/loom/Cargo.toml -->

**Predict,** then measure:

~~~bash
cargo build --release --examples
taskset -c 2,4 target/release/examples/ring two
~~~

~~~text
two, pause 1: 23.0 ns for each value (22.5 to 23.7)
~~~

**It got slower**, and it's now the slowest of all. This isn't an accident: we ran it many times, and it stayed that way.

### Step 7: Be patient

Our first explanation was that the ring is nearly always empty. It sounded right, so we counted, and it was wrong. It's nearly always **full**: here, the producer is the faster one. With a pause of 1, it was refused about once for every two values.

Now it makes sense. The producer finds the ring full, and asks for `read` again as fast as it can. Each time, it takes the line away from the consumer, the only one who can end its wait. As soon as one or two slots are free, it fills them, and has to ask again. It remembers a number that's used up at once.

So let whoever finds the ring full or empty wait a little, until there's something worth remembering:

~~~bash
for pause in 1 4 16 64; do
  for ring in target/ring-before target/ring-padded target/release/examples/ring; do
    taskset -c 2,4 $ring two $pause
  done
done
~~~

| ns for each value | pause 1 | 4 | 16 | 64 |
|---|---|---|---|---|
| Before | 16.8 | 8.4 | 6.5 | 8.9 |
| Counters on lines of their own | 10.7 | 6.5 | 6.2 | 6.4 |
| … and remembering | 23.0 | 6.8 | **3.2** | **2.9** |

| | Lines from the other core, for each value |
|---|---|
| Before, pause 1 | 1.13 |
| Own lines, pause 1 | 1.04 |
| Remembering, pause 16 | **0.28** |

With a pause of 16, the producer was refused once in 200 values, and not once in two.

From 16.8 to 3.2 ns: **five times as fast**, with the same promises. Neither the padding nor the remembering did it alone, and one of them made it worse at first. If you'd only read about these tricks and put them in, you'd have a slower ring and a good feeling.

0.28 lines is close to the end. Eight values of 8 bytes fit on a line, and each line of slots has to travel once, so 0.125 is the least that's possible.

Waiting costs something too. A pause of 64 is a longer wait for the first value after a silence, and a thread that spins uses a whole processor. That's fine for a data plane under load. A quiet service should sleep instead, as in [Core 05, lesson 08](../../05-rust-for-systems/lessons/08-poll-a-future-by-hand.md).

<!-- run: cd wire/klog && cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet && cargo build --quiet --release --examples && ./target/release/examples/ring one 1 100000 && ./target/release/examples/ring two 16 100000 && ./target/release/examples/guess random math 1000 -->

### Step 8: Break it on purpose

In `src/spsc.rs`, remove the line `#[repr(align(128))]`. Everything still works, and is only slower again. Run the tests:

~~~bash
cargo test spsc --lib
~~~

<!-- run: cd wire/klog && cp src/spsc.rs /tmp/spsc-$$ && sed -i '/^#\[repr(align(128))\]$/d' src/spsc.rs && out=$(cargo test spsc --lib 2>&1 || true); cp /tmp/spsc-$$ src/spsc.rs && rm /tmp/spsc-$$ && grep -q 'both counters are on one line' <<< "$out" -->

~~~text
assertion `left != right` failed: both counters are on one line
  left: 0
 right: 0
~~~

Put the line back. Then break the promise and not the speed: in `try_pop`, change the `Acquire` to `Relaxed`, and run the model checker again:

<!-- run: cd wire/klog && cp src/spsc.rs /tmp/spsc-$$ && sed -i 's/self\.0\.write\.load(Ordering::Acquire)/self.0.write.load(Ordering::Relaxed)/' src/spsc.rs && out=$(cargo test --quiet --manifest-path checks/loom/Cargo.toml 2>&1 || true); cp /tmp/spsc-$$ src/spsc.rs && rm /tmp/spsc-$$ && grep -q 'Causality violation' <<< "$out" -->

~~~text
Causality violation: Concurrent read and write accesses.
~~~

Put that back too. You have one check for the layout and one for the orderings, and neither needs a stopwatch.

### Step 9: Two sockets, two memories

Large servers often have two processors, each with its own memory. Together they're one machine, but a core reaches the other processor's memory only through a link, and that takes longer. It's called **NUMA**, non-uniform memory access.

~~~bash
lscpu | grep NUMA
~~~

~~~text
NUMA node(s):                            1
NUMA node0 CPU(s):                       0-15
~~~

One node, so we can't measure it here, and we won't show you numbers that aren't ours. If you see two or more:

- Linux puts a page on the node of the thread that **touches it first** ([lesson 09](09-process-memory-and-the-page-cache.md) showed you that first touch). If one thread fills a big array at the start, and all threads use it later, half of them work far from their data. Let each thread fill its own part.
- `numactl --cpunodebind=0 --membind=0 PROGRAM` keeps a program and its memory on one node. Run it like that and without, and you know what NUMA costs you.
- Two threads that share a ring belong on the same node.

### Step 10: What a virtual machine hides

These measurements ran under WSL2, which is a virtual machine, and most servers you rent are one too. Ask for a few more counters:

~~~bash
perf_ -e LLC-loads,stalled-cycles-backend,cache-misses true
docker run --rm --privileged perftools perf c2c record true
~~~

~~~text
   <not supported>      LLC-loads
   <not supported>      stalled-cycles-backend
             26598      cache-misses
failed: memory events not supported
~~~

- **L3 is invisible.** Other virtual machines and Windows use it too, and the hypervisor doesn't show it. `perf c2c`, the tool that names the falsely shared line and its writers, needs something that's missing as well. On a real Linux machine, use it first.
- **A name isn't a promise.** On this processor, `cache-misses` counts reads that missed *L2*. On many others, it's the last level. Compare numbers from one machine, and look the event up before you compare two.
- **Processors aren't what they say.** `lscpu -e=CPU,CORE` says that processors 2 and 3 are two threads of one core here, so they'd share L1, and no line would have to travel. We ran the ring on both pairs: 17.4 ns on 2 and 3, 16.8 on 2 and 4, and more than one line for each value both times. So 2 and 3 weren't on one core. The hypervisor puts them where it likes.

If a number looks strange in a virtual machine, that doesn't mean that you're wrong. Say where you measured.

## Check it

- [ ] You have your own ladder, and can point to L1, L2 and L3 in it.
- [ ] `guess random if` is slower than `guess sorted if` with the same number of instructions, and your counters show why.
- [ ] `cargo test spsc --lib` has a test for the layout, and it fails without the padding.
- [ ] The model checker passes on the new ring.
- [ ] You have the table from step 7 for your machine, and compared it with your predictions.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| The ladder has no steps, or jumps around | Something else is running. Close the browser, plug the laptop in, and take the middle of a few runs |
| `sorted` isn't faster than `random` | You built without `--release` |
| Two threads take many microseconds for each value | Both are on one processor. Give `taskset` two, and check with `nproc` that you have them |
| `<not supported>` for all events, also `cycles` | The virtual machine shows no counters at all. Times still work. Many cloud machines are like that |
| The remembering ring is faster at pause 1 as well | Then that's how it is on your machine. Write it down, with the name of the processor |

**Explain it:** What does a core need before it can write to a line? What's the difference between false and true sharing, and which of them does padding fix? Why did remembering the counter make the ring slower at first? Why can sorted data be faster, although the program runs the same instructions? How can a small benchmark hide wrong guesses?

**Read.** Ulrich Drepper, [*What Every Programmer Should Know About Memory*](https://people.freebsd.org/~lstewart/articles/cpumemory.pdf), sections 3 and 6: old, long, and still the best. Then Mara Bos, *Rust Atomics and Locks*, [chapter 7](https://marabos.nl/atomics/hardware.html), on how processors keep their caches in step.
