# 07 Capstone: a reservation engine

> Storage engines track · Time 2.5 weeks at 12–15 hours a week · Builds on Storage 02 and Storage 06 · Status ready · One of the track's capstones: pick this, the [distributed KV store](../05-capstone-distributed-kv-store/README.md) or the [stream processor](../09-capstone-stream-processor/README.md)

## What you'll build

Put Storage 06's seat inventory behind your Raft group and sell seats through it under failure. Three Go peers replicate every hold, order and payment; each applies the committed log to its own Rust inventory child. A payment provider is called through a saga that only the leader drives. A Kafka consumer rebooks stranded passengers with min-cost flow when operations close a hub. The state outgrows a Raft snapshot, so each peer writes checkpoint files beside its log, and a follower that falls behind fetches and verifies them.

The worked example is airline seats, but the skill carries over to any inventory under contention: event tickets, hotel rooms, a flash sale. [Consensus in depth](../02-consensus-in-depth/README.md) · [Reservations and inventory](../06-reservations-and-inventory/README.md) · [Event streams](../../shared-units/event-streams/README.md)

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

In plain terms, you'll have a booking system that runs on three machines (here, three processes), never sells past a flight's limit, takes each payment once, and finishes rebooking passengers even when the service doing it dies halfway.

- **Three peers that agree on every seat.** Time travels in each log entry, so a hold expires at the same moment on every peer. A retried request gets its first answer.
- **State bigger than a snapshot.** Checkpoint files beside the log, named by a manifest in the Raft snapshot, fetched in chunks and verified byte for byte.
- **Payment as a saga.** One charge per order, even when the leader dies mid-call or the provider loses its reply; a capture after the hold expired is refunded.
- **Invariants checked over a chaos run.** Hundreds of concurrent buyers, leader kills, a partition and faulty payments, then: no seat past its limit, no lost ticket, no leaked hold, money that matches.
- **A disruption service that finishes the job.** A Dubai closure from Kafka, a service killed after ten rebookings, a restart that moves the rest, and a duplicate event that changes nothing.
- **Measurements that found two bugs.** A benchmark with a counter beside every number: one fsync per entry, fixed with group commit (and a Raft bug it exposed), and a follower checking the same checkpoint 181 times.
- **A gate that checks the checks:** eleven negative controls, each putting back one bug the lessons taught you to avoid.
- **Your own design, checked against reality.** Before lesson 01 you write a short design document; after the gate you record what changed and why. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **Booking limit:** how many seats a flight may sell: its capacity plus an overbooking allowance. The invariant is "never past the booking limit", not "never more tickets than seats".
- **Hold:** seats set aside for an order until a deadline, then released if it isn't ticketed.
- **Saga:** a long-running transaction made of local steps, where a step that can't be undone has a compensating step, here a refund.
- **Outbox:** work owed to the outside world, recorded in the replicated state so it survives a crash.
- **Group commit:** saving every waiting log entry with one fsync.

## A sample session

This is real output from the finished project, against a three-peer cluster started by the lab harness with a payment provider. `resctl` sends writes to the leader and reads to the peer you name.

~~~text
$ resctl load day.csv
loaded 274 legs
$ resctl search LOS JFK 360 720 M 2
peer 1: {"applied":275,"trips":[{"flights":["F0064","F0081"],"Dep":"0+10:32","Arr":"1+02:36"}]}
$ resctl offer trip-1 2 F0064/M F0081/M
{"order":{"ID":"o1","Segments":[{"Leg":"F0064","Class":"M"},{"Leg":"F0081","Class":"M"}],"Pax":2,"State":"offered","Holds":null,"Seats":null,"Deadline":0}}
$ resctl hold trip-1-hold o1
{"order":{"ID":"o1","Segments":[{"Leg":"F0064","Class":"M"},{"Leg":"F0081","Class":"M"}],"Pax":2,"State":"held","Holds":[1,2],"Seats":null,"Deadline":1798140277515}}
$ resctl pay trip-1-pay o1
{"order":{"ID":"o1","Segments":[{"Leg":"F0064","Class":"M"},{"Leg":"F0081","Class":"M"}],"Pax":2,"State":"held","Holds":[1,2],"Seats":null,"Deadline":1798140277515}}
$ sleep 1
$ resctl get o1
peer 1: {"applied":279,"order":{"ID":"o1","Segments":[{"Leg":"F0064","Class":"M"},{"Leg":"F0081","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1,2],"Seats":null,"Deadline":1798140277515},"payment":{"order":"o1","key":"o1-pay","amount":240000,"status":"captured"}}
$ resctl hold trip-1-hold o1
{"order":{"ID":"o1","Segments":[{"Leg":"F0064","Class":"M"},{"Leg":"F0081","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1,2],"Seats":null,"Deadline":1798140277515}}
$ resctl -peer 3 get o1
peer 3: {"applied":280,"order":{"ID":"o1","Segments":[{"Leg":"F0064","Class":"M"},{"Leg":"F0081","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1,2],"Seats":null,"Deadline":1798140277515},"payment":{"order":"o1","key":"o1-pay","amount":240000,"status":"captured"}}
$ resctl digest
peer 1: {"applied":280,"digest":"949052adc9139cbf-861ec50c6e47296e"}
peer 2: {"applied":280,"digest":"949052adc9139cbf-861ec50c6e47296e"}
peer 3: {"applied":280,"digest":"949052adc9139cbf-861ec50c6e47296e"}
~~~

The leader's ID, order deadlines and digests will differ on your machine. What must match:

- The search finds the two-leg trip, and the offer, hold and pay move the order to `held`; a second later the leader's payment driver has charged it and the order is `ticketed`, with the payment `captured`: 2 passengers × 2 flights × the `M` fare of 600.00.
- The retried hold, with the same request ID, gets its first outcome back, and shows where the order stands now. It holds nothing twice.
- A follower answers the read from its own copy and says which index it has applied.
- All three peers print the same digest at the same index.

## Tools

| Tool | Version | What it's for | Where you met it |
|---|---|---|---|
| Go | 1.26.6 or later | The peers, the order and payment state, the tools and the disruption service | [Core 07](../../../2-core/07-distributed-systems-fundamentals/README.md), [Storage 02](../02-consensus-in-depth/README.md) |
| Rust and Cargo | 1.89 or later | The seat inventory child and the WAL writer | [Storage 03](../03-rust-storage-engine/README.md), [Storage 06](../06-reservations-and-inventory/README.md) |
| Python 3 | 3.11 or later | The lab harness: clusters, faults and the invariant checks | [Core 07](../../../2-core/07-distributed-systems-fundamentals/README.md) |
| Docker | any recent | Runs one Kafka broker for the disruption service | [Event streams](../../shared-units/event-streams/README.md) |
| Kafka, `apache/kafka:4.1.0` | 4.1.0 | Carries the operations events, one partition per stranding airport | [Event streams](../../shared-units/event-streams/README.md) |
| franz-go | as locked in `go.sum` | The Go Kafka client | [Event streams](../../shared-units/event-streams/README.md) |

## What your machine needs

- **Operating system:** Linux, with Docker for the Kafka broker. No GPU, no cloud account.
- **Disk:** about 1 GB free for the builds, the peers' logs and checkpoints.
- **Memory:** about 2 GB free. Three peers, three inventory children and Kafka run on a laptop.
- **Downloads:** Go modules and Rust crates on the first build, and the `apache/kafka:4.1.0` image (pull it in lesson 00).
- **Quiet:** lesson 06 measures, so close anything heavy while it runs. fsync costs vary a lot between disks; read your numbers against your own fsync measurement.

## What you hand in

- [ ] The gate passes ([lesson 07](lessons/07-package-and-run-the-gate.md)): the recovery labs, the disruption service, eleven negative controls, and every benchmark target.
- [ ] A source archive that runs its own `recovery` check after you extract it into an empty directory with `BLUEPRINT_ROOT` unset.
- [ ] A README with the commands to run the gate and each lab.
- [ ] Your raw results: every lab's output, the benchmark lines with entries per save, and the closure's handling time, summarized in `results/README.md` with what they don't show.
- [ ] `ADR.md`, the checkpoint decision from lesson 02.
- [ ] Your `DESIGN.md`, written before lesson 01, with its **What changed** section filled in after the gate ([Write the design before you build](../../design-docs.md)).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Replicate the reservation machine](lessons/01-replicate-the-reservation-machine.md) | The inventory and orders behind Raft, with the leader's time in each entry. Three peers print one digest; a follower installed from a snapshot shows the gap lesson 02 closes. |
| 1 | 02 | [Checkpoint the state beside the log](lessons/02-checkpoint-state-beside-the-log.md) | Checkpoint files named by a manifest in the snapshot, fetched in chunks and verified. Measure what a checkpoint costs and shrink the receipts. |
| 2 | 03 | [Take payment with a saga](lessons/03-take-payment-with-a-saga.md) | An outbox, a leader-only payment driver and an idempotency key. Every ending, including a leader killed mid-charge, with one charge each. |
| 2 | 04 | [Break it under load](lessons/04-break-it-under-load.md) | A load generator and a chaos run: leader kills, a partition, faulty payments. Check every invariant over the history. |
| 2 | 05 | [Rebook from a stream of disruptions](lessons/05-rebook-from-a-stream-of-disruptions.md) | A Kafka consumer that commits after handling, conditional rebookings, and a service killed halfway that finishes after a restart. |
| 3 | 06 | [Measure, then fix what the numbers show](lessons/06-measure-then-fix-what-the-numbers-show.md) | Benchmarks with entries per save. Group commit, the Raft bug it exposed, a repeated checkpoint check, and targets set from the numbers. |
| 3 | 07 | [Package it and run the gate](lessons/07-package-and-run-the-gate.md) | Eleven negative controls, a self-contained archive, and your design compared with what you built. |

## The gate

- Build and test both languages: Rust formatting, Clippy and tests; `gofmt`, `go vet` and every Go test under the race detector.
- Run the recovery labs on a race-detector build: three peers agree; a cut-off follower installs verified checkpoint files; every payment ending charges once and only the leader calls the provider; a chaos run with leader kills, a partition and faulty payments keeps every leg at its booking limit, loses no ticket, leaks no hold and balances the money; a cut-off leader acknowledges no write.
- Run the disruption service against Kafka: a closure, a crash after ten rebookings, a restart that leaves nobody stranded who has a seat, and a duplicate that leaves the digest unchanged.
- Put back eleven bugs, one per copy, and require each to be caught by name: wall clock in apply, restore without verify, a restore that forgets the expiry index, a client settling its own payment, a side effect in apply, the leader alone as a majority, a rebooking without a seat check, the offset committed before handling, one change per save, no group commit, and `POST /ops` without the token.
- Benchmark on a release build, against targets set from measurements: at least 2 entries per save with 32 writers, fetched checkpoints equal to installs, follower catch-up within 5 s, follower search of at least 1,000 a second with p99 within 25 ms, and the closure handled within 3 s.

The reference ran on one laptop: three peers on one disk, partitions made by a proxy that drops messages. [Gate](gate/README.md) · [Evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Start the cluster, book and pay for a trip with `resctl`, and explain why a retried request gets its first answer and why a follower's read says which index it reflects. |
| Intermediate | Reproduce the chaos and disruption labs, say which invariant each failure would break, and explain why a charge or a Kafka offset commit must happen outside apply. |
| Senior | Defend the checkpoint, saga and commit-after-handle designs as written contracts, read a benchmark from its counters rather than its headline number, and say what changes when the inventory is sharded across Raft groups. |

## Practice

- Move the checkpoint off the event loop, sign boarding passes that a gate can check offline, and let the leader send before its own save. [Exercises](exercises.md)
- Explain the boundaries and the evidence from memory. [Self-check](self-check.md)
- Reproduce the checks and prepare a source package for review. [Gate and export](gate/README.md)
