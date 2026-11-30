# 06 Run the crash and redelivery gate

> Shared unit: Messaging and resilience · Time: ~3 h · Builds on: 05

## The problem

Lessons 03 and 04 showed each failure once, by hand, against a broker you started yourself. That's how you learn the behaviour. It isn't how you keep it: the next change to the worker, made in a hurry, might move the acknowledgement or swallow an error, and no one will repeat a twenty-minute manual session to check.

So the unit ends with a **gate**: one command that starts a fresh RabbitMQ and PostgreSQL, replays every scenario from this unit against your code, and passes only if each ends exactly as it should. Like every gate in this course, it also proves it **can** fail, by running a deliberately broken build and requiring the precise failure that build should cause.

## The mental model

~~~text
 gate/run.sh
  ├─ gofmt, go vet, go test -race           (no broker needed)
  └─ with SWITCHYARD_MESSAGING_LIVE=1:
      ├─ reference build, against new containers:
      │    crash after commit → 1 effect, command back on the queue
      │    replacement worker → redelivery, completion event, still 1 effect
      │    v1 then v2 of one command → 1 effect; v99 and an ID conflict → dead letters
      │    a dependency that never recovers → retried, then dead-lettered by the broker
      └─ negative control: the same worker, but acknowledging BEFORE handling
           crash after commit → the command is gone → the gate REQUIRES this failure
~~~

## The pattern

**Automate the incident, and make the gate prove it can fail.** Each scenario starts from clean infrastructure, checks outcomes from outside (queue contents, effect counts, events), and fails on anything unexpected. A deliberately broken variant must fail the exact check it was built to fail, or the gate itself is suspect.

## Build it

### Step 1: Read what the gate does

Open the gate script, [`gate/run.sh`](../gate/run.sh), and its driver, [`gate/live.py`](../gate/live.py). The script runs the checks that need no broker, then, with `SWITCHYARD_MESSAGING_LIVE=1`:

- builds your `cmd/messages` with the race detector, and runs `live.py` against it. `live.py` starts uniquely named RabbitMQ and PostgreSQL containers on random loopback ports, waits until both are ready, runs lessons 03 and 04's scenarios with the same `send`, `work`, `drain` and `count` modes you used, and removes the containers at the end, pass or fail;
- copies your source to a temporary directory and changes one line of `main.go`: with `-crash-after-commit`, the worker acknowledges the delivery **before** `Handle`. That's the "acknowledge first" design from the top of lesson 03;
- runs only the crash scenario against that build, and requires it to fail with exit code 42, `live.py`'s code for "a check failed as expected".

### Step 2: Run it

~~~bash
SWITCHYARD_MESSAGING_LIVE=1 bash "$blueprint/3-tracks/shared-units/messaging-and-resilience/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/shared-units/messaging-and-resilience/gate/run.sh" "$PWD" -->

~~~text
crash: committed one durable effect and stopped before publishing
replacement: received the redelivery and published a completion; one durable effect
compatibility: v1 and v2 shared one effect; unsupported schema and ID conflict dead-lettered
retry limit: repeated dependency failure exhausted the quorum queue budget
crash: committed one durable effect and stopped before publishing
FAIL acknowledged command could not be delivered again after the crash
negative control: caught premature acknowledgment
~~~

(The Go test output that comes first is left out.) It takes about a minute, mostly starting the two containers twice. Read it as two runs:

- **The reference build** passed all four scenarios. Each line is a claim the gate checked from outside: the effect count in PostgreSQL, the messages in each queue, the event IDs.
- **The negative control** committed its effect and crashed exactly like the reference. But it had already acknowledged, so the broker had deleted the command, and there was nothing to redeliver: `FAIL acknowledged command could not be delivered again after the crash`. The completion event was never published, and no worker will ever know. The gate required that failure, and printed the last line only because it got it.

Without the `SWITCHYARD_MESSAGING_LIVE=1`, the gate runs only the formatting, vet and race-enabled tests. The lesson replay runs it that way, and the live run is what you'd put in CI with Docker available.

### Step 3: Read the evidence as an operator would

Each scenario corresponds to a promise this unit made, and a way it could break:

| Gate line | Promise | Broken by |
|---|---|---|
| `crash:` and `replacement:` | A crash after the commit loses nothing and doubles nothing | Acknowledging before committing (the negative control), or an effect not keyed by command ID |
| `compatibility:` | Both schema versions are one command; unknown and conflicting ones never take effect | A decoder that guesses at unknown versions; treating a conflict as a repeat |
| `retry limit:` | A failure that never clears ends in dead letters, not an endless loop | Requeueing without a delivery limit |
| `negative control:` | The gate can tell a correct worker from a broken one | A gate whose checks don't depend on the redelivery |

What the gate doesn't cover is as important: one broker node, so no failover; one worker, so no competing consumers; and events are at-least-once by design. The [Event streams unit](../../event-streams/README.md) takes on that last one with a transactional outbox.

## Check it

1. The gate passes. Which of these can you now claim: "no command is ever lost", "no job is ever recorded twice", "no event is ever published twice"?
2. Why does the negative control run only the crash scenario, rather than everything?
3. A teammate's change makes the gate fail on `retry limit:` only. Where do you look first?

<details>
<summary>Answers</summary>

1. The second, for crashes between commit and acknowledgement, and repeats of a command ID: that's what the effect count checks. The first only within the tested failures, on one broker node. The third you can't: duplicate events are expected and only made recognisable.
2. Because it exists to prove one specific check works, the redelivery after a crash, and the other scenarios don't depend on when the worker acknowledges. Requiring one precise failure is clearer evidence than "something failed somewhere".
3. At failure classification and the queue arguments: a temporary error now treated as permanent (dead-lettered at once, too early) or as success, or a change to `x-delivery-limit` or the dead-letter route in `Declare`.

</details>

This proves the worker's behaviour across a crash, repeats, bad commands and a stuck dependency, against real RabbitMQ and PostgreSQL, and that the gate detects acknowledging too early. It doesn't prove anything about running several workers, or a multi-node broker. Those need their own drills.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `timed out: RabbitMQ ready` | The broker container didn't start (often a missing image or no memory) | `docker pull rabbitmq:4-management`; check `docker logs` in the gate's output |
| `test -z "$(gofmt -l .)"` fails | A file isn't formatted | `gofmt -w .` |
| `timed out: recovered completion` | The replacement worker never got the redelivery | Check the worker acknowledges only after `Handle` |
| `expected ... 42` or the negative control passes | The gate's crash check no longer depends on redelivery | Make sure the crash scenario still checks for the completion event after restart |
| Leftover `sy-rabbit-*` containers | The gate was killed before cleanup | `docker rm -fv` them |

Read more: the [gate guide](../gate/README.md), and the [exercises](../exercises.md), which ask you to compare command identity and event identity on your own runs.
