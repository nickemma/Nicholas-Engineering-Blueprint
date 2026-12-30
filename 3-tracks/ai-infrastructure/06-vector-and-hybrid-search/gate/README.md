# Vector and hybrid search gate

Run from the learner workspace, the directory that holds `corpus/` and `vsearch/`:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/06-vector-and-hybrid-search/gate/run.sh" "$PWD"
~~~

It needs Rust 1.89+ and Python 3.12+. It runs locally with no services and without the real corpus, and takes about a minute. The first run needs network access to fetch the two crates.

| Check | Required result |
|---|---|
| Python | The five corpus tests pass |
| Rust | `cargo fmt --check`, Clippy with `-D warnings`, and all 31 tests pass |
| Graph | On a made-up collection of 24,000 posts, recall@10 is at least 0.95 at `ef` = 320 |
| Fusion | On both halves of the questions, each search alone finds under 60% of the answers and both together find over 95% |
| Filters | "Walk or exact" returns 10 results for seven different allowed sets, with recall of at least 0.85 |
| Live store | It loads, then answers searches while it's written to and merged, and ends with one sealed segment |
| Kills | 100 kills lose nothing, and at least one merge finished and one was interrupted |
| Negative controls | Each of ten single-bug copies fails its named check with its named message |

[`collection.py`](collection.py) makes up the collection, the same one every time. Timings are printed for your notes and aren't part of the verdict. Compare the outcome with the [reference evidence](../evidence/README.md).
