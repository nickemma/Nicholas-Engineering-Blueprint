# Design · A replicated key-value store with encrypted, rebuildable storage

> The Blueprint's reference design document, written for the reference archive after the capstone was built, from lesson 00's prompt. It can't show a real before-and-after: its **What changed** section records what the build and its evidence settled that the design left open. Yours, written before lesson 01, is the one that teaches you something.

## Problem
Switchyard needs a key-value store that keeps every acknowledged write when
a machine dies, keeps tenants apart even when they use the same key, and
never leaves a value in plain text on disk. A single process can't survive
its own disk; three processes that disagree are worse than one.

## Constraints and non-goals
- Go consensus from Consensus in depth; the Rust storage engine and its
  sealing from Integrity and encryption; one fixed three-peer group.
- Loopback lab with temporary bearer tokens.
- Non-goals: membership changes, sharding, hiding keys or access patterns,
  large data sets (the snapshot size limit stays as it is).

## Options
1. Make the Rust engine the source of truth and replicate its files.
   One copy of the data, but storage and consensus would have to agree on
   every byte, and a corrupted index would be the only history.
2. Raft log and snapshot as the source of truth; each peer's Rust store is
   a projection rebuilt from them. Two copies on each peer, but either
   layer can be checked against the other and the index can be thrown away.
3. Serve reads from the local Rust store without going through the log.
   Faster reads, but a deposed leader could answer with stale data.

## The choice
Option 2, with reads through the committed log. Accept double storage on
each peer, slower restarts while a projection rebuilds, and reads that pay
for a log round trip, in exchange for one ordered history and linearizable
reads across failover.

## How you'll know
- A write whose reply is lost is retried with the same client ID and
  sequence and gets the original answer, applied once: checked by a client
  history the linearizability checker accepts.
- A lagging peer whose Rust store is deleted rebuilds from the snapshot and
  suffix and then serves the same values.
- Two tenants writing the same key each read only their own value, before
  and after failover.
- No plain text in either persistence layer: sealed before the proposal.
- A control that acknowledges before commit must fail the recovery gate.
- YCSB A and C through the public API for both read paths; I expect the
  indexed point lookup to win clearly in a CPU profile and only slightly
  end to end.

## Risks
- The snapshot has a size limit, and above it peers stop snapshotting.
  Noticed by: the snapshot size against the limit. Response: keep the
  workload small, and say so.
- Rebuilding the projection delays readiness. Noticed by: restart timings.
  Response: refuse client success until the peer is caught up.
- A retried write with a different payload. Noticed by: the receipt check.
  Response: first accepted payload wins; the retry is refused.

## What changed
- The snapshot limit is tighter than I'd assumed: with 32-byte values a key
  costs about 300 bytes of snapshot (sealing, receipt, encoding), so 128 KiB
  holds about 430 keys. The capstone targets workloads below that, and the
  ADR says so.
- Rebuilding costs about 11.7 ms per key (one synced put each), and a
  peer doesn't vote until its rebuild finishes.
- The CPU profile confirmed the prediction: the indexed point path was
  about 1.75× as fast in isolated lookups. End to end, YCSB showed no
  consistent throughput gain across A and C: HTTP, replication, Raft
  persistence and application dominate.
- Receipts had to be keyed by tenant, key and client ID, carried in the
  snapshot, and limited to one outstanding mutation per key per client.
