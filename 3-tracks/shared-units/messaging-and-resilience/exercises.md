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

## Exercise 1: compare command and event identity

Start a lab worker using the [manual setup](gate/README.md#inspect-deliveries-manually). Send the same version-1 command twice, then send the version-2 equivalent with the same command ID. Compare the effect count with the number and IDs of completion events. Explain how a downstream consumer could use the completion ID to apply its own effect once.

Then keep the command ID, change the job, and send it again. Check that the dead-letter queue holds the conflicting input and explain why retrying it would be futile.

## Exercise 2: compare retry failures

Start the worker with `-refuse-job` set to a job in your fixture. Send that command and an unsupported version. Compare their paths to the dead-letter queue using the worker log and the drained bodies. Use the [live gate](gate/README.md) to reproduce the failure at the commit boundary and explain why checking the PostgreSQL row alone would miss the earlier acknowledgment.

## Exercise 3: move the crash boundary

In a disposable copy of the worker, move the process exit from immediately after commit to immediately after a confirmed completion publish and before acknowledgment. Start a replacement against the same queues and database. Record the durable effect count and the count of completion events by event ID. Explain which boundary would need coordination to prevent the duplicate event.

## Additional practice

[hookshot, a webhook delivery service](exercise-hookshot.md)
