# Container orchestrator capstone gate

Run from the learner workspace, the directory that holds `runbox/`, `agent/`, `control/`, `web/` and `lab/`:

~~~bash
ORCH_EVIDENCE_DIR=results bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/06-capstone-container-orchestrator/gate/run.sh" "$PWD"
~~~

It needs Go 1.26.6+, Rust 1.89+, Python 3.12+, `slirp4netns`, and a systemd session for your user, as in Cloud 05. It needs no root and no Docker, and takes about four minutes. The first run needs network access to fetch the crates. Add `build`, `labs` or `controls` after the workspace to run one part. `ORCH_EVIDENCE_DIR` keeps the output of the labs.

| Check | Required result |
|---|---|
| Build and test | For both crates: `cargo fmt --check` and Clippy with `-D warnings`. The agent's seven tests. For the Go code: `gofmt`, `go vet`, and all tests under the race detector |
| Faults | `orchd` is away for 3 seconds, and all replicas stay the same. Each of three nodes dies, and its replicas are ready elsewhere |
| Rollouts under load | Five rollouts, one with requests of a second, one with a version that never works, and one in which `orchd` dies. No request fails |
| Chaos, rollouts only | 15 seconds of rollouts back to back. No `POST` fails |
| Chaos | 40 seconds of random faults, and each of the six kinds must have happened. Every `GET` is answered, no node ever holds more than fits, everything ends up as it was asked for, and nothing is left behind |
| Negative controls | Each of twelve single-bug copies fails its named check with its named message |

Times are printed for your notes, not judged. The gate doesn't run `runbox`'s own tests. That's what [Cloud 05's gate](../../05-containers-from-the-kernel-up/gate/README.md) is for, and it must still pass.

## Export

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/06-capstone-container-orchestrator/gate/export.sh" "$PWD" results ~/switchyard-orchestrator.tar.gz
~~~

The archive carries the source with its lockfiles, the lab, this gate, your `README.md` and `DESIGN.md`, and your results. In an empty folder, `bash gate/run.sh . labs` checks it without `BLUEPRINT_ROOT`. The export refuses the Blueprint's reference evidence, results without a README, and a `DESIGN.md` with an empty **What changed**.

Compare your outcome with the [reference evidence](../evidence/README.md).
