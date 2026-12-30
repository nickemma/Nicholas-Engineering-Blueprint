# Vector and hybrid search · Evidence

The reference ran on Linux (WSL2) with Rust 1.100.1 and Python 3.15.2, on an 8-core laptop CPU (AMD Ryzen 7 PRO 5850U) with a single DDR4-2667 memory stick. The replay and the gate started from an empty directory on the same machine. Your counts and recall should come out close to these. Your timings will differ, and they drift by 10 to 20% between sessions here too, so compare runs from one sitting.

| Check | Observation |
|---|---|
| Corpus | 119,961 posts and 3,153 questions from four forums, every file matched against its published checksum. An embedding run stopped halfway continued from row 34,176. |
| Exact search | 12.7 ms per question on one thread, at the speed of the memory. One question at a time, 16 threads (133 questions/s) were no faster than 4 (143). In blocks, 16 threads reached 990 in this run. |
| Graph | `M` = 16, `ef_construction` = 100: built in 46 to 53 s. At `ef` = 80, recall@10 was 0.9889 with 1,269 comparisons, about 1% of the corpus. One post, 948, couldn't be reached at all, and recall didn't show it. |
| Prefetching | The same answers in 275 µs instead of 341 at `ef` = 80, with 23% fewer cache misses. |
| Compressed vectors | One byte per number, with the best 20 rescored: recall 1.0000 at a third of the time. One vector 20 times too long took recall without rescoring from 0.9747 to 0.7117. |
| Keyword index | 9.9 million postings at 2.20 bytes each. It agreed with BM25 worked out by hand, and found post 948 first. |
| Judged by people | On the half of the questions kept for reporting, the share of relevant posts in the first 100 rose from 0.664 to 0.724 with both searches. nDCG@10 rose by 0.014, with a 95% range of -0.0004 to +0.028, so that gain isn't shown. |
| Filters | For a tenant with 54 posts, a plain filtered walk compared 120,035 vectors. With the budget it cost about as much as reading the 54. |
| Live store | Median search 2.5 ms over twelve segments, 3.2 ms while writing 171 posts a second one at a time, and 3.3 ms during a merge of 110,000 posts. Without the turnstile, a single search loop held writes to 7 in ten seconds. |
| Kills | 200 kills, 10,435 changes, nothing lost. 74 rounds finished a merge and 147 were interrupted in a seal or merge. |
| Gate | All checks passed, and all ten negative controls failed with their named messages. |

What this shows and doesn't: one process on one machine, so nothing here survives losing either. The order of the `fsync` calls was read from a trace. No power was ever cut. The quality figures are for short English questions on four technical forums, embedded by title only with one small model.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt)
- Searching: [one question at a time](timings/l02-one-at-a-time.txt) and [in blocks](timings/l02-in-blocks.txt), [the graph](timings/l03-graph.txt), [recall and speed for each setting](timings/l04-curves.txt), [hardware counters](timings/l04-perf.txt), [compressed vectors](timings/l05-shrink.txt), [keyword search](timings/l06-bench.txt), [filters](timings/l08-filter.txt)
- Judging: [the half used for choosing](timings/l07-even.txt), [the half used for reporting](timings/l07-odd.txt)
- The store: [loading](timings/l09-load.txt), [searching while it changes](timings/l09-live.txt), [the same without the turnstile](timings/l09-live-no-turn.txt), [kills](timings/l09-crash.txt), [the order of system calls](timings/l09-strace.txt)
