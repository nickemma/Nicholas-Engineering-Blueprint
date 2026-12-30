# 00 Before you start

> Hybrid search engine capstone · Week 1 · Builds on: AI 06

Use Linux with Go 1.26.6+, Rust 1.89+, Cargo, Python 3.12+ and Docker. You start from the search engine you built in [Vector and hybrid search](../../06-vector-and-hybrid-search/README.md), and use what you learned in:

- [A Rust inference gateway](../../03-rust-inference-gateway/README.md), for axum, and for permits that belong to the work and not to the request.
- [Distributed systems fundamentals](../../../../2-core/07-distributed-systems-fundamentals/README.md), for what a node can't know about another one.
- [Python runtime and honest measurement](../../../../2-core/02-python-runtime-and-honest-measurement/README.md), for open-loop load.

<!-- continue: ../../06-vector-and-hybrid-search -->

## Setup card

From the Blueprint checkout, save its absolute path. Then copy the code from your AI 06 workspace into a new one, and link the corpus instead of copying it:

~~~bash
export BLUEPRINT_ROOT="$PWD"
mkdir -p ~/switchyard-search-engine && cd ~/switchyard-search-engine
cp -R ~/switchyard-search/corpus .
mkdir vsearch && cp -R ~/switchyard-search/vsearch/{Cargo.toml,Cargo.lock,src} vsearch/
ln -s ~/switchyard-search/data data
cargo test --locked --release --manifest-path vsearch/Cargo.toml --lib
~~~

All 31 tests should pass. The capstone changes `vsearch` in two places, and AI 06's gate must still pass at the end.

You also need the embedding model and its server image from AI 06 lesson 01, from lesson 03 on. The gate uses a stand-in, so it runs without the corpus, the model or Docker.

Up to ten processes will run at once, all on this machine. You need about 6 GB of free memory and 4 GB of disk. Lesson 07 measures, so close anything heavy while it runs.

## What you're building

The corpus is split into four **shards**. Each shard has two copies, called **replicas**, so that one can die. A **coordinator** is the only thing clients talk to.

~~~text
                         ┌─────────────┐      text → vector      ┌──────────────┐
 client ── question ───▶ │ coordinator │ ──────────────────────▶ │ embedding    │
        ◀── ten posts ── │ searchd, Go │                         │ server       │
                         └──────┬──────┘                         └──────────────┘
              ┌────────────────┬┴───────────────┬────────────────┐   ask one of each pair
              ▼                ▼                ▼                ▼
        ┌──────────┐     ┌──────────┐     ┌──────────┐     ┌──────────┐
        │ shard 0  │     │ shard 1  │     │ shard 2  │     │ shard 3  │  leader:
        │ vsd, Rust│     │          │     │          │     │          │  takes writes
        ├──────────┤     ├──────────┤     ├──────────┤     ├──────────┤
        │ copy     │     │ copy     │     │ copy     │     │ copy     │  follower:
        └──────────┘     └──────────┘     └──────────┘     └──────────┘  copies its files
~~~

| Lesson | What you add | What proves it |
|---|---|---|
| 01 | One shard behind HTTP | Too much load gets a refusal at once, and accepted searches stay quick |
| 02 | Four shards and a coordinator | The same answers as one big index |
| 03 | The embedding model in front, and writes | With the model down, search still answers, and says how |
| 04 | A second copy of every shard | A copy that dies halfway through copying catches up |
| 05 | Limits on waiting for slow and dead shards | A frozen replica barely shows in the slowest answers |
| 06 | A run where things keep breaking | No confirmed post is lost, and no answer hides that it's incomplete |
| 07 | Benchmarks and a design document | Numbers you can defend |
| 08 | The gate | Each planted bug is caught by name |

## Write the design first

> ~2 h, before lesson 01

Before the lessons show you a design, write your own. Create `DESIGN.md` in your workspace from the template on [Write the design before you build](../../../design-docs.md), review it against that page's checklist, and fix what fails. Don't read lesson 01 until you have. The point is to find out what you would have decided.

Your design should answer at least these questions:

- How do you split the posts: by tenant, or by a hash of the post's id? What happens to each choice when one tenant holds half of everything?
- Each shard runs two searches, by meaning and by words. Who combines the two lists, the shard or the coordinator? Does it matter?
- A word's rarity depends on all the posts, and each shard sees a quarter of them. Is that a problem? How would you find out?
- A search needs all four shards. If each is slow once in a hundred requests, how often is the search slow?
- One shard doesn't answer. Do you fail the search, or return what you have? How does the client know?
- A shard's leader dies. What keeps working, and what doesn't? How much more would you have to build to change that?
- Turning a question into a vector takes longer than searching for it. What do you do when that server is down?

Leave a section headed **What changed** empty. You'll fill it in at the end.

Then start with [Serve one shard](01-serve-one-shard.md).
