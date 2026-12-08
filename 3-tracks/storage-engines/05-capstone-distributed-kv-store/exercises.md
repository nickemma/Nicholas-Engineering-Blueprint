# Distributed KV capstone · Exercises

This page has three exercises, and none has solution code. They change and measure the capstone you built, so work on a branch:

~~~bash
git switch -c extend/capstone
~~~

All of it is optional practice. The capstone is done when [its gate](gate/README.md) passes; the gate page also covers the export.

## Exercise 1: move the reply boundary (about 4 hours)

1. **What you're doing:** losing the reply to a **delete** instead of a put. Lesson 03 paused a put after it was committed and applied, killed the leader, and retried. A delete is harder to reason about, because "it worked" and "there was nothing to delete" can look alike to a client.
2. **The finished result:**
   - The reply barrier from lesson 03 can be armed for a chosen operation, so it can pause `kv_delete`.
   - A new deterministic schedule in `lab/capstone.py`: tenant `a` puts `job`, tenant `b` puts its own `job`, then tenant `a` deletes `job` under client `test`, sequence 2. The barrier pauses that reply and the schedule kills the leader. It retries the **same** delete (same client and sequence) on the newly elected leader, then reads `job` for both tenants.
   - The put, the delete (from its first call to the retry's return) and the read go to the history checker, and the schedule prints each operation's interval.
3. **A sample session,** from the reference run:

   ~~~text
   $ METAD_GATE_OP=kv_delete python3 -B lab/capstone.py lost-delete "$work/peer" "$writer" "$engine" "$work/check-history" "$work/evidence"
   linearizable (3 observations)
   put job=value-a on peer 1: called 349.3 ms, returned 387.2 ms
   delete job on peer 1: called 412.6 ms; reply lost when peer 1 was killed (RemoteDisconnected, 453.0 ms): indeterminate
   same delete (client test, sequence 2) retried on new leader 3: {"found": true}, returned 1051.2 ms
   get job, tenant a: {"found": false}; tenant b: {"found": true, "value": "value-b"}
   history of put, delete and get checked: linearizable
   ~~~

   The first delete's reply never arrived, so the client can't know whether it took effect: that response is **indeterminate**, and the history gives the delete one interval, from the first call to the retry's return. The retry answered `found: true`, the result the original delete committed, rather than running a second delete.
4. **Done when:**
   1. Your schedule passes the history checker, and the gate still passes with the barrier's default unchanged.
   2. Tenant `a`'s `job` reads as missing after the retry, and tenant `b`'s identical key still has its value.
   3. Your note answers: what would the retry have answered with a **new** sequence number, and why would that answer mislead a client that wanted to know whether **its** delete happened?
5. **Stretch goal:** move the barrier to just **before** the delete is proposed, and show what the retry answers then.
6. **Hints:** lesson 01 (the mutation identity and its stored receipt) and lesson 03 (the barrier, `cluster.arm`, the schedule, and the history file). The barrier runs inside the peer process, so set the operation in the environment before the cluster starts its peers.

## Exercise 2: explain restart work (about 4 hours)

1. **What you're doing:** finding out what a restarting peer spends its time on before it can serve, and what grows with the data.
2. **The finished result:**
   - A log line from each peer when it has rebuilt its Rust projection from the Raft snapshot, with the snapshot index, the key count and the time taken.
   - A schedule that loads N keys, adds writes until a snapshot lands exactly on the last applied entry, then adds a fixed suffix of 5 committed puts; records each peer's applied and snapshot indexes; stops all three peers, starts them again, and times the rebuild, the election and the first successful read of a suffix key.
   - Runs at two sizes.
3. **A sample session,** from the reference runs at 100 and 400 keys:

   ~~~text
   100 keys: peer 1 applied 109 snapshot 104 before the stop; rebuilt 103 keys from snapshot 104 in 1.184835s
   100 keys: peer 2 applied 109 snapshot 104 before the stop; rebuilt 103 keys from snapshot 104 in 1.187522s
   100 keys: peer 3 applied 109 snapshot 104 before the stop; rebuilt 103 keys from snapshot 104 in 1.175588s
   100 keys: leader 2 elected 1.56 s after the restart; first fresh read 1.65 s; leader applied 111
   400 keys: peer 1 applied 413 snapshot 408 before the stop; rebuilt 407 keys from snapshot 408 in 4.776263s
   400 keys: peer 2 applied 413 snapshot 408 before the stop; rebuilt 407 keys from snapshot 408 in 4.783125s
   400 keys: peer 3 applied 413 snapshot 409 before the stop; rebuilt 408 keys from snapshot 409 in 4.804485s
   400 keys: leader 3 elected 5.30 s after the restart; first fresh read 5.36 s; leader applied 415
   ~~~

   The rebuild is about 11.7 ms per key at both sizes, and it's almost all of the restart: no peer votes until its projection is rebuilt, so the election waits for it. Replaying the 5-entry suffix and the read itself cost well under a tenth of a second.
4. **Done when:**
   1. Your runs keep each peer's applied index, snapshot index, key count and rebuild time, at two sizes, with the same suffix.
   2. Your note names the first point at which the restarted group could serve a fresh read, and why not sooner.
   3. It explains what one key's rebuild costs, and what a projection cache kept on disk between restarts would have to check before reusing its files: at least which snapshot and index the files reflect, that they weren't half-written, and that they were sealed with keys you still hold.
   4. It reports what happens above a few hundred keys. In the reference run at 2,000 keys, the peers stopped taking snapshots at index 432, because the encoded state had outgrown `raft.MaxSnapshotBytes` (128 KiB). The log kept growing, and a restart would replay everything after index 432.
5. **Stretch goal:** send the rebuild's puts to the Rust process as one batch with a single sync at the end, measure again, and say what a crash part-way through the batch must not leave behind.
6. **Hints:** lesson 02 (the projection, its `reset` and `put`, and rebuilding from a snapshot) and Consensus in depth lesson 02 (snapshots, when they're taken, and their size limit). A peer's status reports `Applied` and `Snapshot`. A snapshot is only taken every few applied entries, so add single writes and check after each.

## Exercise 3: change one benchmark variable (about 3 hours)

1. **What you're doing:** finding out what the YCSB numbers can and can't tell you about the two read paths, by changing one thing and watching what moves.
2. **The finished result:** the gate's full benchmark matrix (both workloads, both read paths, two trials in alternating order) run twice, changing **only** the number of client threads, from 2 to 8, through an environment setting the benchmark script reads. Keep each run's raw YCSB output, the properties, the thread count and the run order.
3. **A sample session,** the reference run's read-only workload C (64 records, 400 requests per trial, no errors in any run):

   | Threads | Path | Trial 1 ops/s | Trial 2 ops/s | Read p95, trials 1 / 2 | Read p99, trials 1 / 2 |
   |---|---|---|---|---|---|
   | 2 | range | 57.7 | 59.2 | 58 / 53 ms | 66 / 66 ms |
   | 2 | point | 58.5 | 60.1 | 55 / 54 ms | 64 / 64 ms |
   | 8 | range | 82.5 | 65.7 | 131 / 170 ms | 159 / 216 ms |
   | 8 | point | 78.0 | 70.3 | 132 / 148 ms | 167 / 194 ms |

   Four times the threads gave at most about a third more throughput, and roughly tripled read latency: the requests mostly queued. The difference between the two read paths is smaller than the difference between two trials of the same path.
4. **Done when:**
   1. Both matrices have successful and failed operation counts, throughput, and read p95 and p99, for both workloads and both paths, with the raw output beside them.
   2. Your note compares the paths with lesson 05's isolated CPU profiles, and lists what the YCSB numbers include that the profiles don't: the Java client, HTTP and JSON, tenant checks, sealing on updates, and a Raft round for each read.
   3. It says whether your change made the read-path difference any easier to see, and why.
5. **Stretch goal:** change the key distribution instead (`requestdistribution=zipfian`), on both paths, and say whether a skewed workload changes the comparison.
6. **Hints:** lesson 04 (the YCSB driver, the workload files and the matrix) and lesson 05 (the isolated profiles and their timing runs). Change the setting for both paths in the same run, and keep the alternating order, so warm-up and drift affect both equally.
