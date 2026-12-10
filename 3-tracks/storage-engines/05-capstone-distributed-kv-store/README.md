# 05 Capstone: a distributed KV store

> Storage engines track · Time 2 weeks at 12–15 hours a week · Status ready

## What you'll build

Ship a Switchyard key-value service with one fixed three-peer Raft group. Use Go for consensus and the client API, and a Rust process on each peer for indexed storage. Support tenant-scoped reads, writes, and deletes. Run YCSB through the public client API and package a standalone project with reproducible benchmarks, before-and-after flame graphs, and a design decision record.

Seal values before proposing them so both the authoritative Raft storage and the Rust store persist ciphertext. Treat the Rust store as rebuildable from the Raft snapshot and committed suffix. During restart, refuse client success until the peer can serve the required committed state. This capstone combines the completed storage parts and introduces a new integration and benchmark harness. [Consensus in depth](../02-consensus-in-depth/README.md) · [A Rust storage engine](../03-rust-storage-engine/README.md) · [Integrity and encryption](../04-integrity-and-encryption/README.md)

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

In plain terms, you'll have a key-value database that runs on three machines (here, three processes), keeps every acknowledged write when one of them dies, and never stores a value in plain text.

- **Three peers that agree through Raft.** A write succeeds only after a majority has stored it. If the leader crashes after storing a write but before replying, a retry gets the same answer and the write isn't applied twice.
- **Go for agreement, Rust for storage.** Each peer runs your Go Raft core and API, plus your Rust storage engine as a separate process holding an indexed copy of the data.
- **Tenants that can't see each other.** Two callers can use the same key and each sees only their own value.
- **Encrypted values.** Values are sealed before they're proposed, so neither the Raft log nor the Rust store ever holds plain text.
- **A peer that heals itself.** A peer that falls behind, or loses its Rust store entirely, rebuilds from a snapshot plus the log entries after it.
- **Measurements you can defend.** A standard benchmark (YCSB) through the public API, and before and after flame graphs for two equivalent read paths.
- **A package someone else can rebuild:** locked source, a launcher, raw results, and a design decision record.
- **Your own design, checked against reality.** Before lesson 01 you write a short design document with your own choices and how you'd measure them; after the gate you record what changed and why. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **Leader:** the one peer that accepts writes at a time.
- **Committed:** stored by a majority, so it can't be lost.
- **Snapshot:** a saved copy of the whole state, so a peer doesn't have to replay the full history.
- **Linearizable:** every client sees operations happen in one order that matches real time. [Porcupine](../02-consensus-in-depth/lessons/05-check-a-client-history.md) checks this.

## A sample session

This is real output from the finished project. The launcher starts three peers on random local ports and prints which one is the leader. In a second terminal, `PEER` is set to the leader's URL and `TOKEN_FILE` to the printed path. `kv` is a small helper that sends one command as a given tenant.

~~~text
$ bash lab/launch.sh point
{"peers": ["http://127.0.0.1:36525", "http://127.0.0.1:36885", "http://127.0.0.1:42441"], "leader": 3, "token_file": "/tmp/kv-demo-wrdl10rp/keys/tokens"}

$ # in a second terminal: PEER is the leader URL, TOKEN_FILE the printed path
$ A=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["a"])' "$TOKEN_FILE")
$ B=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["b"])' "$TOKEN_FILE")
$ kv() { curl -sS -w "  [HTTP %{http_code}]\n" -H "Authorization: Bearer $1" -H "Content-Type: application/json" -d "$2" "$PEER/kv"; }
$ kv $A '{"op":"put","key":"job","value":"queued","client":"demo","sequence":1}'
{"found":true}
  [HTTP 200]
$ kv $A '{"op":"get","key":"job"}'
{"found":true,"value":"queued"}
  [HTTP 200]
$ kv $B '{"op":"get","key":"job"}'
{"found":false}
  [HTTP 200]
$ kv $B '{"op":"put","key":"job","value":"tenant b value","client":"demo-b","sequence":1}'
{"found":true}
  [HTTP 200]
$ kv $A '{"op":"get","key":"job"}'
{"found":true,"value":"queued"}
  [HTTP 200]
$ kv $B '{"op":"get","key":"job"}'
{"found":true,"value":"tenant b value"}
  [HTTP 200]
$ kv $A '{"op":"put","key":"job","value":"queued","client":"demo","sequence":1}'    # the same request again
{"found":true}
  [HTTP 200]
$ kv $A '{"op":"delete","key":"job","client":"demo","sequence":2}'
{"found":true}
  [HTTP 200]
$ kv $A '{"op":"get","key":"job"}'
{"found":false}
  [HTTP 200]
$ kv wrong-token '{"op":"get","key":"job"}'
invalid credentials
  [HTTP 401]
~~~

Ports, the leader's ID and the temporary path will differ on your machine. What must match:

- Tenant B doesn't see tenant A's value under the same key, and each keeps its own.
- Resending a write with the same client and sequence number gets the same answer instead of applying it again.
- A deleted key is gone.
- A wrong token gets 401.


## Tools

| Tool | Version | What it's for | Where you met it |
|---|---|---|---|
| Go | 1.26.6 or later | The Raft core, the client API and the test harness | [Core 07](../../../2-core/07-distributed-systems-fundamentals/README.md), [Storage 02](../02-consensus-in-depth/README.md) |
| Rust and Cargo | 1.89 or later | The storage process on each peer | [Storage 03](../03-rust-storage-engine/README.md), [Storage 04](../04-integrity-and-encryption/README.md) |
| Python 3 | 3.11 or later | The launcher and the recovery and benchmark harness | [Foundations 04](../../../1-foundations/04-python-and-the-internet-from-zero/README.md) |
| Porcupine (Go library) | as locked in `go.sum` | Checks that the recorded client history is linearizable | [Storage 02 lesson 05](../02-consensus-in-depth/lessons/05-check-a-client-history.md) |
| JDK (Java) | 21 | Compiles and runs the YCSB client binding | **New here**, in [lesson 04](lessons/04-benchmark-the-client-api-with-ycsb.md), which teaches the Java you need to read the binding |
| YCSB, jars pinned by digest | 0.17.0 | A standard benchmark for key-value stores. Workload A is half reads and half updates; workload C is all reads. | **New here**, in [lesson 04](lessons/04-benchmark-the-client-api-with-ycsb.md). Read [the YCSB workloads page](https://github.com/brianfrankcooper/YCSB/wiki/Core-Workloads) before you start it. |
| pprof-rs and inferno (crates, behind a Cargo feature) | pprof 0.15.0 | Sample CPU stacks in the Rust lookup and draw the flame graph | **New here**, in [lesson 05](lessons/05-profile-equivalent-read-paths.md). Reading flame graphs is from [Core 06 lesson 03](../../../2-core/06-linux-networking-and-profiling/lessons/03-computing-cpu-profiles-and-flame-graphs.md). |
| curl | any | Talks to the API by hand | [Foundations 04](../../../1-foundations/04-python-and-the-internet-from-zero/README.md) |

## What your machine needs

- **Operating system:** Linux, with no GPU or Docker needed. Everything runs as local processes.
- **Disk:** about 2 GB free: roughly 0.9 GB for the Go and Rust builds, plus the JDK and the YCSB jars.
- **Memory:** modest. Three peers, each with a Rust store, run comfortably on a laptop.
- **Downloads:** Go modules and Rust crates on the first build, a JDK 21 from your package manager, and the YCSB 0.17.0 jars, which are checked against pinned digests. Set `YCSB_CACHE_DIR` to reuse the jars between runs.

## What you hand in

- [ ] The gate passes ([lesson 06](lessons/06-package-and-run-the-capstone-gate.md)): the lost reply, the follower rebuild, the minority-write control, tenant isolation, and no plaintext in either store.
- [ ] A source archive that runs its own `recovery` check after you extract it into an empty directory.
- [ ] A README with the commands to launch a cluster, use it, and reproduce every measurement.
- [ ] Your raw YCSB output for workloads A and C on both read paths, with every operation accounted for, including errors.
- [ ] Before and after flame graphs for the same lookup replay, plus unprofiled timings.
- [ ] A design decision record covering the acknowledgement and crash boundaries, what rebuilding a peer costs, and what your measurements do and don't show.
- [ ] Your `DESIGN.md`, written before lesson 01, with its **What changed** section filled in after the gate ([Write the design before you build](../../design-docs.md)).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Define the replicated client contract](lessons/01-define-the-replicated-client-contract.md) | Authenticate the tenant, scope the key, and seal a value before Raft receives the proposal. |
| 1 | 02 | [Apply committed operations to Rust](lessons/02-apply-committed-operations-to-rust.md) | Use a bounded child protocol and rebuild the Rust view from the snapshot image and committed suffix. |
| 1 | 03 | [Recover from a lost reply and a lost peer](lessons/03-recover-after-a-lost-reply.md) | Retry after leader loss, rebuild a lagging replica, and check the client history and minority-write control. |
| 2 | 04 | [Benchmark the public API with YCSB](lessons/04-benchmark-the-client-api-with-ycsb.md) | Run workloads A and C on both read paths and account for every operation. |
| 2 | 05 | [Profile two equivalent read paths](lessons/05-profile-equivalent-read-paths.md) | Capture sampled CPU stacks and unprofiled timings for the same Rust lookup replay. |
| 2 | 06 | [Package the project and run the gate](lessons/06-package-and-run-the-capstone-gate.md) | Export the standalone source, launch and benchmark commands, exact results, and ADR. |

## The gate

- Run the real three-peer service. Stop the leader after a committed write but before it responds. Require the new leader to preserve the write, return the same logical result on retry, and complete an independent write. On the minority side, a fresh write must receive no success.
- Keep a follower behind the snapshot boundary, then restart it with an empty Rust projection. Require snapshot installation and suffix replay, including a delete. Compare reads with the surviving peers and check the client history with Porcupine. Require an early-acknowledgment control to fail the minority-write assertion.
- Give two tenants the same key and verify independent values through failover. Inspect both the Raft and Rust storage files for the fixture’s plaintext canaries.
- Run both YCSB workloads on both read paths with the same setup. Require equivalent client behavior and account for every measured operation, including errors. Save raw output and paired flame graphs. A measured improvement is reported with its workload and variance. Performance is measured separately from the correctness verdict.

The reference runs locally with one Raft group, loopback fixture authentication, and a rebuildable projection per peer. The recovery evidence covers the tested process crashes and partitions. All 3,200 YCSB operations succeeded. Indexed point lookup was about 1.75× as fast on the isolated Rust replay, and the end-to-end results varied by workload. [Gate](gate/README.md) · [Evidence](evidence/README.md) · [Standalone source archive](evidence/switchyard-kv-capstone.tar.gz)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Start the three peers, run the client, and explain a missing key, a redirect, and an indeterminate result. |
| Intermediate | Reproduce the recovery schedules and explain how Raft and the Rust store agree about the state a client may observe. |
| Senior | Defend the crash and acknowledgment boundaries, interpret the paired profiles and system benchmarks, and explain the cost of rebuilding a peer. |

## Practice

- Extend the failure schedule and repeat the comparison with one different workload variable. [Exercises](exercises.md)
- Explain the recovery boundaries and the evidence from memory. [Self-check](self-check.md)
- Reproduce the checks and prepare a source package for review. [Gate and export](gate/README.md)
