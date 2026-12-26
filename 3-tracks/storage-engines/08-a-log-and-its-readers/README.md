# 08 A log and its readers

> Storage engines track · Time 4 weeks at 12–15 hours a week · Builds on [Storage 03](../03-rust-storage-engine/README.md), [Core 04](../../../2-core/04-rust-foundations/README.md) and [Event streams](../../shared-units/event-streams/README.md) · Status ready · Needed only if you pick the [stream processor capstone](../09-capstone-stream-processor/README.md)

## What you'll build

Build the inside of Kafka: a log server in Rust that many programs write to and read from at the same time, and a processor that turns what's in it into a bill. Only the log's frames come from Core 04. The rest, from the files on disk to the protocol and the consumer groups, is yours.

In [Event streams](../../shared-units/event-streams/README.md) you used offsets, partitions, groups and commits. Here you find out what each of them has to promise, and what breaks when it doesn't. Nearly every lesson ends with a bug that all your tests miss at first, and with a way to see it anyway.

Everything runs on one machine. Copies on several brokers, and who leads them, are the subject of the [stream processor capstone](../09-capstone-stream-processor/README.md), which this module prepares for. If you pick another capstone, you can skip it.

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

- **A log that opens and finds quickly.** Finding one record of half a million went from 87 ms to 12 µs, and a restart checks only the last file.
- **Writers that share the disk.** 64 producers get 10,000 records a second onto the disk safely, where one sync for each gave them 300.
- **A server that never touches the data.** With `sendfile`, sending costs a seventh of the processor time of copying.
- **A log that can forget.** By age, by size, or by key: 195 MB of updates became 3, and no reader gets a wrong answer, even if the cleaner dies halfway.
- **Each batch once, and each result once.** Kill the server between the sync and the answer, or the processor at any of its system calls. The log has no doubles, and the bill is right to the last unit.
- **A gate that writes the other side a second time,** in Python, and checks that nine planted bugs are found.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Cut the log into segments](lessons/01-cut-the-log-into-segments.md) | Files named by offset and a sparse index. See with `strace` why one sync must come before one `open`. |
| 1 | 02 | [Write many records at once](lessons/02-write-many-records-at-once.md) | Batches and a shared sync. Let the disk fail on purpose, and count the promises. |
| 2 | 03 | [Serve it without touching the bytes](lessons/03-serve-it-without-touching-the-bytes.md) | A protocol, long polls and `sendfile`. Show readers only what's safe. |
| 2 | 04 | [Forget on purpose](lessons/04-forget-on-purpose.md) | Retention and compaction. Bring a deleted key back to life, twice. |
| 2 | 05 | [A producer that retries](lessons/05-a-producer-that-retries.md) | Names and numbers for batches. Kill the server at the worst moment, six times in a row. |
| 3 | 06 | [Readers that share the work](lessons/06-readers-that-share-the-work.md) | Partitions, groups and epochs. Put a worker to sleep, and wake it up when its work is gone. |
| 3 | 07 | [Which hour does it belong to?](lessons/07-which-hour-does-it-belong-to.md) | Windows, watermarks and corrections, compared with the truth. |
| 4 | 08 | [State that survives](lessons/08-state-that-survives.md) | A checkpoint with an outbox. Kill the processor forty times, and compare the bill. |
| 4 | 09 | [Run the log gate](lessons/09-run-the-log-gate.md) | Lose a whole log to a client's typo, close the gap, and check the checks. |

## The gate

- Run formatting, lints and all 30 Rust tests.
- Use the server from a Python client that shares no code with it, and read its files with a second decoder.
- Watch its system calls: every segment is synced before the next one is made, and no batch is promised without a sync.
- Run four labs: a slow disk, lost answers, a worker that sleeps, and a processor that's killed 40 times.
- Put back nine bugs, one per copy. Each must fail a named check with its named message.

It needs no root, no Docker and no network. It shows that the log survives a dying *process*. A real power cut is only approached, by watching the order of the syncs. [Run the gate](gate/README.md) · [Evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Follow a record from the producer to the file and to a reader, and say at each point whether a crash can take it back. |
| Intermediate | Explain why a median hides starving threads, choose between retention and compaction, and trace a rebalance through its epochs, including a worker that comes back too late. |
| Senior | Say exactly how far *exactly once* reaches in a given system and what holds it up, choose disorder and lateness for a bill and for a dashboard, and name what your own checks can't show. |

## Practice

- Send several batches without waiting, merge small segments, and find a place by time. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)

Continue to [Capstone: a stream processor](../09-capstone-stream-processor/README.md).
