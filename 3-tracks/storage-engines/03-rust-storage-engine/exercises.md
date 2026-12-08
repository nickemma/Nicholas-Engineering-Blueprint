# A Rust storage engine · Exercises

This page has three exercises, and none has solution code. All of them change or measure the engine you built, so work on a branch and keep `main` as the lessons left it:

~~~bash
git switch -c extend/storage-engine
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes. Predict each result before you run it.

## Exercise 1: merge only the runs you choose (about 6 hours)

1. **What you're building:** `Store::compact_runs(ids)`, a compaction of a chosen subset of runs that leaves the others alone. Real engines do this to bound how much one merge rewrites. It's lesson 06's merge with one new danger: a run you didn't choose can still hold an older version of a key the chosen runs delete.
2. **The finished result:**
   - `compact_runs` merges only the named runs into one new run, publishes a manifest that keeps the other runs, and refuses an empty list or an ID that isn't a published run.
   - **The tombstone rule.** Lesson 06's full merge drops a tombstone at or below the oldest pinned snapshot, because every older version is in the merge with it. Here, a tombstone is kept while any run **outside** the merge still holds an older version of its key.
   - Pinned readers are unaffected, exactly as in lesson 06.
3. **A sample session,** from the reference tests, on three runs: run 1 holds `k = old`, run 2 holds `k = newer` and `m`, and run 3 deletes `k` and writes `m` and `z`. The merge takes runs 2 and 3:

   ~~~text
   $ cargo test --test partial -- --nocapture --test-threads 1
   merged runs [2, 3] of [1, 2, 3]: 5 versions in, 3 kept, 289 bytes in, 151 bytes out
   reopened with runs [1, 4]: k is still deleted
   pinned before the delete: k = newer; current: k absent
   bytes rewritten: selected 289 of 425, full 425
   ~~~

   Of the five versions in, the merge kept `m`'s newest, `z`, and the tombstone for `k`, because run 1 still has `k = old`.
4. **Done when:**
   1. Your tests check current reads, a reader pinned **before** the delete, and a reopened store, against a model of what each should see, for point reads and a range scan.
   2. A scratch copy that drops the tombstone, as the full merge does, fails your test. In the reference run, `get(k)` returned `old` again.
   3. Your note compares the bytes rewritten with a full merge of the same runs, and says what the selected merge leaves for later.
5. **Stretch goal:** once run 1 has been merged too, the tombstone can finally go. Show it going, and decide who notices that it can.
6. **Hints:** lesson 06 (the merge, the horizon, and why a full merge may drop tombstones) and lesson 03 (the manifest lists runs in ascending order, so the new run goes last). Reads already choose the newest visible version by sequence number across every run, so the runs you keep don't need reordering. To ask whether an unselected run has an older version of a key, the point lookup from lesson 04 already does the work.

## Exercise 2: measure how key placement changes read cost (about 3 hours)

1. **What you're doing:** finding out when the Bloom filter saves work, and when the index has already done the job.
2. **The finished result:** a test that builds a run of 1,024 distinct keys (the even numbers below 2,048), and probes it with two sets of 1,024 absent keys: odd numbers, which fall **between** existing keys, and numbers from 4,096 up, **outside** the run's range. Each probe runs with and without the filter, and must give the same answer. Then it builds the same keys with four versions each, and compares filter size and compaction output. Expose each run's filter size from the store, for this.
3. **A sample session,** from the reference run:

   ~~~text
   between existing keys: 1024 absent queries; block reads 960 without the filter, 8 with; 8 filter positives, every one ending without a match
   outside the key range: 1024 absent queries; block reads 0 without the filter, 0 with; 11 filter positives, every one ending without a match
   1024 keys x 1 versions: filter 1280 bytes; compaction 1024 -> 1024 versions, 27684 -> 27684 bytes; filter after 1280 bytes
   1024 keys x 4 versions: filter 5120 bytes; compaction 4096 -> 1024 versions, 110628 -> 27684 bytes; filter after 1280 bytes
   ~~~

   Between existing keys, the filter cut block reads from 960 to 8. Outside the range it saved nothing: the block index already knew no block could hold those keys. The filter still said "maybe" 11 times, and each ended at the index without reading a block.
4. **Done when:**
   1. Your test asserts that every absent key stays absent with and without the filter, and prints the counts above.
   2. Your note explains why only 960 of the 1,024 between-keys probes read a block without the filter, and why a positive filter answer can end in an index miss.
   3. It explains why four versions per key made the filter four times larger for the same keys, what that does to the false-positive rate if you sized it by distinct keys instead, and why compaction brought it back.
5. **Stretch goal:** size the filter by distinct keys in each run, and measure the false positives again for both fixtures.
6. **Hints:** lesson 04 (the filter, its probe count and its sizing, and `get_with_stats`) and lesson 03 (the block index, and how a point lookup picks blocks). Each version written before a flush is an entry in the run.

## Exercise 3: reopen after retiring every version (about 2 hours)

1. **What you're doing:** crashing a compaction that leaves **no** runs at all, on each side of the manifest's publication, and checking that the store remembers where its sequence numbers had got to.
2. **The finished result:** a timeline in your write-up for each crash, with your prediction, the files before and after reopening, the state, and the reads. Build the CLI with `--features fault-injection` and use lesson 07's `LSM_PAUSE_AT` to stop the compaction at `before-manifest` and at `manifest-published`, then kill it with `SIGKILL`.
3. **A sample session,** from the reference run. `crash DIR POINT` runs `compact` with `LSM_PAUSE_AT=POINT` and kills it when it pauses:

   ~~~text
   $ lsm db put 6b 76
   ok 1
   $ lsm db delete 6b
   ok 2
   $ lsm db flush
   flushed 2
   $ lsm db state
   sequence=2 covered=2 generation=1 wal=1 runs=1 trimmed=0
   $ crash db before-manifest
   paused before-manifest
   $ ls db
   LOCK
   MANIFEST
   MANIFEST.next
   run-00000000000000000001
   wal-00000000000000000001
   $ lsm db state
   sequence=2 covered=2 generation=1 wal=1 runs=1 trimmed=0
   $ lsm db get 6b
   absent
   $ lsm db put 6b 7632
   ok 3
   ~~~

   And on a second store, killed at `manifest-published` instead:

   ~~~text
   $ crash db2 manifest-published
   paused manifest-published
   $ ls db2
   LOCK
   MANIFEST
   run-00000000000000000001
   wal-00000000000000000001
   $ lsm db2 state
   sequence=2 covered=2 generation=2 wal=1 runs= trimmed=0
   $ ls db2
   LOCK
   MANIFEST
   wal-00000000000000000001
   $ lsm db2 get 6b
   absent
   $ lsm db2 put 6b 7632
   ok 3
   ~~~

   Before publication, reopening threw away the unfinished `MANIFEST.next` and kept generation 1 with its run. After it, generation 2 had no runs, and reopening deleted the run the new manifest no longer listed. Either way the next write got sequence 3.
4. **Done when:**
   1. Your write-up has your prediction of generation, active WAL, watermark and runs for each crash, written before you looked, beside what you saw.
   2. It keeps the old and new manifests' contents beside the timeline.
   3. It answers: with no runs and an empty WAL, where did sequence 3 come from? What would go wrong if the engine worked out its next sequence from the highest one in its runs?
5. **Stretch goal:** repeat at `outputs-synced` and `after-cleanup`, and say which of the four crash points leave a file that reopening must delete.
6. **Hints:** lesson 07 (the pause points, the crash driver, and what reopening cleans up) and lesson 03 (the manifest's fields, and publishing by rename). In Bash, start the paused command in the background, wait until its output says `paused`, then `kill -9` it.
