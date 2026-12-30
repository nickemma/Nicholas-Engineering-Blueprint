# Capstone: a hybrid search engine · Evidence

The reference ran on Linux (WSL2) with Rust 1.100.1, Go 1.27.4 and Python 3.15.2, on an 8-core laptop CPU (AMD Ryzen 7 PRO 5850U). The shards, their copies, the coordinator, the embedding model and the load generator shared that one machine. The lesson replay and the gate started from an empty directory. Counts and quality should come out close to these. Your timings will differ, and they drift by 10 to 20% between sessions here too, so compare runs from one sitting.

| Check | Observation |
|---|---|
| One shard overloaded | 1,164 searches/s at 32 at once, with a median of 27 ms. At 128 at once it still answered about 1,000 a second within 37 ms, and refused the rest at once. |
| Four shards or one index | On 3,153 judged questions, nDCG@10 was 0.3353 and 0.3345: a difference of +0.0009, with a 95% range of -0.0011 to +0.0031. Only 19% of the answers had the same ten posts in the same order. |
| Fused on each shard | 0.017 lower, with a range of -0.0215 to -0.0124. Nothing else showed the bug. |
| Searching in words | nDCG@10 0.3350, median 10.4 ms, of which about 7 ms is the model. |
| Model frozen | Every answer still came, in 1.5 ms, by words alone: nDCG@10 0.3171, each marked `missing: meaning`. Without a time limit for the model, every search failed after a second. |
| Copies | All 3,153 answers were the same as the leaders', in the same order, and the files were the same byte for byte. During a bulk load the copies were typically 1.1 s behind, at worst 6.1 s. |
| Kills | 100 kills of a leader and its copy during 5,405 changes, 49 of them while files were being fetched: the same files, and every confirmed post. |
| Slow and dead replicas | With one of eight processes frozen for a tenth of every second, p99 was 90 ms without second requests and 7.9 ms with them, for 7 extra requests in 6,400. Frozen for good: 503 ms and 7.9 ms. |
| Second requests without a budget | At 400 searches a second and nothing broken, p99 was 15 and 33 ms with the budget, 1,005 and 182 ms without it. |
| Chaos | 40 seconds, 31 faults, 15,758 answers, 10,615 of them held to a confirmed change: every promise kept. An early run found that an empty answer said `null` instead of an empty list. |
| Capacity | About 150 questions a second with the model, and about 500 when it's not needed. At 300 a second, answers that used the model rose from 25–37 a second to 139–144 once the work in progress was limited. At 800 a second, the front limit turned mostly incomplete answers into 530 complete ones a second and 1,619 refusals. |
| Gate | Every check passed, and all twelve negative controls failed with their named messages. AI 06's gate passed on the changed store. |

What this shows and doesn't: processes on one machine were frozen and killed. No network was cut or slowed, no power was lost and no disk failed. A leader is replaced by hand, and until then its shard takes no writes. Confirmed writes that hadn't reached the copy are lost with a leader's disk. The capacity figures are for everything together on one laptop, and say little about separate machines.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt)
- Searching: [four shards and one index](runs/l02-compare.txt), [the same, fused on each shard](runs/l02-break.txt), [in words, with the model up and frozen](runs/l03-judge.txt), [no time limit, no breaker](runs/l03-limits.txt)
- Copies: [leaders and copies compared](runs/l04-copies.txt), [kills](runs/l04-kills.txt)
- Faults: [hiccups, frozen and dead](runs/l05-faults.txt), [with and without a budget](runs/l05-budget.txt), [chaos](runs/l06-chaos.txt), [chaos with a planted bug](runs/l06-broken.txt)
- Load: with the model, [before](runs/l07-model-before.txt) and [after](runs/l07-model-after.txt) the limit, and [both in turn](runs/l07-model-turns.txt). Without it, [before](runs/l07-warm-before.txt) and [after](runs/l07-warm-after.txt)
