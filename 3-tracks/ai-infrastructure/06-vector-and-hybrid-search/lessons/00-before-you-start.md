# 00 Before you start

Use Linux on x86-64 with Rust 1.89+, Cargo, Python 3.12+ and Docker. This module starts a new workspace: a small set of Python scripts that prepare a corpus, and a Rust crate that searches it. It assumes you've finished these:

- [Rust for systems](../../../../2-core/05-rust-for-systems/README.md), for byte layouts, slices and the rules around `unsafe`.
- [Linux, networking and profiling](../../../../2-core/06-linux-networking-and-profiling/README.md), for `perf`, the page cache and `fsync`.
- [Securing the AI layer, lesson 03](../../04-securing-the-ai-layer/lessons/03-retrieval-over-the-tenants-runbooks-and-jobs.md), where you searched embeddings with pgvector and watched a shared index return almost nothing for a small tenant. Here you build the index yourself, and fix that.
- [Linear algebra](../../../../math/03-linear-algebra/README.md), for dot products and cosine similarity.

## Setup card

From the Blueprint checkout, save its absolute path, then make the workspace:

~~~bash
export BLUEPRINT_ROOT="$PWD"
mkdir -p "$HOME/switchyard-search" && cd "$HOME/switchyard-search"
rustc --version && cargo --version && python3 --version && docker --version
grep -o -w -m1 -E 'avx2' /proc/cpuinfo || echo "no AVX2: the portable code path will run"
~~~

You also need the embedding model from AI 04, `bge-small-en-v1.5-q8_0.gguf` (37 MB). Point `MODELS` at the directory that holds it and check the file:

~~~bash
export MODELS="$HOME/models"    # wherever you keep the GGUF files
sha256sum "$MODELS/bge-small-en-v1.5-q8_0.gguf"
~~~

~~~text
f046db1dc724cf4f6f0a0c5917e922823b73eb1d27b8f9a9c2797f7866974804  bge-small-en-v1.5-q8_0.gguf
~~~

## The corpus

You'll search real questions from four Stack Exchange forums: Unix & Linux, programmers, Android and webmasters. The set is part of [CQADupStack](http://nlp.cis.unimelb.edu.au/resources/cqadupstack/), a research collection in which people marked which questions are duplicates of which. Those marks are what let you measure whether a search is any *good*, not just fast.

| What | How much |
|---|---|
| Download | 113 MB, resumable |
| Posts | 119,961 |
| Queries with known answers | 3,153 |
| Embedding time | 10 to 20 minutes on a laptop CPU |
| Disk | under 1 GB with everything built |

The posts were written by Stack Exchange users and shared under Creative Commons BY-SA. Keep the data in your own workspace: don't commit it to your repository. The tests and the gate use small made-up data, so they run without the download.

## How the module fits together

~~~text
switchyard-search/
├── corpus/    Python: download the posts, embed the titles, write checksummed files
├── data/      what those scripts produce (not committed)
└── vsearch/   Rust: exact search, a graph index, compressed vectors,
               keyword ranking, filters, and an index that accepts writes
~~~

The capstone that follows runs `vsearch` as several shard processes behind a Go coordinator.

Start with [Fetch and embed a real corpus](01-fetch-and-embed-a-real-corpus.md).
