# 08 Poll a future by hand

> Module: Rust for systems · Time: ~6 h · Builds on: 07

## The problem

A data plane may hold ten thousand open connections, nearly all of them idle at any moment. One thread per connection means ten thousand stacks and a scheduler juggling them all. Go hid that cost from you in Core 01: goroutines are cheap because Go's runtime multiplexes them onto a few threads. Rust's answer is `async`, and Rust doesn't hide the machinery: an `async` function compiles to a value called a **future** that does nothing on its own, and something you choose (an **executor**, such as Tokio in lesson 09) has to drive it.

When async code goes wrong, it rarely crashes. A task hangs for ever, or stalls for exactly one timeout and then carries on, because nothing told the executor to look at it again. Those bugs are baffling until you've seen the machinery underneath. In this lesson you build the smallest possible executor, about 30 lines, so that `await` is no longer magic when you use Tokio.

## The mental model

~~~text
 executor (block_on)                                    the future
 ───────────────────                                    ──────────
 poll(context with a waker) ─────────────────────────▶  can I finish?
                                                         yes → Ready(output)  → done
                                                         no  → keep the waker somewhere,
                       ◀──────── Pending ──────────────        return Pending
 park the thread (sleep)
                       ◀──────── waker.wake() ─────────  later: whatever the future waits for
 unpark: poll again ─────────────────────────────────▶   happens, and calls wake()

 a future that returns Pending without arranging a wake is never polled again
 (or, with a timeout, only when the timeout expires)
~~~

## The pattern

**Every `Pending` needs a wake.** A future that can't finish yet must make sure something will call its waker when it can, and only then return `Pending`. An executor treats a wake as "worth polling again", and tolerates wakes that turn out to be early: the future just returns `Pending` again.

## Build it

### Step 1: A future does nothing until it's polled

Create `drills/lazy_future.rs`:

<!-- file: drills/lazy_future.rs -->
~~~rust
async fn record(name: &str) -> usize {
    println!("recording {name}");
    name.len()
}

fn main() {
    record("job");
    println!("the future exists, and nothing has run");
}
~~~

~~~bash
bash drills/run.sh drills/lazy_future.rs
~~~

<!-- run: bash drills/run.sh drills/lazy_future.rs 2>&1 | grep -qF 'futures do nothing unless you `.await` or poll them' -->

~~~text
warning: unused implementer of `Future` that must be used
 --> drills/lazy_future.rs:7:5
  |
7 |     record("job");
  |     ^^^^^^^^^^^^^
  |
  = note: futures do nothing unless you `.await` or poll them
  = note: `#[warn(unused_must_use)]` (part of `#[warn(unused)]`) on by default

warning: 1 warning emitted

the future exists, and nothing has run
~~~

Calling an `async fn` doesn't run its body. It builds a **future**: a value holding the arguments and a note of where to start, then returns it. `recording job` never printed, because nothing ran the future. The compiler warns because forgetting to use one is almost always a bug. Inside another `async` function you'd write `record("job").await`. But `main` itself can't be `async`. Create `drills/async_main.rs`:

<!-- file: drills/async_main.rs -->
~~~rust
async fn main() {
    println!("hello");
}
~~~

~~~bash
bash drills/run.sh drills/async_main.rs
~~~

<!-- run: bash drills/expect-error.sh drills/async_main.rs E0752 -->

~~~text
error[E0752]: `main` function is not allowed to be `async`
 --> drills/async_main.rs:1:1
  |
1 | async fn main() {
  | ^^^^^^^^^^^^^^^ `main` function is not allowed to be `async`
~~~

Something synchronous has to sit at the bottom and drive the first future. That's the executor's job, and Rust's standard library doesn't include one. You'll write one in step 3; Tokio's `#[tokio::main]` (lesson 09) writes one for you.

### Step 2: What polling is

A future is anything that implements the `Future` trait. It has one method, `poll`, which tries to make progress and returns either `Poll::Ready(output)` or `Poll::Pending` ("not yet"). Write one by hand: a countdown that needs to be polled four times. Create `drills/countdown.rs`:

<!-- file: drills/countdown.rs -->
~~~rust
use std::future::Future;
use std::pin::{Pin, pin};
use std::task::{Context, Poll, Waker};

struct Countdown(u32);

impl Future for Countdown {
    type Output = &'static str;

    fn poll(mut self: Pin<&mut Self>, _context: &mut Context<'_>) -> Poll<Self::Output> {
        if self.0 == 0 {
            Poll::Ready("lift-off")
        } else {
            self.0 -= 1;
            Poll::Pending
        }
    }
}

fn main() {
    let mut context = Context::from_waker(Waker::noop());
    let mut future = pin!(Countdown(3));
    for attempt in 1.. {
        match future.as_mut().poll(&mut context) {
            Poll::Pending => println!("poll {attempt}: Pending"),
            Poll::Ready(value) => {
                println!("poll {attempt}: Ready({value:?})");
                break;
            }
        }
    }
}
~~~

~~~bash
bash drills/run.sh drills/countdown.rs
~~~

<!-- run: bash drills/run.sh drills/countdown.rs | grep -qxF 'poll 4: Ready("lift-off")' -->

~~~text
poll 1: Pending
poll 2: Pending
poll 3: Pending
poll 4: Ready("lift-off")
~~~

- `type Output = &'static str;` says what the future produces when it's done. It's an **associated type**: part of the trait that each implementation fills in.
- `poll` takes `self: Pin<&mut Self>`, a mutable borrow that also promises the future won't be **moved** in memory while it's being polled. Lesson 09 explains why futures need that. Here, `pin!` provides it, and `future.as_mut()` re-borrows the pinned future for each poll.
- `Context` carries the **waker**: the way a future says "poll me again later". `Waker::noop()` is a waker that does nothing. That's fine here only because the loop polls again immediately, burning the CPU, whether or not anything has changed.

An `async fn` compiles to a type just like `Countdown`: a **state machine** whose state records which `.await` it's paused at, and whose `poll` resumes from there. Each `.await` is a point where `poll` can return `Pending`.

### Step 3: An executor that sleeps until woken

A real executor must not spin like that loop. It should sleep while a future is waiting, and wake when there's a reason to poll. The tool for sleeping is **parking**: `thread::park()` puts the current thread to sleep until another thread calls `unpark()` on it. Parking has one property the executor depends on. Create `drills/park_token.rs`:

<!-- file: drills/park_token.rs -->
~~~rust
use std::thread;
use std::time::{Duration, Instant};

fn main() {
    let start = Instant::now();
    thread::current().unpark();
    thread::park();
    println!("unpark before park: park returned after {} ms", start.elapsed().as_millis());

    let start = Instant::now();
    thread::park_timeout(Duration::from_millis(200));
    println!("no unpark: park_timeout returned after about {} ms", start.elapsed().as_millis() / 100 * 100);
}
~~~

~~~bash
bash drills/run.sh drills/park_token.rs
~~~

<!-- run: bash drills/run.sh drills/park_token.rs | grep -qx 'unpark before park: park returned after 0 ms' -->

~~~text
unpark before park: park returned after 0 ms
no unpark: park_timeout returned after about 200 ms
~~~

An `unpark` that arrives **before** the `park` isn't lost: each thread keeps one "token", and `park` uses it up and returns at once. That matters because a future may call `wake` during `poll`, before the executor has gone to sleep. Without the token, that wake would vanish and the executor would sleep through it. `park_timeout` also returns when its time is up, even with no `unpark`.

Now the executor. Create `src/executor.rs`:

<!-- file: src/executor.rs -->
~~~rust
use std::future::Future;
use std::pin::{Pin, pin};
use std::sync::Arc;
use std::task::{Context, Poll, Wake, Waker};
use std::thread;
use std::time::{Duration, Instant};

struct ThreadWake(thread::Thread);

impl Wake for ThreadWake {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }

    fn wake_by_ref(self: &Arc<Self>) {
        self.0.unpark();
    }
}

pub fn block_on<F: Future>(future: F, timeout: Duration) -> Option<F::Output> {
    let deadline = Instant::now().checked_add(timeout)?;
    let waker = Waker::from(Arc::new(ThreadWake(thread::current())));
    let mut context = Context::from_waker(&waker);
    let mut future = pin!(future);
    loop {
        if let Poll::Ready(output) = future.as_mut().poll(&mut context) {
            return Some(output);
        }
        let remaining = deadline.checked_duration_since(Instant::now())?;
        thread::park_timeout(remaining);
    }
}

#[derive(Default)]
pub struct YieldOnce(bool);

impl Future for YieldOnce {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<()> {
        if self.0 {
            Poll::Ready(())
        } else {
            self.0 = true;
            context.waker().wake_by_ref();
            Poll::Pending
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wake_before_park_is_retained() {
        let task = async {
            YieldOnce::default().await;
            42
        };
        assert_eq!(block_on(task, Duration::from_secs(1)), Some(42));
    }

    #[test]
    fn waiting_without_a_wake_has_a_deadline() {
        let future = std::future::pending::<()>();
        assert_eq!(block_on(future, Duration::from_millis(5)), None);
    }
}
~~~

Register it in `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod executor;
~~~

- `ThreadWake` holds a handle to the executor's thread. Implementing the standard `Wake` trait for it means waking unparks that thread. `Waker::from(Arc::new(...))` turns it into the `Waker` that goes inside the `Context`. Wakers are reference-counted so a future can keep a copy and wake from another thread later.
- `block_on` pins the future, polls it, and on `Pending` parks until it's woken or the deadline passes, then polls again. A wake that turns out to be early (a **spurious** wake) is harmless: the poll returns `Pending` and the executor parks again. `checked_add` and `checked_duration_since` make the time arithmetic return `None` instead of panicking, and `?` turns that into `block_on` returning `None`, "timed out".
- `YieldOnce` is the smallest honest future. On its first poll it wakes itself and returns `Pending`, so it **gives the executor a turn** before finishing; on the second it's `Ready`. It obeys the pattern: it arranges a wake before every `Pending`.
- The two tests check both sides: a wake that arrives before the park is kept (the token), and a future that never becomes ready (`std::future::pending`) times out instead of hanging.

### Step 4: Drive an `async` block

Create `src/bin/poll-once.rs`:

<!-- file: src/bin/poll-once.rs -->
~~~rust
use klog::executor::{YieldOnce, block_on};
use std::time::Duration;

fn main() {
    let task = async {
        println!("before yield");
        YieldOnce::default().await;
        println!("after yield");
        42
    };
    println!(
        "completed with {:?}",
        block_on(task, Duration::from_secs(1))
    );
}
~~~

~~~bash
cargo run --quiet --bin poll-once
~~~

<!-- run: cargo run --quiet --bin poll-once | grep -qx 'completed with Some(42)' -->

~~~text
before yield
after yield
completed with Some(42)
~~~

`async { ... }` is an anonymous future, like an `async fn` with no name. Trace it: the first poll runs until `YieldOnce` returns `Pending` (after its wake), so `before yield` prints and `block_on` parks. The token makes `park` return at once. The second poll resumes **after** the `.await`, prints `after yield` and returns `Ready(42)`.

### Step 5: Lose the wake

What happens if a future returns `Pending` and forgets to wake? Make a scratch copy of your package and, in `YieldOnce::poll`, replace `context.waker().wake_by_ref();` with `let _ = context;`. Then time the tests:

~~~bash
time cargo test --quiet executor --lib
~~~

~~~text
running 2 tests
..
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 22 filtered out; finished in 1.00s

real	0m1.311s
~~~

The tests **pass**, and that's the lesson. Without the wake, `block_on` parks with nothing to wake it, sleeps until `park_timeout` gives up after the full 1-second deadline, polls once more, and `YieldOnce` is ready. The correct version finishes in 0.01 s. A lost wake doesn't look like a failure: it looks like latency, a request that always takes exactly one timeout longer than it should. In a real runtime without a timeout, the task would hang for ever. When an async system stalls for a suspiciously round number of seconds, look for a `Pending` without a wake.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. In `poll-once`, how many times is the `async` block polled, how many times is the thread unparked, and does `park` ever actually sleep?
2. A future waiting for a socket returns `Pending` and stores its waker in a list that a separate I/O thread walks when data arrives. What goes wrong if it returns `Pending` **before** storing the waker, and data arrives in between?
3. Why does `block_on` have a deadline at all?

<details>
<summary>Answers</summary>

1. Two polls and one unpark (from `wake_by_ref`, during the first poll). `park_timeout` is called once and returns immediately, using the token, so it never sleeps.
2. The I/O thread finds no waker to call, so the wake is lost, and the future waits for ever (or until a timeout), even though its data is there. Register the waker first, then check once more, then return `Pending`.
3. So a bug like step 5's, or a future that can never finish, turns into a `None` the caller can handle, instead of a thread that hangs. Real runtimes leave timeouts to the code (Tokio's `timeout`, in lesson 09).

</details>

This proves the executor runs futures to completion, keeps an early wake, and gives up at a deadline. It doesn't run more than one task, or do any I/O. Those are what a real runtime adds, and lesson 09 uses Tokio for them.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `unused implementer of Future that must be used` | An `async fn` called without `.await` or polling | `.await` it, or hand it to an executor |
| `` `main` function is not allowed to be `async` `` (E0752) | No executor to drive `main` | Use `block_on`, or a runtime's `#[tokio::main]` |
| A task always takes exactly one timeout longer than it should | `Pending` returned without a wake | Arrange a wake before every `Pending` |
| A task hangs for ever | A lost wake, with no timeout, or a sender kept alive (lesson 04) | Check who holds the waker, and that it's called |
| The CPU sits at 100% while waiting | Polling in a loop with a no-op waker | Park (or let the runtime sleep) until woken |

Read more: [Asynchronous Programming in Rust](https://rust-lang.github.io/async-book/), and [The Rust Programming Language, chapter 17 Async and await](https://doc.rust-lang.org/book/ch17-00-async-await.html).
