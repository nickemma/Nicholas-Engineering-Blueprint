# Exercises: messaging and resilience

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to the worker, without step-by-step help.
- **Investigations and a new project:** three investigations of the worker you built, and hookshot, a webhook delivery service.

All of it is optional practice. The unit is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 4 hours for Extension 1 and 3 hours for Extension 2.

Each extension says what the finished worker must do, not how to write it. Everything it needs was taught in this unit or earlier, and the hints name the few library pieces that weren't. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker: you prove it works with your own tests, your own session and the unit's gate.

Work on a branch, so your code stays exactly as the lessons left it:

~~~bash
cd ~/blueprint/messaging
git switch -c extend/messaging
~~~

When you're done, commit there and `git switch main`.

### Extension 1: back off without holding up the queue (after lesson 04)

1. **What you're adding:** lesson 04's rule is "never let a poison message block the queue behind it", but the worker you built does exactly that, in a small way. After a temporary failure it requeues the command and sleeps 300 ms. With a prefetch of 1, the whole worker waits, and the requeued command comes straight back to the front. So one stuck job holds up every good command behind it, and its repeated failures can open the storage breaker for the others too. You'll park failed commands in delay queues instead, with longer waits each time, so the worker moves straight on to the next command.
2. **The finished result:**
   - The worker declares three delay queues, `switchyard.retry.1` to `switchyard.retry.3`, holding a message for 200, 400 and 800 ms. When a message's time is up, the broker moves it back onto the command queue.
   - On a temporary failure, the worker publishes a copy of the command to the next delay queue, with a header counting its attempts and one giving the reason, waits for the broker to confirm it, and only then acknowledges the original. It no longer sleeps.
   - After the fourth failed attempt, the command goes to `switchyard.dead` instead, with the same two headers, and the worker logs `dead-lettered after 4 attempts:` and the reason.
   - If the copy can't be published, the worker falls back to lesson 04's requeue, so a command is never lost.
   - Permanent failures still go straight to the dead-letter queue. The command queue keeps its delivery limit: a command that kills the worker every time never reaches your counter, and the broker's limit still ends that loop.
3. **A sample session:** a worker started with `-refuse-job job-stuck`, the stuck command sent first, then 20 good ones, timing how long until all 20 are recorded. First, the lessons' code:

   ~~~text
   20 good commands recorded after 1.760387840 s
   worker receiving
   delivery 2: lab storage fault
   delivery 2: lab storage fault
   delivery 2: dependency circuit open
   delivery 2: lab storage fault
   delivery 2: dependency circuit open
   acknowledged command (redelivered=true)
   acknowledged command (redelivered=false)
   ~~~

   (18 more acknowledgements follow.) The stuck job comes back five times before any good command gets a turn, and it opens the storage breaker on the way. With your extension, the worker log reads:

   ~~~text
   20 good commands recorded after .561977779 s
   worker receiving
   delivery 2: lab storage fault
   retry 1 in 200ms
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   delivery 2: lab storage fault
   retry 2 in 400ms
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   acknowledged command (redelivered=false)
   delivery 2: lab storage fault
   retry 3 in 800ms
   delivery 2: lab storage fault
   dead-lettered after 4 attempts: lab storage fault
   ~~~

   The good commands are done while the stuck one waits. Your times will differ (two runs here gave 1.84 and 1.76 s before, 0.49 and 0.56 s after), but the order shouldn't.
4. **Tests you write:** a unit test for the decision "where does a command that just failed go next": no count goes to the first delay queue, then the second and third, then the dead-letter queue; a count that's missing, negative or not a number counts as none. Then a script you can rerun against a fresh lab, as the gate's `live.py` is, that runs the session above and checks that at least one good command is acknowledged before the stuck job's second failure, that all 20 effects are recorded, and that exactly one dead letter arrives, after 4 attempts. Check that the script fails against the lessons' code, and against a scratch copy that never counts attempts.
5. **Done when:** your test and script pass, `gofmt -l .` prints nothing, `go vet ./...` is clean, and the unit's live gate passes. The gate's retry check still says the quorum queue's budget was exhausted. With your extension, the delay queues are what counts the attempts, and the check passes because the command still reaches the dead-letter queue.
6. **Stretch goals:**
   - Why three delay queues, and not one queue where each message carries its own expiry? Try it, with a 800 ms message ahead of a 200 ms one, and explain what you see.
   - Add jitter to the delays, and explain what it prevents when a thousand commands fail at the same moment.

<details>
<summary>Hint 1: where to look</summary>

Lesson 04 declared the command queue with arguments that send its dead letters to another queue: a delay queue is declared the same way, pointing back at the command queue. Lesson 02's publisher waits for the broker's confirmation. The worker's loop in lesson 03 is where `Retry` turns into a requeue and a sleep.

</details>

<details>
<summary>Hint 2: the ideas</summary>

A queue argument `x-message-ttl` (in milliseconds) expires every message after that long, and with `x-dead-letter-exchange` set to `""` and `x-dead-letter-routing-key` set to the command queue, an expired message goes back there. `amqp.Publishing` has a `Headers` field, an `amqp.Table`, and each delivery has `Headers` too. Read the count as an `int32`. Publish the copy and wait for its confirmation before you acknowledge the original: if the worker dies in between, the command is delivered twice, and lesson 03's idempotent effect makes that harmless.

</details>

### Extension 2: finish what you started on SIGTERM (after lesson 06)

1. **What you're adding:** every deploy stops the worker with `SIGTERM`. Today, that signal cancels the context of the command in progress, so the worker abandons it mid-transaction, exits at once, and the next worker gets it as a redelivery. Lesson 03's idempotency keeps the result correct, but the work is wasted, and a worker stopped between commit and publish leaves the completion event to a later worker. Core 01's server drained its requests before exiting. You'll make the worker do the same: stop taking new commands, finish the one in hand within a grace period, and give it back if it can't.
2. **The finished result:**
   - `messages work -grace D` (5 s if you leave it out) sets the grace period.
   - On `SIGTERM` or `Ctrl+C`, the worker stops receiving new commands at once, and logs that it's stopping.
   - A command in progress keeps going, with its own deadline, and is acknowledged as usual. The worker then logs `stopped` and exits 0.
   - If the command is still in progress when the grace period runs out, the worker cancels it. It goes back to the queue (with Extension 1, through the first delay queue) for another worker, and the worker exits 0. The worker never waits longer than the grace period for the command in progress.
   - An idle worker exits at once.
3. **A sample session:** a worker processing a command whose `INSERT` waits on a table another session has locked for 3 s, sent `SIGTERM` half a second in, then a replacement worker. First, the lessons' code:

   ~~~text
   worker exited 0 after .010 s
   worker receiving
   delivery 2: context canceled
   replacement:
   worker receiving
   acknowledged command (redelivered=true)
   effects: 1
   events: 1
   ~~~

   With your extension:

   ~~~text
   worker exited 0 after 2.14 s
   worker receiving
   stopping: no new deliveries; finishing the one in progress within 5s
   acknowledged command (redelivered=false)
   stopped
   replacement:
   worker receiving
   stopped: nothing in progress
   effects: 1
   events: 1
   ~~~

   And with the table locked for 6 s and `-grace 1s`, the worker gives up on time, and the replacement finishes the command:

   ~~~text
   worker exited 0 after 1.02 s
   worker receiving
   stopping: no new deliveries; finishing the one in progress within 1s
   delivery 2: context canceled
   retry 1 in 200ms
   stopped
   replacement:
   worker receiving
   acknowledged command (redelivered=false)
   stopped: nothing in progress
   effects: 1
   events: 1
   ~~~

   To hold the lock, run `BEGIN; LOCK TABLE delivery_effects; SELECT pg_sleep(3); COMMIT;` in `psql` in the PostgreSQL container, then send the command.
4. **Tests you write:** add both runs above to your rerunnable script, and check: within the grace period, the worker exits 0, its log shows the command acknowledged, and the replacement acknowledges nothing, with one effect and one event; past the grace period, the worker exits within the grace period plus a little, and the replacement does the command once. Check that the script fails against the lessons' code, against a scratch copy where the command's context still comes from the signal, and against one that never gives up.
5. **Done when:** your script passes, `gofmt -l .` prints nothing, `go vet ./...` is clean, and the unit's live gate passes.
6. **Stretch goals:**
   - Kubernetes sends `SIGTERM`, waits `terminationGracePeriodSeconds` (30 s by default), then sends `SIGKILL`. How should your `-grace` relate to it, and what happens to the command if they're the wrong way round?
   - With a prefetch of 10 instead of 1, what happens on `SIGTERM` to the nine commands the worker had received but not started?

<details>
<summary>Hint 1: where to look</summary>

Lesson 03's `main` makes the context from the signal with `signal.NotifyContext`, and derives each command's deadline from it: that's the line that ties a command's life to the signal. Core 01's graceful shutdown gave in-flight requests a budget. The consumer was started with a tag, `delivery-worker`.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Keep two contexts: the signal's, which only stops the loop and new deliveries, and a separate one for the work in progress, cancelled only when the grace period runs out. `ch.Cancel` with the consumer's tag stops new deliveries. When the broker stops the consumer, the deliveries channel closes: that's a clean stop now, not an error. A goroutine that waits for the signal, then for the grace period, can cancel the work context. `sync/atomic`'s `atomic.Bool` can record whether a command is in progress, for the log.

</details>

## Exercise 1: compare command and event identity (about 1 hour)

1. **What you're doing:** checking what the worker promises downstream. Lesson 01 made a command's ID its identity, and lesson 03 makes the effect happen once. This exercise asks what a consumer of the **completion events** sees.
2. **The finished result:** a short note with the commands, the counts and the event IDs you saw, and your answers to the questions in "done when". Use the lab from the [manual setup](gate/README.md#inspect-deliveries-manually): a fresh RabbitMQ vhost and PostgreSQL database, and a worker started with `./messages work` in another shell.
3. **A sample session,** in the reference run. `v1.json` and `v2.json` are the same command, `practice-1` for `job-1`, in schema versions 1 and 2; `other.json` keeps the ID and names `job-2`:

   ~~~text
   $ ./messages send -input v1.json
   $ ./messages send -input v1.json
   $ ./messages send -input v2.json
   $ ./messages count
   1
   $ ./messages drain -queue switchyard.events
   "{\"id\":\"practice-1:recorded\",\"kind\":\"job-recorded\",\"version\":1,\"payload\":{\"job\":\"job-1\"}}"
   "{\"id\":\"practice-1:recorded\",\"kind\":\"job-recorded\",\"version\":1,\"payload\":{\"job\":\"job-1\"}}"
   "{\"id\":\"practice-1:recorded\",\"kind\":\"job-recorded\",\"version\":1,\"payload\":{\"job\":\"job-1\"}}"
   $ ./messages send -input other.json
   $ ./messages count
   1
   $ ./messages drain -queue switchyard.dead
   "{\"id\":\"practice-1\",\"kind\":\"record-job\",\"version\":2,\"payload\":{\"job\":\"job-2\"}}\n"
   $ ./messages drain -queue switchyard.events
   ~~~

   Three deliveries of one command made **one** effect and **three** completion events, all with the same event ID. The worker's log said `acknowledged command` three times, then `delivery 1: command ID already bound to another job` (outcome 1 is a dead letter). The conflicting command made no effect and no event.
4. **Done when** your note answers:
   1. Why does every delivery publish an event, even when the effect already existed? What would a consumer miss if a duplicate delivery published nothing?
   2. How can a consumer that sends an email for each completion use the event ID to send it once? Where must it keep what it has seen, and what must happen in the same transaction?
   3. Why is retrying `other.json` futile, and what would a person have to decide before it could be replayed?
5. **Stretch goal:** write that consumer: a second `work` mode that reads `switchyard.events` and records each event ID with its effect in one PostgreSQL transaction. Send the same command three times and show one effect downstream.
6. **Hints:** lessons 01 (identity and versions), 03 (recording the effect under the command's ID, and committing before acknowledging), and 04 (permanent failures go straight to the dead-letter queue). The drain command removes what it prints, so drain each queue once per check.

## Exercise 2: compare retry failures (about 1 hour)

1. **What you're doing:** following two failing commands to the dead-letter queue by different roads: one the worker gives up on at once, and one the broker gives up on after a bounded number of tries.
2. **The finished result:** a note comparing the two paths, from the worker's log and the dead letters, and an answer about the gate's commit boundary. Start the worker with `./messages work -refuse-job job-9`, so storing `job-9` fails as if the database were down. `refused.json` is a version-2 command for `job-9`; `future.json` is a well-formed command with `"version":3`.
3. **A sample session,** in the reference run, with the worker's log after both commands had been sent and handled:

   ~~~text
   $ ./messages send -input refused.json
   $ ./messages send -input future.json
   $ strip < w.log
   worker receiving
   delivery 2: lab storage fault
   delivery 2: lab storage fault
   delivery 2: dependency circuit open
   delivery 2: lab storage fault
   delivery 1: unsupported command schema
   $ ./messages drain -queue switchyard.dead
   "{\"id\":\"practice-2\",\"kind\":\"record-job\",\"version\":2,\"payload\":{\"job\":\"job-9\"}}\n"
   "{\"id\":\"practice-3\",\"kind\":\"record-job\",\"version\":3,\"payload\":{\"job\":\"job-3\"}}\n"
   ~~~

   (`strip` is `sed -E 's/^[0-9/]+ [0-9:.]+ //'`, which drops the log's timestamps.) The refused command was **retried** (outcome 2) four times, once while the circuit was open, and then the broker dead-lettered it: the first delivery and three redeliveries reach `x-delivery-limit: 3`. The worker never counted. The version-3 command was dead-lettered (outcome 1) on its first delivery, by the worker.
4. **Done when** your note answers:
   1. Which component decided each message's fate, and how did you tell from the evidence?
   2. Why is one try enough for the version-3 command, and why would four tries of `job-9` be too few if the database came back after a minute? What would you change, and what would it cost the commands queued behind it?
   3. The gate's negative control acknowledges a command **before** committing its effect, and the gate requires that build to lose the redelivery after a crash. Run the [live gate](gate/README.md) and find that assertion. Why would checking the PostgreSQL row alone miss the bug, in a run where nothing crashed?
5. **Stretch goal:** stop the worker part-way through the refused command's retries and start it again. Does the broker's count survive the restart? Show it from the dead-letter timing.
6. **Hints:** lessons 04 (classifying failures, and the delivery limit), 05 (the circuit breaker: why one delivery said `dependency circuit open` without calling the store), and 06 (the crash gate and its negative control).

## Exercise 3: move the crash boundary (about 1 hour)

1. **What you're doing:** crashing the worker at a different point and seeing what a crash there costs. The gate crashes after the commit and **before** the publish. Here, a copy crashes after the completion was published and confirmed, and before the command is acknowledged.
2. **The finished result:** a disposable copy of the worker where `-crash-after-commit` exits after the confirmed publish instead, a run with a fresh lab, and a note. Start the copy with `-crash-after-commit`, send one command, let it exit, start an unchanged worker against the same queues and database, then count.
3. **A sample session,** in the reference run, with `crash.json` a version-2 command `practice-4` for `job-4`:

   ~~~text
   $ ./messages send -input crash.json
   first worker exit status: 70
   $ strip < w1.log
   worker receiving
   lab crash after durable effect and before acknowledgment
   $ strip < w2.log
   worker receiving
   acknowledged command (redelivered=true)
   $ ./messages count
   1
   $ ./messages drain -queue switchyard.events
   "{\"id\":\"practice-4:recorded\",\"kind\":\"job-recorded\",\"version\":1,\"payload\":{\"job\":\"job-4\"}}"
   "{\"id\":\"practice-4:recorded\",\"kind\":\"job-recorded\",\"version\":1,\"payload\":{\"job\":\"job-4\"}}"
   ~~~

   The redelivered command found its effect already recorded, so the count stayed at 1, but the replacement published the completion **again**: two events, one ID.
4. **Done when:**
   1. Your copy's change is the only difference from your worker, and your normal worker still passes the gate.
   2. Your note says which two steps would need to be one atomic step to prevent the duplicate event, why they can't be with a broker and a database, and what makes the duplicate harmless instead: the event ID from exercise 1.
   3. It compares the gate's crash point with this one: which duplicate does each produce, and which one does the ledger absorb?
5. **Stretch goal,** best after the [event streams](../event-streams/README.md) unit, which teaches it: an outbox. Write the completion into a PostgreSQL table in the same transaction as the effect, and publish from that table in a separate loop. Crash at each point again and show what's duplicated now.
6. **Hints:** lessons 03 (commit before acknowledging, and why a redelivery is safe for the effect) and 06 (the crash flag and the replacement worker). The crash hook runs at one place in the worker's handling; move that call, and nothing else.

## Additional practice

[hookshot, a webhook delivery service](exercise-hookshot.md)
