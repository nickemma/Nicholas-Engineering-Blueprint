# 09 Use Tokio and keep a future pinned

> Module: Rust for systems · Time: ~7 h · Builds on: 08

## The problem

Lesson 08's executor runs one future on one thread and sleeps in between. A real data plane needs thousands of tasks, timers, channels between tasks, and sockets that wake the right task when bytes arrive. That's a **runtime**, and in Rust the most widely used one is **Tokio**. Core 06's socket server is built on it.

Two things trip up nearly everyone moving to async Rust, and both come from what lesson 08 showed. First: a task only yields at an `.await`. Code that **blocks** the thread (a `std::thread::sleep`, a synchronous file read, a long computation) freezes every other task on that thread, and nothing warns you. Second, `Pin`: the type in `poll`'s signature that you'll meet in error messages the first time you poll a future by hand or store one in a struct. This lesson uses Tokio for a bounded channel, measures what blocking costs, and explains what `Pin` protects.

## The mental model

~~~text
 Tokio runtime (current_thread flavour: one thread)
   ┌───────────────────────────────────────────────────────────┐
   │ ready queue: [ task A ][ task B ]                         │
   │   poll A until it returns Pending at an .await,           │
   │   then poll B, and so on; a waker puts a task back in     │
   │   the queue when its timer fires or its channel has room  │
   └───────────────────────────────────────────────────────────┘
   a task that BLOCKS instead of awaiting never returns Pending: nobody else runs

 why futures are pinned:
   async { let buf = [0u8; 4]; let view = &buf[..]; tick().await; use(view) }
   compiles to a struct holding BOTH buf and view, and view points INTO the struct:
     [ buf: 0 0 0 0 | view: ──┐ ]
              ▲               │      move the struct after the first poll and
              └───────────────┘      view still points at the OLD address
~~~

## The pattern

**Await, never block, inside async code; and let the runtime own pinning.** Use the runtime's versions of anything that waits (`tokio::time::sleep`, `tokio::sync::mpsc`, Tokio's I/O), so a waiting task yields. Send owned data between tasks. When you poll a future yourself, pin it with `pin!` or `Box::pin` first. `Pin::new` only works for types that don't care about being moved.

## Build it

### Step 1: A bounded channel between Tokio tasks

Keep Tokio out of `klog` itself. It's a large dependency, and the library doesn't need it. Instead, make a small package that **uses** `klog`. Create `checks/tokio/Cargo.toml`:

<!-- file: checks/tokio/Cargo.toml -->
~~~toml
[package]
name = "switchyard-tokio"
version = "0.1.0"
edition = "2024"

[dependencies]
klog = { path = "../.." }
tokio = { version = "=1.49.0", features = ["macros", "rt", "sync", "time"] }
~~~

`klog = { path = "../.." }` depends on your package by its location on disk. The Tokio version is pinned exactly (`=`), and only the features this example needs are switched on. Create `checks/tokio/src/main.rs`:

<!-- file: checks/tokio/src/main.rs -->
~~~rust
use std::error::Error;
use std::time::Duration;

use klog::frame_cursor::FrameCursor;
use klog::record::encode_header;
use tokio::sync::mpsc;
use tokio::time::timeout;

async fn transfer() -> Result<Vec<Vec<u8>>, Box<dyn Error>> {
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(1);
    let producer = tokio::spawn(async move {
        for data in [b"one", b"two"] {
            let mut bytes = encode_header(data).expect("known record length").to_vec();
            bytes.extend_from_slice(data);
            tx.send(bytes).await.expect("receiver stayed open");
        }
    });
    let mut records = Vec::new();
    while let Some(bytes) = rx.recv().await {
        let mut cursor = FrameCursor::new(&bytes);
        let frame = cursor.next_frame()?.ok_or("incomplete frame on channel")?;
        if !cursor.remaining().is_empty() {
            return Err("extra bytes after frame".into());
        }
        records.push(frame.to_vec());
    }
    producer.await?;
    Ok(records)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let records = timeout(Duration::from_secs(3), transfer()).await??;
    println!(
        "received {:?}",
        records
            .iter()
            .map(|v| String::from_utf8_lossy(v))
            .collect::<Vec<_>>()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sends_both_frames_through_one_slot() {
        let result = timeout(Duration::from_secs(3), transfer())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, [b"one".to_vec(), b"two".to_vec()]);
    }
}
~~~

- `#[tokio::main(flavor = "current_thread")]` turns `async fn main` into a normal `main` that starts a one-thread Tokio runtime and `block_on`s the body: lesson 08's executor, grown up.
- `mpsc::channel(1)` is lesson 04's bounded channel, Tokio's version, with room for **one** frame. `tx.send(bytes).await` waits for room by returning `Pending` to the runtime, which then runs other tasks. It doesn't park the thread the way `sync_channel` does.
- `tokio::spawn(async move { ... })` starts a separate task, here the producer. Like `thread::spawn`, it requires `move`: the task may outlive the function. It returns a handle you `.await` for the task's result.
- The consumer receives each owned `Vec<u8>` and parses it with lesson 02's cursor, borrowing from the vector it now owns. It insists on exactly one complete frame per message.
- `timeout(Duration::from_secs(3), transfer()).await??` bounds the whole exchange. The first `?` is "did it time out?" and the second is "did `transfer` fail?".

Fetching Tokio needs a network connection the first time:

~~~bash
cargo run --quiet --manifest-path checks/tokio/Cargo.toml
cargo test --manifest-path checks/tokio/Cargo.toml
~~~

~~~text
received ["one", "two"]
running 1 test
test tests::sends_both_frames_through_one_slot ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

Both frames went through a one-slot channel: the producer's second `send` waited at its `.await` until the consumer had taken the first. `#[tokio::test]` gives each test its own runtime.

### Step 2: Measure what blocking costs

This is a scratch experiment, outside `klog`. Make a package for it:

~~~bash
cargo new --quiet ~/scratch/blocking && cd ~/scratch/blocking
~~~

Add Tokio to its `Cargo.toml`:

~~~toml
[dependencies]
tokio = { version = "=1.49.0", features = ["macros", "rt", "time"] }
~~~

and replace its `src/main.rs` with two workers that each wait three times, run once with Tokio's sleep and once with the thread's:

~~~rust
use std::time::{Duration, Instant};

async fn worker(name: &str, start: Instant, blocking: bool) {
    for step in 1..=3 {
        if blocking {
            std::thread::sleep(Duration::from_millis(100));
        } else {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        println!("{:>4} ms  {name} step {step}", start.elapsed().as_millis() / 100 * 100);
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    for blocking in [false, true] {
        let start = Instant::now();
        println!("{}:", if blocking { "std::thread::sleep" } else { "tokio::time::sleep" });
        tokio::join!(worker("a", start, blocking), worker("b", start, blocking));
        println!("  total {} ms", start.elapsed().as_millis() / 100 * 100);
    }
}
~~~

`tokio::join!` runs both futures concurrently on this task and waits for both.

~~~bash
cargo run --quiet
cd ~/blueprint/klog
~~~

~~~text
tokio::time::sleep:
 100 ms  b step 1
 100 ms  a step 1
 200 ms  a step 2
 200 ms  b step 2
 300 ms  b step 3
 300 ms  a step 3
  total 300 ms
std::thread::sleep:
 100 ms  a step 1
 200 ms  a step 2
 300 ms  a step 3
 400 ms  b step 1
 500 ms  b step 2
 600 ms  b step 3
  total 600 ms
~~~

With `tokio::time::sleep`, each wait is an `.await`: the worker returns `Pending`, the runtime runs the other, and both finish in 300 ms. With `std::thread::sleep`, worker `a` holds the only thread for all three of its sleeps, and `b` can't even start until `a` is done. Same code, double the time, and no error anywhere. In a server, that's every other connection on that thread frozen while one handler blocks. When you must call blocking code from async, hand it to `tokio::task::spawn_blocking`, which runs it on a separate thread pool.

### Step 3: Why futures need pinning

Look at the drawing at the top again. An `async` block that borrows one of its own locals across an `.await` compiles to a struct that holds **both** the local and a pointer into it: a **self-referential** value. Rust moves values freely (assignments, returns, pushing into a `Vec`), and normally that's fine, because moving copies the bytes and nothing points at the old place. For a self-referential future, the inner pointer would still point at the old place.

So `poll` takes `Pin<&mut Self>`. A `Pin` is a pointer with a promise attached: **the value it points to won't move again until it's dropped.** The executor makes that promise once, when it pins the future, and the future can then safely hold pointers into itself across every `.await`.

Most types don't care: an integer, a `String`, a `Vec` can be moved even while pinned, because nothing inside them points at themselves. Those types implement the auto trait **`Unpin`**, and for them `Pin` is just a pointer. A type can opt out of `Unpin` with a `PhantomPinned` field. Futures from `async` blocks opt out automatically. Create `src/bin/pinned.rs`:

<!-- file: src/bin/pinned.rs -->
~~~rust
use std::marker::PhantomPinned;
use std::pin::{Pin, pin};

struct Position {
    id: u32,
    _pin: PhantomPinned,
}

fn address(pinned: Pin<&Position>) -> *const Position {
    std::ptr::from_ref(pinned.get_ref())
}

fn main() {
    let position = pin!(Position {
        id: 12,
        _pin: PhantomPinned,
    });
    let before = address(position.as_ref());
    let moved = position;
    assert_eq!(before, address(moved.as_ref()));
    println!("same address after moving the handle; id={}", moved.id);
}
~~~

~~~bash
cargo run --quiet --bin pinned
~~~

<!-- run: cargo run --quiet --bin pinned | grep -qx 'same address after moving the handle; id=12' -->

~~~text
same address after moving the handle; id=12
~~~

- `pin!(value)` moves the value into a place on the stack where it will stay, and gives you a `Pin<&mut Position>` to it. That's how lesson 08's `block_on` pinned its future.
- `let moved = position;` moves the **handle**, the `Pin` pointer, to a new variable. The `Position` itself didn't move: `address` returns the same address before and after. Moving a pinned pointer is fine; moving the pinned **value** is what's forbidden.
- `get_ref()` turns `Pin<&Position>` back into a plain `&Position` for reading. Reading is always allowed. Getting a `&mut` out of a pin needs `unsafe`, for types that aren't `Unpin`, because with a `&mut` you could move the value out, using `std::mem::swap` for example.

`Pin::new` is the safe way to pin, but only for `Unpin` types, where pinning promises nothing. Create `drills/missing_pin.rs`:

<!-- file: drills/missing_pin.rs -->
~~~rust
use std::marker::PhantomPinned;
use std::pin::Pin;

fn main() {
    let mut marker = PhantomPinned;
    let _ = Pin::new(&mut marker);
}
~~~

~~~bash
bash drills/run.sh drills/missing_pin.rs
~~~

<!-- run: bash drills/expect-error.sh drills/missing_pin.rs E0277 -->

~~~text
error[E0277]: `PhantomPinned` cannot be unpinned
 --> drills/missing_pin.rs:6:22
  |
6 |     let _ = Pin::new(&mut marker);
  |             -------- ^^^^^^^^^^^ the trait `Unpin` is not implemented for `PhantomPinned`
  |             |
  |             required by a bound introduced by this call
  |
  = note: consider using the `pin!` macro
          consider using `Box::pin` if you need to access the pinned value outside of the current scope
note: required by a bound in `Pin::<Ptr>::new`
~~~

`Pin::new(&mut marker)` would pin through a borrow of a value that `main` still owns, and could move as soon as the borrow ends, so the promise couldn't be kept. The help text names the two real ways: `pin!` for the current scope, `Box::pin` to pin on the heap, where the value stays put however the `Box` moves. You'll see exactly this error the first time you try to poll an `async` block you stored in a variable. In everyday Tokio code you never do it at all: `tokio::spawn` and `.await` pin for you.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. In `checks/tokio`, the channel holds one frame. What does the producer task do between its first and second `send`, and what does the runtime thread do?
2. A handler in an async server computes a checksum over a 200 MB buffer before replying. What happens to other connections on the same runtime thread, and what would you change?
3. Why is it fine to move a pinned **handle** (`let moved = position;`) but not the value it points to?

<details>
<summary>Answers</summary>

1. Its second `send(...).await` returns `Pending` while the slot is full. The runtime thread isn't blocked: it polls the consumer, which receives the first frame and frees the slot, and that wakes the producer.
2. They all wait: the handler never reaches an `.await`, so it never returns `Pending`, and the thread runs nothing else until the checksum is done. Move the computation to `tokio::task::spawn_blocking` (or a dedicated thread) and `.await` its result.
3. The handle is just a pointer; copying it to another variable doesn't change where the value lives. Anything pointing into the value, such as a self-referential future's own pointers, stays valid as long as the value itself stays put, which is exactly what `Pin` guarantees.

</details>

This proves frames move through a bounded async channel with backpressure, shows what blocking costs a single-threaded runtime, and shows that pinning keeps a value in place. It doesn't build a server: Core 06 puts the cursor on a real socket with Tokio's I/O.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Async tasks run one after another instead of together | Blocking calls (`std::thread::sleep`, synchronous I/O, long loops) inside async code | Use Tokio's async versions, or `tokio::task::spawn_blocking` |
| `` `PhantomPinned` cannot be unpinned `` / `Unpin` is not implemented for an async block | `Pin::new` on a type that isn't `Unpin` | Use `pin!(...)` or `Box::pin(...)` |
| `there is no reactor running, must be called from the context of a Tokio 1.x runtime` | Tokio code called outside a runtime | Run it from `#[tokio::main]`, `#[tokio::test]`, or a `Runtime` you created |
| A task hangs on `recv().await` | A sender is still alive (lesson 04's rule, async version) | Drop every sender when the producer finishes |
| ``cannot find module or crate `tokio` in this scope`` | Tokio isn't a dependency of this package | Add it to this package's `Cargo.toml`, with the features it needs |

Read more: the [Tokio tutorial](https://tokio.rs/tokio/tutorial), and [The Rust Programming Language, chapter 17.5 A closer look at the traits for async](https://doc.rust-lang.org/book/ch17-05-traits-for-async.html), on `Pin` and `Unpin`.
