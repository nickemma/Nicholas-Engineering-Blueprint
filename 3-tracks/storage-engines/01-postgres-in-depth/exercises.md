# Postgres in depth · Exercises

This page has two exercises, and neither has solution code. Both are optional practice. The module is done when [the gate](gate/README.md) passes.

## Exercise 1: a reservation maintenance queue (about 8 hours)

1. **What you're building:** a separate project that releases expired room holds, using every lesson in this module on one schema: an invariant that snapshot isolation breaks, a query plan you change with evidence, a claim that doesn't wait on another worker's lock, and a lease that a paused worker can't complete late.
2. **The finished result:**
   - **The schema.** Rooms belong to a group, and every group must keep at least one usable room. A reservation holds a room until it expires. The maintenance queue claims an expired hold with a lease and an attempt token that only grows, and releasing it writes one durable effect row naming the accepted attempt.
   - **A fixture** of 50,000 reservations, almost all already released: every 500th is still held, so the due work is a needle in a large table.
   - **Live Go tests** against a disposable PostgreSQL 17, like the lessons', with a 400 ms `lock_timeout`, that log what they saw:
     - Two transactions each take a different room of the same two-room group out of use, after each checks that another room stays usable. Under Repeatable Read both commit and the group has none. Under Serializable one fails with SQLSTATE `40001`, and retrying it from the start refuses.
     - The due-work query (held, expired, oldest first, 16 rows) returns the **same ordered IDs** before and after you add an index for it, and the test records each plan's shape, its shared buffer accesses, and the index's heap fetches.
     - Worker A claims a due hold and keeps its transaction open; worker B claims a different one at once. In a variant without `SKIP LOCKED`, B waits on A's row lock until `lock_timeout` ends it.
     - A's lease expires, the reaper puts the hold back, and a new claim gets the next token. A completion with A's old token is refused, the new one is accepted, a repeat is refused, and there's exactly one effect, naming the new attempt.
3. **A sample session,** the reference run's test log:

   ~~~text
   invariant_test.go:32: repeatable read: both retirements committed; group g1 has 0 usable rooms
   invariant_test.go:50: serializable: second commit failed with SQLSTATE 40001; the retry refused; group g1 has 1 usable room
   plan_test.go:96: same 16 ids before and after: first 500, last 8000
   plan_test.go:97: before: Limit > Sort > Seq Scan; shared hit 468, read 0
   plan_test.go:98: after:  Limit > Index Only Scan using reservation_due; shared hit 2, read 0; heap fetches 0
   queue_test.go:39: skip locked: A holds 500 open; B claimed 1000 after 10ms
   queue_test.go:44: without skip locked: A holds 500 open; B failed after 400ms with SQLSTATE 55P03 (lock_timeout)
   queue_test.go:78: lease: 500 reclaimed with token 2; token 1 refused, token 2 accepted once; 1 effect, attempt 2
   ~~~

   A partial index on the held rows' expiry and ID took the query from reading all 468 pages to 2, and, after a `VACUUM`, answered it from the index alone with no heap fetches. Your page counts depend on your rows; the shape shouldn't.
4. **Done when:**
   1. Your tests log the same outcomes, and `go test -race` passes against a fresh database each run.
   2. The serializable case retries in a **new** transaction, from the first statement, and your note says why continuing the failed one can't work.
   3. You've saved both plans and can say which node changed, what the buffer counts measured, and why heap fetches can be non-zero right after rows change.
   4. Two scratch copies fail your tests: one whose claim drops `SKIP LOCKED`, and one whose completion doesn't check the attempt token. In the reference run, the second accepted the **stale** completion and then refused the live worker's.
5. **Stretch goal:** run four workers against 100 due holds and show every hold released exactly once, with the effect rows as the evidence.
6. **Hints:** lessons 01 (write skew and the Serializable retry), 02 (the plan as JSON, and comparing IDs), and 04 (claim, reap and fenced completion). `VACUUM` can't run inside a transaction, and a string of several statements sent in one `Exec` is one implicit transaction, so run it as a statement of its own.

## Exercise 2: reconcile two restore targets (about 4 hours)

1. **What you're doing:** restoring one database two ways, to two different points, and finding out exactly what each lost. Restoring is only half of recovery; the other half is knowing which committed work you must account for before writes reopen.
2. **The finished result:** a drill script that starts its own PostgreSQL with WAL archiving, as the gate does, and then:
   - commits orders one at a time, and after each commit appends its ID to an **inventory** file outside the database, standing in for what callers were told succeeded;
   - takes a logical snapshot with `pg_dump` and a physical base backup, then commits a second order, creates a named restore point, and commits a third;
   - restores the snapshot into a fresh database, and recovers the base backup to the named point on a separate port, timing each;
   - prints, for each restore, the point it reached, how long it took, the orders present, and the inventory's orders that are missing.
3. **A sample session,** from the reference run:

   ~~~text
   $ python3 restore_drill.py inventory.txt
   inventory: order-1 order-2 order-3 (3 committed)
   logical restore: snapshot of 08:34:46.695 UTC; ready in 0.61 s
     present: order-1
     missing: order-2 order-3  <- reconcile before reopening writes
   point-in-time recovery: restore point 'drill_target' at LSN 0/40001E8; ready in 1.56 s
     present: order-1 order-2
     missing: order-3  <- reconcile before reopening writes
   original server still has: order-1 order-2 order-3
   ~~~
4. **Done when:**
   1. Your drill prints the same sets: the snapshot has only the first order, the recovery has the first two, and the inventory has all three.
   2. Your note gives each restore's recovery point and time, and, for every missing order, how you'd find out what happened to it and who to tell, before reopening writes.
   3. It answers: the inventory is written **after** each commit. What does it get wrong if the drill crashes between the two, and which way round would you rather be wrong?
5. **Stretch goal:** recover to a time instead of a name (`recovery_target_time`), half-way between the second and third orders, and show which orders that includes. Why is a named point easier to trust?
6. **Hints:** lessons 05 (`pg_dump` and `pg_restore`, and a fresh database for the restore) and 06 (the base backup, archived WAL, `recovery.signal`, and starting the recovered copy on its own port and socket). Switch to a new WAL segment and wait for it to be archived before you recover, or the recovery has nothing to replay.

## Additional practice

[ledger, a money-transfer service](exercise-ledger.md)
