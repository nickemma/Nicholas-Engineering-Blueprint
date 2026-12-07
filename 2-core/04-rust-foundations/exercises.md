# Exercises: Rust foundations

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to `klog`, the log you built in lessons 06–09, without step-by-step help.
- **A new project:** a durable playlist queue, a different program built with the same care.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 3 hours for each extension.

Each extension says what the finished tool must do, not how to write it. Everything it needs was taught in this module; the hints name the few standard-library calls it wasn't. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker: you prove it works with your own tests, your own session and the module's gate.

Work on a branch, so the code Core 05 and Core 07 build on stays exactly as the lessons left it:

~~~bash
cd ~/blueprint/klog
git switch -c extend/core-04
~~~

When you're done, commit there and `git switch main` before you start Core 05.

### Extension 1: read from an offset (after lesson 08)

1. **What you're adding:** `klog append` tells you where each record starts: `appended at byte 22`. That number is the record's address, the way a Kafka consumer remembers how far it has read. But `cat` can only start at the beginning. You'll let it start at an offset, and refuse an offset that isn't the start of a record, using the checksums you already have.
2. **The finished result:**
   - `klog cat --from OFFSET FILE` prints the records from the one that starts at byte OFFSET to the end, each line starting with that record's own offset: `22: job started`. Plain `klog cat FILE` is unchanged.
   - An OFFSET that's exactly the end of the log prints nothing and exits 0: there's nothing after it yet.
   - An OFFSET that isn't the start of a record is refused with `no record starts at byte OFFSET`. An OFFSET past the end is refused with `no record at byte OFFSET: the log ends at byte END`. An OFFSET that isn't a whole number is refused too. All three exit with status 1 and print no records.
   - A record after the offset that's corrupt, or a torn tail, is reported exactly as plain `cat` reports it.
   - Reading takes the shared lock, as `cat` does, and never changes the file.
3. **A sample session:**

   ~~~text
   $ cargo run --quiet -- append ~/scratch/jobs.log "job queued"
   appended at byte 0
   $ cargo run --quiet -- append ~/scratch/jobs.log "job started"
   appended at byte 22
   $ cargo run --quiet -- append ~/scratch/jobs.log "job completed"
   appended at byte 45
   $ cargo run --quiet -- cat --from 22 ~/scratch/jobs.log
   22: job started
   45: job completed
   $ cargo run --quiet -- cat --from 25 ~/scratch/jobs.log; echo "exit status: $?"
   klog: no record starts at byte 25
   exit status: 1
   $ wc -c < ~/scratch/jobs.log
   70
   $ cargo run --quiet -- cat --from 71 ~/scratch/jobs.log; echo "exit status: $?"
   klog: no record at byte 71: the log ends at byte 70
   exit status: 1
   $ cargo run --quiet -- cat --from 70 ~/scratch/jobs.log; echo "exit status: $?"
   exit status: 0
   ~~~
4. **Tests you write:** reading from every record's offset gives the rest of the log, with the right offsets; reading from the end gives nothing; one byte after a record's start, a byte before the end, and past the end are each refused with the right error. Lesson 08's recovery tests keep passing.
5. **Done when:** your tests pass, the session above behaves the same on yours, `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` are clean, and the module's gate passes.
6. **Stretch goal:** a misaligned offset is refused because the header's own checksum fails there. Could it ever pass by chance? Work out roughly how often, and what in the record format catches it if it does.

<details>
<summary>Hint 1: where to look</summary>

Lesson 07's `scan` walks the file one record at a time and knows where each one starts, and `visit_records` calls it from byte 0; lesson 08 taught it to stop at a torn tail. Lesson 06's header has its own checksum, separate from the payload's. Lesson 03 shows how to add a variant to an error enum and give it a message.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Let the scan start at a given offset and tell its visitor where each record begins. `std::io::Seek` moves a file's position (`seek(SeekFrom::Start(n))`), and `File::metadata()` gives the file's length. If the very first header fails its checksum at the offset you were given, the offset is the problem, not the data; a failure further on is still corruption.

</details>

### Extension 2: group commit (after lesson 09)

1. **What you're adding:** every `append` waits for the disk before it returns, and lesson 09 measured what that costs, and how much less it costs to sync once for a group of records. You'll put that into `klog` itself: an append for a whole batch that syncs once, with a promise as clear as the single append's.
2. **The finished result:**
   - A new method on `Log` appends several payloads and syncs once, returning each record's offset. When it returns `Ok`, every record in the batch is durable. If it fails, or the process dies part-way, any prefix of the batch may survive, and reopening removes a torn last frame as lesson 08 does.
   - **Every payload is checked before the first byte is written.** A batch with one payload over the 1 MiB limit writes nothing at all, and says why.
   - After a failure mid-write, the handle refuses further writes until it's reopened, like `append`.
   - `klog append-many FILE` reads lines from standard input, appends one record per line in one batch, and prints `appended N records at bytes FIRST to LAST, with one sync`. No lines: `appended 0 records`, and the file is unchanged.
   - The records it writes are byte-for-byte what N separate `append`s would have written.
3. **A sample session,** with a release build:

   ~~~text
   $ seq 200 | sed "s/^/job /" > ~/scratch/jobs.txt
   $ time (while read -r line; do ./target/release/klog append ~/scratch/one-by-one.log "$line" > /dev/null; done < ~/scratch/jobs.txt)

   real	0m1.286s
   user	0m0.280s
   sys	0m0.249s
   $ time ./target/release/klog append-many ~/scratch/batched.log < ~/scratch/jobs.txt
   appended 200 records at bytes 0 to 3673, with one sync

   real	0m0.007s
   user	0m0.001s
   sys	0m0.003s
   $ cmp ~/scratch/one-by-one.log ~/scratch/batched.log && echo "the same bytes"
   the same bytes
   $ printf "fine\n%01100000d\nalso fine\n" 0 | ./target/release/klog append-many ~/scratch/batched.log; echo "exit status: $?"
   klog: payload length 1100000 exceeds 1048576
   exit status: 1
   $ wc -c < ~/scratch/batched.log
   3692
   ~~~

   The loop above is slower for two reasons: 200 syncs, but also 200 programs started one after another. To measure the syncs alone, do what lesson 09's `log-bench` does and compare inside one process.
4. **Tests you write:** a batch returns the right offsets and they read back with Extension 1 (or with `cat`); a batch with one oversized payload leaves the file's length unchanged; a log whose last batch was cut part-way through its final record reopens with every complete record. And count the syncs: run `append-many` under `strace -e trace=fsync` (Core 06 shows `strace` properly) and check the log file is synced once per batch.
5. **Done when:** your tests pass, the session above behaves the same on yours, `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` are clean, and the module's gate passes.
6. **Stretch goals:**
   - Change `log-bench` to time `Log::append` against your batch method in one process, and write down what one sync costs on your machine.
   - A server can't wait for a full batch to arrive. Sketch how it could collect the appends that arrive within a millisecond into one batch, and what each caller waits for.

<details>
<summary>Hint 1: where to look</summary>

Lesson 07's `append` writes a header and a payload, syncs the file, syncs the folder the first time, and sets `failed` while it's writing. Lesson 06's `encode_header` is what refuses an oversized payload. Lesson 09's `log-bench` syncs every 25 records.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Encode every header first, then write: if any payload is refused, nothing has been written yet. Collecting an iterator of `Result`s into a `Result<Vec<_>, _>` stops at the first error. Keep the next offset in a local variable and update the handle's own position only after the sync succeeds. `std::io::stdin().lock().lines()` reads standard input one line at a time.

</details>

## Exercise 1: a durable playlist queue

Build a separate Rust CLI called `playlist`. It keeps a queue by replaying an append-only file of playlist operations. Define your own record encoding and document the maximum record size, checksums, and recovery behavior.

### What the finished tool does

| Command | Behavior |
|---|---|
| `playlist add FILE TRACK` | Appends an operation that adds the quoted track name to the end of the queue. |
| `playlist skip FILE` | Appends an operation that removes the oldest pending track. Refuses an empty queue. |
| `playlist list FILE` | Replays operations in order and prints the remaining tracks, one per line. |
| `playlist check FILE` | Verifies the log, reports an incomplete final frame that it repaired, and refuses a complete corrupt frame. |

A successful add or skip is durable after the sync returns. Handle an empty track, an oversized record, an unknown operation, and I/O errors explicitly. A failed append must produce a nonzero exit code.

### Acceptance checks

1. Add three distinct tracks in three separate processes. Skip once. Confirm that a fresh process lists the last two tracks in order.
2. Feed the open routine a file with a torn final add and compare against the verified prefix. Confirm a subsequent add succeeds.
3. Alter a complete frame's payload and then its header in separate copies. Check that recovery refuses both files and leaves their raw bytes unchanged.
4. Test that an invalid or oversized input leaves the previously acknowledged operations intact. Include an error test for skipping an empty queue.
5. Run Rustfmt, Clippy with warnings denied, and the tests. Document which failure cases your evidence exercises.

### Additional practice

[bitlog, a log-structured key-value store](exercise-bitlog.md)
