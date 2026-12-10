# Distributed KV capstone gate and source export

From the assembled learner workspace, run the full gate with an evidence directory outside the temporary cluster.

~~~bash
module="$BLUEPRINT_ROOT/3-tracks/storage-engines/05-capstone-distributed-kv-store"
export KV_EVIDENCE_DIR="$PWD/results"
bash "$module/gate/run.sh" "$PWD"
~~~

Use `recovery` for the crash, partition, and early-acknowledgment checks, `benchmark` for the complete paired YCSB matrix, or `profile` for the isolated CPU samples and timings. Lesson replay runs recovery and a short paired YCSB matrix. Set `YCSB_CACHE_DIR` to a dependency directory you can reuse. The gate verifies the supplied jars against the pinned hashes.

| Check | Required result |
|---|---|
| Lost reply and follower restart | The new leader recovers the committed value and receipt. A peer with an empty Rust view installs a snapshot and catches up. The tenant values and committed deletion survive. |
| Client history and minority control | Porcupine accepts the captured history. The reference isolated leader gives no success. The deliberately early acknowledgment returns success and fails that check. |
| Persistence | The two tenants can use the same key independently, and the sampled Raft and Rust files contain none of the fixture’s plaintext canaries. |
| YCSB | Both read modes finish workloads A and C with every operation accounted for. Per-operation statuses stay in the raw output. |
| CPU sampling | Both read modes process 75,000 identical lookups, return the expected hit count, and produce positive CPU sample counts. |

**Size limit.** The gate's fixtures and YCSB runs (64 records) stay well below the snapshot ceiling. Every value lives in the Raft snapshot, which must fit in `raft.MaxSnapshotBytes` (128 KiB): with 32-byte values that is about 430 keys. Above it, peers stop compacting, the log grows without bound, and a restart replays everything after the last snapshot. Rebuilding the Rust projection takes about 11.7 ms per key. The gate doesn't test larger data sets; [exercise 2](../exercises.md) measures them.

After a successful rebuild, write `results/README.md` summarizing your measurements and linking the raw files. Then export the project and your results to a new destination path.

~~~bash
bash "$module/gate/export.sh" "$PWD" "$PWD/results" /tmp/switchyard-kv-capstone.tar.gz
~~~

The archive includes the locked source, local launcher, benchmark harness, the ADR, and your `DESIGN.md`. Its `evidence/` directory is your `results/`. The helper refuses the Blueprint's reference evidence, a results directory without a README, and a `DESIGN.md` without its "What changed" section ([Write the design before you build](../../../design-docs.md)). Extract it into an empty directory and run `bash gate/run.sh "$PWD" recovery` from the project root to verify that it can run without the Blueprint checkout. See the [reference evidence](../evidence/README.md).
