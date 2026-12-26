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

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
