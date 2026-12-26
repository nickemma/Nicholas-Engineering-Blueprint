# 00 Before you start

Use Linux with Rust 1.89+, Cargo, Go 1.26.6+ and Python 3.11+. This module starts a new workspace, not a copy of an earlier one: a Rust crate for the seat inventory and a Go module for orders, schedules, search and rebooking. It assumes you've finished these:

- [Consensus in depth](../../02-consensus-in-depth/README.md), for deterministic commands, retries that get the same answer, and sagas.
- [A Rust storage engine](../../03-rust-storage-engine/README.md), for the Rust you'll write here.
- [Graphs](../../../../dsa/09-graphs/README.md) and [Shortest paths](../../../../dsa/11-shortest-paths/README.md), for lessons 04 to 07.

## Setup card

From the Blueprint checkout, save its absolute path, then make the workspace:

~~~bash
export BLUEPRINT_ROOT="$PWD"
mkdir -p "$HOME/switchyard-reservations" && cd "$HOME/switchyard-reservations"
rustc --version && cargo --version && go version && python3 --version
~~~

Everything runs as local processes: no Docker, no network services and no GPU. The first Rust build in lesson 03 downloads two pinned crates, `serde` and `serde_json`. Graphviz (`dot`) is optional, for drawing the schedule graph in lesson 04.

## How the module fits together

~~~text
switchyard-reservations/
├── inventory/        Rust: the seat inventory, a state machine with no clock of its own
│   └── src/bin/inv   a child process that applies one JSON command per line
└── trips/            Go: talks to inv, and owns everything around the seats
    ├── orders        an order from offer to boarding (lesson 03)
    ├── schedule      flights as a time-expanded graph (lesson 04)
    ├── search        multi-leg trips, filtered by seats left (lesson 05)
    └── rebook        stranded passengers moved by min-cost flow (lessons 06 and 07)
~~~

The capstone that follows puts `inventory` behind your Raft group from Consensus in depth, so every replica applies the same commands. That's why lesson 02 keeps the wall clock out of it.

Start with [Sell seats against a booking limit](01-sell-against-a-booking-limit.md).
