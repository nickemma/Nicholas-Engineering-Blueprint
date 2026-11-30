# 04 Bound retries and route dead letters

> Shared unit: Messaging and resilience · Time: ~5 h · Builds on: 03

## The problem

Some messages can never succeed. A command in a schema version the worker doesn't understand, or an ID reused for a different job, will fail the same way every time. If the worker simply puts every failure back on the queue, those messages loop for ever: the worker spends all its time failing on them, the logs fill with the same error, and real work queues up behind them. A message that kills a consumer every time is a **poison message**, and every message system needs a plan for one.

Other failures are temporary: the database restarts, a network blip, a dependency that's overloaded. Retrying those is exactly right, but not for ever and not instantly, or the retries become their own outage.

The plan has two parts. Decide, for each failure, whether another attempt **could** help. Then give the hopeless ones, and the ones that exhausted their retries, somewhere to go that isn't the main queue, where a person can look at them: a **dead-letter queue**.

## The mental model

~~~text
 failure                         could a retry help?   outcome     broker does
 ───────────────────────────────  ───────────────────   ─────────   ─────────────────────────────────
 unsupported schema (version 99)  no                    DeadLetter  reject(requeue=false) → dead letters
 ID reused for a different job    no                    DeadLetter  reject(requeue=false) → dead letters
 database down, timeout           yes                   Retry       reject(requeue=true)  → redeliver,
                                                                    counting; after the delivery limit
                                                                    (3 redeliveries) → dead letters
 success                          -                     Acknowledge ack → delete
~~~

The command queue from lesson 02 carries the settings: `x-delivery-limit: 3` and a dead-letter route to `switchyard.dead`. The worker only classifies; the broker counts and routes.

## The pattern

**Classify every failure as permanent or temporary, and bound the temporary ones.** Dead-letter permanent failures at once. Requeue temporary ones after a pause, and let the broker's delivery limit end the loop. Keep dead letters in a queue a person inspects, and never let a poison message block the queue behind it.

## Build it

There's no new code in this lesson: `Handle` already classifies (lesson 03), and `Declare` already set the limits (lesson 02). What's new is watching them work. Keep lesson 03's broker, database and worker running, or start them again with step 4 of lesson 03.

### Step 1: Permanent failures go straight to dead letters

Send three commands: version 2 of the command the worker has already recorded, a version 99 command, and the ID `stable` reused for a different job.

~~~bash
cmd() { printf '{"id":"%s","kind":"record-job","version":%s,"payload":{"%s":"%s"}}' "$1" "$2" "$3" "$4" > cmd.json; ./messages send -input cmd.json; }
cmd stable 2 job job-1
cmd future 99 job job-2
cmd stable 2 job job-OTHER
sleep 1.5; tail -3 worker.log; echo "effects: $(./messages count)"
./messages drain -queue switchyard.dead
~~~

~~~text
acknowledged command (redelivered=false)
delivery 1: unsupported command schema
delivery 1: command ID already bound to another job
effects: 1
"{\"id\":\"future\",\"kind\":\"record-job\",\"version\":99,\"payload\":{\"job\":\"job-2\"}}"
"{\"id\":\"stable\",\"kind\":\"record-job\",\"version\":2,\"payload\":{\"job\":\"job-OTHER\"}}"
~~~

(Log timestamps trimmed. `delivery 1` is the outcome's number: `DeadLetter` is 1, `Retry` is 2.)

- **Version 2 of `stable` for `job-1`** was acknowledged, with no new effect. Lesson 01's normalisation made it the same command as the version 1 already recorded.
- **Version 99** was refused by `Decode` and dead-lettered on its first delivery: no retry, no effect.
- **`stable` for `job-OTHER`** hit `ErrConflict` in `Apply` and was dead-lettered. The original effect is untouched.
- The **dead-letter queue** holds both refused commands, byte for byte as sent, for a person to investigate. Still exactly one effect.

The dead-letter queue holds real message bodies, which can contain user data. Treat it like the main queue: restricted access, and a retention policy. The unit's `drain` refuses to read any queue except the events and dead letters, for the same reason.

### Step 2: A temporary failure runs out of retries

Stop the worker (`kill %1`) and start one whose storage always fails for one job, simulating a dependency that never recovers. Then send a command for that job:

~~~bash
./messages work -refuse-job job-stuck > stuck.log 2>&1 &
sleep 1; cmd retry-me 2 job job-stuck
sleep 4; cat stuck.log; q
./messages drain -queue switchyard.dead; echo "effects: $(./messages count)"
~~~

~~~text
worker receiving
delivery 2: lab storage fault
delivery 2: lab storage fault
delivery 2: dependency circuit open
delivery 2: lab storage fault
name	type	messages_ready	messages_unacknowledged
switchyard.commands	quorum	0	0
switchyard.dead	classic	1	0
switchyard.events	classic	1	0
"{\"id\":\"retry-me\",\"kind\":\"record-job\",\"version\":2,\"payload\":{\"job\":\"job-stuck\"}}"
effects: 1
~~~

Follow the four deliveries:

1. The first attempt fails: `Retry`. The worker rejects with requeue, pauses 300 ms, and the broker redelivers.
2. The second fails too, which is two failures in a row, so the storage **circuit breaker opens** (lesson 05).
3. The third delivery doesn't even try the database: `dependency circuit open`. That's still a `Retry`.
4. By the fourth, the breaker's half-second has passed, so it tries once more, and fails.

That was the first delivery plus three redeliveries, and the quorum queue's `x-delivery-limit: 3` is reached. Instead of a fifth delivery, the broker **dead-letters** the command: the command queue is empty, the dead-letter queue has it, and no effect was ever recorded for it. The worker never counted anything; the broker did. (The `events` queue's 1 is the second `stable:recorded` from step 1, still waiting for a consumer.)

Stop the worker (`kill %1`) and remove the containers: `docker rm -fv lab-rabbit lab-pg`.

## Check it

1. Why does the worker send a conflict to dead letters immediately, but a storage timeout back to the queue?
2. Without `x-delivery-limit`, what would step 2's command do while the database stayed down, and what would it cost the other commands behind it?
3. Who should read the dead-letter queue, and what should they do with each message from step 1?

<details>
<summary>Answers</summary>

1. A conflict is a fact about the message: the ID is bound to another job, and no amount of waiting changes that. A timeout is a fact about the moment: the next attempt may well succeed.
2. It would be redelivered for ever, every 300 ms plus delivery time. With a prefetch of 1, this worker would spend nearly all its time on that one message, and everything behind it would wait.
3. Whoever owns the producers: the version 99 command means a producer was deployed before the workers that understand it; the conflict means two producers chose the same ID, which is a bug to fix at its source. Once fixed, a dead letter can be re-sent, as a new command if its effect is still wanted.

</details>

This proves permanent failures are dead-lettered at once, temporary ones are retried a bounded number of times, and neither creates an effect or blocks the queue. It doesn't prove the 300 ms pause is the right one: real systems back off further with each attempt, and add randomness so many workers don't retry in step.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| A refused command is redelivered over and over | It's classified as `Retry`, or there's no delivery limit | Dead-letter permanent failures; keep `x-delivery-limit` on the queue |
| Dead-lettered messages vanish | No dead-letter queue, or the route's key doesn't match it | Declare `switchyard.dead`, and set `x-dead-letter-routing-key` to its name |
| `Exception (406) ... inequivalent arg 'x-delivery-limit'` | The queue exists with different arguments | Delete it in the lab broker so `Declare` recreates it |
| Fewer retries than you expected | The breaker refused some attempts without calling the dependency | Expected: each refusal is still a delivery the broker counts |
| `only event and dead queues may be inspected` | `drain` was pointed at the command queue | Inspect only the events and dead-letter queues |

Read more: RabbitMQ documentation, [Dead letter exchanges](https://www.rabbitmq.com/docs/dlx) and [Negative acknowledgements](https://www.rabbitmq.com/docs/nack), and Marc Brooker, ["Exponential backoff and jitter"](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/).
