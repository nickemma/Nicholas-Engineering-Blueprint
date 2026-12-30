# 08 Run the reservations gate

> Storage engines track: Reservations and inventory · Time: ~2 h · Builds on: 07

## The problem

Seven lessons built seven pieces, each checked as it was written. A gate checks them together, on a clean run, the way a reviewer would: every test, every lint, every tool run against the generated schedule, and a set of **negative controls**. A negative control takes a copy of your code, puts back one bug the module taught you to avoid, and requires a specific test to fail with a specific message. If a control *passes*, your tests no longer catch that bug, and the gate fails even though your code is correct.

## The mental model

~~~text
 your workspace ──▶ fmt, clippy, vet, tests (with -race)      does it work?
                ──▶ searchbench, rebookbench, applycost      does it work on the real-sized schedule? (numbers are yours)
                ──▶ 7 copies, one bug each ──▶ must FAIL     would your tests notice if it broke?
~~~

| Control | The bug it puts back | The test that must catch it |
|---|---|---|
| Own-nest availability | Checking only the class's own nest (lesson 01) | The 500-seed model test |
| Wall clock in apply | Reading `SystemTime` inside the state machine (02) | The stalled-replica test |
| No compensation | Not releasing leg 1 when leg 2's hold fails (03) | The all-or-nothing hold test |
| No MCT | Transfers to the first departure after landing (04) | The small-schedule transfer test |
| Wait only at the origin | Taking only the first connection at a hub (05) | The brute-force search comparison |
| No reverse room | Pushing flow without room on reverse edges (06) | The crafted rebooking case and its checker |
| No potentials | Dijkstra on raw costs (07) | The brute-force solver comparison, through the assertion |

## The pattern

**A gate checks the checks.** Passing tests prove the code does what the tests ask. The negative controls prove the tests ask the right questions. Performance is printed for you to read and record, but it isn't part of the verdict: a number from your laptop says nothing about a pass or fail on someone else's machine.

## Build it

### Step 1: Run the gate

From the workspace root:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/06-reservations-and-inventory/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/06-reservations-and-inventory/gate/run.sh" "$PWD" -->

~~~text
== inventory (Rust)

running 5 tests
.....
test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.30s


running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s


running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

== trips (Go)
?   	switchyard/trips/cmd/rebookbench	[no test files]
?   	switchyard/trips/cmd/schedule	[no test files]
?   	switchyard/trips/cmd/search	[no test files]
?   	switchyard/trips/cmd/searchbench	[no test files]
?   	switchyard/trips/internal/inv	[no test files]
ok  	switchyard/trips/internal/orders	1.048s
ok  	switchyard/trips/internal/rebook	1.083s
ok  	switchyard/trips/internal/schedule	1.035s
ok  	switchyard/trips/internal/search	1.309s
== seats, search and rebooking on the generated schedule
floor: 98.3 µs per round trip to cat
load: 274 flights, 15553 round trips in 1.985s (127.6 µs each)
search only  201313 queries/s  p50     2.4 µs  p99    33.9 µs  max    36.9 µs  0.0 round trips/query  259 itineraries
per leg       4229 queries/s  p50   230.1 µs  p99  1153.4 µs  max  1331.2 µs  1.6 round trips/query  259 itineraries
batched       7932 queries/s  p50   174.5 µs  p99   340.4 µs  max   561.9 µs  0.6 round trips/query  259 itineraries
per-leg and batched kept the same itineraries
20000 bookings, 49545 passengers on 868 flights

LHR closed 1h: 541 groups, 1351 passengers stranded
  greedy            4.49 ms  cost  3245981  no seat  381  paths     0  arcs scanned         0
  bellman-ford     35.83 ms  cost  3077807  no seat  381  paths   608  arcs scanned   9890623
  dijkstra         35.35 ms  cost  3077807  no seat  381  paths   593  arcs scanned   2347094

LHR closed 4h: 727 groups, 1806 passengers stranded
  greedy            6.33 ms  cost  5697881  no seat  700  paths     0  arcs scanned         0
  bellman-ford     68.25 ms  cost  5176333  no seat  700  paths   849  arcs scanned  20036270
  dijkstra         65.04 ms  cost  5176333  no seat  700  paths   857  arcs scanned   4427262

LHR closed 8h: 1040 groups, 2615 passengers stranded
  greedy           10.61 ms  cost  9245642  no seat 1196  paths     0  arcs scanned         0
  bellman-ford    125.63 ms  cost  8551820  no seat 1196  paths  1206  arcs scanned  34802675
  dijkstra        116.34 ms  cost  8551820  no seat 1196  paths  1203  arcs scanned   8242956
 10000 holds:       6.4 ms     0.32 µs per command
 20000 holds:      16.0 ms     0.40 µs per command
 40000 holds:      27.2 ms     0.34 µs per command
== negative controls
negative control: own-nest availability -> seed 1:
negative control: wall clock in apply -> replicas gave clients different answers
negative control: no compensation -> the failed hold kept seats on the first leg
negative control: no MCT -> want only F3
negative control: wait only at the origin -> brute force:
negative control: no reverse room -> passengers placed
negative control: no potentials -> negative reduced cost
reservations gate: pass
~~~

It takes about a minute. The last line must be `reservations gate: pass`.

### Step 2: Read it section by section

- **Rust:** formatting, Clippy with warnings as errors, the five inventory tests, and a release build of `inv`. The gate finds the binary through `cargo metadata`, so a custom `CARGO_TARGET_DIR` still works.
- **Go:** `gofmt`, `go vet`, and every Go test with the race detector, the order tests talking to the release `inv`.
- **Generated schedule:** one day loaded into `inv` and 300 queries both ways, with the per-leg and batched filters required to keep the same trips. Then every LHR closure, with each plan run through `Check`, which is why `rebookbench` exits non-zero on a bad plan. Then `applycost`. Compare these numbers with your lesson 05 and 07 runs, not with the ones above.
- **Negative controls:** each line names the bug and the message its test failed with.

### Step 3: Make a control pass, on purpose

Prove to yourself that the controls work. In your own `trips/internal/orders/service_test.go`, find the check in `TestTwoLegHoldIsAllOrNothing` that fails with "the failed hold kept seats on the first leg", and delete that `if` block. Your code is still correct, so every test passes. Rerun the gate:

~~~text
 40000 holds:      28.9 ms     0.36 µs per command
== negative controls
negative control: own-nest availability -> seed 1:
negative control: wall clock in apply -> replicas gave clients different answers
ok  	switchyard/trips/internal/orders	0.008s
gate: the no compensation control passed; it must fail
~~~

With the check gone, nothing notices leaked seats any more, so the no-compensation control passes and the gate fails on it. Put the check back and rerun until the gate passes.

### Step 4: Write down what the gate doesn't show

Before moving on, write three or four sentences in your notes on what this module does **not** yet prove:

- The inventory runs as one process. Nothing is replicated, so nothing yet shows that two replicas apply the same entries in the same order. Lesson 02 only showed they'd agree *if* they did. Raft provides the order in the capstone.
- The order service keeps its orders and remembered answers in memory. A restart forgets them.
- The rebooking takes spare seats from a map, not from the live inventory, and doesn't hold the seats it assigns.
- Timings come from one machine, under whatever else it was doing.

The capstone, [a reservation engine](../../07-capstone-reservation-engine/README.md), closes the first three.

## Check it

`reservations gate: pass`, with seven `negative control:` lines above it.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `gate: expected the lesson's code in …` | Your code differs from the lesson's at the line a control changes. Make that line match the lesson, then rerun |
| `the … control passed; it must fail` | The named test no longer catches that bug. Compare the test with the lesson's version |
| `cargo test --offline` can't find a crate | The main build didn't finish, so the crates aren't cached. Run the gate again with a network connection |
| `gofmt` lists files | Run `gofmt -w trips` |
| `set INV_BIN` from the order tests | You ran `go test` yourself without it. The gate sets it |
