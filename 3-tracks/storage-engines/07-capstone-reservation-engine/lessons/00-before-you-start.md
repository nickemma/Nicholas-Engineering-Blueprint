# 00 Before you start

> Reservation engine capstone · Week 1 · Builds on: Storage 02 and Storage 06

Use Linux with Go 1.26.6+, Rust 1.89+, Cargo, Python 3.11+ and Docker. You start from two finished workspaces and put them together:

- [Consensus in depth](../../02-consensus-in-depth/README.md): your Go Raft group, `metad`, with its Rust WAL writer and the Core 07 lab harness.
- [Reservations and inventory](../../06-reservations-and-inventory/README.md): the Rust seat inventory, the `inv` child process, and the Go packages for orders, schedules, search and rebooking.

You'll also use what [Event streams](../../../shared-units/event-streams/README.md) taught about committing a Kafka offset only after the work it stands for. The disruption service in lesson 05 is built the same way.

<!-- continue: ../../02-consensus-in-depth -->
<!-- continue: ../../06-reservations-and-inventory into res06 -->
<!-- run: mkdir inventory && cp -R res06/inventory/Cargo.toml res06/inventory/Cargo.lock res06/inventory/src res06/inventory/examples inventory/ && cp -R res06/trips/internal/. internal/ && cp -R res06/trips/cmd/. cmd/ && grep -rl 'switchyard/trips/internal/' internal cmd | xargs sed -i 's|switchyard/trips/internal/|switchyard/metad/internal/|g' && rm -rf res06 -->

## Setup card

From the Blueprint checkout, save its absolute path. Then copy your consensus workspace to a new one, and move the reservation code into it:

~~~bash
export BLUEPRINT_ROOT="$PWD"
cp -R ~/switchyard-metad-consensus ~/switchyard-reservation-engine
cd ~/switchyard-reservation-engine
mkdir inventory
cp -R ~/switchyard-reservations/inventory/{Cargo.toml,Cargo.lock,src,examples} inventory/
cp -R ~/switchyard-reservations/trips/internal/. internal/
cp -R ~/switchyard-reservations/trips/cmd/. cmd/
grep -rl 'switchyard/trips/internal/' internal cmd | xargs sed -i 's|switchyard/trips/internal/|switchyard/metad/internal/|g'
~~~

The last line is the only edit: the Storage 06 packages imported each other as `switchyard/trips/internal/...`, and now they live in the `switchyard/metad` module. Nothing else in them changes, and they need no new dependencies.

Now build both Rust programs and run every test, old and new together:

~~~bash
cargo build --quiet --manifest-path klog/Cargo.toml --bin metad-wal
cargo build --quiet --manifest-path inventory/Cargo.toml --bin inv
export METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal INV_BIN=$PWD/inventory/target/debug/inv
go vet ./... && go test -race -count=1 ./...
~~~

<!-- run: cargo build --quiet --manifest-path klog/Cargo.toml --bin metad-wal && cargo build --quiet --manifest-path inventory/Cargo.toml --bin inv && METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal INV_BIN=$PWD/inventory/target/debug/inv go test -race -count=1 ./... -->

Every package says `ok` or `no test files`. Keep the two exports in your shell: later lessons' tests use them too.

Pull the Kafka image now, so lesson 05 doesn't wait for it:

~~~bash
docker pull apache/kafka:4.1.0
~~~

Lessons 01 to 04 run only local processes over Unix sockets. Lesson 05 starts one Kafka broker in Docker, on `127.0.0.1:29092`; if you'd rather use a broker of your own, set `DISRUPT_BROKERS` to its address and the lab uses that instead. Lesson 06 measures, so close anything heavy while it runs. You need about 2 GB of free memory and 1 GB of disk.

## What you're building

One Raft group of three peers holds every seat, order and payment. Clients talk to any peer; writes go through the leader and the log, reads come from whichever peer you ask.

~~~text
  resctl, resload ──POST /res──▶ ┌──────────────── peer (metad) ────────────────┐
  searches ───────GET /search──▶ │  Raft log ──▶ resv.Machine (applies entries) │
                                 │                 ├─ orders, payments (Go)     │
  paysim ◀── charges, refunds ── │  leader only    └─ inv child (Rust seats)    │
  (payment provider)             │  payment driver                              │
                                 │  checkpoint files beside the WAL             │
  Kafka ──▶ disrupt ──POST /ops─▶└──────────────────────────────────────────────┘
  (ops events)  (rebooking)               × 3 peers, one leader
~~~

| Lesson | What you add | What proves it |
|---|---|---|
| 01 | The reservation state machine behind Raft | Three peers apply the same log and print the same digest |
| 02 | Checkpoint files, fetched by a follower that falls behind | A follower installs the whole state, though the Raft snapshot holds only a manifest |
| 03 | Payment as a saga, driven by the leader | One charge per order, even when the leader dies mid-call |
| 04 | A load generator and a chaos run | No lost ticket, no seat past its limit, money that matches |
| 05 | A Kafka disruption service | A service killed halfway finishes its event after a restart |
| 06 | Benchmarks, and what they found | 3–4× more writes from group commit |
| 07 | The gate, with eleven negative controls | Each deliberate break is caught by name |

## Write the design first

> ~2 h, before lesson 01

Before the lessons show you a design, write your own. Create `DESIGN.md` in your workspace from the template on [Write the design before you build](../../../design-docs.md), review it against that page's checklist (and, if you like, have an AI review it and judge each point), and fix what fails. Don't read lesson 01 until you have: the point is to find out what you would have decided.

Your design should answer at least these questions:

- Every peer applies the same entries. What must an entry carry so that a hold expires at the same moment on all three, even on a follower that applies it a second later?
- A client's hold request commits, the leader dies before replying, and the client retries on the new leader. What does the retry get back, and how?
- The Raft snapshot must fit in one 128 KiB message, and a day of orders is over a megabyte. How does a follower that fell behind get the state?
- Charging a card is a call to the outside world. Which peer makes it, when, and what stops it being made three times, or twice after a leader change?
- A Kafka consumer dies halfway through rebooking a hundred passengers. What has to be true for the restarted one to finish the job without moving anyone twice?
- What will you measure, and what do you expect to be the bottleneck for writes?

Leave a section headed **What changed** empty. You'll fill it in after the gate, and the export won't package your project without it.

Then start with [Replicate the reservation machine](01-replicate-the-reservation-machine.md).
