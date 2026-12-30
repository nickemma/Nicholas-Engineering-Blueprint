# 07 Capstone: a hybrid search engine

> AI infrastructure track · Time 2.5 weeks at 12–15 hours a week · Builds on AI 06 · Status ready · One of the track's capstones: pick this or the [inference gateway](../05-capstone-inference-gateway/README.md)

## What you'll build

Take the search engine from [AI 06](../06-vector-and-hybrid-search/README.md), which lives in one process, and make it a service that outlives any of them. The posts are split over four Rust shards, and each has a copy that follows its leader's files. A Go coordinator turns a question into a vector, asks every shard, merges the lists, and says so when something was missing.

You'll serve questions from four Stack Exchange forums, judged by the people who marked duplicates there. The skill carries over to anything split over machines: product search, logs, retrieval for an assistant. [A Rust inference gateway](../03-rust-inference-gateway/README.md) · [Distributed systems fundamentals](../../../2-core/07-distributed-systems-fundamentals/README.md)

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

In plain terms, you'll have a search service that keeps answering while its machines freeze, crash and come back, and that never pretends an incomplete answer is a complete one.

- **Shards that say no.** Each one runs a few searches at once, keeps a short line, and refuses the rest at once, instead of being late for everybody.
- **Four shards that search like one.** Same quality as a single index, measured on 3,153 judged questions, and a bug that looks harmless and costs more than hybrid search had gained.
- **Copies you can trust.** They're byte for byte the same as their leaders, after 100 kills in the middle of copying.
- **A frozen machine nobody notices.** p99 stays at 8 ms instead of 503, for a handful of extra requests, with a budget that keeps the cure from becoming the disease.
- **Honest answers.** `"missing":["shard 1"]`, or `["meaning"]` when the model is down. Never a silent gap.
- **Promises checked in chaos.** Random faults for 40 seconds, and every answer held against what had been confirmed.
- **Limits found by measuring.** Without one, 300 questions a second got fewer good answers than 150 did.
- **A gate that checks the checks:** twelve negative controls, each putting back one bug that the lessons taught you to avoid.
- **Your own design, checked against reality.** You write a short design document before lesson 01, and record what changed, and why, at the end. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **Shard:** one part of the posts. **Replica:** one copy of a shard. The **leader** is the replica that takes writes.
- **Scatter and gather:** ask every shard at once, then combine the answers.
- **Hedged request:** a second request, sent only when the first is slow.
- **Circuit breaker:** stop asking a server that keeps failing, and look again once a second.
- **Goodput:** answers that were worth having. A busy system can have plenty of throughput and none of it.

## A sample session

This is real output from the finished project on the full corpus, with the coordinator on port 7000. Post 900001 doesn't exist at the start.

~~~text
$ ASK='{"tenant":"unix","text":"what is eating my disk","n":2}'
$ POST='[{"put":{"id":900001,"tenant":"unix","title":"Something is eating my disk","body":"It was journald."}}]'
$ curl -s localhost:7000/search -d "$ASK"
{"posts":[{"id":18129,"title":"What's eating my disk space?","score":0.029906955},{"id":35995,"title":"Process is eating all of the CPU time","score":0.029469121}],"missing":[]}
$ curl -s localhost:7000/write -d "$POST"; curl -s localhost:7000/write -d "$POST"
{"written":1}
{"written":1}
$ sleep 1; curl -s localhost:7000/search -d "$ASK"      # the copy that answers needs a moment
{"posts":[{"id":900001,"title":"Something is eating my disk","score":0.032522473},{"id":18129,"title":"What's eating my disk space?","score":0.029462365}],"missing":[]}
$ docker pause vsearch-embed
vsearch-embed
$ curl -s localhost:7000/search -d '{"tenant":"unix","text":"eating disk space","n":1}'
{"posts":[{"id":35829,"title":"Tell fs to free space from deleted files NOW","score":0.016393442}],"missing":["meaning"]}
$ docker unpause vsearch-embed
vsearch-embed
$ kill -9 $(pgrep -f 'vsd .*127.0.0.1:7002')   # shard 1's leader, and the copy that follows it
$ curl -s localhost:7000/search -d "$ASK"
{"posts":[{"id":900001,"title":"Something is eating my disk","score":0.032786883},{"id":18129,"title":"What's eating my disk space?","score":0.03001792}],"missing":["shard 1"]}
~~~

Your scores will differ a little. What must match:

- The question finds "What's eating my disk space?" first.
- A second later, the new post comes first, and only once, though it was sent twice.
- With the model frozen the answer is worse, and says why. With shard 1 dead, it names the shard.

## Tools

| Tool | Version | What it's for | Where you met it |
|---|---|---|---|
| Rust and Cargo | 1.89 or later | The store and the shard server | [AI 06](../06-vector-and-hybrid-search/README.md), [AI 03](../03-rust-inference-gateway/README.md) |
| axum and Tokio | 0.8 and 1.50 | The shard's HTTP server | [AI 03](../03-rust-inference-gateway/README.md) |
| Go | 1.26.6 or later | The coordinator and the tools. Standard library only | [Core 07](../../../2-core/07-distributed-systems-fundamentals/README.md) |
| Python 3 | 3.12 or later | The lab: clusters, faults, and the checks on every answer | [Core 02](../../../2-core/02-python-runtime-and-honest-measurement/README.md) |
| Docker and llama.cpp | the image from AI 06 | Runs the embedding model | [AI 06](../06-vector-and-hybrid-search/README.md) |

## What your machine needs

- **Operating system:** Linux, with Docker for the embedding server. No GPU, and no cloud account.
- **Memory:** about 6 GB free. Eight shard processes take 125 MB each, and the rest is builds and the model.
- **Disk:** about 4 GB free, on top of AI 06's corpus.
- **Downloads:** Rust crates on the first build. The corpus, the model and its image are already there from AI 06.
- **Quiet:** lessons 05 and 07 measure, so close anything heavy while they run.

## What you hand in

- [ ] The gate passes ([lesson 08](lessons/08-run-the-gate.md)): every test, the whole system under faults, and twelve negative controls. AI 06's gate still passes too.
- [ ] A source archive that passes its own `labs` check in an empty directory, with `BLUEPRINT_ROOT` unset.
- [ ] A README that a stranger can follow to build it, start it, search and check it.
- [ ] `results/README.md`: your numbers, how you got them, and what they don't show.
- [ ] Your `DESIGN.md`, written before lesson 01, with its **What changed** section and its known limits filled in at the end.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 00 | [Before you start](lessons/00-before-you-start.md) | Set up a workspace from AI 06, and write your own design first. |
| 1 | 01 | [Serve one shard](lessons/01-serve-one-shard.md) | The store behind HTTP. Overload it, and see refusals at once and accepted searches still quick. |
| 1 | 02 | [Scatter and gather](lessons/02-scatter-and-gather.md) | Four shards and a Go coordinator, compared with one big index on judged questions. |
| 1 | 03 | [Put the model in front](lessons/03-put-the-model-in-front.md) | Search in words, and writes. Freeze the model, and searches go on without it. |
| 2 | 04 | [Copy a shard](lessons/04-copy-a-shard.md) | A copy that follows its leader's files, killed over and over, and a leader replaced by hand. |
| 2 | 05 | [Survive the slow and the dead](lessons/05-survive-the-slow-and-the-dead.md) | Second requests with a budget, breakers, and partial results. Then take the budget away. |
| 2 | 06 | [Break it under load](lessons/06-break-it-under-load.md) | Random faults during writes and searches, and five promises checked on every answer. |
| 3 | 07 | [Measure it and write it down](lessons/07-measure-it-and-write-it-down.md) | Find where it breaks, add two limits, measure again, and finish the design document. |
| 3 | 08 | [Run the gate](lessons/08-run-the-gate.md) | Twelve planted bugs, and an archive that a stranger can check. |

## The gate

One command builds and tests everything, runs the whole system on made-up posts while parts of it are frozen or killed, and puts back twelve bugs that must each be caught by name. It needs no corpus, no model and no Docker, and takes about five minutes. [Gate](gate/README.md) · [Evidence](evidence/README.md)

The reference ran on one laptop. Nothing here crossed a real network, and no disk or power supply ever failed.

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Start the cluster, search it, kill a replica, and explain from the answer what's missing and why the search still worked. |
| Intermediate | Reproduce the hedging and overload experiments, explain why the budget and both limits are needed, and add a check to the chaos run. |
| Senior | Defend what the service promises on a bad day, name the failures it doesn't cover and what closing them would cost, and tell capacity from goodput in somebody else's benchmark. |

## Practice

- Score words as if there were one index, wait for the copy before saying "saved", and add a fifth shard while people are searching. [Exercises](exercises.md)
- Explain the design and its limits from memory. [Self-check](self-check.md)
- Reproduce the checks and prepare a source package for review. [Gate and export](gate/README.md)
