# Capstone: a reservation engine · Exercises

This page has three exercises, and none has solution code. They extend the engine you built, so work on a branch:

~~~bash
cd ~/switchyard-reservation-engine
git switch -c extend/reservation-engine
~~~

All of it is optional practice. The capstone is done when [the gate](gate/README.md) passes. Run the gate again when you finish an exercise: your changes must not break any check or let a negative control pass. The reference passed the full gate after each of the three.

## Exercise 1: move the checkpoint off the event loop (about 4 hours)

1. **What you're doing:** removing the pause lesson 06 measured. At 4,201 orders a checkpoint wrote 494 KB of inventory and 1.39 MB of orders in 59–80 ms, and the event loop did nothing else meanwhile: no entry applied, no message went out, and searches waited for the inventory child. Take a copy of the state at the checkpoint's index quickly, write the files on another thread while later entries apply, and compact the log only once the files are on disk.
2. **The finished result:**
   - Two new requests in the `inv` binary. `{"checkpoint_async": PATH}` clones the inventory, writes the clone to `PATH` on a thread, and answers at once. `{"checkpoint_done": PATH}` never waits: it answers `pending`, or the file's size once the thread has finished, or the thread's error. Only one write runs at a time.
   - `Machine.StartCheckpoint(root)`, which copies the Go state at the applied index under the read lock and returns a `Pending`. `Pending.Finish()` encodes and writes `orders.json`, waits for the child's file, syncs both directories and returns the manifest.
   - A runtime that starts a checkpoint at the threshold, runs `Finish` in a goroutine and gets the result back over a channel, never starts a second one while the first is being written, and compacts only when a result arrives. If a snapshot was installed in the meantime, the result is stale, and the runtime drops it.
   - A test, `TestBackgroundCheckpointIsItsIndex`, that starts a background checkpoint at index 4, applies more entries before `Finish`, and requires the files to match a checkpoint taken in the loop at index 4.
   - A `stall` mode in `lab/reservations.py` that measures what a checkpoint blocks. For 40 seconds, 4 clients run hold cycles so the leader keeps checkpointing, while 1 client sends searches to the leader. Searches never touch the log, so a slow search is one that waited for a checkpoint. Add `-for DURATION` to `resbench` to make both loads run the same length of time.
3. **A sample session,** from the reference. The test applies a payment's capture after the checkpoint starts:

   ~~~bash
   INV_BIN=$PWD/inventory/target/debug/inv go test -race -count=1 -v -run TestBackgroundCheckpointIsItsIndex ./internal/resv
   ~~~

   ~~~text
   === RUN   TestBackgroundCheckpointIsItsIndex
       background_test.go:59: background checkpoint at 4: payment for o1 is pending in the file
       background_test.go:72: after the rest: a a646728437c8f427-79f60714950f7ee2, c a646728437c8f427-79f60714950f7ee2
   --- PASS: TestBackgroundCheckpointIsItsIndex (0.05s)
   PASS
   ~~~

   The `stall` lab, before and after, from one session. Before, the leader's log line is the whole checkpoint, all of it in the loop. After, `in=` is the background write and `copy=` is the only part in the loop:

   ~~~text
   before
   hold on F0003: 1064 offer+hold+cancel cycles, 4 clients: 26/s, p50 148.89ms, p99 268.04ms, max 311ms, 1064 over 50ms
   search on the leader: 63975 searches, 1 clients: 1599/s, p50 610µs, p99 1.05ms, max 27ms, 3 over 20ms
   leader wrote 24 checkpoints; last: peer=1 index=12298 bytes=631393+1306736 in=75.746ms
   after
   hold on F0003: 1068 offer+hold+cancel cycles, 4 clients: 27/s, p50 151.99ms, p99 200.01ms, max 243ms, 1068 over 50ms
   search on the leader: 61874 searches, 1 clients: 1547/s, p50 630µs, p99 1.06ms, max 13ms, 0 over 20ms
   leader wrote 24 checkpoints; last: peer=1 index=12297 bytes=631391+1306660 in=95.776ms
   each started with a copy; last: peer=1 index=12297 copy=10.78ms
   ~~~

   Over three runs of each:

   | | Before | After |
   |---|---|---|
   | Time the loop is blocked per checkpoint | 75–159 ms | 9.5–13 ms (the copy) |
   | Slowest search on the leader | 24–29 ms, 2–5 over 20 ms | 6–13 ms, none over 20 ms |
   | Hold p99, runs at the same speed | 268–273 ms | 200–205 ms |

   Throughput didn't move. In both builds, hold cycles ran at about 26 a second in some runs and about 50 in others, depending on which peer led and how the laptop's disk was doing that minute. Throughput is set by fsync, not by checkpoints, so compare tails, not rates.
4. **Done when:**
   1. The test passes, every existing test still passes under the race detector, and the gate passes.
   2. You've run a broken copy that clones the payments map with `maps.Clone` instead of copying each payment. In the reference's, the test failed:

      ~~~text
          background_test.go:59: background checkpoint at 4: payment for o1 is captured in the file
          background_test.go:62: inventory.json background 58a8afd62a3a…  in the loop 58a8afd62a3a…
          background_test.go:62: orders.json    background 5337c451225a…  in the loop 592143c07e11…
          background_test.go:64: the background checkpoint holds state from after its index
      --- FAIL: TestBackgroundCheckpointIsItsIndex (0.06s)
      ~~~

   3. Your `stall` numbers, before and after, from one session, and a note on what is still blocked and what it grows with.
5. **The trap to know about:** a copy that shares anything with the live state isn't a copy. A cloned map still points to the same `Payment` values, and the capture changes the payment in place, so the "index 4" file says `captured`, a state from index 5. A follower restoring it would start from a state no peer was ever in. The race detector didn't flag it in the test: the later entries finished before `Finish` started, so nothing ran at the same time. Comparing the file with one taken in the loop at the same index caught it. The orders were safe because lesson 02's `Image` already copies each order.
6. **Stretch goal:** the copy is now the stall, and it grows with the state. Measure `copy=` at the sizes lesson 02's `ckptcost` used (1 day and 8,000 orders, 3 days and 24,000), and say at what size you'd need a cheaper copy, and what kind: copy-on-write maps, or a child that forks.
7. **Hints:** lesson 02 (checkpoint files, the manifest, and why `Prune` keeps the previous checkpoint for a follower that may still be fetching it), and lesson 06 (the event loop, the checkpoint measurement, and the fix that made a follower skip an install it already has). In Rust, `#[derive(Clone)]` on `Inventory`, `std::thread::spawn` and `JoinHandle::is_finished`. In Go, capture the rest of the snapshot when the checkpoint starts, not when it finishes.

## Exercise 2: board passengers at a gate that's offline (about 4 hours)

1. **What you're doing:** letting a gate board passengers when its link to the reservation group is down. At check-in, any peer signs one boarding pass per seat with the airline's Ed25519 key. The gate checks a pass with the public key alone, records each boarding in its own journal, and tells the group when the link comes back. Two offline gates can board the same pass; reconciliation must report that, not hide it.
2. **The finished result:**
   - A `pass` package: `Sign(key, Pass)` returns `BODY.SIGNATURE`, both base64url, with the signature over the exact body bytes. `Verify(publicKey, token)` checks the signature **before** it decodes the body.
   - `GET /orders/{id}/passes` on every peer: one signed pass per seat of a `checked_in` order, and `409` for any other state. The seed comes from `METAD_PASS_SEED` in the environment, like lesson 05's ops token, because flags show in `ps`.
   - `gatescan keygen DIR`, `gatescan -key PUBLIC.hex -gate A -journal FILE scan TOKEN`, and `gatescan -gate A -journal FILE -peers A,B,C reconcile`. `scan` refuses a bad signature and a pass already in this gate's journal, and syncs the journal before it prints `boarded`. `reconcile` sends one `board` request per order and prints every refusal as a `CONFLICT`.
   - A test, `TestOnlyTheAirlinesKeySignsAPass`, and a `passes` mode in `lab/reservations.py`.
3. **A sample session,** from the reference's `passes` lab. A family of two checks in on two legs, and a follower signs their four passes. Gate A boards seat 1A, refuses the same pass again, and refuses a pass whose seat was edited. Then gate B, also offline, boards the same pass:

   ~~~text
   passes for o3, ticketed but not checked in: 409 passes are issued at check-in; the order is ticketed
   follower 3 signed 4 passes for o2 at applied 286
     exit 0: boarded o2 seat 1A on F0064 at gate A
     exit 1: gatescan: refused: o2 seat 1A on F0064 has already boarded at gate A
     exit 1: gatescan: refused: signature does not verify
     exit 0: boarded o2 seat 1A on F0064 at gate B
   reconciled o2: boarded
   gate A: 1 orders reconciled, 0 conflicts
   CONFLICT o2 boarded at gate B, but the group says: board is not allowed when the order is boarded
   gate B: 0 orders reconciled, 1 conflicts
   ~~~
4. **Done when:**
   1. The test refuses a pass with a changed seat, a damaged pass and a pass signed by another key, and the gate passes.
   2. The `passes` lab shows each line above: `409` before check-in, the repeat and the forgery refused, and the second gate's boarding reported as a conflict.
   3. You've run a broken copy whose `reconcile` uses `board-ORDER` as the request ID for every gate. In the reference's, both gates printed `reconciled o2: boarded` with 0 conflicts, and the lab failed with `the second gate's boarding of the same order was not reported`.
   4. Your note answers: why a public-key signature and not an HMAC shared with the gates; why every peer can sign, and why two peers sign the same pass with the same bytes; and what a signed pass can't stop (a screenshot shown at two gates), and how you would bound it.
5. **The trap to know about:** a request ID that's too broad hides a conflict. Lesson 01's receipts answer a retried request with its first answer. With one ID per order, the group took gate B's boarding for a retry of gate A's and answered `boarded` from the receipt, so nothing looked wrong. The ID must name who is asking as well as what they ask: `gate-B-o2` is a new request, and the group refuses it.
6. **Stretch goal:** put the leg's departure time in the pass and have the gate refuse it after departure. Then rotate the key: add a key ID to the pass, give the gate two public keys, and show a pass signed with the retired key is refused once its flights have left.
7. **Hints:** lesson 01 (the `board` request, order states, and receipts that answer retries), lesson 03 (the payment provider's idempotency key, the same idea from the other side), and lesson 05 (the ops token read from the environment). In Go, `crypto/ed25519` (`NewKeyFromSeed`, `Sign`, `Verify`) and `base64.RawURLEncoding`.

## Exercise 3: let the leader send before its own save (about 3 hours)

1. **What you're doing:** taking one fsync off every commit. Today each turn of the loop saves, then sends. So a commit waits for the leader's fsync, then a follower's fsync, one after the other. The leader's appends don't depend on anything in its unsaved batch, so it can send them first, and both disks write at the same time. Two rules keep this safe. Only the leader's appends and installs go early; a follower's reply and a vote still wait for their own save. And the leader counts itself toward a majority only for entries on its own disk.
2. **The finished result:**
   - In `raft`, `Ready` gains `Early`, the leader's `Append` and `Install` messages, and `Through`, the last log index once `Save` is on disk. `Node.Saved(index)` records what is on disk and, on a leader, tries to commit. `tryCommit` counts the leader at `min(lastIndex, saved)`, not at `lastIndex`. Cutting the log or installing a snapshot lowers `saved`.
   - Both drivers, the cluster in `internal/cluster` and the runtime, send `Early`, save, call `Saved(ready.Through)`, then send `Messages` and anything `Saved` produced. The cluster gets a new crash point between the early send and the save.
   - A test, `TestLeaderCountsOnlyWhatItSaved`, in which a follower answers before the leader has saved.
   - A `latency` mode in `lab/reservations.py`: hold cycles with 1 client, then with 8.
3. **A sample session,** from the reference:

   ~~~bash
   go test -count=1 -v -run TestLeaderCountsOnlyWhatItSaved ./internal/raft
   ~~~

   ~~~text
   === RUN   TestLeaderCountsOnlyWhatItSaved
       early_test.go:16: proposed index 2: 2 appends to send early, 0 messages after the save
       early_test.go:26: peer 2 has index 2 on disk, the leader doesn't yet: commit stays at 1
       early_test.go:30: leader saved through 2: applied 1 entries
   --- PASS: TestLeaderCountsOnlyWhatItSaved (0.00s)
   PASS
   ~~~

   The `latency` lab, before and after, alternating in one session:

   ~~~text
   before  hold, 1 client:  400 offer+hold+cancel cycles, 1 clients: 42/s, p50 22.33ms, p99 39.35ms, max 66ms
   after   hold, 1 client:  400 offer+hold+cancel cycles, 1 clients: 56/s, p50 17.36ms, p99 29.89ms, max 64ms
   before  hold, 1 client:  400 offer+hold+cancel cycles, 1 clients: 44/s, p50 22.19ms, p99 35.07ms, max 62ms
   after   hold, 1 client:  400 offer+hold+cancel cycles, 1 clients: 55/s, p50 17.61ms, p99 29.94ms, max 57ms
   ~~~

   One client waits for every entry, so it gains: p50 fell from about 22 ms to about 17.5 ms per cycle of three entries. With 8 clients the runs varied more than the change did (65–97 cycles a second after, 44–89 before), because group commit already shares one fsync among several entries.
4. **Done when:**
   1. The test passes, the 300-seed crash search from Storage 02 lesson 07 still finds no violation with the new crash point, `TestSearchFindsReplyBeforeSave` still finds its planted mistake, and the gate passes.
   2. You've run a broken copy whose `tryCommit` still counts the leader at `lastIndex`. In the reference's, the test failed with `index 2 committed with one copy on disk`.
   3. Your `latency` numbers before and after, from one session, and a note that explains why the 1-client case gains and the 8-client case barely does.
5. **The trap to know about:** the crash search did **not** catch the broken copy. Both drivers save before they read the next message, so an answer can't arrive before the leader's own save, and the bad count never matters there. Make the save asynchronous, or put the leader's disk on a slow device, and it does matter. Then index 2 commits with one copy on disk, the leader crashes before saving, and the other follower can be elected without it. The unit test plays that order directly, which is why the exercise asks for it. If `TestFigureEight` fails after your change, that's the same rule: it builds a leader by hand, so call `n.Saved(n.lastIndex())` once its log is set up.
6. **Stretch goal:** make the leader's save truly concurrent. Hand the batch to a writer goroutine, keep stepping messages while it runs, and call `Saved` when the writer reports back. Then add a delayed-save option to the cluster and check that the crash search now catches the broken copy.
7. **Hints:** Storage 02 lesson 03 (save before send) and lesson 07 (the search with crash points between saving and sending), and this capstone's lesson 06 (the loop, group commit and `Saves` counters). Section 10.2.1 of the Raft dissertation describes the same optimisation.

Compare your work with the [reference evidence](evidence/README.md) for the capstone itself.
