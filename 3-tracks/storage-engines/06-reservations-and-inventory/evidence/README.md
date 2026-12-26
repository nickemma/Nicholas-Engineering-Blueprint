# Reservations and inventory · Evidence

The reference ran on Linux (WSL2) with Rust 1.100.0 and Go 1.27.4. The gate and test transcripts were captured in a clean container. Timings were captured on the host, an 8-core laptop CPU (AMD Ryzen 7 PRO 5850U), with nothing else heavy running. Your numbers will differ. Read them against your own floor and your own repeated runs.

| Check | Observation |
|---|---|
| Nested limits | 500 seeded sequences of 200 sales agreed with the brute-force model on every sale. Checking only the class's own nest offered 35 `M` seats where the booking limit left 21, and failed seed 1 with nest `M` at 122 of 120. |
| Holds and time | 300 seeded runs of 300 entries kept sold + held + available equal to the booking limit. Two replicas, one stalled 100 ms mid-replay, printed the same digest. Reading the wall clock made the stalled replica refuse both confirms as expired. |
| Orders | A failed two-leg hold left leg 1 at `[10 10 10 10]`, and without compensation at `[7 7 7 7]`. A retried hold held once. Four tickets on three seats denied boarding to the fourth check-in. Go's `omitempty` dropping `allowance: 0` was caught as ``missing field `allowance` ``. |
| Schedule graph | The three-day schedule has 868 flights, 1,736 nodes, and 868 fly, 848 wait and 739 transfer arcs. None goes back in time or breaks an MCT. Without the MCT, F1 connected to F2 and ADD offered a 0-minute connection. |
| Search | 200 random queries matched brute force exactly. Waiting only at the origin missed two JFK-ADD-CDG trips. |
| Expiry cost | In-process, the original `expire` took 0.65, 2.6 and 10.5 s for 10k, 20k and 40k holds (quadratic). The deadline index took under 0.5 µs per command at every size. Through the pipe, the load's cost above the `cat` floor grew from 144 to 209 µs per round trip before the fix and stayed flat after it. |
| Seat filters | 2,000 queries on three days: per-leg 1,371 queries/s with p99 2.79 ms, batched 4,024 queries/s with p99 0.59 ms, the same 2,364 trips. A second run moved throughput by about 2%. |
| Rebooking | 400 random problems matched brute force with both methods. Greedy cost more on 48. In the crafted case, greedy left 2 passengers without a seat and the second augmenting path moved order A off F1 through a reverse arc. |
| Closed hub | DXB closed 8 h stranded 3,736 passengers. Bellman-Ford took 313 ms, Dijkstra with `container/heap` 515 ms (5.74 M allocations per solve), and Dijkstra with a typed heap 255 ms (50 k allocations). The same plan cost and 1,137 without a seat in every case. |
| Gate | All checks passed and all seven negative controls failed with their named messages. |

What this shows and doesn't: the inventory is deterministic given its log, but it isn't replicated yet. Orders live in memory. Rebooking reads spare seats from a map and doesn't hold them. Every timing is from one machine.

- [Gate transcript](gate.txt) · [Clean lesson replay](replay.txt)
- Timings: [load before](timings/l05-load-naive.txt) and [after](timings/l05-load-index.txt) the expiry index, [`applycost` before](timings/l05-cost-naive.txt) and [after](timings/l05-cost-index.txt), [system calls](timings/l05-strace.txt), [search runs 1](timings/l05-bench.txt) and [2](timings/l05-bench2.txt), [rebooking with `container/heap`](timings/l07-bench-heap.txt) and [with the typed heap](timings/l07-bench-typed.txt), [benchmark allocations before](timings/l07-benchmem-heap.txt) and [after](timings/l07-benchmem-typed.txt), [CPU profile](timings/l07-pprof.txt)
