# Consensus in depth · Exercises

Start with the extension: it builds on your own workspace, on a branch. Then build the chain replication exercise on your own, in a new repository.

## Extend what you built

**Time:** about 5 hours.

The extension says what the finished code must do, not how to write it. Everything it needs was taught in this module. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker: you prove it works with your own tests, your own session and the module's gate.

Work on a branch, so your code stays exactly as the lessons left it:

~~~bash
cd ~/switchyard-metad-consensus
git switch -c extend/storage-02
~~~

When you're done, commit there and `git switch main` before you move on. The storage capstone builds on this workspace as the lessons left it.

### Extension 1: check what the clients saw (after lesson 07)

1. **What you're adding:** the cluster's checks watch the replicas: one leader per term, one command per index. A client sees something else: the answer it got, and when. Lesson 05 checked one live client history with Porcupine. Here every simulated run produces a history, and the search checks thousands of them. Then you plant a shortcut real systems are tempted by, a leader answering reads from its own state without going through the log. Every replica check holds. Only the clients' view catches it.
2. **The finished result:**
   - `sim.Config` gains `Check` and `LocalReads`, and `cmd/sim` gains `-check`, `-local-reads` and `-history FILE`.
   - With `-check`, simulated clients use the one key `k`. Each time the schedule gives a write to a peer that believes it leads, a client records the tick and sends that `put` through the peer's log. Half the time, decided by the run's generator, a second client also sends a `get` through the same peer's log.
   - An operation returns at the tick the peer it was sent to applies the slot it was given, in the term it was given. A `put` returns the new value. A `get` returns the value just before its slot. If another leader's entry fills the slot, or the peer crashes first, the client never hears back. The operation stays in the history with no return and no result.
   - After a run in which every cluster check held, Porcupine checks the history with lesson 05's model. A history with no legal order fails the seed with `history not linearizable (N operations)`. A check that runs out of time fails it as inconclusive.
   - Lesson 05's model moves into a package that `check-history` and the simulator share. `check-history` behaves exactly as before.
   - `-history FILE` writes the run's history in lesson 05's JSON format, so `check-history` reads it. It needs `-seed` and `-check`, and says so if either is missing.
   - `-local-reads` plants the mistake: a peer that believes it leads answers a `get` at once from its own applied state, so the call and the return share a tick.
   - Without `-check`, a run draws exactly the same random numbers as before. Every lesson 07 seed number and count still holds.
3. **A sample session:**

   ~~~text
   $ go run ./cmd/sim -seeds 2000 -check
   searched 2000 seeds in 6.36s: no violation
   $ go run ./cmd/sim -seeds 2000 -check -local-reads
   seed 1 failed at tick 811: history not linearizable (61 operations)
   found after 1 seeds (5ms)
   exit status 1
   $ go run ./cmd/sim -seed 1 -check -local-reads -history local.json
   wrote 61 operations to local.json
   seed 1 failed at tick 811: history not linearizable (61 operations)
   exit status 1
   $ go run ./cmd/check-history local.json
   no legal order for 61 observations
   exit status 1
   $ grep -B8 -A7 '"Return": 330,' local.json
     {
       "Input": {
         "Op": "get",
         "Key": "k",
         "Value": "",
         "Expect": ""
       },
       "Call": 330,
       "Return": 330,
       "Result": {
         "Found": false,
         "Value": "",
         "Swapped": false
       },
       "Client": 3
     },
   ~~~

   The reference's histories pass. With local reads, seed 1 fails, and it fails only the history check: every replica check held for the whole run. In the history, a client read `k` at tick 330 and was told it didn't exist. Writes had returned at ticks 65 and 67, so no order of these operations explains that answer. The trace shows why:

   ~~~text
   $ go run ./cmd/sim -seed 1 -check -local-reads -trace | grep -E "^t=3(2[6-9]|3[0-9]) " | grep -E "role|restart|propose|apply"
   exit status 1
   t=326  restart 2 from disk: term=14 vote=2 entries=4
   t=327  role    1 candidate -> leader term=14
   t=330  propose 1 index=6 term=14 put k=s75-n1
   t=339  apply   1 index=1 term=1 no-op
   t=339  apply   1 index=2 term=1 put k=s0-n2
   t=339  apply   1 index=3 term=1 put k=s1-n2
   t=339  apply   1 index=4 term=9 no-op
   t=339  apply   1 index=5 term=14 no-op
   t=339  apply   1 index=6 term=14 put k=s75-n1
   ~~~

   Peer 1 restarted at tick 306 with nothing applied, and won term 14 at tick 327. At tick 330 it answered the read from that empty state. It didn't learn what was committed until tick 339, when the no-op of its own term committed and it applied entries 1 to 6. A new leader doesn't know the commit index until then.

   The lesson's numbers are unchanged:

   ~~~text
   $ go run ./cmd/sim -seeds 20000 -reply-before-save -all | tail -1
   exit status 1
   689 of 20000 seeds failed (21.978s)
   ~~~

   Your seed numbers and operation counts depend on every draw your clients make, so they may differ from these. What must match is the shape: the reference is clean, local reads are caught within a few seeds, and the failure comes from the history check.
4. **Tests you write,** in `internal/sim`: without `Check`, seed 17218 with the planted driver mistake still fails at tick 95; 300 reference histories are all linearizable, and some of their operations returned, because a check of nothing but pending calls proves nothing; every observation is well formed, with a return only alongside a result and never before its call; and with `LocalReads`, a search of 300 seeds finds a failure that is a history failure. For example:

   ~~~text
   $ go test -count=1 -v -run "Histor|LocalReads|WithoutCheck" ./internal/sim
   === RUN   TestWithoutCheckTheScheduleIsUnchanged
   --- PASS: TestWithoutCheckTheScheduleIsUnchanged (0.00s)
   === RUN   TestReferenceHistoriesAreLinearizable
       history_test.go:37: 300 histories, 14377 operations, 9663 returned: all linearizable
   --- PASS: TestReferenceHistoriesAreLinearizable (0.42s)
   === RUN   TestHistoriesAreWellFormed
   --- PASS: TestHistoriesAreWellFormed (0.07s)
   === RUN   TestLocalReadsAreCaught
       history_test.go:61: found: seed 1 failed at tick 811: history not linearizable (61 operations)
   --- PASS: TestLocalReadsAreCaught (0.00s)
   PASS
   ok  	switchyard/metad/internal/sim	0.492s
   ~~~

   Then check that each test fails on a scratch copy with the matching mistake: a write that returns as soon as it's proposed; a slot filled by another leader's entry still completing the waiting call; drawing the read decision even when `Check` is off; `LocalReads` ignored.
5. **Done when:** your tests pass, lesson 07's check command passes (`gofmt`, `go vet`, and `go test -race` over everything), `check-history` still accepts lesson 05's history, and the module's gate passes, including `sim` and `recovery`.
6. **Stretch goals:**
   - Find a seed where local reads fail because the leader had been replaced while it was cut off, not because it had just restarted. Which trace lines tell the two cases apart?
   - Make fast reads safe. A leader answers from its state only after it has committed an entry in its current term, and after a majority has confirmed it still leads (Raft calls this ReadIndex). Show that 2,000 seeds pass with your fast reads.
   - Porcupine lets a call with no return take effect at any later point. Count how many operations per run never return, and explain why the check gets slower as that number grows.

<details>
<summary>Hint 1: where to look</summary>

Lesson 07's `flush` is the one place a peer applies entries, so a hook there, after the safety checks, sees every apply. `Node.Propose` already returns the index and term an entry got; the cluster's `Propose` throws them away. Lesson 05's `cmd/check-history` holds the model and the JSON shape. `Restart` is where a peer's applied state starts again from the beginning.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Keep each peer's applied value of `k`, updated on every apply. Remember each waiting call by peer and index, with the term it was given. When that peer applies that index, the call returns only if the term matches: Raft's log matching rule says the same index and term means the same entry. When a peer restarts, forget its value and its waiting calls. Make the read decision only when `Check` is on, so a run without it draws exactly as before.

</details>

## Exercise: chain replication

Build this **on your own**, in a new repository, after the [consensus and recovery gate](lessons/10-run-the-consensus-gate.md). It's a different replication protocol from Raft, so you can't follow the guide's code. Use these pieces from the core and this module.
- a deterministic simulator;
- failure detection, and acting on suspicion safely;
- exactly-once client sessions;
- linearizability checked by Porcupine;
- a deliberate bug that the checker must catch.

There's no solution in this repository. This page shows exactly what the finished system does.

### What you're building

**Chain replication** (van Renesse and Schneider, *Chain Replication for Supporting High Throughput and Availability*, OSDI 2004) arranges the replicas in a line:
- **writes** go to the **head**, which applies them and passes them down the chain, node by node;
- the **tail** answers the client once a write reaches it;
- **reads** go to the **tail**, which only ever holds writes every node has.

That's linearizable without any voting. Failures are handled by a separate **master**, which watches the nodes and rewires the chain:
- if the head fails, the next node becomes the head;
- if the tail fails, the one before it becomes the tail;
- if a middle node fails, its predecessor re-sends everything its successor might have missed.

`chainkv` is a library plus a command:
- `internal/sim`: your deterministic network (start from your Core 07 `simnet`);
- `internal/chain`: the chain nodes;
- `internal/master`: failure detection and reconfiguration. Assume the master itself never fails; making it fault tolerant is a stretch goal;
- `internal/client`: clients with sessions;
- `cmd/chainkv`: runs a scripted scenario, or a random storm.

### The finished result

#### Rules

- Every node keeps a key-value store and a list of **sent** updates: writes it has passed down but that the tail hasn't confirmed yet. Updates are numbered by the head, 1, 2, 3, …
- When the tail applies update *n*, it sends an **ack** for *n* back up the chain. Each node then removes everything up to *n* from its sent list. The tail replies to the client.
- **Reads** are answered by the tail only. Any other node that receives a read refuses it and names the tail.
- **Sessions:** clients number their requests, and a retried write is applied once (the same rule as the module’s replicated key-value store).
- **The master** pings every node each tick and suspects a node after 10 ticks of silence. On suspecting one, it removes the node from the chain and tells the affected neighbours the new configuration. The configuration has a version number that only goes up, and nodes ignore messages that come from an older configuration.
- **Middle failure:** when node X between P and S is removed, P re-sends to S every update in P's sent list. S ignores updates it has already applied (it checks the number).
- **Adding a node** puts it at the tail. The old tail copies its whole store and its last update number to the new node before the master makes the new node the tail. Until then, the old tail stays the tail.
- Everything runs on simulated time, from one seed.

#### `chainkv script FILE`

Runs a scenario with no randomness: every message takes exactly 1 tick, nothing is lost, and the script advances time until each command finishes. Commands:

| Command | Meaning |
|---|---|
| `nodes N` | Start a chain of N nodes, numbered 1 to N in chain order |
| `put KEY VALUE` | A client writes, and waits for the reply |
| `get KEY` | A client reads, and waits for the reply |
| `crash N` | Node N stops. Time passes until the master has rewired the chain |
| `add N` | Add a new node N at the tail, and wait until it *is* the tail |
| `chain` | Print the current chain |

### Sample session

`scenario.txt`:

~~~text
nodes 3
put a 1
put b 2
get a
crash 1
put a 3
get a
crash 3
get b
add 4
put c 4
chain
get c
~~~

~~~text
$ chainkv script scenario.txt
chain: 1 -> 2 -> 3
put a=1: ok (head 1)
put b=2: ok (head 1)
get a: 1 (tail 3)
crash 1
chain: 2 -> 3
put a=3: ok (head 2)
get a: 3 (tail 3)
crash 3
chain: 2
get b: 2 (tail 2)
add 4: copied 2 keys from 2
put c=4: ok (head 2)
chain: 2 -> 4
get c: 4 (tail 4)
~~~

That output is exact: there's no randomness in script mode.

#### `chainkv storm -seed N -ticks T`

Runs 5 nodes and 4 clients for `T` ticks, with:
- message delays of 1–5 ticks and 5% message loss;
- a random node crashing every ~300 ticks, as long as at least 2 remain;
- a new node added whenever fewer than 4 remain.

It then checks the clients' history with Porcupine, and prints one line:

~~~text
$ chainkv storm -seed 7 -ticks 20000
seed 7: 4281 operations, 9 crashes, 7 nodes added, linearizable
~~~

Your counts will differ from these: they depend on your code's exact behaviour. The last word must be `linearizable`.

### Acceptance checks

You're done when all of these are true:

1. `chainkv script scenario.txt` prints exactly the sample output above.
2. `chainkv storm` reports `linearizable` for every seed from 1 to 100, with `-ticks 20000`, and each run takes under 10 seconds.
3. The same seed always prints the same line. Show two runs of seed 42.
4. **Every rule is defended by a test that breaks without it.** Make each of these mistakes, one at a time, and show the seed (or scenario) that catches it:
   - the head answers reads;
   - a middle failure doesn't re-send the predecessor's sent list;
   - a new node becomes the tail before its copy finishes;
   - a node accepts messages from an older configuration.
5. A unit test for sessions: a write retried after the tail's reply was lost is applied once.
6. A test in which the tail crashes while updates are in flight down the chain: every write a client got `ok` for is still readable afterwards.
7. Your README explains, with a diagram, why reads at the tail are linearizable, and what would break if reads went to any node.
8. `go vet`, `go test -race ./...` and CI are green.

### Stretch goals

- **A fault-tolerant master.** Run the master's configuration on your own Raft from the guide (or on `metad`), so the master can crash too.
- **CRAQ** (Terrace and Freedman, USENIX ATC 2009): let every node answer reads, and mark keys "dirty" while writes are in flight. Measure read throughput against plain chain replication.
- **Partial partitions.** Make the master reachable from a node that can't reach its neighbours. What does your master do? Write down what goes wrong, and design the fix.

### Hints

- Write the scenario runner first, with `nodes`, `put` and `get` only. Then add failures one kind at a time: head, then tail, then middle.
- Draw the sent lists before and after each kind of failure, on paper, before writing any code for it.
- Keep each node a pure state machine (`Step`, `Tick`, outgoing messages), as in the guide's Raft. The simulator then drives everything, and each seed replays exactly.
- Reuse the guide's Porcupine model for `get` and `put`.