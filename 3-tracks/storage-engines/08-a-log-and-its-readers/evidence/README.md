# A log and its readers · Evidence

The reference ran on Ubuntu 24.04 under WSL2 (kernel 6.18) with Rust 1.100.1, Python 3.15.2 and strace 6.8, on an 8-core laptop CPU (AMD Ryzen 7 PRO 5850U). The replay started from an empty directory on the same machine. What's found, refused and counted should be the same for you. Your timings will differ, above all those that depend on your disk's sync, which takes 3 to 4 ms here.

| Check | Observation |
|---|---|
| Finding a record | One of 500,000: 87 ms in one file, 12 ms with segments, 271 µs with an index, and 12 µs after `strace` had shown that each lookup read a megabyte. |
| Sharing a sync | 64 producers: 305 records/s with a sync each, 10,375 with a shared one. With a sync each, the median wait was 3.7 ms and p99 was 1.7 s. |
| A failing disk | With every `fdatasync` from the fifth on failing, four batches were promised. The copy that answers first promised five. |
| Sending | Processor time per GB in answers of 128 KB: 758 ms with a copy, 106 ms with `sendfile`. |
| Compaction | Two million updates for a thousand keys: 195 MB became 3, and a new reader is done in 18 ms instead of a second. |
| Lost answers | A server killed six times between sync and answer: 20 of 20 records, none twice. Without names, or with names kept only in memory, six were there twice. |
| A sleeping worker | It woke up and was refused. Without epochs, it moved the group back by 11 records, and nobody worked on them. |
| Late reports | A machine that was cut off for 40 minutes: five settings, and what each one costs. With a watermark that can go back, a total of 6600 was "corrected" to 590. |
| The bill | 200,000 reports, a processor killed 40 times: 140 of 140 totals right, each told once. Without the pending output in the checkpoint, 100 were missing. |
| From outside | One client with a wrong count could make a log unreadable for good. No test had noticed. Lesson 09 closes that. |
| Gate | All 30 tests, six checks from outside and four labs passed, and all nine negative controls failed with their named messages. |

What this shows and doesn't: processes were killed, and system calls failed or came late. The power was never cut. The order of the syncs was checked, but whether the disk keeps its word wasn't. Everything ran on one machine, and in files that were mostly in memory.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt)
- Finding: [before](runs/l01-find-a.txt) and [after](runs/l01-find-b.txt). A new segment: [with the sync](runs/l01-roll-b.txt) and [without](runs/l01-roll-c.txt)
- Writing: [alone and together](runs/l02-group.txt). A failing disk: [right](runs/l02-eio-good.txt) and [wrong](runs/l02-eio-bad.txt)
- Sending: [copy and sendfile](runs/l03-serve.txt). A slow disk: [right](runs/l03-good.txt) and [wrong](runs/l03-bad.txt)
- Cleaning: [before and after](runs/l04-compact.txt)
- Lost answers: [with names](runs/l05-lab-good.txt) and [without](runs/l05-lab-noname.txt)
- A sleeping worker: [with epochs](runs/l06-lab-good.txt) and [without](runs/l06-lab-noepoch.txt)
- Late reports: [right](runs/l07-hours-good.txt), and [with a watermark that goes back](runs/l07-hours-back.txt)
- The bill: [with the pending output](runs/l08-lab-good.txt) and [without](runs/l08-lab-forget.txt)
- [A client that lies about its count](runs/l09-gap.txt)
