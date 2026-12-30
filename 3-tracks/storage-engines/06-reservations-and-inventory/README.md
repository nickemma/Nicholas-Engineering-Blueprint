# 06 Reservations and inventory

> Storage engines track · Time 3 weeks at 12–15 hours a week · Builds on Storage 02 and 03 · Status ready · Needed only if you pick the [reservation engine capstone](../07-capstone-reservation-engine/README.md)

## What you'll build

Build the domain behind a reservation system, using airline seats as the worked example: a Rust seat inventory that sells fare classes against nested booking limits, holds seats with a time limit and never reads a clock of its own; and a Go control plane that walks orders from offer to boarding, searches multi-leg trips through a time-expanded schedule graph, and rebooks stranded passengers with min-cost flow.

The skill carries over to any inventory under contention: event tickets, hotel rooms, flash sales. This module is the preparation for the [reservation engine capstone](../07-capstone-reservation-engine/README.md), which puts the inventory behind your Raft group. If you pick the [distributed KV store](../05-capstone-distributed-kv-store/README.md) instead, you can skip it.

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

- **A seat inventory that can't oversell its limits.** Nested fare-class limits on top of an overbooking allowance, checked against a brute-force model over 500 random sale sequences.
- **Holds that expire the same way everywhere.** Time comes in with each command, so two replicas applying the same log agree, even when one stalls. Expiry is indexed by deadline and costs under half a microsecond per command.
- **Orders with every failure path tested.** All-or-nothing holds across legs, retries that get the first answer, expiry while paying, and denied boarding when more ticketed passengers turn up than there are seats.
- **A schedule graph and a search you can trust.** Minimum connection times built into the graph, and a search that matches brute force on 200 random queries.
- **Rebooking that's provably optimal where it claims to be.** Min-cost flow that matches brute force on 400 problems, timed on a closed hub with thousands of stranded passengers, and profiled down to the allocation that made Dijkstra slow.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Sell seats against a booking limit](lessons/01-sell-against-a-booking-limit.md) | Nested fare-class limits on top of an overbooking allowance, checked against a brute-force model. Work out what an allowance costs in denied boardings. |
| 1 | 02 | [Hold seats with a time limit](lessons/02-hold-seats-with-a-ttl.md) | A deterministic state machine: time in the entry, holds that die at their deadline, and two replicas that agree after one stalls. |
| 1 | 03 | [Track an order from offer to boarding](lessons/03-track-an-order.md) | Run the inventory as a child process over JSON lines. A transition table, compensation across legs, request IDs, and denied boarding. |
| 2 | 04 | [Build a time-expanded schedule graph](lessons/04-build-a-schedule-graph.md) | Fly, wait and transfer arcs, with the MCT built into the structure. Explore a generated schedule from the terminal. |
| 2 | 05 | [Search multi-leg trips and measure them](lessons/05-search-multi-leg-trips.md) | A Pareto search checked against brute force. Measure against a `cat` floor, count system calls, find a quadratic expiry, and batch the seat checks. |
| 3 | 06 | [Rebook stranded passengers with min-cost flow](lessons/06-rebook-with-min-cost-flow.md) | Successive shortest paths with Bellman-Ford. Watch a reverse arc undo a choice, beat greedy, and match brute force. |
| 3 | 07 | [Rebook a closed hub at scale](lessons/07-rebook-a-closed-hub.md) | Strand thousands of passengers, add Dijkstra with potentials, profile why it's slower, and fix its queue. |
| 3 | 08 | [Run the reservations gate](lessons/08-run-the-reservations-gate.md) | Every check, plus seven negative controls that put back one bug each. |

## The gate

- Run formatting, lints and every Rust and Go test, the Go tests under the race detector and against the release inventory binary.
- Load a generated day into the inventory and run 300 searches with both seat filters. Require identical results.
- Close London for 1, 4 and 8 hours and pass every rebooking plan through the independent checker.
- Put back seven bugs, one per copy: own-nest availability, a wall clock in `apply`, no compensation, no MCT, waiting only at the origin, no reverse room, no potentials. Each must fail its named test with its named message.

Timings are printed for your notes, not judged. The inventory is deterministic given its log but not yet replicated, orders live in memory, and rebooking doesn't hold the seats it assigns. The capstone closes those gaps. [Run the gate](gate/README.md) · [Evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Work out class availability from nested limits by hand, and trace an order through its states, including a failed two-leg hold. |
| Intermediate | Explain why time must be an input to the state machine, separate a process boundary's cost from the code behind it with measurements, and read an augmenting path that uses a reverse arc. |
| Senior | Defend the overbooking, expiry and retry rules as written contracts, say where min-cost flow stops being exact and what you'd use instead, and judge an algorithm by its measured cost, not its textbook complexity. |

## Practice

- Cut the solver's memory, make orders survive a restart, and seat leftover passengers on two-leg trips. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)

Continue to [Capstone: a reservation engine](../07-capstone-reservation-engine/README.md).
