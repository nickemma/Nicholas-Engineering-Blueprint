# Hybrid search engine capstone gate

Run from the learner workspace, the directory that holds `vsearch/`, `shard/`, `coordinator/`, `lab/` and `corpus/`:

~~~bash
SEARCH_EVIDENCE_DIR=results bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/07-capstone-hybrid-search-engine/gate/run.sh" "$PWD"
~~~

It needs Go 1.26.6+, Rust 1.89+ and Python 3.12+. It runs without the corpus, the model or Docker, and takes about five minutes. The first run needs network access to fetch the crates. Add `build`, `labs` or `controls` after the workspace to run one part. `SEARCH_EVIDENCE_DIR` keeps the output of the labs.

| Check | Required result |
|---|---|
| Build and test | For both crates: `cargo fmt --check`, Clippy with `-D warnings`, and all tests. For the coordinator: `gofmt`, `go vet`, and all tests under the race detector |
| Same search | On 6,000 made-up posts, four shards are within 0.02 nDCG@10 of one, and the copies give their leaders' answers in the same order |
| Through the coordinator | nDCG@10 of at least 0.6, with nothing missing |
| Frozen replica | At 100 searches a second none fail, nothing is missing, and p99 is under 250 ms. Extra requests stay within 10% + 10 |
| Dead shard | None fail, and every answer names the shard. Once it's back, nothing is missing |
| Frozen model | None fail, and every answer says that it lacks meaning |
| Too many searches | At 4,000 a second some are refused, and at least 95% of the other answers are complete |
| Kills | After 60 kills of a leader and its copy during writes, both have the same files, and every confirmed post |
| Chaos | 40 seconds of random faults break none of five promises, and the run had confirmed changes, sealed logs, dead shards and answers held to a promise |
| Negative controls | Each of twelve single-bug copies fails its named check with its named message |

Times are printed for your notes. The verdict uses one only where being wrong gives a different kind of number: a search that waits for a frozen process takes 500 ms.

## Export

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/07-capstone-hybrid-search-engine/gate/export.sh" "$PWD" results ~/switchyard-search-engine.tar.gz
~~~

The archive carries the source with its lockfiles, the lab, this gate, your `README.md` and `DESIGN.md`, and your results. In an empty folder, `bash gate/run.sh . labs` checks it without `BLUEPRINT_ROOT`. The export refuses the Blueprint's reference evidence, results without a README, and a `DESIGN.md` with an empty **What changed**. It leaves the corpus out.

Compare your outcome with the [reference evidence](../evidence/README.md).
