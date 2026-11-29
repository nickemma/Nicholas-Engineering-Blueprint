# 07 Check interleavings, memory, and malformed input

> Module: Rust for systems · Time: ~7 h · Builds on: 06

## The problem

You've now written three kinds of code that ordinary tests can't fully check:

- **Concurrent code** (the ring). Lesson 05's drill ran a broken hand-off 20,000 times without one failure. A test only sees the thread interleavings and memory orderings your machine happened to produce.
- **`unsafe` code** (the ring's slots, the C wrapper). Lesson 03's one-past-the-end read returned 206 instead of 6 and carried on. Undefined behaviour often looks like a slightly wrong number, or like nothing at all.
- **Parsers** (the frame cursor). Your tests try the inputs you thought of. An attacker, or a damaged disk, tries the ones you didn't.

Each of these has a tool built for exactly that blind spot. None of them replaces the others, and none replaces tests. This lesson runs each one against the code it suits, and, most importantly, **breaks the code on purpose** to watch each tool catch what the ordinary tests missed. A tool you've never seen fail is a tool you can't trust.

## The mental model

| Tool | How it works | Catches | Can't see |
|---|---|---|---|
| **Loom** | Reruns a small test under **every** interleaving and every memory-ordering outcome Rust's model allows | Wrong orderings, races on `UnsafeCell`, lost updates | Anything bigger than a few threads and steps |
| **Miri** | Runs your Rust in an interpreter that checks each operation against Rust's rules | Out-of-bounds reads, use of uninitialised memory, broken borrow rules in `unsafe`, data races, leaks | C code (it can't interpret it), and it's very slow |
| **ThreadSanitizer (TSan)** | Instruments a native build to record which thread touches which memory, and which synchronisation orders those accesses | Data races between accesses this run makes, even when the timing happened to be harmless | Races on paths the run didn't take |
| **AddressSanitizer (ASan)** | Surrounds every allocation with poisoned bytes and checks every access | Out-of-bounds and use-after-free, **in C too** | Code that wasn't compiled with it |
| **Fuzzing** | Generates millions of mutated inputs, guided by which code they reach | Panics and broken assertions on inputs nobody wrote | Bugs with no assertion to fail |

## The pattern

**One tool per blind spot, and prove each one can fail.** Run the model checker on the concurrency core, Miri and the sanitizers on the `unsafe` paths, and the fuzzer on the parser. For each, keep a deliberately broken version and check that the tool rejects it. Record the toolchain and the counts, because a "pass" means nothing without them.

## Build it

### Step 1: Model the ring with Loom

Loom replaces `std`'s atomics, `Arc`, `UnsafeCell` and threads with versions it controls. Its `loom::model` runs a test again and again, choosing a different interleaving each time, until it has covered every possible one. That only works for small tests: the number of interleavings grows explosively, so the model uses a one-slot ring and two threads.

This is why lesson 06 put the slots and atomics behind `ring_sync.rs`. The Loom crate compiles the **same** `src/spsc.rs` with its own `ring_sync.rs` underneath, so the code it checks is the code you ship. Create `checks/loom/Cargo.toml`:

<!-- file: checks/loom/Cargo.toml -->
~~~toml
[package]
name = "switchyard-loom"
version = "0.1.0"
edition = "2024"

[dev-dependencies]
loom = "=0.7.2"
~~~

It's a separate small package, so Loom never becomes a dependency of `klog` itself. `[dev-dependencies]` means Loom is only needed to build tests. Create `checks/loom/src/lib.rs`:

<!-- file: checks/loom/src/lib.rs -->
~~~rust
#[cfg(test)]
mod ring_sync;

#[cfg(test)]
#[path = "../../../src/spsc.rs"]
mod spsc;

#[cfg(test)]
mod tests {
    use loom::sync::Arc;
    use loom::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use loom::thread;

    #[test]
    fn slot_is_published_before_read_and_reused_after_release() {
        loom::model(|| {
            let (mut tx, mut rx) = crate::spsc::channel::<u32, 1>();
            let producer = thread::spawn(move || {
                assert_eq!(tx.try_push(7), Ok(()));
                tx.try_push(9).is_ok()
            });
            let consumer = thread::spawn(move || {
                let first = rx.try_pop();
                (rx, first)
            });
            let sent_twice = producer.join().unwrap();
            let (mut rx, first) = consumer.join().unwrap();
            match first {
                None => {
                    assert!(!sent_twice);
                    assert_eq!(rx.try_pop(), Some(7));
                }
                Some(7) if sent_twice => assert_eq!(rx.try_pop(), Some(9)),
                Some(7) => {}
                Some(other) => panic!("unexpected value {other}"),
            }
            assert_eq!(rx.try_pop(), None);
        });
    }

    #[test]
    #[should_panic(expected = "relaxed flag allowed stale data")]
    fn relaxed_flag_has_a_counterexample() {
        loom::model(|| {
            let payload = Arc::new(AtomicUsize::new(0));
            let ready = Arc::new(AtomicBool::new(false));
            let write_payload = Arc::clone(&payload);
            let write_ready = Arc::clone(&ready);
            let writer = thread::spawn(move || {
                write_payload.store(42, Ordering::Relaxed);
                write_ready.store(true, Ordering::Relaxed);
            });
            if ready.load(Ordering::Relaxed) {
                assert_eq!(
                    payload.load(Ordering::Relaxed),
                    42,
                    "relaxed flag allowed stale data"
                );
            }
            writer.join().unwrap();
        });
    }
}
~~~

Create `checks/loom/src/ring_sync.rs`:

<!-- file: checks/loom/src/ring_sync.rs -->
~~~rust
pub(crate) use loom::sync::Arc;
pub(crate) use loom::sync::atomic::{AtomicUsize, Ordering};

use loom::cell::UnsafeCell;
use std::mem::MaybeUninit;

pub(crate) struct Slot<T>(UnsafeCell<MaybeUninit<T>>);

impl<T> Slot<T> {
    pub(crate) fn new() -> Self {
        Self(UnsafeCell::new(MaybeUninit::uninit()))
    }

    pub(crate) fn with<R>(&self, use_ptr: impl FnOnce(*const MaybeUninit<T>) -> R) -> R {
        self.0.with(use_ptr)
    }

    pub(crate) fn with_mut<R>(&self, use_ptr: impl FnOnce(*mut MaybeUninit<T>) -> R) -> R {
        self.0.with_mut(use_ptr)
    }
}

pub(crate) fn model(test: impl Fn() + Send + Sync + 'static) {
    loom::model(test);
}
~~~

- `#[path = "../../../src/spsc.rs"] mod spsc;` compiles the real ring file as a module of this crate. Inside it, `crate::ring_sync` now means **this** crate's Loom version.
- In the Loom `ring_sync.rs`, `Slot::with` and `with_mut` go through Loom's `UnsafeCell`, which records each access and checks it against the orderings. That's why lesson 06 made the ring access slots only through a closure: Loom has to know when each access starts and ends.
- `slot_is_published_before_read_and_reused_after_release` pushes twice into a one-slot ring while the consumer pops once, and checks every allowed outcome: the consumer saw nothing yet, saw 7 and the second push may have succeeded, and so on.
- `relaxed_flag_has_a_counterexample` is lesson 05's broken publication. `#[should_panic(expected = ...)]` makes it pass only if Loom **finds** the bad outcome.

~~~bash
cargo test --manifest-path checks/loom/Cargo.toml
~~~

<!-- run: cargo fmt --check --manifest-path checks/loom/Cargo.toml -->

~~~text
running 3 tests
test spsc::tests::wrapped_positions_preserve_fifo_and_capacity ... ok
test tests::relaxed_flag_has_a_counterexample - should panic ... ok
test tests::slot_is_published_before_read_and_reused_after_release ... ok

test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
~~~

Look at the middle line. Lesson 05's drill ran the Relaxed flag 20,000 times on real hardware and never saw it fail. Loom found the failing ordering immediately, because it doesn't wait for the hardware to produce it; it enumerates what the rules allow. And the ring's own unit test ran under the model too, because `ring_sync::model` is now Loom's.

### Step 2: Break the ring, and watch Loom catch it

Make a scratch copy of your package. In its `src/spsc.rs`, weaken the consumer's load of `write` in `try_pop` from `Acquire` to `Relaxed`:

~~~rust
        let write = self.0.write.load(Ordering::Relaxed);
~~~

Run the native tests in the copy first: `cargo test --test transport`. They pass, all 20,000 transfers, in order. Now run Loom in the copy:

~~~bash
cargo test --manifest-path checks/loom/Cargo.toml
~~~

~~~text
running 3 tests
test spsc::tests::wrapped_positions_preserve_fifo_and_capacity ... ok
test tests::relaxed_flag_has_a_counterexample - should panic ... ok

thread 'tests::slot_is_published_before_read_and_reused_after_release' (530) panicked at /home/ada/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/loom-0.7.2/src/rt/location.rs:115:9:
Causality violation: Concurrent read and write accesses.
~~~

"Causality violation: concurrent read and write accesses" is Loom saying: there's an allowed execution where the consumer reads the slot **while** the producer's write to it isn't yet guaranteed to have happened. Without the `Acquire`, seeing the new `write` index no longer brings the slot's contents with it (lesson 05's arrow is gone). The native tests can't see this on x86; Loom found it in a fraction of a second. Keep this broken copy: steps 4 and 5 run Miri and TSan on it too. Put the `Acquire` back in your real package.

### Step 3: Install the nightly tools

Miri, the sanitizers and `cargo fuzz` need a **nightly** compiler, the unstable build Rust ships every day. Pin one date, so everyone's results match:

~~~bash
rustup toolchain install nightly-2026-03-25 --profile minimal --component miri,rust-src
cargo +nightly-2026-03-25 install cargo-fuzz --version 0.13.1 --locked
~~~

`cargo +nightly-2026-03-25 ...` runs that toolchain for one command, without changing your default. `rust-src` is the standard library's source: the sanitizers rebuild `std` with instrumentation (`-Zbuild-std`), and Miri interprets it. Create `scripts/check-nightly.sh`, which runs each tool the same way every time:

<!-- file: scripts/check-nightly.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail

nightly="${SWITCHYARD_NIGHTLY:-nightly-2026-03-25}"
target=$(rustc "+$nightly" -vV | sed -n 's/^host: //p')

case "${1:-}" in
  miri)
    timeout 180 cargo "+$nightly" miri test --lib spsc::tests
    timeout 180 cargo "+$nightly" miri test --test transport -- --nocapture
    ;;
  tsan)
    TSAN_OPTIONS=halt_on_error=1 RUSTFLAGS=-Zsanitizer=thread           timeout 300 cargo "+$nightly" test -Zbuild-std --target "$target"           --test transport -- --nocapture
    ;;
  asan)
    ASAN_OPTIONS=halt_on_error=1 SWITCHYARD_C_ASAN=1 RUSTFLAGS=-Zsanitizer=address           timeout 300 cargo "+$nightly" test -Zbuild-std --target "$target"           --lib native::tests
    ;;
  fuzz)
    corpus=$(mktemp -d)
    trap 'rm -rf "$corpus"' EXIT
    python3 - "$corpus/frame" <<'SEED'
from pathlib import Path
import sys

Path(sys.argv[1]).write_bytes(bytes.fromhex("03000000 117863d6 389d964c 6a6f62"))
SEED
    timeout 300 cargo "+$nightly" fuzz run frames "$corpus" -- -runs=10000 -seed=305
    ;;
  *)
    printf 'usage: %s miri|tsan|asan|fuzz\n' "$0" >&2
    exit 2
    ;;
esac
~~~

Each case pins its counts and a `timeout`, so a run can't hang and its result says exactly what it covered. `SWITCHYARD_NIGHTLY` lets you try another nightly without editing the script.

### Step 4: Miri: undefined behaviour in Rust

Miri interprets your program one operation at a time, tracking every allocation, every byte's initialisation state, and which pointer is allowed to access what. It's slow, thousands of times slower than native, which is why lesson 06's threaded test uses 32 values under `cfg!(miri)`.

~~~bash
bash scripts/check-nightly.sh miri
~~~

~~~text
running 1 test
test spsc::tests::wrapped_positions_preserve_fifo_and_capacity ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 23 filtered out; finished in 0.29s
...
running 2 tests
test rejected_popped_and_unread_values_drop_once ... ok
test two_threads_transfer_in_order ... transferred 32 ordered values
ok
~~~

Every `assume_init_read`, every `assume_init_drop` and every slot write in the ring was checked against the rules, including the drop counting: a double drop or a read of an uninitialised slot would have stopped it.

Now point Miri at lesson 03's bug. Miri needs a Cargo package, so make a throwaway one and put the drill in it:

~~~bash
mkdir -p ~/scratch && cd ~/scratch
cargo new --quiet one-past
cp ~/blueprint/klog/drills/one_past.rs one-past/src/main.rs
cd one-past && cargo +nightly-2026-03-25 miri run
cd ~/blueprint/klog
~~~

~~~text
correct length: 6
error: Undefined Behavior: attempting a read access using <3742> at alloc109[0x3], but that tag does not exist in the borrow stack for this location
 --> src/main.rs:5:37
  |
5 |         total += u64::from(unsafe { *data.as_ptr().add(i) });
  |                                     ^^^^^^^^^^^^^^^^^^^^^ this error occurs as part of an access at alloc109[0x3..0x4]
  |
  = help: this indicates a potential bug in the program: it performed an invalid operation, but the Stacked Borrows rules it violated are still experimental
help: <3742> was created by a SharedReadOnly retag at offsets [0x0..0x3]
~~~

The correct call ran. The wrong one stopped at its first bad read. The native run printed 206 and kept going; Miri says exactly what's wrong: a read at offset 3 (`[0x3]`) through a pointer that was only ever allowed to see offsets 0 to 3 (`[0x0..0x3]`, the three bytes of `data`). The memory was there (it belonged to `memory`), but **this pointer** had no right to it. That's the rule `unsafe` code must follow, and only a tool like Miri checks it.

Miri also checks for **data races**. Run the `miri` case in the broken copy from step 2, with the `Relaxed` load:

~~~text
test two_threads_transfer_in_order ... error: Undefined Behavior: Data race detected between (1) retag write on thread `unnamed-3` and (2) retag read of type `std::mem::MaybeUninit<usize>` on thread `unnamed-4` at alloc44525+0x10
  --> src/spsc.rs:59:46
   |
59 |         let value = slot.with(|ptr| unsafe { (*ptr).assume_init_read() });
   |                                              ^^^^^^ (2) just happened here
   |
help: and (1) occurred earlier here
  --> src/spsc.rs:42:22
   |
42 |             unsafe { (*ptr).write(value) };
   |                      ^^^^^^^^^^^^^^^^^^^
~~~

The producer's write to the slot (line 42) and the consumer's read of it (line 59) aren't ordered by any Release/Acquire pair, so to Miri they're a race, **whatever the timing was**. Miri doesn't wait for the bad interleaving: it tracks happens-before, lesson 05's arrows, for every access.

### Step 5: The sanitizers: native runs, and C

Miri can't run C. The sanitizers can, because they work at compile time: they add a check around every memory access in whatever code is compiled with them. Run ThreadSanitizer on the full 20,000-value threaded test, and AddressSanitizer on the C wrapper:

~~~bash
bash scripts/check-nightly.sh tsan
bash scripts/check-nightly.sh asan
~~~

~~~text
running 2 tests
test rejected_popped_and_unread_values_drop_once ... ok
transferred 20000 ordered values
test two_threads_transfer_in_order ... ok
...
running 1 test
test native::tests::c_matches_the_rust_sum_at_the_slice_bounds ... ok
~~~

TSan works the same way as Miri's race check: it records the happens-before relation between threads while the native program runs. Run the `tsan` case in step 2's broken copy:

~~~text
WARNING: ThreadSanitizer: data race (pid=1380)
  Read of size 8 at 0x721800003010 by thread T4:
    ...
    #3 <klog::spsc::Consumer<usize, 8>>::try_pop::{closure#0} /home/ada/blueprint/klog/src/spsc.rs:59
    ...
  Previous write of size 8 at 0x721800003010 by thread T3:
    #0 <core::mem::maybe_uninit::MaybeUninit<usize>>::write ...
    #1 <klog::spsc::Producer<usize, 8>>::try_push::{closure#0} /home/ada/blueprint/klog/src/spsc.rs:42
~~~

The same two lines as Miri found, at full speed and the full 20,000 transfers. The plain tests in that copy passed. TSan instruments the same accesses and reports the missing synchronisation.

Look at the `asan` case in the script: as well as `RUSTFLAGS=-Zsanitizer=address` for Rust, it sets `SWITCHYARD_C_ASAN=1`, which makes `build.rs` compile the C with `-fsanitize=address`. Without that, the C function would read memory without any checks, and ASan couldn't see the one place a bad read is most likely.

Now break the wrapper. In a scratch copy, make `sum` pass one byte too many:

~~~rust
    unsafe { sum_bytes(data.as_ptr(), data.len() + 1) }
~~~

The existing test fails on its own here, with a wrong sum for an empty slice. But a wrong length doesn't always change the answer: the extra byte might happen to be 0. Add a test where the slice is a whole heap allocation:

~~~rust
#[test]
fn reads_only_its_own_heap_bytes() {
    let heap = vec![1u8, 2, 3];
    assert_eq!(sum(&heap), 6);
}
~~~

Without ASan, this test passes or fails depending on whatever byte happens to follow the vector in memory. Under ASan (the same command as the script's `asan` case, filtered to this test with `--lib native::reads_only_its_own_heap_bytes`):

~~~text
running 1 test
=================================================================
==179==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x765cff7e1013 at pc 0x647c0c9e3797 bp 0x763cfd1fd7e0 sp 0x763cfd1fd7d8
READ of size 1 at 0x765cff7e1013 thread T1
    #0 0x647c0c9e3796  (/home/ada/blueprint/klog/target/x86_64-unknown-linux-gnu/debug/deps/klog-998558f88050684b+0x39f796)
...
0x765cff7e1013 is located 0 bytes after 3-byte region [0x765cff7e1010,0x765cff7e1013)
...
==179==ABORTING
~~~

"READ of size 1, located 0 bytes after 3-byte region": the C loop read exactly one byte past the vector's three. That's Heartbleed's shape, caught on the first byte, inside C. (The stack frames show addresses only, because the container had no symbolizer installed. With `llvm-symbolizer` on your `PATH`, they show function names.)

### Step 6: Fuzz the parser

A **fuzzer** generates inputs, watches which code paths each one reaches (**coverage**), and mutates the ones that found new paths. It needs a **target**: a function that takes arbitrary bytes and panics if anything is wrong. Create `fuzz/Cargo.toml`:

<!-- file: fuzz/Cargo.toml -->
~~~toml
[package]
name = "switchyard-fuzz"
version = "0.0.0"
edition = "2024"
publish = false

[package.metadata]
cargo-fuzz = true

[dependencies]
libfuzzer-sys = "=0.4.10"
klog = { path = ".." }

[[bin]]
name = "frames"
path = "fuzz_targets/frames.rs"
test = false
doc = false
bench = false
~~~

Create `fuzz/fuzz_targets/frames.rs`:

<!-- file: fuzz/fuzz_targets/frames.rs -->
~~~rust
#![no_main]

use klog::frame_cursor::FrameCursor;
use klog::record::HEADER_LEN;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|bytes: &[u8]| {
    let mut cursor = FrameCursor::new(bytes);
    loop {
        let original = cursor.remaining();
        match cursor.next_frame() {
            Ok(Some(payload)) => {
                assert_eq!(payload.as_ptr(), original[HEADER_LEN..].as_ptr());
                assert_eq!(
                    original.len() - cursor.remaining().len(),
                    HEADER_LEN + payload.len()
                );
            }
            Ok(None) | Err(_) => {
                assert_eq!(cursor.remaining().len(), original.len());
                break;
            }
        }
    }
});
~~~

The target walks the cursor over the fuzzer's bytes and checks lesson 02's promises on every step: a returned payload starts exactly 12 bytes into what remained, the cursor advanced by exactly header plus payload, and on "not yet" or an error it didn't move. `#![no_main]` hands `main` to the fuzzing library. The `fuzz` case in the script seeds the fuzzer with one valid frame, lesson 06's `job`, so it reaches the success path at once and mutates from there.

~~~bash
bash scripts/check-nightly.sh fuzz
~~~

~~~text
INFO: seed corpus: files: 1 min: 15b max: 15b total: 15b rss: 32Mb
#2	INITED cov: 58 ft: 58 corp: 1/15b exec/s: 0 rss: 34Mb
#3	NEW    cov: 62 ft: 66 corp: 2/30b lim: 15 exec/s: 0 rss: 34Mb L: 15/15 MS: 1 ShuffleBytes-
...
#10000	DONE   cov: 70 ft: 94 corp: 7/119b lim: 88 exec/s: 0 rss: 41Mb
Done 10000 runs in 0 second(s)
~~~

Each `NEW` line is an input that reached code no earlier input had (`cov` counts the code edges reached). Ten thousand inputs in under a second, and no assertion failed.

Now plant a plausible bug. In a scratch copy, make `next_frame` give up on the rest of the input after an error, which sounds tidy:

~~~rust
            Err(error) => {
                self.remaining = &[];
                Err(error)
            }
~~~

Every test from lesson 02 that checks errors still compiles. Fuzz the copy:

~~~text
thread '<unnamed>' (336) panicked at fuzz_targets/frames.rs:20:17:
assertion `left == right` failed
  left: 0
 right: 15
...
Failing input:

	fuzz/artifacts/frames/crash-39954a8cf72c21b6a58a6b33a07d1af12c5d9319

Output of `std::fmt::Debug`:

	[3, 0, 99, 214, 0, 120, 0, 17, 56, 157, 150, 76, 106, 111, 98]

Reproduce with:

	cargo fuzz run frames fuzz/artifacts/frames/crash-39954a8cf72c21b6a58a6b33a07d1af12c5d9319
~~~

Within a couple of mutations of the seed, the fuzzer shuffled the header bytes into a damaged frame. The cursor reported the error, but threw away all 15 bytes, so `remaining` was 0 instead of 15. The fuzzer saved the exact input, and `cargo fuzz run frames <file>` replays it, so the bug becomes a fixed test case. (Lesson 02's corrupt-input test **would** have caught this one too. The fuzzer earns its keep on the inputs nobody thought to write a test for.)

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. Which tool, and only which, would have caught each of these: (a) the weakened `Acquire` in `try_pop`; (b) `sum` passing `len + 1` when the next byte happens to be 0; (c) the cursor discarding input after a damaged frame?
2. Why does ASan need `SWITCHYARD_C_ASAN=1`, when Rust is already compiled with `-Zsanitizer=address`?
3. Loom passed. Does that prove the ring correct for a 1,024-slot ring with 10 million transfers?

<details>
<summary>Answers</summary>

1. (a) Loom, Miri and TSan all catch it: each tracks happens-before, so an unordered write and read are a race to them even when the timing was harmless. Only the plain native tests miss it. (b) ASan (or Miri, if the code were Rust): no ordinary test can see a wrong read that returns the right answer. (c) The fuzzer, and the lesson 02 test, since both check that `remaining` doesn't move on error.
2. Sanitizers instrument code as it's compiled. The C object is built by `build.rs` with `cc`, not by `rustc`, so it needs its own `-fsanitize=address`. Otherwise its reads go unchecked, and they're exactly where the overflow happens.
3. No. Loom proved there's no bad interleaving for a one-slot ring with those operations. The argument for bigger rings is that the ring code doesn't depend on `N` beyond the mask, so every hand-off looks the same. That argument is yours to make, and the native, Miri and TSan runs at larger counts back it up.

</details>

This proves each tool runs, passes on the real code, and fails on a planted bug of the kind it exists for. It doesn't prove the code has no bugs: each tool only sees what its runs and models reach. That's why the gate records counts and toolchains with every result.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `error: no such command: miri` or `fuzz` | The nightly component or `cargo-fuzz` isn't installed | Run step 3's install commands |
| `Causality violation: Concurrent read and write accesses` (Loom), `Data race detected` (Miri), `ThreadSanitizer: data race` | A Release/Acquire pair is missing or weakened | Find the slot access and the counter load or store that should order it |
| `FATAL: ThreadSanitizer: encountered an incompatible memory layout but was unable to disable ASLR` | Running in a container or sandbox that blocks turning off address randomisation | Run on the host, or with a container setting that allows it (`--security-opt seccomp=unconfined` for Docker) |
| Miri takes minutes | Miri is an interpreter | Keep counts small under `cfg!(miri)`, as `transport.rs` does |
| ASan reports nothing for a C bug | The C wasn't compiled with ASan | Set `SWITCHYARD_C_ASAN=1` so `build.rs` adds `-fsanitize=address` |
| `warning: unused dependency loom` | Loom listed under `[dependencies]` but only used in tests | Put it under `[dev-dependencies]` |
| A fuzzer crash you can't reproduce | Replaying without the saved input | `cargo fuzz run frames fuzz/artifacts/frames/<file>` |

Read more: the [Loom documentation](https://docs.rs/loom/0.7.2/loom/), [Miri's README](https://github.com/rust-lang/miri), [The Rust Unstable Book on sanitizers](https://doc.rust-lang.org/beta/unstable-book/compiler-flags/sanitizer.html), and [The Rust Fuzz Book](https://rust-fuzz.github.io/book/).
