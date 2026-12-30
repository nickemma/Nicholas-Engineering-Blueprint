# Reservation engine capstone gate

Run from the learner workspace:

~~~bash
export RES_EVIDENCE_DIR="$PWD/results"
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/07-capstone-reservation-engine/gate/run.sh" "$PWD"
~~~

It needs Go 1.26.6+, Rust 1.89+, Python 3.11+ and Docker. It takes about 7 minutes on a laptop. The disruption and benchmark checks start `apache/kafka:4.1.0` on `127.0.0.1:29092` and remove it afterwards; set `DISRUPT_BROKERS` to use a broker of your own. Add `recovery`, `disrupt`, `controls`, `bench` or `replay` (everything but the benchmarks) after the workspace to run one part. `RES_EVIDENCE_DIR` keeps every lab's full output, peer logs included.

| Check | Required result |
|---|---|
| Build and test | `cargo fmt --check`, Clippy with `-D warnings` and the inventory tests; `gofmt`, `go vet` and every Go test under `-race` |
| Replicate | Three peers print one digest; a retried hold gets its first answer |
| Checkpoints | Every peer's checkpoint files are byte-identical; a cut-off follower fetches, verifies and installs them; a restart restores them |
| Payments | Every ending settles; o5 and o6 are charged once; charges without a leader change come only from the leader |
| Chaos | Every leg's ticketed passengers plus available seats equal its booking limit; no lost ticket; no held order or open payment; provider and group agree on every payment; captured money equals the fares of ticketed orders; one digest |
| Minority | A leader cut off from both followers answers a write with anything but 200, and keeps serving searches at a frozen index |
| Disruption | After a crash and restart, no stranded order has a flight with room; every leg balances; a duplicate event leaves the digest unchanged |
| Negative controls | Each of eleven single-bug copies fails with its named message: wall clock in apply, restore without verify, restore forgets the expiry index, client settles its own payment, side effect in apply, leader alone is a majority, rebook without a seat check, offset committed before handling, one change per save, no group commit, ops without the token |
| Benchmarks | Follower search ≥ 1,000/s with p99 ≤ 25 ms; ≥ 2 entries per save with 32 writers; fetched checkpoints = installs; follower catch-up ≤ 5 s; closure handled ≤ 3 s |

## Export

Fill in `DESIGN.md`'s **What changed** section and write `results/README.md`, then:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/07-capstone-reservation-engine/gate/export.sh" "$PWD" results ~/switchyard-reservations.tar.gz
mkdir /tmp/review && tar -xzf ~/switchyard-reservations.tar.gz -C /tmp/review
cd /tmp/review/switchyard-reservations && env -u BLUEPRINT_ROOT bash gate/run.sh . recovery
~~~

The archive carries the source with its lockfiles, the lab with the Core 07 harness beside it, this gate, `README.md`, `ADR.md`, `DESIGN.md`, and your results as `evidence/`. The export refuses the Blueprint's reference evidence, a results directory without a README, and a `DESIGN.md` without **What changed**. Compare your outcome with the [reference evidence](../evidence/README.md).
