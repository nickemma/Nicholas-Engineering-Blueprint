# A log and its readers · Self-check

Write an answer before reopening the lessons.

1. A segment is sealed, and the next one is created. Which two system calls must happen in which order, and what does a power cut leave behind if they don't?
2. The index file is damaged. What happens at the next start? And what if it's the checkpoint of a meter?
3. Finding one record took 271 µs with an index, and 12 µs after a small change. Which tool showed the reason, and what was it?
4. 64 threads share a log behind a `Mutex`, and each syncs for itself. The median wait is as short as with one thread. Why is that no good news?
5. An append returns an error. Is the batch in the log? Name a case for each answer.
6. After a failed `fdatasync`, why isn't it safe to call it again?
7. A reader asks for a record that's written but not synced. What does it get, and what could go wrong if it got the record?
8. Why must the format on disk be the format on the wire? Who checks the checksum, and who doesn't?
9. A tombstone is the newest record for its key. Why can't the cleaner drop it right away? For which reader is it still too early after a day?
10. The cleaner dies after half of the files. Why does the order in which it goes through them matter?
11. A producer sends batch 7, hears nothing, and sends it again. Go through the three things that may have happened, and say what the log does in each.
12. The log's memory of its producers is saved in a small file. Why may this file be lost? And what must the cleaner keep because of it?
13. A worker is asleep for a minute, wakes up and commits. What does the server compare, and what would happen if it didn't?
14. In the same story, some records are still done twice. Why can't the server prevent that?
15. One of a hundred machines is offline. What happens to the bills of all customers, and which setting decides how long?
16. A total of 6600 was "corrected" to 590. What went wrong?
17. A meter wants to send a batch of totals. Why does it first write down what it's going to send, when it could just compute it again?
18. Forty kills, and the bill was right. In spite of that, there was a bug. What was missing in the test?
19. The gate's first check for the sync order passed on a broken copy. Why? And what had to change, the code or the check?
20. "Our pipeline is exactly once." Which two questions do you ask?

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** The machines that send reports are on ships now, and may be offline for three days. Bills are per hour. What do you do with `disorder`, `lateness` and `idle`?

<details>
<summary>One good answer</summary>

Don't wait three days with the first total, or everyone's bill is three days late because of one ship. Keep `idle` short, so that a silent ship holds nobody up. The first total comes on time, and may be too low.

`lateness` has to cover the three days, and that's where you pay: every hour of every customer stays in memory, and in each checkpoint, for 72 hours more. Work that out before you promise it. And the customer has to know that a total can still change for three days, so a bill that's final can be sent on the fourth. What comes even later is counted as too late, and somebody looks at it. [lesson 07](lessons/07-which-hour-does-it-belong-to.md), with five settings side by side, and [lesson 08](lessons/08-state-that-survives.md) for the checkpoint.

</details>

**2.** The new server has a disk with a battery. A sync takes 0.1 ms and not 4. Is all the work with batches and shared syncs still worth it?

<details>
<summary>One good answer</summary>

Less, and you can work out where. One producer with one record at a time gets about 10,000 a second now, where it had 270. If that's enough, simple code is fine. With 64 producers, a shared sync gave 34 times as much as a sync for each. That factor shrinks, because waiting for the disk is no longer most of the work.

Batches still save something else: a system call, a checksum and a header for each record. So measure again with the new disk, and keep what still pays. One thing doesn't change at all: the answer comes after the sync. A quick disk makes a promise cheaper, and never unnecessary. [lesson 02](lessons/02-write-many-records-at-once.md)

</details>

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
