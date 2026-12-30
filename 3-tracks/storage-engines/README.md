# Track: Storage engines

> About 29–33 weeks: 16–20 of its own, depending on the capstone you pick, plus 13 in shared units · Builds on: the end of the core · Status: ready

## Who it's for

You want to build the systems that keep data: databases, key-value stores, logs, and the consensus that replicates them.

## Roles it targets

Storage Engineer; Database Engineer; Data Infrastructure Engineer; Distributed Systems Engineer; Systems Software Engineer. See [career.md](../../career.md).

## Recommended first

[C for Rust programmers](../../2-core/deep-dives/c-for-rust-programmers/README.md) (2 weeks). PostgreSQL is written in C, and so are SQLite and the system calls that every storage engine lives on. You can do the track without it. With it, you can open the source when the documentation stops.

## Shared units it needs

Skip any you've already done on another track. [AWS and Terraform](../shared-units/aws-and-terraform/README.md) is optional here.

- [Kubernetes and delivery](../shared-units/kubernetes-and-delivery/README.md) (6 weeks)
- [Event streams](../shared-units/event-streams/README.md) (2 weeks)
- [Caching](../shared-units/caching/README.md) (1 week)
- [Tenancy and abuse control](../shared-units/tenancy-and-abuse-control/README.md) (4 weeks)

## Parts

| Part | What you learn and build |
|---|---|
| [01 Postgres in depth](01-postgres-in-depth/README.md) | Isolation anomalies, `EXPLAIN ANALYZE`, WAL, B-tree vs LSM, background jobs, backup and restore |
| [02 Consensus in depth](02-consensus-in-depth/README.md) | Snapshots, linearizability checking, TLA+, deterministic simulation testing, sharding and rebalancing, 2PC vs sagas |
| [03 A Rust storage engine](03-rust-storage-engine/README.md) | LSM-tree, SSTables, Bloom filters, compaction, MVCC |
| [04 Integrity and encryption](04-integrity-and-encryption/README.md) | A tamper-evident log, encryption at rest, tenant namespaces |
| [05 Capstone: a distributed KV store](05-capstone-distributed-kv-store/README.md) | Benchmarked with YCSB, with crash-recovery proofs |
| [06 Reservations and inventory](06-reservations-and-inventory/README.md) | Nested booking limits, expiring holds, multi-leg search over a schedule graph, rebooking with min-cost flow. Only if you pick the reservation engine |
| [07 Capstone: a reservation engine](07-capstone-reservation-engine/README.md) | Seats sold through Raft with checkpoint files, a payment saga and a Kafka-fed rebooking service, checked through chaos |
| [08 A log and its readers](08-a-log-and-its-readers/README.md) | The inside of Kafka on one machine: segments, shared syncs, `sendfile`, compaction, consumer groups, windows and exactly-once totals. Only if you pick the stream processor |
| [09 Capstone: a stream processor](09-capstone-stream-processor/README.md) | Three brokers whose leaders your Raft group chooses, meters that take over from each other, checked through chaos and compared with real Kafka |

**Pick one capstone:** the distributed KV store (05), the reservation engine (06, then 07), or the stream processor (08, then 09). All come after parts 01–04.

**Optional deep dives:** event sourcing; Raft vs Paxos and Viewstamped Replication.
