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

1. **What you're building:** a separate Rust command-line tool, `playlist`, that keeps a play queue as an append-only file of operations, and rebuilds the queue by replaying it. It's `klog` again, with a format you design yourself and a meaning on top of the bytes: every acknowledged operation survives a crash, an interrupted write is repaired, and damage is refused, never guessed around.
2. **The finished result:**
   - `playlist add FILE TRACK` appends an operation adding TRACK to the end of the queue. `playlist skip FILE` appends one removing the oldest track, and refuses an empty queue. Each prints what it did, and returns only after the operation is on disk.
   - `playlist list FILE` replays the file and prints the queue, one track per line. It never writes to the file.
   - `playlist check FILE` verifies every record, repairs an incomplete final record by cutting it off, and reports what it found.
   - **A complete record that fails its checksum is refused by every command,** with its byte offset and exit status 1, and the file is left exactly as it was. An incomplete final record is cut off by the writers and by `check`; `list` ignores it and says so.
   - An empty track name, one with control characters, and one longer than your limit are refused before anything is written. A usage error exits 2.
   - Two `playlist` processes writing at once wait for each other: nothing is lost.
   - The README documents your record format: the header's layout, the maximum record size, what each checksum covers, and how recovery tells an interrupted write from damage.
3. **A sample session:**

   ~~~text
   $ playlist add ~/scratch/queue.log "So What"
   added: So What (1 track in the queue)
   $ playlist add ~/scratch/queue.log "Freddie Freeloader"
   added: Freddie Freeloader (2 tracks in the queue)
   $ playlist add ~/scratch/queue.log "Blue in Green"
   added: Blue in Green (3 tracks in the queue)
   $ playlist skip ~/scratch/queue.log
   skipped: So What (2 tracks left)
   $ playlist list ~/scratch/queue.log
   Freddie Freeloader
   Blue in Green
   $ playlist add ~/scratch/queue.log ""; echo "exit status: $?"
   playlist: a track name can't be empty
   exit status: 1
   ~~~

   Now pretend the machine lost power while an add was being written, by cutting its last 4 bytes off:

   ~~~text
   $ cp ~/scratch/queue.log ~/scratch/before.log
   $ playlist add ~/scratch/queue.log "All Blues" > /dev/null
   $ truncate -s -4 ~/scratch/queue.log
   $ playlist list ~/scratch/queue.log
   Freddie Freeloader
   Blue in Green
   playlist: ignoring an incomplete final record (18 bytes); run check to repair it
   $ playlist check ~/scratch/queue.log
   repaired: removed an incomplete final record (18 bytes); 4 operations, 2 tracks in the queue
   $ cmp ~/scratch/queue.log ~/scratch/before.log && echo "back to the verified prefix"
   back to the verified prefix
   $ playlist add ~/scratch/queue.log "All Blues"
   added: All Blues (3 tracks in the queue)
   ~~~

   And damage one byte inside the first record's payload (byte 14 in this format: a 12-byte header, an operation byte, then the name), in a copy:

   ~~~text
   $ cp ~/scratch/queue.log ~/scratch/bad.log
   $ printf "X" | dd of=$HOME/scratch/bad.log bs=1 seek=14 conv=notrunc status=none
   $ cp ~/scratch/bad.log ~/scratch/bad.copy
   $ playlist check ~/scratch/bad.log; echo "exit status: $?"
   playlist: corrupt record at byte 0: payload checksum mismatch
   exit status: 1
   $ playlist add ~/scratch/bad.log "Flamenco Sketches"; echo "exit status: $?"
   playlist: corrupt record at byte 0: payload checksum mismatch
   exit status: 1
   $ cmp ~/scratch/bad.log ~/scratch/bad.copy && echo "bad.log is unchanged"
   bad.log is unchanged
   $ for i in 1 2 3 4; do playlist skip ~/scratch/queue.log; done; echo "exit status: $?"
   skipped: Freddie Freeloader (2 tracks left)
   skipped: Blue in Green (1 track left)
   skipped: All Blues (0 tracks left)
   playlist: the queue is empty
   exit status: 1
   ~~~

   Your messages and byte counts can differ; what each command does mustn't.
4. **Done when:**
   1. The session above behaves the same on yours.
   2. Your tests cut the last record at **every** possible length and check that recovery keeps exactly the verified prefix, and that a later add works. They damage a payload byte and a header byte in separate copies, and check that every command refuses both and changes nothing. They check that refused input and a skip of an empty queue leave the file unchanged.
   3. An integration test starts 20 `playlist add` processes at once, and all 20 tracks are in the queue afterwards.
   4. `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` are clean, and the README documents the format and which test exercises each failure.
5. **Stretch goal:** `playlist compact FILE`, which rewrites the log to hold only the adds still in the queue, so it stops growing forever. It must never leave a half-written log behind: write a new file, sync it, rename it over the old one, and sync the directory.
6. **Hints:** lessons 06 (a header with its own checksum, separate from the payload's), 07 (append, sync, and sync the directory the first time), 08 (stop at an incomplete final record; tell it apart from a complete one that fails its checksum), and 03 (an error enum with a message for each case). `File::lock` and `lock_shared` wait for the lock, where lesson 08's `try_lock` refuses at once. Integration tests go in a `tests/` directory, and there `env!("CARGO_BIN_EXE_playlist")` is the path to your built program.

### Additional practice

[bitlog, a log-structured key-value store](exercise-bitlog.md)
