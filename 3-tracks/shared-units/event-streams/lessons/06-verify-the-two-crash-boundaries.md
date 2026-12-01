# 06 Verify the two crash boundaries

> Shared unit: Event streams · Time: ~2 h · Builds on: 05

## The problem

You've now seen each failure once, by hand, in one shell, with containers you'd been poking at for days. That's how you learn it. It's not how you prove it. A proof has to run against fresh containers, repeat every crash, check every number automatically, and fail loudly when something's wrong, including when someone breaks the code in a way that still "works".

A final count alone isn't enough, either. `{"job-a":2,"job-b":1}` could come from correct code, or from code that never crashed, or from code that got lucky with record order. So the gate checks the **path**, not just the result: the exit codes of the crashed processes, the Kafka partition and offset of every record, and the outbox and inbox along the way. With those you can tell a relay republish (same event, next offset) from a projector reread (same event, same offset).

## The mental model

~~~text
event-1 published again  →  same event ID, next offset in the same partition   (relay crash)
event-1 fetched again    →  same event ID, same offset                          (projector crash)
~~~

## Build it

Run the gate against the code you built. Without `SWITCHYARD_STREAMS_LIVE=1` it only checks formatting, `go vet` and the unit tests; with it, it starts its own PostgreSQL and Kafka:

~~~bash
SWITCHYARD_STREAMS_LIVE=1 bash "$blueprint/3-tracks/shared-units/event-streams/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/shared-units/event-streams/gate/run.sh" "$PWD" -->

It starts two containers and runs every crash, so give it a little while. The end of the output:

~~~text
writer: rejected the outbox insert and rolled back job history
relay: resent event-1 in partition 1 at offsets 0 and 1
projector: reread the uncommitted offset and suppressed both duplicates
offsets: resumed at new records (1, 2) and (0, 0); live model {'job-a': 2, 'job-b': 1}
replay: a fresh group rebuilt {'job-a': 2, 'job-b': 1} from four Kafka records
negative control: the same replay invariant rejected the duplicate count {'job-a': 3, 'job-b': 1}
~~~

Each line is one check, and each repeats something you did by hand:

1. **`writer:`** The gate adds a check constraint that refuses an event called `blocked`, as you did in lesson 02, and records it. The command must fail, `job_history` must have no rows, and `pending` must be 0.
2. **`relay:`** It records `event-1` twice (one outbox row), runs `relay -crash`, and requires exit code 70 with the row still pending. Then a normal `relay` must publish it at the **next offset in the same partition** (lesson 03), leaving nothing pending.
3. **`projector:`** It runs `project -group live -crash` and requires exit code 71, `applied=true`, and the first record's coordinates. Then `project -limit 2` must read **that same offset again** and then the duplicate, with `applied=false` both times, and the count must stay at 1 (lesson 04).
4. **`offsets:`** After two new events are relayed, the same group must resume at exactly those new records, and the live model must be `job-a: 2, job-b: 1`.
5. **`replay:`** A fresh group `rebuild` must read all four records and produce the same counts (lesson 05).
6. **`negative control:`** The gate copies your code, plants lesson 04's "Break it" (`DO UPDATE` instead of `DO NOTHING`) and replays the log into another group. That copy must produce `job-a: 3`. If it didn't, the replay check above couldn't tell correct code from broken code, and its pass would mean nothing.

The gate removes its containers and their volumes when it finishes, whether it passed or not.

## Check it

1. The gate's relay check requires the duplicate at `offset + 1` of the same partition. What would a different partition tell you?
2. Why does the gate check the exit code (70, 71) of the crashed processes, not just the counts afterwards?
3. Suppose someone "fixes" a flaky gate by deleting the negative control. What could now slip through?

<details>
<summary>Answers</summary>

1. That the duplicate was published with a different key, or the partition count changed. Either way, one job's records are no longer in one ordered log, which breaks lesson 01's ordering guarantee.
2. Without them, a run where the crash flag did nothing, say because the process exited normally or failed earlier for another reason, could still end with correct counts. The exit code proves the crash happened at the intended point, so the recovery afterwards really was a recovery.
3. Any change that makes the replay check unable to fail. For example, if the expected counts were computed by the same broken code, or the replay read too few records to include the duplicate. The negative control proves the check can see the bug it's there to catch.

</details>

This proves, on fresh containers, every crash and recovery from lessons 02 to 05, and that the checks can fail. It doesn't prove behaviour with several relays, several brokers or replicated partitions. The lab has one of each, and real clusters add failure modes (leader elections, rebalances mid-batch) this unit doesn't test.

## If it goes wrong

| Symptom | Check |
|---|---|
| `service startup timed out` | Docker can't start the containers: check `docker ps -a` and that the images are pulled |
| Kafka connects at first, then times out | The advertised listener and its mapped host port don't match; the gate picks a free port itself, so check nothing grabbed it meanwhile |
| `relay:` fails because `pending` is 0 after the crash | The relay marks the row sent before publishing |
| `projector:` fails because the replacement skips the first offset | The projector commits the offset before its database transaction |
| `replay:` or `offsets:` shows job-a at 3 | The inbox claim doesn't gate the increment |
| `test -z "$(gofmt -l .)"` fails with no message | A file isn't formatted: run `gofmt -l .` to see which |

The [evidence](../evidence/README.md) records a passing run and the reference captures for every lesson.
