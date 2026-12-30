# 06 Build an SPSC ring

> Module: Rust for systems · Time: ~8 h · Builds on: 05

## The problem

A data plane often has exactly two threads that need to talk: one reads frames off the network, the other writes them to the log. Lesson 04's channel works, but it's general-purpose: it supports many senders, takes a lock inside, and puts every message in a node it allocates. At a few hundred thousand frames a second, those costs add up, and an allocation can stall at the worst moment.

For one producer and one consumer, there's a classic structure with none of that: the **single-producer, single-consumer (SPSC) ring buffer**. A fixed array of slots, allocated once, and two counters, with no lock anywhere. Network drivers, Linux's `io_uring`, audio pipelines and trading systems all hand data across threads this way.

It's also the hardest code in this module, because it's where lesson 05 stops being theory. Each slot is plain memory that two threads use at different times, and the **only** thing keeping them from using it at the same time is the ordering on two atomic counters. Get one ordering wrong and the consumer reads a half-written record, which can happen rarely enough that no test you run ever catches it. Lesson 07 brings the tools that do.

## The mental model

~~~text
 capacity N = 4 (a power of two); positions count up for ever and wrap at usize::MAX

             read = 5                 write = 7
               │                        │
   slot:   [ 0 ]  [ 1 ]  [ 2 ]  [ 3 ]   position & (N - 1) picks the slot: 5 → 1, 6 → 2, 7 → 3
           free   FULL   FULL   free
                  ▲ consumer's       ▲ producer's next slot
                    next slot

 in use = write - read (wrapping) = 2        empty: read == write        full: in use == N

 who owns a slot:
   free slot  ── producer writes it ── Release write+1 ──▶  consumer's (after its Acquire of write)
   full slot  ── consumer reads it  ── Release read+1  ──▶  producer's again (after its Acquire of read)
~~~

Each counter has exactly one writer: only the producer changes `write`, and only the consumer changes `read`. That's what makes a lock unnecessary.

## The pattern

**Hand each slot over with a Release/Acquire pair, and say so next to every `unsafe`.** Write the slot, then publish it by storing the counter with `Release`. Before touching a slot, `Acquire` the other side's counter. Keep each hand-off and its `SAFETY` reasoning right next to the unsafe access it justifies.

## Build it

### Step 1: Counters that wrap

The counters never reset. They just count up, and after `usize::MAX` they wrap to 0. Create `drills/wrap.rs` to check the arithmetic still works at the wrap:

<!-- file: drills/wrap.rs -->
~~~rust
fn main() {
    let start = usize::MAX - 2;
    println!("capacity 4, mask 3:");
    for step in 0..5 {
        let position = start.wrapping_add(step);
        println!("  position {position:>20} -> slot {}", position & 3);
    }
    let read = usize::MAX - 1;
    let write = read.wrapping_add(3);
    println!("read {read}, write {write}: {} slots in use", write.wrapping_sub(read));

    println!("capacity 3, with %:");
    for step in 0..5 {
        let position = start.wrapping_add(step);
        println!("  position {position:>20} -> slot {}", position % 3);
    }
}
~~~

`wrapping_add` and `wrapping_sub` wrap around on purpose, instead of panicking the way `+` does in a debug build (Core 04 lesson 03).

~~~bash
bash drills/run.sh drills/wrap.rs
~~~

<!-- run: bash drills/run.sh drills/wrap.rs | grep -q 'write 1: 3 slots in use' -->

~~~text
capacity 4, mask 3:
  position 18446744073709551613 -> slot 1
  position 18446744073709551614 -> slot 2
  position 18446744073709551615 -> slot 3
  position                    0 -> slot 0
  position                    1 -> slot 1
read 18446744073709551614, write 1: 3 slots in use
capacity 3, with %:
  position 18446744073709551613 -> slot 1
  position 18446744073709551614 -> slot 2
  position 18446744073709551615 -> slot 0
  position                    0 -> slot 0
  position                    1 -> slot 1
~~~

Three facts the ring relies on:

- With a power-of-two capacity, `position & (N - 1)` keeps every bit below the size, so consecutive positions always land in consecutive slots, **across** the wrap: 3, then 0.
- `write.wrapping_sub(read)` gives the number of slots in use even after `write` has wrapped and `read` hasn't (3, from `read` near the maximum and `write` = 1).
- With a capacity of 3, positions `MAX` and `0` both map to slot 0. Two different records would share a slot. That's why `channel` asserts that the capacity is a power of two.

Why not reset the counters to 0 when they reach `N`? Then "full" and "empty" would look the same (`read == write` in both). Counting for ever and taking the difference avoids that, and at a billion pushes a second it takes over 500 years to wrap a 64-bit counter anyway. The unit test makes it happen at once by starting at `usize::MAX`.

### Step 2: Slots that two threads take turns with

A slot has two unusual needs.

**It must be writable through a shared reference.** Both endpoints hold an `Arc` to the same ring, and an `Arc` only gives out `&`. Create `drills/through_shared.rs`:

<!-- file: drills/through_shared.rs -->
~~~rust
struct Slot {
    value: u64,
}

fn fill(slot: &Slot) {
    slot.value = 7;
}

fn main() {
    let slot = Slot { value: 0 };
    fill(&slot);
    println!("{}", slot.value);
}
~~~

~~~bash
bash drills/run.sh drills/through_shared.rs
~~~

<!-- run: bash drills/expect-error.sh drills/through_shared.rs E0594 -->

~~~text
error[E0594]: cannot assign to `slot.value`, which is behind a `&` reference
 --> drills/through_shared.rs:6:5
  |
6 |     slot.value = 7;
  |     ^^^^^^^^^^^^^^ `slot` is a `&` reference, so it cannot be written to
  |
help: consider changing this to be a mutable reference
  |
5 | fn fill(slot: &mut Slot) {
  |                +++
~~~

Normally that's exactly right. `UnsafeCell<T>` is the one exception the language allows: it holds a `T` that may be changed through a `&`, by handing out a raw `*mut T` with `.get()`. Every safe type that does this (`Cell`, `Mutex`, the atomics) is built on it. Using that pointer is `unsafe`, because the compiler no longer checks that only one thread uses it, and the ring's counters have to.

**It may hold nothing yet.** A slot that hasn't been written contains no `T`. `MaybeUninit<T>` is memory the right size and alignment for a `T`, which may or may not hold one, and the compiler doesn't track which. `write(value)` puts a value in; `assume_init_read()` takes it out, and is `unsafe` because you promise it was written. Why not `Option<T>`? Because the ring already knows exactly which slots are full from the counters, so a second "is it full?" flag per slot would duplicate that, and could disagree with it.

Create `src/ring_sync.rs`, which wraps both:

<!-- file: src/ring_sync.rs -->
~~~rust
pub(crate) use std::sync::Arc;
pub(crate) use std::sync::atomic::{AtomicUsize, Ordering};

use std::cell::UnsafeCell;
use std::mem::MaybeUninit;

pub(crate) struct Slot<T>(UnsafeCell<MaybeUninit<T>>);

impl<T> Slot<T> {
    pub(crate) fn new() -> Self {
        Self(UnsafeCell::new(MaybeUninit::uninit()))
    }

    pub(crate) fn with<R>(&self, use_ptr: impl FnOnce(*const MaybeUninit<T>) -> R) -> R {
        use_ptr(self.0.get())
    }

    pub(crate) fn with_mut<R>(&self, use_ptr: impl FnOnce(*mut MaybeUninit<T>) -> R) -> R {
        use_ptr(self.0.get())
    }
}

#[cfg(test)]
pub(crate) fn model(test: impl Fn() + Send + Sync + 'static) {
    test();
}
~~~

Register it in `src/lib.rs`, without `pub`, as it's internal to the library:

<!-- append: src/lib.rs -->
~~~rust
mod ring_sync;
~~~

- `Slot<T>` is one slot: `UnsafeCell<MaybeUninit<T>>`.
- `with` and `with_mut` hand the slot's raw pointer to a closure, instead of returning it. That looks roundabout, and it is, on purpose: lesson 07 swaps this whole file for a version built on **Loom**, whose slots must know exactly when each access starts and ends. Keeping the ring code talking only to this small interface means the very same ring runs under the model checker.
- `pub(crate) use` re-exports `Arc`, `AtomicUsize` and `Ordering` from here, so the ring imports them from `ring_sync` too, and lesson 07 can swap those for Loom's versions in the same way.
- `model` runs a test once. Under Loom (lesson 07), it will run it under every interleaving.

### Step 3: The ring

Create `src/spsc.rs`:

<!-- file: src/spsc.rs -->
~~~rust
use crate::ring_sync::{Arc, AtomicUsize, Ordering, Slot};

struct Inner<T, const N: usize> {
    slots: [Slot<T>; N],
    read: AtomicUsize,
    write: AtomicUsize,
}

// SAFETY: only the producer writes a free slot, and only the consumer
// reads an initialized slot. Release/Acquire hands each slot to the other
// endpoint. T: Send permits transfer of the owned value between threads.
unsafe impl<T: Send, const N: usize> Sync for Inner<T, N> {}

pub struct Producer<T, const N: usize>(Arc<Inner<T, N>>);
pub struct Consumer<T, const N: usize>(Arc<Inner<T, N>>);

pub fn channel<T, const N: usize>() -> (Producer<T, N>, Consumer<T, N>) {
    assert!(N.is_power_of_two() && N <= isize::MAX as usize);
    channel_starting_at(0)
}

fn channel_starting_at<T, const N: usize>(start: usize) -> (Producer<T, N>, Consumer<T, N>) {
    let inner = Arc::new(Inner {
        slots: std::array::from_fn(|_| Slot::new()),
        read: AtomicUsize::new(start),
        write: AtomicUsize::new(start),
    });
    (Producer(Arc::clone(&inner)), Consumer(inner))
}

impl<T, const N: usize> Producer<T, N> {
    pub fn try_push(&mut self, value: T) -> Result<(), T> {
        let write = self.0.write.load(Ordering::Relaxed);
        let read = self.0.read.load(Ordering::Acquire);
        if write.wrapping_sub(read) >= N {
            return Err(value);
        }
        let slot = &self.0.slots[write & (N - 1)];
        slot.with_mut(|ptr| {
            // SAFETY: this free slot belongs to the producer. The acquire
            // ensures the consumer finished reading its previous value.
            unsafe { (*ptr).write(value) };
        });
        self.0.write.store(write.wrapping_add(1), Ordering::Release);
        Ok(())
    }
}

impl<T, const N: usize> Consumer<T, N> {
    pub fn try_pop(&mut self) -> Option<T> {
        let read = self.0.read.load(Ordering::Relaxed);
        let write = self.0.write.load(Ordering::Acquire);
        if read == write {
            return None;
        }
        let slot = &self.0.slots[read & (N - 1)];
        // SAFETY: the producer initialized this slot before publishing it.
        // The producer cannot reuse it until we release the new read index.
        let value = slot.with(|ptr| unsafe { (*ptr).assume_init_read() });
        self.0.read.store(read.wrapping_add(1), Ordering::Release);
        Some(value)
    }
}

impl<T, const N: usize> Drop for Inner<T, N> {
    fn drop(&mut self) {
        let mut read = self.read.load(Ordering::Relaxed);
        let write = self.write.load(Ordering::Relaxed);
        while read != write {
            let slot = &self.slots[read & (N - 1)];
            // SAFETY: the last Arc owns the ring. Only the values between
            // these positions were initialized and have yet to be taken.
            slot.with_mut(|ptr| unsafe { (*ptr).assume_init_drop() });
            read = read.wrapping_add(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapped_positions_preserve_fifo_and_capacity() {
        crate::ring_sync::model(|| {
            let (mut tx, mut rx) = channel_starting_at::<_, 2>(usize::MAX);
            assert_eq!(rx.try_pop(), None);
            assert_eq!(tx.try_push(7), Ok(()));
            assert_eq!(tx.try_push(8), Ok(()));
            assert_eq!(tx.try_push(9), Err(9));
            assert_eq!(rx.try_pop(), Some(7));
            assert_eq!(tx.try_push(9), Ok(()));
            assert_eq!(rx.try_pop(), Some(8));
            assert_eq!(rx.try_pop(), Some(9));
            assert_eq!(rx.try_pop(), None);
        });
    }
}
~~~

Register it in `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod spsc;
~~~

Read it in four parts.

**The shape.** `Inner<T, const N: usize>` holds `N` slots and the two counters. `const N: usize` is a **const generic**: the capacity is part of the type, like an array's length, so the slots are one fixed array, allocated once inside the `Arc`. `Producer` and `Consumer` each hold an `Arc` to the same `Inner`. Neither can be cloned, and their methods take `&mut self`, so there is exactly one producer and one consumer, and the compiler enforces it.

**Why `unsafe impl Sync`.** `Inner` contains `UnsafeCell`s, so Rust assumes it isn't safe to share between threads (not `Sync`), and an `Arc<Inner>` couldn't be sent to another thread at all. `unsafe impl Sync` overrides that, and is a promise: the comment above it is the argument, and the rest of the file must make it true. `T: Send` is required because values really do move from the producer's thread to the consumer's.

**`try_push`, the producer:**

1. Load its own `write` with `Relaxed`: only the producer changes it, so it can't be surprised.
2. Load the consumer's `read` with **`Acquire`**: if that shows a slot was freed, the consumer has **finished reading** it, because the consumer released `read` after its read.
3. If `write - read >= N`, the ring is full: return the value to the caller in `Err(value)`, so nothing is lost and nothing waits.
4. Write the value into the free slot.
5. Store `write + 1` with **`Release`**: the slot's contents are now published to whoever acquires `write`.

**`try_pop`, the consumer,** is the mirror image: `Acquire` the producer's `write` (so the slot's contents are visible), return `None` if empty, read the value out, then `Release` the new `read` (handing the slot back). Two Release/Acquire pairs, one per direction, each exactly lesson 05's publication.

**`Drop`.** When both endpoints are gone, the last `Arc` drops `Inner`, and any values still in the ring must be dropped too, exactly once. The slots between `read` and `write` hold values, and no others do. Everything else is uninitialised memory, which must not be dropped. `assume_init_drop` drops a value in place.

~~~bash
cargo test spsc --lib
~~~

<!-- run: cargo test --quiet spsc::tests --lib -->

~~~text
test spsc::tests::wrapped_positions_preserve_fifo_and_capacity ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 21 filtered out; finished in 0.00s
~~~

The unit test uses `channel_starting_at(usize::MAX)`, so the counters wrap on the first push. A capacity-2 ring takes two values, refuses the third (returning it as `Err(9)`), accepts it once one is popped, and gives them back in order.

### Step 4: Two threads, and drops

Create `tests/transport.rs`. A file in `tests/` is an **integration test**: it's compiled as a separate program that can only use the library's public API, exactly like a real user of `klog`:

<!-- file: tests/transport.rs -->
~~~rust
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use klog::spsc::channel;

#[test]
fn two_threads_transfer_in_order() {
    let count = if cfg!(miri) { 32 } else { 20_000 };
    let (mut sender, mut receiver) = channel::<usize, 8>();
    thread::scope(|scope| {
        scope.spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(20);
            for number in 0..count {
                while sender.try_push(number).is_err() {
                    assert!(Instant::now() < deadline, "producer timed out");
                    thread::yield_now();
                }
            }
        });
        scope.spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(20);
            for number in 0..count {
                loop {
                    if let Some(value) = receiver.try_pop() {
                        assert_eq!(value, number);
                        break;
                    }
                    assert!(Instant::now() < deadline, "consumer timed out");
                    thread::yield_now();
                }
            }
            assert!(receiver.try_pop().is_none());
        });
    });
    println!("transferred {count} ordered values");
}

#[test]
fn rejected_popped_and_unread_values_drop_once() {
    struct Item(Arc<AtomicUsize>);
    impl Drop for Item {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::Relaxed);
        }
    }

    let count = Arc::new(AtomicUsize::new(0));
    let item = || Item(Arc::clone(&count));
    let (mut tx, mut rx) = channel::<Item, 2>();
    assert!(tx.try_push(item()).is_ok());
    assert!(tx.try_push(item()).is_ok());
    let rejected = tx.try_push(item()).expect_err("ring should be full");
    assert_eq!(count.load(Ordering::Relaxed), 0);
    drop(rejected);
    drop(rx.try_pop());
    assert_eq!(count.load(Ordering::Relaxed), 2);
    drop(tx);
    assert_eq!(count.load(Ordering::Relaxed), 2);
    drop(rx);
    assert_eq!(count.load(Ordering::Relaxed), 3);
}
~~~

~~~bash
cargo test --test transport -- --nocapture
~~~

<!-- run: cargo test --quiet --test transport -- --nocapture -->

~~~text
test rejected_popped_and_unread_values_drop_once ... ok
transferred 20000 ordered values
test two_threads_transfer_in_order ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
~~~

`--nocapture` shows what tests print (normally hidden unless they fail).

- `two_threads_transfer_in_order` pushes 0 to 19,999 from one thread and pops them in another, with an 8-slot ring, so it's full and empty thousands of times. Every value must arrive exactly in order. `cfg!(miri)` is true under Miri (lesson 07), which runs code thousands of times slower, so it uses 32 values there. The deadlines turn a bug that hangs into a failure.
- `rejected_popped_and_unread_values_drop_once` uses an `Item` that counts its own drops. It checks the three ways a value can leave: rejected because the ring is full (the caller gets it back and drops it), popped (dropped by whoever popped it), and left in the ring at the end (dropped by `Inner`'s `Drop`, once). A count of 3 at the end means no leak and no double drop.

### Step 5: Break it on purpose

Make a scratch copy of the package and change the full check in `try_push` from `>= N` to `> N`, an easy off-by-one:

~~~rust
        if write.wrapping_sub(read) > N {
~~~

~~~bash
cargo test spsc --lib
~~~

~~~text
spsc::tests::wrapped_positions_preserve_fifo_and_capacity --- FAILED
...
thread 'spsc::tests::wrapped_positions_preserve_fifo_and_capacity' (160) panicked at src/spsc.rs:90:13:
assertion `left == right` failed
  left: Ok(())
 right: Err(9)
~~~

With two values in a two-slot ring, the broken check let a third push through. It wrote `9` into the slot that still held `7`, which the consumer hadn't read. With `i32` the 7 just vanished. With a `String` it would leak the old one, and with the original check's `Acquire` gone too, the consumer could be reading that slot at that moment. The unit test catches this one because it fills the ring on purpose. A wrong **ordering** is different: no ordinary test reliably catches it, as lesson 05's drill showed. Lesson 07 does.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. In a capacity-2 ring with `read = write = usize::MAX`, push A, push B, pop, push C. Write down `read`, `write` and the slot of each value after every step.
2. In `try_push`, which line makes it safe to overwrite a slot the consumer used before, and what would go wrong if that load were `Relaxed`?
3. Why can't `Producer` derive `Clone`?

<details>
<summary>Answers</summary>

1. Push A: slot `MAX & 1` = 1, `write` wraps to 0. Push B: slot 0, `write` = 1. Pop: takes A from slot 1, `read` wraps to 0. Push C: in use was 1, so slot `1 & 1` = 1 (A's old slot), `write` = 2. Now `read` = 0 and `write` = 2: B and C, in order.
2. `let read = self.0.read.load(Ordering::Acquire);`. It synchronizes with the consumer's `Release` of `read`, so the consumer's read of the old value happens before the producer's write. With `Relaxed`, the producer could see the slot as free while the consumer's read of it hadn't happened yet, from the producer's point of view, and overwrite it mid-read.
3. Two producers would both load the same `write`, write the same slot, and publish the same position. That's lesson 05's lost update, on slots. "Single producer" is a promise the whole `Sync` argument depends on, and `&mut self` plus no `Clone` is how the type keeps it.

</details>

This proves the ring keeps order, refuses when full, wraps correctly and drops every value exactly once in these tests. It doesn't prove the orderings are right. These tests ran on an x86 machine, which (lesson 05) almost never shows the reorderings a wrong ordering would allow. That's lesson 07's job. It also doesn't say that the ring is fast: in [Core 06, lesson 16](../../06-linux-networking-and-profiling/lessons/16-what-the-processor-does-behind-your-back.md), you'll measure it and make it five times as fast.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `cannot assign to ... which is behind a & reference` inside the ring | Writing through `&` without `UnsafeCell` | Put the slot's value in an `UnsafeCell` and write through `.get()` in `unsafe` |
| `` `UnsafeCell<...>` cannot be shared between threads safely `` | `Inner` isn't `Sync` | `unsafe impl<T: Send, const N: usize> Sync for Inner<T, N> {}`, with the argument written above it |
| A full ring accepts one more value | Off-by-one in the full check | Full is `write - read >= N` (wrapping) |
| Values come out in the wrong slot after many pushes | Capacity not a power of two, or `%` instead of `&` | Keep `N` a power of two and use `& (N - 1)` |
| The drop count is 4, or 2, instead of 3 | A value dropped twice, or leaked | `Drop` must drop exactly the slots from `read` to `write` |
| `producer timed out` / `consumer timed out` | One side stopped, or a counter isn't published | Check that each side stores its counter with `Release` after every push or pop |

Read more: *Rust Atomics and Locks*, [chapter 5, Building our own channels](https://marabos.nl/atomics/building-channels.html), and the [`UnsafeCell`](https://doc.rust-lang.org/std/cell/struct.UnsafeCell.html) and [`MaybeUninit`](https://doc.rust-lang.org/std/mem/union.MaybeUninit.html) documentation.
