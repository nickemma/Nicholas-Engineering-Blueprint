# Capstone: a small data platform · Evidence

The reference ran on Linux (WSL2) on an 8-core laptop (AMD Ryzen 7 PRO 5850U) with 7 GB of memory, on mains power. Everything shared that machine: the pipeline, the workers, and the directory that plays the bucket.

| Check | Observation |
|---|---|
| Fourteen nights, three tries for each step | Each step died with a chance of 40 percent. 12 of 14 mornings were good. |
| The same nights, six tries | 14 of 14 mornings were good, and the bill is right: 162,893,300 millionths of a dollar for eight customers, the same as a sum in plain Python. |
| Days crossed off before they're shipped | Every last try of every step ended without an error, and 11 of 14 mornings were bad. |
| A worker dies during a question | The answer is the same. |
| Tidying up after 14 nights | From 218 objects to 92, and from 9.5 to 4.9 MB. The question for the bill needs 1 request, and before it was 12. |
| 10 million events, 30 ms away | One worker needs 6.8 s and eight need 1.1 s. One machine with eight threads needs 1.0 s. A question about one job needs a single request. |
| The simplest thing that would do | Two Parquet files, 2.1 MB together, written in 0.23 s and asked in 0.18 s, starting Python included. |
| Gate | Every check passed, and all eight planted bugs were caught, with two seeds for the checks. |

What this shows and doesn't: small tables, one machine, and accidents that we chose. A real bucket was used for one check only, to see that the totals are the same. Every timing was taken once, except where a lesson says something else. It says nothing about many people who ask at once, and nothing about data that doesn't fit on one disk.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt)
- [Fourteen nights with three tries, with six, and with the mistake](runs/02-nights.txt)
- [Tidying up, the large question from far away, and the two files](runs/03-costs.txt)
