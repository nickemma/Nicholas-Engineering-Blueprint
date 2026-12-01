# Event streams · Exercises

This page has two parts, and neither has solution code.

- **Extend what you built.** You add a new kind of event and a comparison command to the code you typed in lessons 01–05, without step-by-step help.
- **Two new exercises:** a warehouse inventory built from scratch with the same patterns, and a deliberately failing projector.

Both parts are optional practice. The unit is done when [the gate](gate/README.md) passes. Do the extensions **on a branch** (`git switch -c extend/event-streams`), and switch back to your lesson code before you start a module that continues from it, such as Storage 04.

## Extend what you built

**Time:** about 4 hours for extension 1 and 2 for extension 2.

Each extension says what the finished program must do, not how to write it. Everything it needs was taught in lessons 01–05. The hints are folded away: open one only when you're stuck. The first hint says where to look, and the second names the idea. There's no checker script for this unit: you prove it works with your own tests and a captured session, the way you would at work. The lessons' gate must still pass on your branch.

### Extension 1: a `job-cancelled` event

1. **What you're adding:** a second kind of event. `cancel` records that a job's earlier event was cancelled, and the projector takes it off that job's count.
2. **The finished result:**

   | Command | Result |
   |---|---|
   | `streams cancel -id ID -job JOB` | Records a `job-cancelled` event, version 1, through the same outbox. Prints nothing; exit 0 |
   | the same `cancel` again | A harmless repeat: exit 0, and still one outbox row |
   | `cancel` with an ID already used by a `record` for the same job | Refused: `event ID already belongs to a different kind of event`, exit 1, nothing written |
   | `project`, on a `job-cancelled` record | Subtracts 1 from that job's count, never going below 0 |

   - The consumer accepts both kinds, `job-recorded` and `job-cancelled`, at version 1, and still refuses any other kind or version.
   - **A repeat is still a repeat.** A cancel delivered twice, as a relay duplicate or a reread, subtracts once.
   - A job whose count reaches 0 still appears in `snapshot`, as `0`.
   - The lessons' gate still passes: nothing about `job-recorded` events changes.
3. **A sample session.** It starts from a fresh lab: three `record`s (`job-a` twice, `job-b` once), relayed and projected into `live`. Then:

   ~~~text
   $ ./streams snapshot -group live
   {"job-a":2,"job-b":1}
   $ ./streams cancel -id event-4 -job job-a
   $ ./streams cancel -id event-5 -job job-b
   $ ./streams cancel -id event-6 -job job-b
   $ ./streams relay -crash
   published job=job-a partition=1 offset=2
   $ ./streams relay -limit 10
   published job=job-a partition=1 offset=3
   published job=job-b partition=0 offset=1
   published job=job-b partition=0 offset=2
   $ ./streams project -group live -limit 4
   received id=event-5 partition=0 offset=1 applied=true
   received id=event-6 partition=0 offset=2 applied=true
   received id=event-4 partition=1 offset=2 applied=true
   received id=event-4 partition=1 offset=3 applied=false
   $ ./streams snapshot -group live
   {"job-a":1,"job-b":0}
   $ ./streams record -id event-7 -job job-c
   $ ./streams cancel -id event-7 -job job-c; echo "exit $?"
   event ID already belongs to a different kind of event
   exit 1
   ~~~

   `job-b` was cancelled twice but counted once, so it stops at 0. The relay's duplicate cancel for `job-a` (offset 3) changed nothing. Your partition numbers and the order between partitions can differ.
4. **Tests you write:** unit tests in `internal/event` for both kinds and for a refused unknown kind. Then a captured live session like the one above, showing a duplicated cancel, a count held at 0, and the refused reuse.
5. **Done when:** every row of the table holds in your session, a rebuild into a fresh group gives the same counts as `live`, and `SWITCHYARD_STREAMS_LIVE=1` gate runs pass.
6. **Stretch goal:** instead of "never below 0", refuse a cancel for a job with nothing to cancel. Where can that be decided: in the writer, in the projector, or neither? What happens to the inbox and the offset when the projector refuses a record?

<details>
<summary>Hint 1: where to look</summary>

Lesson 01's `validate` decides which kinds a consumer accepts. Lesson 02's `Record` decides what counts as a repeat, and it only compares the job, so look at what else is stored for an event. Lesson 04's `Apply` is where the count changes.

</details>

<details>
<summary>Hint 2: the ideas</summary>

The inbox claim doesn't care what kind of event it's claiming, so deduplication comes for free. The repeat check in the writer does need to know the kind: without it, a cancel that reuses a recorded event's ID looks like a harmless repeat, returns success and is never published. That's lesson 02's lost event in a new form. The full event, kind included, is already stored in the outbox row. For "never below 0", PostgreSQL has a function that returns the larger of two values.

</details>

### Extension 2: `compare`, a rebuild check

1. **What you're adding:** lesson 05 compared the live and rebuilt counts by eye. `compare` does it for you, so a script or CI job can check a rebuild.
2. **The finished result:**
   - `streams compare -group A -against B` reads both projections from PostgreSQL. It needs no Kafka.
   - If every job has the same count in both, it prints `equal: N jobs` (N counts every job in either projection) and exits 0.
   - Otherwise it prints one line per job that differs, `JOB: A=COUNT B=COUNT`, sorted by job, and exits 1. A job missing from one side counts as 0 there.
   - `-against` missing, invalid, or the same as `-group` prints a reason and exits 1.
3. **A sample session,** after extension 1's session and a rebuild into `rebuild`:

   ~~~text
   $ ./streams compare -group live -against rebuild
   equal: 2 jobs
   $ psql -c "UPDATE job_counts SET total = 5 WHERE projection = 'rebuild' AND job_id = 'job-a'"
   UPDATE 1
   $ ./streams compare -group live -against rebuild; echo "exit $?"
   job-a: live=1 rebuild=5
   exit 1
   $ ./streams compare -group live -against live; echo "exit $?"
   compare needs -against with a different valid name
   exit 1
   ~~~

4. **Tests you write:** a test for the comparison logic on plain maps: equal, a different count, a job on one side only, and the sort order. Keep it separate from the database code so it needs no containers.
5. **Done when:** the session above behaves the same on your lab, and the test passes with `go test -race`.
6. **Stretch goal:** `compare -against` a projection that doesn't exist yet should say so, rather than reporting every job as different. How can `compare` tell "no rows" from "all zeros"?

<details>
<summary>Hint 1: where to look</summary>

Lesson 04's `Snapshot` already reads one projection into a map. Foundations 03 lessons 04 and 11 cover reading map keys in sorted order.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Collect the jobs from both maps into one set, sort it, and compare per job. Reading a missing key from a Go map gives 0, which is exactly the rule for a job on one side only. Return the differences from a plain function, and let the command decide the exit code.

</details>

## Exercise 1: a warehouse inventory (about 8 hours)

1. **What you're building:** a new application, in a new module, that records stock movements and keeps a balance per product. It uses every pattern from this unit on a different problem. A balance is a sum, not a count, so a double-applied movement is a wrong balance, not just a wrong total.
2. **The finished result:**
   - A movement has a stable ID, a SKU (product code) and a signed, nonzero quantity: `+10` is a receipt and `-3` a withdrawal. Quantities are at most 1,000,000 either way.
   - `inventory move -id ID -sku SKU -qty N` writes the movement and its outbox row in one transaction. Repeating it exactly is harmless. Reusing an ID with a different SKU **or quantity** is refused with `movement ID already belongs to a different movement`, exit 1, and the original is untouched.
   - The SKU is the Kafka key, so one product's movements stay in order.
   - `relay`, `project -group G` and `-limit`/`-crash` behave as in the lessons. Relay crashes exit 70 and projector crashes exit 71, at the same boundaries.
   - `balances -group G` prints the balances as JSON.
   - A fresh group rebuilds the same balances from the retained log.
3. **A sample session,** on a fresh lab with the topic `warehouse-movements`:

   ~~~text
   $ ./inventory init
   $ ./inventory move -id m1 -sku sku-1 -qty 10
   $ ./inventory move -id m2 -sku sku-1 -qty -3
   $ ./inventory move -id m3 -sku sku-2 -qty 4
   $ ./inventory move -id m2 -sku sku-1 -qty -30; echo "exit $?"
   movement ID already belongs to a different movement
   exit 1
   $ ./inventory move -id m4 -sku sku-2 -qty 0; echo "exit $?"
   quantity must be nonzero and at most 1000000 either way
   exit 1
   $ ./inventory relay
   published sku=sku-1 partition=1 offset=0
   $ ./inventory relay -crash; echo "exit $?"
   published sku=sku-1 partition=1 offset=1
   exit 70
   $ ./inventory relay -limit 10
   published sku=sku-1 partition=1 offset=2
   published sku=sku-2 partition=1 offset=3
   $ ./inventory project -group live -limit 3 -crash; echo "exit $?"
   received id=m1 partition=1 offset=0 applied=true
   exit 71
   $ ./inventory project -group live -limit 4
   received id=m1 partition=1 offset=0 applied=false
   received id=m2 partition=1 offset=1 applied=true
   received id=m2 partition=1 offset=2 applied=false
   received id=m3 partition=1 offset=3 applied=true
   $ ./inventory balances -group live
   {"sku-1":7,"sku-2":4}
   $ ./inventory project -group rebuild -limit 4
   received id=m1 partition=1 offset=0 applied=true
   received id=m2 partition=1 offset=1 applied=true
   received id=m2 partition=1 offset=2 applied=false
   received id=m3 partition=1 offset=3 applied=true
   $ ./inventory balances -group rebuild
   {"sku-1":7,"sku-2":4}
   ~~~

   Here both SKUs happened to hash to partition 1; yours may not. The relay's duplicate is the withdrawal `m2`, at offsets 1 and 2, applied once.
4. **Done when:**
   1. Your session shows the same balances, 7 and 4, live and rebuilt.
   2. It shows a relay duplicate of a **withdrawal** (two offsets, applied once) and a projector reread (the same offset, `applied=false`).
   3. Unit tests cover the movement format, including quantity 0 and the limits.
   4. Your README records, for the rebuild, how many raw records were read and how many distinct movements were applied.
5. **Stretch goal:** refuse a withdrawal that would take a balance below zero. Decide where that check belongs, given that the writer doesn't know the balance and the projector can't refuse without stopping. Write down the trade-off you chose.
6. **Hints:** start from your lesson code in a new directory, and change the event first (lesson 01), then the writer's repeat check (lesson 02: what does "the same movement" mean now?), then the projector (lesson 04: add the quantity instead of 1).

## Exercise 2: a projector transaction that fails (about 1 hour)

1. **What you're doing:** proving that a failed projector transaction leaves *nothing* behind: no inbox claim, no count, no committed offset. A retry must then apply the event normally.
2. **The finished result:** with your lesson code, in a fresh lab:
   - Record and relay two events for `job-a`.
   - Add a PostgreSQL check constraint to `job_counts` that refuses a total of 2 or more.
   - Run `project -group live -limit 2`. The first record applies; the second fails with the constraint's error, and the command exits 1.
   - The inbox holds only the first event, the count is 1, and the group's committed offset for that partition is 1: the failed record's position.
   - Drop the constraint and run `project -group live -limit 1`. The same record, at the same offset, is applied, and the count becomes 2.
3. **What the failure looks like:**

   ~~~text
   $ ./streams project -group live -limit 2; echo "exit $?"
   received id=event-1 partition=1 offset=0 applied=true
   partition 1 offset 1: ERROR: new row for relation "job_counts" violates check constraint "lab_cap" (SQLSTATE 23514)
   exit 1
   ~~~

4. **Done when:** you've captured the inbox rows, the count and the group's offsets **between** the failure and the retry, and they show nothing from the failed record. Then the retry's output shows the same offset applied.
5. **Hints:** lesson 04's `kafka-consumer-groups.sh --describe` shows committed offsets. Lesson 02's forced rollback is the same trick on the writer's side.
