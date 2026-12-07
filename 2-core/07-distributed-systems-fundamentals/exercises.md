# Exercises: distributed-systems fundamentals

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to `metad`, without step-by-step help.
- **A new project:** a fenced work queue, a different program built with the same care.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 4 hours for Extension 1 and 3 hours for Extension 2.

Each extension says what the finished code must do, not how to write it. Everything it needs was taught in this module, and the one standard-library function it wasn't is named in a hint. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker: you prove it works with your own tests, your own session and the module's gate.

Work on a branch, so your code stays exactly as the lessons left it:

~~~bash
cd ~/switchyard-metad
git switch -c extend/core-07
~~~

When you're done, commit there and `git switch main` before you start Core 08.

### Extension 1: hand leadership over (after lesson 05)

1. **What you're adding:** to restart the leader's machine for a deploy, you can just stop it, and the cluster has no leader until an election timeout passes. Every write waits that long. Raft's answer is a leadership transfer: the leader brings a chosen follower fully up to date, then tells it to start an election at once. Operators of Raft systems use this before every planned restart; etcd's `etcdctl move-leader` is one. You'll add it to the Raft core and prove it in the seeded simulator, under loss, with the safety checks you already have.
2. **The finished result:**
   - `Node.Transfer(target)` asks a leader to hand leadership to `target`. It returns `false`, and does nothing, on a peer that isn't the leader, or for a target that is the leader itself or isn't a member. The cluster gets a matching `Transfer(id, target)`, like its `Propose`.
   - While a transfer is in progress, the leader refuses new proposals, so the target can't fall behind again.
   - The leader first sends the target any entries it lacks. Once the target holds the leader's whole log, the leader sends it a new message, `TimeoutNow`. The target then starts an election at once, without waiting for its timer, and wins the next term. In a healthy cluster that takes a few ticks, well under the 12-tick shortest election timeout.
   - A follower ignores `TimeoutNow` from anyone but its current leader.
   - If the target hasn't taken over within one full election timeout (24 ticks), the leader gives up: it accepts proposals again and is still leader of the same term.
   - Voting is unchanged. The cluster's checks (one leader per term, one command per index) never fire, with or without loss.
3. **A sample session:**

   ~~~text
   $ go test -count=1 -v -run Transfer ./internal/cluster
   === RUN   TestTransferHandsOverWithoutATimeout
       transfer_test.go:37: peer 2 led term 1; transfer to peer 3: it led term 2 after 3 ticks
   --- PASS: TestTransferHandsOverWithoutATimeout (0.00s)
   === RUN   TestTransferCatchesUpALaggingTarget
   --- PASS: TestTransferCatchesUpALaggingTarget (0.00s)
   === RUN   TestTransferToAnUnreachablePeerGivesUp
   --- PASS: TestTransferToAnUnreachablePeerGivesUp (0.00s)
   === RUN   TestTransferRefusals
   --- PASS: TestTransferRefusals (0.00s)
   === RUN   TestTransferStorm
       transfer_test.go:122: 100 seeds under loss: 764 transfers asked, 563 handed over; one leader per term, one command per index
   --- PASS: TestTransferStorm (0.06s)
   PASS
   ok  	switchyard/metad/internal/cluster	0.070s
   ~~~

   Your test names and counts will differ. The seeded simulator makes each of your own runs repeat exactly.
4. **Tests you write,** in `internal/cluster`: a transfer in a healthy three-peer cluster puts the target in charge of the next term in fewer than 12 ticks, and the old leader steps down; a target that was isolated while the leader committed 20 entries is caught up first, then wins, and holds every entry, while the leader refuses a proposal during the transfer; a transfer to an isolated peer gives up, and the leader still leads the same term and accepts proposals again; the refusals; and a storm across 100 seeds of a five-peer cluster with 20% loss and transfers every 40 ticks, that counts how many transfers completed (if none did, the storm proves nothing). Then check that each test fails on a scratch copy with the matching mistake: sending `TimeoutNow` before the target has caught up; accepting proposals during the transfer; never giving up; a target that waits for its own timer anyway.
5. **Done when:** your tests pass, the lesson 10 check command passes (`gofmt`, `go vet`, and `go test -race` over everything), and the module's gate passes, including `leases`.
6. **Stretch goals:**
   - Your scratch copy that sends `TimeoutNow` too early fails the lagging-target test. Explain from the vote rule in lesson 04 what the target does wrong, and why it can't break safety, only waste a term.
   - Expose the transfer on `metad`'s HTTP API, then move leadership off a peer before restarting it in the three-process cluster from lesson 07. Measure how long the cluster has no leader, with and without the transfer.

<details>
<summary>Hint 1: where to look</summary>

Lesson 02's `Step` handles each kind of message, and `campaign` starts an election. Lesson 03's per-follower `progress` tracks how much of the log each follower holds, and `appendReply` is where that changes. `Tick` is where a leader can notice time passing. The `Leader` field tells a follower who its current leader is.

</details>

<details>
<summary>Hint 2: the ideas</summary>

The leader remembers its transfer target, and the ticks spent on it. Each time the target's match index reaches the end of the leader's log, the leader sends `TimeoutNow`. A follower that receives `TimeoutNow` from its current leader calls `campaign` right away. Votes need no change: the up-to-date rule still protects committed entries, which is exactly why the catch-up must come first. Clear the transfer whenever the leader steps down or wins a new term, and when it gives up.

</details>

### Extension 2: cap the hot node (after lesson 10)

1. **What you're adding:** lesson 10 ended with a balanced ring and an unbalanced load: node D owned the hot key and got 8,503 of 16,000 requests. More virtual nodes can't fix that, because one key lives in one place. **Consistent hashing with bounded loads** caps each node at a little more than the average, and sends a request whose owner is full to the next node clockwise instead. Some production load balancers offer this, HAProxy's `hash-balance-factor` among them. You'll build it, and measure what it costs: requests served by a node that isn't their ring owner, which for a cache means misses.
2. **The finished result:**
   - `ring.NewBalancer(r, factor)` makes a balancer over a ring. `factor` must be a positive number; zero or less is refused with an error.
   - `Place(key)` picks a node for one request and counts it. **No node may hold more than ceil((1 + factor) × (requests placed so far, including this one) ÷ nodes).** A request goes to its key's ring owner if the owner has room, and otherwise to the next node clockwise that does. On an empty ring it places nothing and reports that.
   - `Load(node)` returns how many requests a node holds.
   - `hashdemo` prints lesson 10's six lines unchanged, then two more. Each places the same 16,000 requests in the same order, 3 of every 8 being the hot key and the rest lesson 10's 10,000 distinct keys in order, with factor 0.25 and then 1.
3. **A sample session:**

   ~~~text
   $ go run ./cmd/hashdemo
   add D: modulo moves 7551/10000; ring moves 2503/10000
   node A holds 1283 keys with 1 point; 2546 with 128 points
   node B holds 3475 keys with 1 point; 2797 with 128 points
   node C holds 4474 keys with 1 point; 2154 with 128 points
   node D holds 768 keys with 1 point; 2503 with 128 points
   node D owns hot key job/42 and gets 8503/16000 requests
   bounded loads, factor 0.25: busiest node D gets 5000/16000 requests; 3504 served away from their ring owner
   bounded loads, factor 1.00: busiest node D gets 7998/16000 requests; 505 served away from their ring owner
   ~~~

   The factor is the trade-off. At 0.25, D is held to exactly its cap of 5,000, and 3,504 requests are served away from home. At 1, D may take twice the average, and only 505 move.
4. **Tests you write,** in `internal/ring`: placing 1,000 distinct keys keeps nearly all of them at their ring owner; placing one key 4,000 times never puts any node above the capacity at any step, and leaves its owner at exactly 1,250; on a ring with one point per node, a full owner's overflow goes to the next point clockwise and nowhere else; and a factor of zero or less is refused. Then check that each test fails on a scratch copy with the matching mistake: always using the owner; overflowing to the next node even when it's full too; leaving the request being placed out of the count; accepting a factor of zero.
5. **Done when:** your tests pass, `hashdemo` prints the session above on yours, the lesson 10 check command passes, and the module's gate passes.
6. **Stretch goals:**
   - Real requests finish. Add a way to release a request, so the cap applies to requests in progress, as a load balancer's does. How does the result change if requests on the hot key are slow?
   - For a cache, a request served away from its owner is a miss, and the hot key now lives on several nodes. Work out how many copies of `job/42` exist at factor 0.25, and whether that's a problem or the point.

<details>
<summary>Hint 1: where to look</summary>

Lesson 10's `Owner` finds the first point clockwise from a key with `sort.Search`. The points are sorted, so walking on from there, and wrapping round at the end, visits the nodes in clockwise order. A node appears at many points, so count the distinct nodes once, when you build the balancer.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Keep a map from node to load and a running total. The capacity uses the total including the request being placed: with nothing placed yet, the capacity must still be at least 1. `math.Ceil` rounds up. Capacity × nodes is always more than the total, so the walk always finds a node with room.

</details>

## Exercise 1: a fenced work queue

Build a small queue in a separate repository. Workers claim items, process them outside the queue, and publish results to a protected store. A paused worker can wake after another worker took over the same item. Your store must keep the newer worker's result.

### Finished behavior

Use one command-line script runner or a test harness that exposes these operations.

| Operation | Expected behavior |
|---|---|
| `enqueue(job)` | Records a job that can be claimed. |
| `claim(job, worker, ttl)` | Issues a larger token than any prior grant for that job if the old grant has expired. An active grant blocks a second claim. |
| `renew(job, worker, token, ttl)` | Extends an active matching grant while keeping its token. It rejects expired grants and mismatched owners or tokens. |
| `publish(job, token, value)` | Rejects a token below the protected store's highest accepted token. The comparison and value update occur in one atomic operation. |
| `advance(ticks)` | Moves the exercise clock by a specified amount. Use this in automated tests to reproduce expiry without waiting or sleeping. |
| `restart(issuer)` or `restart(resource)` | Reopens that component from durable state. Durability can use a transactional database or your own checked file format. |

Put time under test control. If you use a monotonic virtual clock, carry its progress across issuer restart. Persist the grant and the token before returning a claim. The store must persist the token together with the result. Keep the issuer's decision and the resource's validation as distinct operations so the tests can pause a worker between them.

### Acceptance checks

1. Enqueue a job. Worker A claims it and pauses before publish. Advance past expiry. Worker B claims it with a larger token and successfully publishes.
2. Resume A. Its late write is rejected, and reading the result still returns B's value.
3. Restart the protected store. A's token is still rejected.
4. Restart the issuer. After B expires, grant C a token larger than B's. Test that a restart before B's expiry still prevents another grant.
5. At the expiry boundary, renewal fails. A valid renewal keeps the token and extends the deadline. A concurrent claim test sees one grant.
6. Temporarily remove the check at the protected store. Show the same pause test overwriting B's result, then restore the check.
7. Record the acceptance run and explain the step that first makes A's token stale at the resource. If using Go, run `go test -race ./...`.

### Stretch

Back the issuer with the Core 07 peers. Kill the leader after committing a grant. Retry from a fresh client and check that a new grant, when permitted, advances the token. Explain whether your client can tell if a timed-out grant took effect.
