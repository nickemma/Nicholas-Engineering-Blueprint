# Reservations and inventory · Exercises

This page has three exercises, and none has solution code. They extend the inventory and the trips service you built, so work on a branch:

~~~bash
git switch -c extend/reservations
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes. Run the gate again when you finish an exercise: your changes must not break any check or let a negative control pass.

## Exercise 1: cut the solver's memory (about 2 hours)

1. **What you're doing:** finishing what lesson 07 started. The typed heap took Dijkstra from 5.7 million allocations per solve to 50 thousand, but each solve still allocates about 141 MB. Find where it goes, keep that memory across rounds instead of throwing it away, and show that the plans haven't changed.
2. **The finished result:**
   - A memory profile of `BenchmarkClosedHub/dijkstra` before your change, naming the functions that allocate the most bytes.
   - A `Network` that allocates its `dist` and `prev` slices once per `MinCostFlow` call and reuses them, and its queue, on every round, for both methods.
   - The benchmark before and after, with `-benchmem`, and `rebookbench DXB` showing the same cost and the same number of passengers without a seat as before.
3. **A sample session,** from the reference run. Timings are from one laptop, and they drift between sessions: the same `bellman-ford` benchmark ran in 244 ms on the day of lesson 07 and in 447 ms here. Compare before and after within one session. Bytes per operation don't drift.

   ~~~bash
   go -C trips test -run '^$' -bench 'ClosedHub/dijkstra' -benchtime 3x -memprofile mem.prof ./internal/rebook
   go tool pprof -sample_index=alloc_space -top -nodecount 3 trips/rebook.test trips/mem.prof
   ~~~

   ~~~text
         flat  flat%   sum%        cum   cum%
     198.91MB 46.37% 46.37%   198.91MB 46.37%  switchyard/trips/internal/rebook.(*queue).push (inline)
     172.81MB 40.29% 86.66%   371.72MB 86.66%  switchyard/trips/internal/rebook.(*Network).dijkstra
         14MB  3.26% 89.92%       14MB  3.26%  switchyard/trips/internal/search.(*searcher).fly
   ~~~

   The queue's growth and the two slices `dijkstra` allocates are 87% of the bytes. Before and after the change:

   ~~~text
   before
   BenchmarkClosedHub/bellman-ford-16    3   447496184 ns/op   68946053 B/op   29433 allocs/op
   BenchmarkClosedHub/dijkstra-16        3   372565876 ns/op  141171984 B/op   50036 allocs/op
   after
   BenchmarkClosedHub/bellman-ford-16    3   380759320 ns/op    2220733 B/op   25806 allocs/op
   BenchmarkClosedHub/dijkstra-16        4   252339898 ns/op    2301636 B/op   25847 allocs/op
   ~~~

   ~~~text
   $ go -C trips run ./cmd/rebookbench DXB
   ...
   DXB closed 8h: 1498 groups, 3736 passengers stranded
     bellman-ford    353.05 ms  cost  9932707  no seat 1137  paths  1811  arcs scanned  98594952
     dijkstra        239.86 ms  cost  9932707  no seat 1137  paths  1809  arcs scanned  21035052
   ~~~

   The cost, the passengers without a seat, the paths and the arcs scanned all match the lesson 07 output: the same plan, found the same way. After the change, the largest allocations are in `search.Find` and `Book`, which set up the problem and aren't part of the solve.
4. **Done when:**
   1. Bytes per solve fall by more than 95% for both methods, and every rebooking test still passes, including the 400 brute-force problems.
   2. `rebookbench DXB` prints the same costs, unseated counts, paths and arcs scanned as before your change.
   3. Your note says how many allocations are left per solve and where they come from, using the profile after the change.
5. **The trap to know about:** reused slices keep the last round's values. In the reference's broken copy, `dist` was reset only when `dist[s]` wasn't already 0, which is true only on the first round. The crafted test then **hung**: round 2 read round 1's distances, chose round 1's path again, found its arc already full, pushed 0 seats, and repeated that forever. Run the tests with `-timeout 60s` while you work, so a loop like this fails in a minute rather than ten.
6. **Stretch goal:** the remaining allocations include the `path` slice built for every augmenting path by prepending, one allocation per node. Build it without that, and say whether the benchmark could tell.
7. **Hints:** lesson 07, step 4 for `-benchmem`, `-cpuprofile` and `go tool pprof -top`, and step 5 for the typed heap, whose backing array you can keep between rounds with `q[:0]`. Lesson 06's `bellmanFord`, which starts every round with `dist` at `inf` everywhere but the source.

## Exercise 2: make orders survive a restart (about 4 hours)

1. **What you're doing:** giving the order service a journal, so a crash loses nothing. The inventory is already deterministic given its log (lesson 02). The order service isn't: orders, seat maps, request answers and the next order ID all live in memory. When the process restarts, it must rebuild the inventory **and** its own state, and agree with what clients were told.
2. **The finished result:**
   - A `digest` request in the `inv` binary: `{"digest": true}` answers `{"digest": "<16 hex digits>"}`, the state machine's fingerprint from lesson 02. A `Client.Digest` method in Go that returns an error when the child refuses.
   - An append-only journal file, one JSON line per entry, synced before the service answers. It records every inventory command **before** it's sent to the child, with the `now` it was sent with, and every finished request with its answer and the order as it now stands.
   - `orders.Open(path, child, clock, ttl)`, which replays the journal into a fresh `inv` child and rebuilds orders, request answers, seat map positions and the next order ID, then keeps appending.
   - A test, `TestRestartKeepsOrders`, that builds state, closes the child (the crash), opens the journal again with a new child, and checks the result.
3. **A sample session,** the reference test's output. Before the crash it adds two legs, holds a two-leg order `o1`, and holds, tickets and checks in a one-seat order `o2`. After the restart, it retries `o1`'s hold with the same request ID, then sells a new order to check-in:

   ~~~bash
   INV_BIN="$PWD/inventory/target/debug/inv" go -C trips test -race -count=1 -v -run TestRestartKeepsOrders ./internal/orders
   ~~~

   ~~~text
   === RUN   TestRestartKeepsOrders
       restart_test.go:42: digest before 0d46f7b39732aef7, after replay 0d46f7b39732aef7
       restart_test.go:46: order o1 is held, order o2 is checked_in with seats [[1A]]
       restart_test.go:57: new order o3 after restart got seats [[1B]]
   --- PASS: TestRestartKeepsOrders (0.12s)
   PASS
   ~~~

   Your digest will differ unless your state is exactly the reference's. What must hold is that the two are equal.
4. **Done when:**
   1. The replayed inventory's digest equals the one before the crash.
   2. Orders come back in their states, the retried request gets its first answer without changing the digest, and new orders get new IDs and new seats.
   3. You've run a broken copy that restores everything except the seat map positions, and it fails. In the reference's, `o3` was given seat `1A`, which `o2` already had: the inventory was right and the boarding passes were wrong.
   4. Your note explains the crash window between the two journal lines of one request: the hold command is journaled and applied, then the process dies before the finished request is written. In the reference, a 10-seat leg with a 2-seat hold showed 8 available after the restart while the order was still `offered`. The retry held 2 more, leaving 6, and the orphaned hold came back only when its TTL ran out. Say why that's safe, what bounds the damage, and what you'd change if TTLs were hours instead of minutes.
5. **Stretch goal:** make the crash window a test: drop the journal's last line before reopening, and assert the numbers above. Then compact the journal: write a snapshot of the service's state and the inventory's commands still needed, and start a new file.
6. **Hints:** lesson 02 (time as an input, why replay with the original `now` gives the same state, and `digest`), lesson 03 (the request-ID map `s.done`, the seat map, all-or-nothing holds, and the `fakeClock` and `addLeg` test helpers), and the `inv` binary's `Request` struct from lesson 03, which needs one more optional field. Journal through the service's `apply` method, so no command can reach the child unrecorded.

## Exercise 3: seat leftover passengers on two-leg trips (about 3 hours)

1. **What you're doing:** helping the passengers min-cost flow left without a seat. The flow network in lesson 06 only offers single flights from where a group is stranded to where it's going. Some of those passengers could get there through another airport, on two flights with seats to spare. A second pass can offer them that, as long as it never takes a seat the first pass already gave someone.
2. **The finished result:**
   - `(*Problem).TwoLeg(plan, graph)`, a greedy pass over the plan's unseated groups. For each, it runs the lesson 05 search for trips of at most two flights in the group's window, and books the earliest that still have spare seats on **both** flights, counting what the plan already used.
   - `(*Problem).CheckHops(plan, hops, mct)`, an independent checker in the style of lesson 06's `Check`: every hop starts where the group is, ends where it's going, connects at one airport within the MCT, leaves no earlier than the group is ready, and no flight goes past its spare seats once the plan's moves and the hops are both counted.
   - A crafted test where the only two-leg trip for one group ends on a flight whose last spare seat the plan gave to another group. `TwoLeg` must not use it.
   - A `two-leg pass` line in `rebookbench` that runs both functions on every closure.
3. **A sample session,** from the reference. The crafted test: `B` can't fly direct, and its only two-flight trip is F2 then F3, but the exact pass gave F3's one spare seat to `C`:

   ~~~text
   === RUN   TestTwoLegRespectsSeatsTheFlowUsed
       twoleg_test.go:26: exact pass:  cost 10110, unserved 1: B x1 -> no seat; C x1 -> F3;
       twoleg_test.go:28: two-leg pass: []
   --- PASS: TestTwoLegRespectsSeatsTheFlowUsed (0.00s)
   ~~~

   On the generated schedule:

   ~~~text
   $ go -C trips run ./cmd/rebookbench DXB
   20000 bookings, 49545 passengers on 868 flights

   DXB closed 1h: 514 groups, 1304 passengers stranded
     greedy            6.79 ms  cost  3277215  no seat  417  paths     0  arcs scanned         0
     bellman-ford     47.32 ms  cost  2998538  no seat  417  paths   603  arcs scanned   9487871
     dijkstra         39.33 ms  cost  2998538  no seat  417  paths   602  arcs scanned   2243052
     two-leg pass      3.54 ms  seated 110 of 417 left without a seat, on 46 trips

   DXB closed 4h: 713 groups, 1783 passengers stranded
     ...
     two-leg pass      3.23 ms  seated 65 of 387 left without a seat, on 28 trips

   DXB closed 8h: 1498 groups, 3736 passengers stranded
     ...
     two-leg pass      6.91 ms  seated 67 of 1137 left without a seat, on 28 trips
   ~~~
4. **Done when:**
   1. The crafted test passes, and every plan `rebookbench` makes passes `CheckHops`.
   2. You've run a broken copy whose `TwoLeg` starts from the original spare seats instead of what the plan left. In the reference's, the crafted test failed with `F3: 1 past its spare seats`: the checker caught a seat sold twice.
   3. Your note explains why this pass is greedy and not optimal: describe two groups competing for one seat where taking them in a different order seats more passengers or gets them there sooner. Then say, in your own words, why lesson 06 couldn't add two-flight trips to the network itself.
5. **Stretch goal:** order the unseated groups by how few options they have, run `rebookbench` again, and report whether it seats more.
6. **Hints:** lesson 06, step 7's "Two-leg options", which this exercise follows: solve single flights exactly, then handle the rest separately. Lesson 05 (`search.Find`, its `Query` fields `After`, `Window`, `MaxLegs` and `MaxConnect`, and why its results are a Pareto set), lesson 06 (`Plan`, `Moves` with no flight for "no seat", `Check` and `describe`), and lesson 07 (`rebookbench` and the closed-hub scenario).

Compare your work with the [reference evidence](evidence/README.md) for the module itself.
