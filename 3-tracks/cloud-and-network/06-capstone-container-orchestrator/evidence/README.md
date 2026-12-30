# Capstone: a container orchestrator · Evidence

The reference ran on Linux (WSL2, kernel 6.18) with Rust 1.100.1, Go 1.27.4 and Python 3.15.2, on an 8-core laptop CPU (AMD Ryzen 7 PRO 5850U). The nodes, the control plane, the door and the load generator shared that one machine. The lesson replay and the gate started from an empty directory. Counts should come out close to these. Your timings will differ.

| Check | Observation |
|---|---|
| Agent | A crash, a container over its 64 MB and one that hung were each started again, with the reason. After `kill -9` of the agent, nothing was left. |
| Strategies | On 40 made-up clusters, `pack` was 86.1% full when a service first didn't fit, and `spread` 77.7%. The fullest node had 21 replicas with `pack` and 15 with `spread`. Without the rule that replicas keep apart, one dead node took one to nearly six whole services with it. |
| Dead nodes | 2.3 s until all replicas were ready elsewhere, with a lease of 2 s. |
| Control plane away | After 3 s without `orchd`, 4 of 4 replicas were the same. With the patience after its start taken out: 0 of 4. |
| Traffic during faults | 1,000 `POST`s each: none lost while `orchd` died or a node died, 2 lost while a node was frozen. |
| Rollouts | Five under load, and no request lost, including requests of one second to a program that dies at once on `SIGTERM`. Without waiting for the door: 38 of 350 lost. |
| Rollouts back to back | 25 in 30 s, 3,500 `POST`s, none lost. |
| Chaos | Ten seeds, 198 faults, 35,000 `GET`s, all answered, and no node ever held more than fits. With `POST`s, 5 of 3,500 were lost, all in progress on a replica when it failed. |
| Bugs found by chaos | A door that gave up after three refusals while two replicas were ready, and four containers on a node with room for three. A third failure, in CI, was the script asking for more than was promised: it took the last node with containers while an emptied one waited for `orchd`. |
| Requests and weights | On one processor with a greedy neighbour, the service that had asked for enough had a p99 of 10.9 ms, and 6.5 ms alone. After asking for too little: 69 ms. |
| Growth | Finding places for 100, 1,000 and 3,000 replicas took 7 ms, 1.2 s and 30 s, and after counting only once 6, 15 and 62 ms. |
| Gate | Every check passed, and all twelve negative controls failed with their named messages. Cloud 05's gate passed on the changed `rb`. |

What this shows and doesn't: a node was a group of processes on one laptop. No machine ever failed, no network was cut or slowed, and no disk was lost. There's one control plane and one door. If the control plane's disk is lost, so is everything that was asked for. If the door dies, so does the traffic. The 300 nodes of lesson 07 were made up, and only the control plane was real.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt)
- The parts: [strategies](runs/l02-sim.txt), and [without keeping apart](runs/l02-simbroken.txt), [faults](runs/l03-faults.txt), and [without patience](runs/l03-breakreal.txt), [traffic during faults](runs/l04-traffic.txt), [rollouts](runs/l05-rollout.txt), and [without waiting for the door](runs/l05-breakfull.txt)
- Chaos: [the lost question](runs/l06-found1.txt), [rollouts only](runs/l06-rollouts.txt), [everything](runs/l06-chaos-10.txt), [with POSTs](runs/l06-post.txt), [asking for too much](runs/l06-toomuch.txt), and [the same faults, planned](runs/l06-planned.txt)
- Measurements: [the whole system](runs/l07-bench.txt), the control plane [before](runs/l07-before.txt) and [after](runs/l07-after.txt)
