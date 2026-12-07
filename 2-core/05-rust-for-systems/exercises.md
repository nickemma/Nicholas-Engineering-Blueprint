# Exercises: Rust for systems

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to `klog`'s ring and executor, without step-by-step help.
- **A new project:** a bounded telemetry relay, a different program built with the same care.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 2 hours for Extension 1 and 4 hours for Extension 2.

Each extension says what the finished code must do, not how to write it. Everything it needs was taught in this module or Core 04, and the hints name the two standard-library pieces it wasn't: a queue type and cloning a waker. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker: you prove it works with your own tests, your own session and the module's gate.

Work on a branch, so the code Core 06 builds on stays exactly as the lessons left it:

~~~bash
cd ~/blueprint/klog
git switch -c extend/core-05
~~~

When you're done, commit there and `git switch main` before you start Core 06.

### Extension 1: tell empty from closed (after lesson 07)

1. **What you're adding:** when `try_pop` returns `None`, the consumer can't tell "nothing yet" from "nothing ever again". Lesson 06's tests get round that by knowing how many values to expect, but a real consumer doesn't know. You'll let the producer close the ring by being dropped, and let the consumer see that, but only after it has taken every value the producer pushed. Getting the order of two atomic loads wrong breaks that promise in a way that ordinary runs almost never show, and Loom does.
2. **The finished result:**
   - A new method, `Consumer::try_recv`, returns the next value; or `Empty`, meaning nothing is waiting but the producer still exists; or `Closed`, meaning the producer has been dropped and every value it pushed has been taken. `Empty` and `Closed` are the two variants of a new error enum.
   - **`try_recv` never returns `Closed` while a value is still in the ring.** Once it has returned `Closed`, it keeps returning `Closed`.
   - Dropping the `Producer` is how the ring closes. There's no separate close method.
   - `try_pop` is unchanged, so lessons 06 and 07's tests, the Loom model and the gate keep passing.
   - A new program, `ring-drain [COUNT]` (1,000,000 if you leave it out), pushes `0` to `COUNT - 1` from a producer thread, retrying while the ring is full, then drops the producer. The main thread receives until `Closed`, checks that every value arrived in order, and prints the two lines below. It exits nonzero if a value is missing or out of order.
3. **A sample session:**

   ~~~text
   $ cargo run --quiet --release --bin ring-drain -- 1000000
   producer sent 1000000 values and dropped its end
   consumer received 1000000 values in order, then Closed
   $ (cd checks/loom && cargo test --quiet)

   running 5 tests
   .....
   test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
   ~~~

   Then, in a scratch copy where `try_recv` reads the closed flag **after** finding the ring empty instead of before:

   ~~~text
   $ for i in $(seq 200); do ./target/release/ring-drain 2000 > /dev/null || echo "run $i lost values"; done; echo "200 runs done"
   200 runs done
   $ (cd checks/loom && cargo test --quiet)

   running 5 tests
   .. 2/5
   tests::closed_is_never_seen_before_the_last_value --- FAILED
   ..
   failures:

   ---- tests::closed_is_never_seen_before_the_last_value stdout ----

   thread 'tests::closed_is_never_seen_before_the_last_value' (467228) panicked at src/lib.rs:50:13:
   assertion `left != right` failed: closed before the last value
     left: Err(Closed)
    right: Err(Closed)
   ~~~

   Two hundred real runs pass, and Loom finds the interleaving that loses a value at once. Your test names and counts will differ.
4. **Tests you write:** a unit test that walks one ring through `Empty`, each value in order, then `Closed`, and `Closed` again. A Loom model in `checks/loom`: one thread pushes a value and drops the producer, while the other calls `try_recv` once and asserts it didn't get `Closed`. After joining, the value and then `Closed` must follow. Then break it on purpose, as in the session above, and also by weakening the flag's two orderings to `Relaxed`: your Loom model must fail both broken copies.
5. **Done when:** your tests pass, the session above behaves the same on yours (your Loom model fails both broken copies), `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` are clean, and the module's gate passes, with `SWITCHYARD_C05_INTEGRATIONS=1` so it runs your Loom model too.
6. **Stretch goals:**
   - The other direction: let `try_push` tell the producer the consumer has gone, and give the value back. Which ordering does that flag need, and why is that case less dangerous?
   - Could the consumer use `Arc::strong_count` instead of a flag? Read what the standard library's documentation says about that method's ordering, and decide.

<details>
<summary>Hint 1: where to look</summary>

Lesson 05 is the release/acquire publication this needs: a flag that publishes "everything before me is done". Lesson 06's `Inner` holds the ring's shared state, and its `Drop` shows where code runs when an owner goes away. Lesson 07 swapped the atomics for Loom's through `ring_sync.rs`, so a new atomic type has to be added there, in both copies.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Add an `AtomicBool` to `Inner`, and implement `Drop` for `Producer` to set it with `Release`. In `try_recv`, load the flag with `Acquire` **before** trying to pop: if it was already set, everything the producer pushed is visible, so an empty ring really is the end. Load it after finding the ring empty and a push followed by a drop can slip in between the two loads.

</details>

### Extension 2: run several tasks (after lesson 08)

1. **What you're adding:** lesson 08's `block_on` drives one future. A server has thousands, nearly all waiting, and the whole point of async is that a waiting task costs nothing: the executor shouldn't poll it again until its waker says something changed. You'll write an executor for many tasks that polls each one only when it was woken, and counts the polls to prove it.
2. **The finished result:**
   - A new function in `executor.rs`, `block_on_all`, takes a `Vec` of futures of one type and a timeout. It returns `None` if the deadline passes first. Otherwise it returns a `Finished` value that holds each task's output and how many times each task was polled, both in the order the tasks were given.
   - **Each task is polled once to start, and after that only when its own waker has been called.** A task that yields three times is polled four times, however many other tasks are running, and a task waiting on another thread is polled again only when that thread wakes it.
   - Waking a task that's already waiting to be polled doesn't make it poll twice.
   - A task that has finished is never polled again, even if something wakes it.
   - The deadline holds even when a task wakes itself on every poll.
   - While no task has been woken, the executor sleeps instead of spinning, and a wake from any thread ends the sleep.
   - No tasks: it returns at once, with no outputs. `block_on` is unchanged.
   - A new program, `many-tasks`, runs three tasks and prints the session below.
3. **A sample session:**

   ~~~text
   $ cargo run --quiet --bin many-tasks
   task 0 (yields 0 times): polled 1 time, returned 0
   task 1 (yields 3 times): polled 4 times, returned 10
   task 2 (sleeps 50 ms on another thread): polled 2 times, returned 20
   all 3 finished in 50 ms with 7 polls
   ~~~

   Then, in a scratch copy where the executor marks a task "no longer queued" **after** polling it instead of before:

   ~~~text
   $ time cargo run --quiet --bin many-tasks; echo "exit status: $?"
   many-tasks: the tasks didn't all finish within 1 s

   real	0m1.285s
   user	0m0.097s
   sys	0m0.164s
   exit status: 1
   ~~~

   That's lesson 08's lost wake again: `YieldOnce` wakes its task during the poll, the executor ignores the wake because the task still looks queued, and then forgets it.
4. **Tests you write,** one for each promise above: the poll counts of a task that yields and a task woken from another thread, run together; a task woken twice from another thread before its next poll, then waiting again, polled exactly once for the two wakes; a task that wakes itself as it finishes, run beside one that's still going, never polled again (an `async fn`'s future panics if it is); a task that always wakes itself, still stopped by a short deadline; no tasks. Then check that each test fails on a scratch copy with the matching mistake: polling every unfinished task whenever any is woken; queueing a task once per wake; not skipping finished tasks; checking the deadline only while asleep. The last one hangs instead of failing, so run that copy's tests under `timeout`.
5. **Done when:** your tests pass, and pass again when you run them 20 times; the session above behaves the same on yours; each broken copy is caught; `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` are clean; and the module's gate passes.
6. **Stretch goals:**
   - Accept tasks of different types. What does each task cost you then, and why do Tokio's tasks pay it too?
   - `block_on_all` can't take on new tasks while it runs, and only one thread polls. Sketch what `tokio::spawn` needs on top of your queue to allow both.

<details>
<summary>Hint 1: where to look</summary>

Lesson 08's `ThreadWake` is a waker that knows which thread to unpark, and `block_on` shows the deadline and the parking. Lesson 04's `Arc<Mutex<_>>` is how the wakers, possibly on other threads, share what they record with the executor. Lesson 09 explains why futures you store in a `Vec` need `Box::pin`.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Give each task its own waker that knows the task's number. A wake puts that number on a shared queue of ready tasks, unless the task is already marked as queued, and unparks the executor. `std::collections::VecDeque` is a queue you can push at the back and pop at the front. Clear a task's "queued" mark when you take it off the queue, before polling it, so a wake during the poll queues it again. Check the deadline on every turn of the loop, not only before sleeping. Every call to the same `async fn` returns the same type, and two `async` blocks never do, so build your test tasks from one `async fn`. A test future that waits on another thread clones its waker (`context.waker().clone()`) into the thread it spawns.

</details>

## Exercise 1: a bounded telemetry relay

Build a separate Rust program that reads framed telemetry bytes and relays valid payloads to one consumer thread. Use one producer, one consumer, and a ring with a configured capacity. The CLI reads from a file or standard input and prints the number and byte total of accepted frames.

Define the record format in the project's README. Set a maximum length and checksum policy. The decoder should return a borrowed view of a complete frame. Make the ownership transfer into the worker explicit when the backing input buffer will be reused.

### Acceptance checks

1. Decode the same fixture in every split between two reads. Report the same records in the same order.
2. Reject a bad checksum and an incomplete final frame. Both exit nonzero with a message naming the failure.
3. Run with capacity one. Verify slow consumption exercises backpressure and no accepted frame is lost or reordered.
4. Use a drop-counting owned payload to prove that a rejected send leaves ownership with the caller and unread values are released once.
5. Model the critical hand-off under Loom, then weaken one ordering in a scratch copy and show which check detects it.
6. Capture Rustfmt, Clippy, tests, and a bounded fuzz or Miri run. Document what each run exercised.
