# 04 Move work to a single owner

> Module: Rust for systems · Time: ~6 h · Builds on: 03

## The problem

Switchyard's data plane has many sources of records (connections, timers, the control plane) and one log file. `klog`'s `Log` already refuses a second **process** with a file lock. Inside one process, though, many threads could share one `Log`, and then every thread needs a lock around every append, every one of them has to handle a failed write that another thread caused, and shutting down means working out which thread is still mid-append.

In Core 01 you met this in Go, and found the data race `-race` reported only when a test happened to hit it. Rust won't let it get that far: code that shares a value across threads in an unsafe way doesn't compile. But the compiler accepting your code doesn't make the design good. The design this lesson builds is one that infrastructure code uses everywhere: **give the resource to one thread**, and have every other thread send it work through a queue.

## The mental model

~~~text
 producer 0 ──┐
 producer 1 ──┤   sync_channel(2): a queue that holds at most 2 records
 producer 2 ──┼──▶ [ rec ][ rec ] ──▶ writer thread: the ONLY owner of Log
 producer 3 ──┘        │                 for record in receive { log.append(...) }
                       │
       full? the sender WAITS (backpressure, so fast producers can't outrun the disk)

 shutdown: every producer finishes and drops its Sender
           → the channel closes once it's empty
           → the writer's `for` loop ends → the writer returns → join() gets its result
~~~

Ownership moves with each record: a `Vec<u8>` sent into the channel belongs to the writer once it's received. No two threads ever touch the same record or the same file.

## The pattern

**Share by sending, not by locking.** Give a resource to one owner thread. Send it owned work through a **bounded** channel, so a slow owner slows producers down instead of letting memory grow. Shut down by dropping every sender, then joining the owner to collect its result.

## Build it

### Step 1: A thread owns what it uses

`std::thread::spawn` starts a thread running a closure. Create `drills/no_move.rs`:

<!-- file: drills/no_move.rs -->
~~~rust
use std::thread;

fn main() {
    let name = String::from("writer");
    let handle = thread::spawn(|| {
        println!("hello from {name}");
    });
    handle.join().unwrap();
}
~~~

~~~bash
bash drills/run.sh drills/no_move.rs
~~~

<!-- run: bash drills/expect-error.sh drills/no_move.rs E0373 -->

~~~text
error[E0373]: closure may outlive the current function, but it borrows `name`, which is owned by the current function
 --> drills/no_move.rs:5:32
  |
5 |     let handle = thread::spawn(|| {
  |                                ^^ may outlive borrowed value `name`
6 |         println!("hello from {name}");
  |                               ---- `name` is borrowed here
  |
note: function requires argument type to outlive `'static`
 --> drills/no_move.rs:5:18
  |
5 |       let handle = thread::spawn(|| {
  |  __________________^
6 | |         println!("hello from {name}");
7 | |     });
  | |______^
help: to force the closure to take ownership of `name` (and any other referenced variables), use the `move` keyword
  |
5 |     let handle = thread::spawn(move || {
  |                                ++++
~~~

A spawned thread can outlive the function that started it, since nothing forces `main` to wait. So `spawn` requires a closure that borrows nothing short-lived (that's the `'static` in the note). The closure borrows `name`, which `main` owns and could drop while the thread still runs. `move` makes the closure **take ownership** of what it uses. Create `drills/threads.rs`:

<!-- file: drills/threads.rs -->
~~~rust
use std::thread;

fn main() {
    let name = String::from("writer");
    let handle = thread::spawn(move || {
        println!("hello from {name}");
        name.len()
    });
    let len = handle.join().unwrap();
    println!("the thread returned {len}");

    let totals = [10, 20, 30];
    let mut sums = Vec::new();
    thread::scope(|scope| {
        let a = scope.spawn(|| totals[..2].iter().sum::<u64>());
        let b = scope.spawn(|| totals[2..].iter().sum::<u64>());
        sums.push(a.join().unwrap());
        sums.push(b.join().unwrap());
    });
    println!("scoped threads borrowed totals: {sums:?}");
}
~~~

~~~bash
bash drills/run.sh drills/threads.rs
~~~

<!-- run: bash drills/run.sh drills/threads.rs | grep -qxF 'scoped threads borrowed totals: [30, 30]' -->

~~~text
hello from writer
the thread returned 6
scoped threads borrowed totals: [30, 30]
~~~

- `handle.join()` waits for the thread and returns what the closure returned, inside a `Result`: `Err` if the thread panicked.
- `thread::scope` is the other answer. Threads started with `scope.spawn` are guaranteed to finish before `scope` returns, so they **may** borrow from the enclosing function, here `totals`, without `move`. Use scoped threads for work that ends inside one function, and `spawn` with `move` for threads that live on.

### Step 2: A bounded channel pushes back

A **channel** is a queue between threads: a `Sender` puts values in, a `Receiver` takes them out, and each value moves from one thread to the other. `sync_channel(2)` makes a **bounded** one that holds at most 2 values. Create `drills/backpressure.rs`, with a fast producer and a consumer that starts late and works slowly:

<!-- file: drills/backpressure.rs -->
~~~rust
use std::sync::mpsc::sync_channel;
use std::thread;
use std::time::{Duration, Instant};

fn main() {
    let start = Instant::now();
    let (send, receive) = sync_channel::<u32>(2);
    let producer = thread::spawn(move || {
        for n in 0..5 {
            send.send(n).unwrap();
            println!("{:>4} ms  sent {n}", start.elapsed().as_millis() / 100 * 100);
        }
    });
    thread::sleep(Duration::from_millis(300));
    for n in receive {
        println!("{:>4} ms  received {n}", start.elapsed().as_millis() / 100 * 100);
        thread::sleep(Duration::from_millis(100));
    }
    producer.join().unwrap();
}
~~~

The times are rounded down to 100 ms so the output reads clearly. `for n in receive` takes values until the channel is closed and empty.

~~~bash
bash drills/run.sh drills/backpressure.rs
~~~

<!-- run: bash drills/run.sh drills/backpressure.rs | grep 'sent 2' | grep -qv '^   0 ms' -->

~~~text
   0 ms  sent 0
   0 ms  sent 1
 300 ms  received 0
 300 ms  sent 2
 400 ms  received 1
 400 ms  sent 3
 500 ms  received 2
 500 ms  sent 4
 600 ms  received 3
 700 ms  received 4
~~~

Lines with the same time come from two threads, so they can swap places on your machine. The shape doesn't change: the producer put two values in at once, then **waited** in `send(2)` for 300 ms, until the consumer took one out. After that, it could only go as fast as the consumer. That's **backpressure**: a full queue slows the producer down instead of growing. An unbounded channel (`mpsc::channel`) would have let the producer race ahead, and with a fast enough producer and a slow disk, memory grows until the process is killed.

### Step 3: One writer owns the log

Now the real thing. Four producer threads each send 25 records to one writer thread, which owns the `Log`. Create `src/bin/one-writer.rs`:

<!-- file: src/bin/one-writer.rs -->
~~~rust
use std::path::PathBuf;
use std::sync::mpsc::sync_channel;
use std::thread;

use klog::log::{Log, LogError, visit_records};

fn main() {
    let path = PathBuf::from(std::env::args_os().nth(1).expect("give a fresh log path"));
    let writer_path = path.clone();
    let (send, receive) = sync_channel::<Vec<u8>>(2);
    let writer = thread::spawn(move || -> Result<(), LogError> {
        let mut log = Log::open(&writer_path)?;
        for record in receive {
            log.append(&record)?;
        }
        Ok(())
    });

    thread::scope(|scope| {
        for producer in 0..4 {
            let send = send.clone();
            scope.spawn(move || {
                for n in 0..25 {
                    send.send(vec![producer, n]).expect("writer is alive");
                }
            });
        }
    });
    drop(send);
    writer
        .join()
        .expect("writer did not panic")
        .expect("appends succeeded");
    let mut count = 0;
    let mut bytes = 0;
    visit_records(&path, |record| {
        count += 1;
        bytes += record.len();
        Ok(())
    })
    .expect("read the committed frames");
    assert_eq!((count, bytes), (100, 200));
    println!("one owner received {count} records and {bytes} bytes");
}
~~~

- The writer thread is spawned with `move`, taking `receive` and its own copy of the path. Its closure returns `Result<(), LogError>`, so an append error travels back through `join()`.
- `send.clone()` gives each producer its own `Sender`. A channel can have many senders and one receiver: that's what `mpsc` stands for, "multiple producer, single consumer".
- `vec![producer, n]` is a two-byte record, the producer's number and the record's number, so you can see later who wrote what.
- The producers are scoped threads, so `thread::scope` returns only when all four have sent everything.
- `drop(send)` drops the **original** sender, which `main` still held. Step 4 shows why that line matters.
- Finally it reads the log back and checks for exactly 100 records of 2 bytes each.

~~~bash
mkdir -p ~/scratch/l04 && rm -f ~/scratch/l04/log
cargo run --quiet --bin one-writer -- ~/scratch/l04/log
xxd -c 14 ~/scratch/l04/log | head -8
~~~

<!-- run: work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT && cargo run --quiet --bin one-writer -- "$work/log" -->

~~~text
one owner received 100 records and 200 bytes
00000000: 0200 0000 d277 61f1 897f 1d01 0000  ..
0000000e: 0200 0000 d1f4 0a03 2510 0c39 0001  ..
0000001c: 0200 0000 a5ef c3e2 9014 2dee 0100  ..
0000002a: 0200 0000 a66c a810 3c7b 3cd6 0101  ..
00000038: 0200 0000 2507 5a10 d1a0 3f71 0002  ..
00000046: 0200 0000 3c47 24d6 4adf 91da 0200  ..
00000054: 0200 0000 4bdf 86c5 53b4 a135 0300  ..
00000062: 0200 0000 529f f803 c8cb 0f9e 0102  ..
~~~

Each frame is 14 bytes (12 of header, 2 of payload), so `xxd -c 14` prints one per line, and the last four hex digits are the payload: producer, then record number. Producers 0, 1, 2 and 3 are interleaved (the exact order will differ on every run), but each producer's own records are in order: `0000`, `0001`, `0002`. A channel keeps each sender's order. And no frame is torn or mixed, because only one thread ever wrote to the file.

Run it again on the same log, and its own check fails, because the log now holds 200 records:

~~~text
assertion `left == right` failed
  left: (200, 400)
 right: (100, 200)
~~~

That's why it asks for a fresh path: the program checks its own work exactly.

### Step 4: Close the channel, or wait for ever

The writer's `for record in receive` loop ends only when the channel is **closed**: every `Sender` dropped and nothing left queued. Create `drills/forgot_drop.rs`, the same shape without the `drop`:

<!-- file: drills/forgot_drop.rs -->
~~~rust
use std::sync::mpsc::sync_channel;
use std::thread;

fn main() {
    let (send, receive) = sync_channel::<u32>(2);
    let writer = thread::spawn(move || {
        let mut count = 0;
        for _ in receive {
            count += 1;
        }
        count
    });
    for n in 0..3 {
        send.send(n).unwrap();
    }
    println!("sent 3, waiting for the writer");
    let count = writer.join().unwrap();
    println!("writer saw {count}");
}
~~~

`timeout 3` stops a command after three seconds:

~~~bash
timeout 3 bash drills/run.sh drills/forgot_drop.rs; echo "exit $?"
~~~

<!-- run: timeout 3 bash drills/run.sh drills/forgot_drop.rs > /dev/null; [ $? -eq 124 ] -->

~~~text
sent 3, waiting for the writer
exit 124
~~~

It hangs, and `timeout` kills it (exit status 124). `main` waits for the writer, and the writer waits for more records, because `main` still holds `send`, so the channel might yet get some. Each is waiting for the other: a **deadlock**. Add `drop(send);` before `writer.join()` and it prints `writer saw 3`. In `one-writer`, the producers' clones are dropped when their threads end, and the explicit `drop(send)` handles the original. Miss any one sender and shutdown hangs.

### Step 5: What may cross a thread

Rust decides what may move between threads with two traits that the compiler implements automatically:

- **`Send`**: a value of this type may be **moved** to another thread. Almost everything is `Send`.
- **`Sync`**: a **reference** to it may be shared between threads, for types where reading from two threads at once is safe.

Core 04's `Rc` is neither, because its count is a plain number that two threads could update at the same moment. Create `drills/rc_across_threads.rs`:

<!-- file: drills/rc_across_threads.rs -->
~~~rust
use std::rc::Rc;
fn main() {
    let state = Rc::new(1);
    std::thread::spawn(move || println!("{state:?}"))
        .join()
        .unwrap();
}
~~~

~~~bash
bash drills/run.sh drills/rc_across_threads.rs
~~~

<!-- run: bash drills/expect-error.sh drills/rc_across_threads.rs E0277 -->

~~~text
error[E0277]: `Rc<i32>` cannot be sent between threads safely
 --> drills/rc_across_threads.rs:4:24
  |
4 |     std::thread::spawn(move || println!("{state:?}"))
  |     ------------------ -------^^^^^^^^^^^^^^^^^^^^^^
  |     |                  |
  |     |                  `Rc<i32>` cannot be sent between threads safely
  |     |                  within this `{closure@drills/rc_across_threads.rs:4:24: 4:31}`
  |     required by a bound introduced by this call
  |
  = help: within `{closure@drills/rc_across_threads.rs:4:24: 4:31}`, the trait `Send` is not implemented for `Rc<i32>`
note: required because `state` is used within this closure
 --> drills/rc_across_threads.rs:4:43
  |
4 |     std::thread::spawn(move || println!("{state:?}"))
  |                                           ^^^^^
note: required by a bound in `spawn`
~~~

That's Core 01's data race, caught as a compile error: the closure captures an `Rc`, and `spawn` requires everything it captures to be `Send`. When several threads really must share a value, the thread-safe versions are `Arc` ("atomically reference counted"), whose count is updated with atomic instructions (next lesson), and `Mutex`, which lets one thread at a time change what's inside. Create `drills/arc_counter.rs`:

<!-- file: drills/arc_counter.rs -->
~~~rust
use std::sync::{Arc, Mutex};
use std::thread;

fn main() {
    let total = Arc::new(Mutex::new(0u64));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let total = Arc::clone(&total);
        handles.push(thread::spawn(move || {
            for _ in 0..1000 {
                *total.lock().unwrap() += 1;
            }
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }
    println!("total {}", total.lock().unwrap());
}
~~~

~~~bash
bash drills/run.sh drills/arc_counter.rs
~~~

<!-- run: bash drills/run.sh drills/arc_counter.rs | grep -qx 'total 4000' -->

~~~text
total 4000
~~~

`total.lock()` waits for the mutex and returns a guard: a `&mut` to the number for as long as the guard lives. It unlocks when the guard is dropped, here at the end of the statement. It works, but every increment waits for the lock. For the log, the single owner avoids all of that. Reach for `Arc<Mutex<T>>` when state really is shared, and for a channel and one owner when a resource needs one hand on it.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. In `one-writer`, the disk stalls for a second. What do the four producers do, and how many records can be waiting in memory at most?
2. Move `drop(send)` to **after** `writer.join()`. What happens, and why?
3. Why can the producers borrow nothing from `main`'s stack, while the scoped threads in `drills/threads.rs` can?

<details>
<summary>Answers</summary>

1. Each blocks in `send` once the channel is full. At most 2 records wait in the channel, plus one being appended and up to one per producer in hand, so the memory used doesn't grow with the stall.
2. It deadlocks, like `forgot_drop`: `join` waits for the writer, and the writer waits because `main` still holds a sender.
3. Trick question: the producers in `one-writer` **are** scoped threads, and they could borrow; they use `move` only to take their own `send` clone. The **writer** isn't scoped, since it must outlive the scope that runs the producers, so it can't borrow and takes ownership of `receive` and the path with `move`.

</details>

This proves 100 records from four threads arrive whole and in each producer's order, and that the compiler stops non-thread-safe sharing. It doesn't prove anything about speed, or about what happens if the writer fails halfway: the writer returns its error through `join`, and producers then fail their next `send`. A real data plane decides what a producer does then.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `closure may outlive the current function, but it borrows ...` (E0373) | A spawned closure borrows a local | Add `move`, or use `thread::scope` if the threads end in this function |
| `` `Rc<...>` cannot be sent between threads safely `` | `Rc` (or another non-`Send` type) captured by a thread | Use `Arc`, or send owned data through a channel instead |
| The program hangs at shutdown | A `Sender` is still alive, so the receiver waits for ever | Drop every sender (including the original) before joining the receiver |
| Memory grows while a consumer is slow | An unbounded `mpsc::channel` | Use `sync_channel(n)` so producers wait |
| `writer is alive` panic in a producer | The writer returned (an error, or a panic) and dropped the receiver | `join` the writer to see its error |
| `assertion left == right failed (200, 400)` from `one-writer` | The log already had records | Give it a new, empty path |

Read more: [The Rust Programming Language](https://doc.rust-lang.org/book/), chapter [16 Fearless concurrency](https://doc.rust-lang.org/book/ch16-00-concurrency.html).
