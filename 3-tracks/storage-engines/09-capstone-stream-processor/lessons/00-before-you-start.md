# 00 Before you start

> Stream processor capstone · Week 1 · Builds on: Storage 02 and Storage 08

Use Linux with Go 1.26.6+, Rust 1.89+, Cargo, Python 3.11+, strace 5.3+ and Docker. You start from two finished workspaces and put them together:

- [Consensus in depth](../../02-consensus-in-depth/README.md): your Go Raft group, `metad`, with its Rust WAL writer and the Core 07 lab harness.
- [A log and its readers](../../08-a-log-and-its-readers/README.md): the Rust log server with its producers, groups and the meter.

<!-- continue: ../../02-consensus-in-depth -->
<!-- continue: ../../08-a-log-and-its-readers into s08 -->
<!-- run: mkdir stream && cp -R s08/stream/{Cargo.toml,Cargo.lock,src,tests,examples} stream/ && cp s08/lab/*.sh lab/ && rm -rf s08 -->

## Setup card

From the Blueprint checkout, save its absolute path. Then copy your consensus workspace to a new one, and move the log server into it:

~~~bash
export BLUEPRINT_ROOT="$PWD"
cp -R ~/switchyard-metad-consensus ~/switchyard-stream-engine
cd ~/switchyard-stream-engine
mkdir stream
cp -R ~/switchyard-streams/stream/{Cargo.toml,Cargo.lock,src,tests,examples} stream/
cp ~/switchyard-streams/lab/*.sh lab/
~~~

Both workspaces have a `klog/`. You keep the one from the consensus workspace. It can do everything that the other one can, and has the WAL writer as well.

Now run every test, old and new together:

~~~bash
cargo build --quiet --manifest-path klog/Cargo.toml --bin metad-wal
export METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal
go vet ./... && go test -race -count=1 ./...
cargo test --manifest-path stream/Cargo.toml
~~~

<!-- run: cargo build --quiet --manifest-path klog/Cargo.toml --bin metad-wal && METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal go test -race -count=1 ./... && cargo test --manifest-path stream/Cargo.toml -->

Every Go package says `ok` or `no test files`, and all 30 Rust tests pass. Pull the Kafka image now, so that lesson 06 doesn't wait for it:

~~~bash
docker pull apache/kafka:4.1.0
~~~

Everything else runs as local processes. Lesson 06 measures, so close anything heavy while it runs.

## What you're building

~~~text
                        ┌──────────── metad × 3 (Go, Raft) ────────────┐
                        │ who is alive, who leads what, who is in sync │
                        └───────▲──────────────▲──────────────▲────────┘
                       "alive"  │  the map     │              │
                        ┌───────┴──────┐ ┌─────┴────────┐ ┌───┴──────────┐
  jobs ──reports──▶     │  broker 1    │ │  broker 2    │ │  broker 3    │   Rust
                        │  usage 0 ★───┼─┼─▶ copy       │ │  copy        │
                        │  copy ◀──────┼─┼── usage 1 ★ ─┼─┼─▶ copy       │   ★ leads
                        └──────┬───────┘ └──────────────┘ └──────────────┘
                               ▼
                        meter × 2: hourly totals per tenant ──▶ bills
~~~

Machines report what tenants use. The brokers keep the reports, each partition on three disks. Meters turn them into a bill. Any one of these processes may die, at any moment, and the bill must still be right.

| Lesson | What you add | What proves it |
|---|---|---|
| 01 | Copies of a partition | Three brokers have the same files, and no promise is made before |
| 02 | A leader that's chosen | A leader dies, another one takes over, and the old one gives up its different past |
| 03 | Clients and groups that find their way | Producers and workers go on through a change of leaders |
| 04 | A meter without a disk of its own | Its work moves to another machine, and a sleeping one can't interfere |
| 05 | Everything goes wrong at once | The bill equals the truth after a chaos run |
| 06 | A comparison with real Kafka | Same work, same laptop, a bottleneck found and fixed |
| 07 | The gate | Each deliberate break is caught by name |

## Write the design first

> ~2 h, before lesson 01

Before the lessons show you a design, write your own. Create `DESIGN.md` in your workspace from the template on [Write the design before you build](../../../design-docs.md), review it against that page's checklist (and, if you like, have an AI review it and judge each point), and fix what fails. Don't read lesson 01 until you have: the point is to find out what you would have decided.

Your design should answer at least these questions:

- A producer gets the answer "offset 7 is safe". On how many disks is it at that moment, and what may a reader see one moment earlier?
- One of three copies is slow. How long do you wait for it, who decides to go on without it, and how does it come back?
- A leader dies with batches that no other copy has. It comes back an hour later. What happens to them, and how does it find out which ones they are?
- Who decides who leads? What stops two brokers from both believing it's them, and what harm can the wrong one do?
- A meter is asleep for a minute, and its work has been given to another one. It wakes up in the middle of writing its state. What stops it?
- What will you measure against Kafka, and how do you make sure that both do the same work?

Leave a section headed **What changed** empty. You'll fill it in after the gate.

Then start with [Copy a partition](01-copy-a-partition.md).
