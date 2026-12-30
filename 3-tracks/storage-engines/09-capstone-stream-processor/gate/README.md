# Stream processor capstone gate

Run from the learner workspace:

~~~bash
export STREAMS_EVIDENCE_DIR="$PWD/results"
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/09-capstone-stream-processor/gate/run.sh" "$PWD"
~~~

It needs Go 1.26.6+, Rust 1.89+, Python 3.11+ and `strace` 5.3+. It takes about two minutes on a laptop, and a few more the first time. Add `tests`, `labs` or `controls` after the workspace to run one part. `kafka` compares with `apache/kafka:4.1.0` in Docker. It's a measurement and isn't judged, so it isn't part of the rest. `STREAMS_EVIDENCE_DIR` keeps every lab's output.

| Check | Required result |
|---|---|
| Tests | `gofmt`, `go vet` and every Go test under `-race`; `cargo fmt --check`, Clippy with `-D warnings` and all 44 Rust tests |
| Leaders | A dead leader is replaced within 5 s, and takes back what nobody else has when it returns |
| Clients | 400 records through two dead leaders: none lost, none twice, all done by the group |
| Swap | A broker that comes back at once with an empty disk gets everything from the others, and not the other way round |
| Meters | A meter frozen, a broker killed, another meter killed: 140 of 140 totals right, each told once |
| Chaos | Twelve seconds of random faults from a seed, then equal copies and a right bill |
| Syncs | In at least 10 of 15 batches, a copy begins to sync before the leader is done |
| Negative controls | Each of twelve single-bug copies fails its named test with its named message: sent counts as saved, pasts never compared, cut but not forgotten, on the list too early, the first answer believed, a copy answers readers, owners forgotten, a stuck coordinator blames others, old owners not refused, the leader's own disk ignored, a late change accepted, a new disk trusted |

## Export

Fill in `DESIGN.md`'s **What changed** section and write `results/README.md`, then:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/09-capstone-stream-processor/gate/export.sh" "$PWD" results ~/switchyard-streams.tar.gz
mkdir /tmp/review && tar -xzf ~/switchyard-streams.tar.gz -C /tmp/review
cd /tmp/review/switchyard-streams && env -u BLUEPRINT_ROOT bash gate/run.sh . labs
~~~

The archive carries the source with its lockfiles, the lab with the Core 07 harness beside it, this gate, `README.md`, `DESIGN.md`, and your results as `evidence/`. The export refuses the Blueprint's reference evidence, a results directory without a README, and a `DESIGN.md` without **What changed**. Compare your outcome with the [reference evidence](../evidence/README.md).
