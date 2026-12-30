# 06 Vector and hybrid search

> AI infrastructure track · Time 4 weeks at 12–15 hours a week · Builds on [Securing the AI layer](../04-securing-the-ai-layer/README.md), [Core 05](../../../2-core/05-rust-for-systems/README.md), [Core 06](../../../2-core/06-linux-networking-and-profiling/README.md) and [Linear algebra](../../../math/03-linear-algebra/README.md) · Status ready · Needed only if you pick the [search engine capstone](../07-capstone-hybrid-search-engine/README.md)

## What you'll build

Build the search engine that a vector database wraps: a Rust library that finds the posts nearest in *meaning* with a graph index, finds the posts that share the right *words* with BM25, and combines the two. You'll run it on 119,961 real questions from Stack Exchange, and judge it against answers that people marked by hand.

Then make it something you could run. It filters by tenant without starving the small ones, accepts writes while it's being searched, and survives `kill -9` without losing a post it confirmed.

This module is the preparation for the [search engine capstone](../07-capstone-hybrid-search-engine/README.md), which spreads the index over several machines. If you pick the [inference gateway](../05-capstone-inference-gateway/README.md) instead, you can skip it.

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

- **An HNSW index you wrote yourself.** On the real corpus it finds 98.9% of the true top ten and compares about 1% of the posts.
- **Compressed vectors that cost no accuracy.** One byte per number, a quarter of the memory, and the same top ten once a short list is rescored.
- **A keyword index** at 2.2 bytes per entry, checked against BM25 worked out by hand.
- **Evidence that combining them helps, and where.** Measured on human judgements, tuned on one half of the questions and reported on the other.
- **Filtered search with a limit on its cost.** Every tenant gets full results, however small it is, and no question can make the server do unbounded work.
- **A store that takes writes and keeps them.** A log, sealed segments and a background merge, killed 200 times while writing.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Fetch and embed a real corpus](lessons/01-fetch-and-embed-a-real-corpus.md) | A pinned, checksummed, resumable download, and a vector file that refuses to load if one bit is wrong. |
| 1 | 02 | [Search every vector](lessons/02-search-every-vector.md) | Exact search as the ground truth. Find that memory, not the processor, sets the speed. |
| 2 | 03 | [Build an HNSW graph](lessons/03-build-an-hnsw-graph.md) | Layers, beam search and diverse links. Watch nearest-only links cut the graph apart. |
| 2 | 04 | [Read the recall and speed curve](lessons/04-read-the-recall-and-speed-curve.md) | Sweep the settings, compare at equal recall, and explain the cost with hardware counters. |
| 3 | 05 | [Shrink the vectors](lessons/05-shrink-the-vectors.md) | Bytes and product quantisation, with rescoring. See one bad vector ruin everyone's results. |
| 3 | 06 | [Rank words with BM25](lessons/06-rank-words-with-bm25.md) | A compressed keyword index that finds a post the graph can't reach. |
| 3 | 07 | [Fuse and judge](lessons/07-fuse-and-judge.md) | Reciprocal rank fusion, nDCG on human judgements, and intervals that say when a gain is only noise. |
| 4 | 08 | [Filter without starving a tenant](lessons/08-filter-without-starving-a-tenant.md) | Four plans for filtered search, and a budget that chooses between them while it runs. |
| 4 | 09 | [Accept writes and survive a kill](lessons/09-accept-writes-and-survive-a-kill.md) | A log, segments, tombstones and merges. Kill it 200 times, and learn what a kill can't show. |
| 4 | 10 | [Run the search gate](lessons/10-run-the-search-gate.md) | Every check on a made-up collection, plus ten negative controls. |

## The gate

- Run formatting, lints and every Rust and Python test.
- Send a made-up collection of 24,000 posts through every command. Require good recall, full results for every tenant, and a fusion that finds what each search finds alone.
- Kill the store 100 times while it writes, and lose nothing.
- Put back ten bugs, one per copy. Each must fail its named check with its named message.

Timings are printed for your notes, not judged. The gate doesn't download the corpus or run the embedding model, and it can't show that data survives a power cut. [Run the gate](gate/README.md) · [Evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Trace a search through the graph by hand, work out a BM25 score, and say what recall@10 means and what it doesn't. |
| Intermediate | Choose index settings from a measured curve, explain a slow search from its comparison count and memory traffic, and show why a filter starves a small tenant. |
| Senior | Say whether a ranking change is real or noise and defend the method, bound the cost of the worst question a tenant can ask, and name what each of your crash checks can't see. |

## Practice

- Bring back the posts the graph lost, stop one bad vector from hurting everyone, and skip postings that can't matter. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)

Continue to [Capstone: a hybrid search engine](../07-capstone-hybrid-search-engine/README.md).
