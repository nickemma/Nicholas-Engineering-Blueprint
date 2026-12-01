# 05 Rebuild the read model from the log

> Shared unit: Event streams · Time: ~3 h · Builds on: 04

## The problem

Read models go wrong. A bug in the projector counts something it shouldn't. Someone wants a new read model, say counts per hour instead of per job. A table is dropped by mistake. In every case you need the read model as it would be if the correct code had read every event from the start.

With RabbitMQ that's impossible: an acknowledged message is deleted, so the history is gone. With Kafka the history is the topic itself. Records stay for the retention period whether anyone read them or not. You can start a new reader at the beginning and replay everything into a fresh read model.

Two things must both be fresh for that to work, and that's the lesson:

- **The Kafka position.** If the rebuild joined the existing group, it would resume at that group's committed offsets, near the end, and miss everything before.
- **The inbox.** If the rebuild used the existing projection's inbox, every event would already be claimed. It would read the whole log and count nothing.

## The mental model

~~~text
retained topic ──┬── group "live"     ── inbox and counts for projection "live"
                 └── group "rebuild"  ── inbox and counts for projection "rebuild"
~~~

One log, two independent readers. Each has its own offsets in Kafka and its own inbox and counts in PostgreSQL. Given the same records, they must arrive at the same counts.

## The pattern

**Rebuild with a new group and a new projection, together, from the earliest retained record.** That's why lesson 04's command uses one `-group` flag for both: you can't accidentally give a rebuild a fresh group but an old inbox, or the reverse. And **plan retention around rebuilds**: a rebuild can only replay what the topic still holds.

## Build it

There's no new code in this lesson. Everything is already in the command from lesson 04.

### Step 1: Rebuild into a fresh projection

With both containers still running, read all four records into a new group and projection, `rebuild`:

~~~bash
./streams project -group rebuild -limit 4
./streams snapshot -group rebuild
./streams snapshot -group live
~~~

~~~text
received id=event-3 partition=0 offset=0 applied=true
received id=event-1 partition=1 offset=0 applied=true
received id=event-1 partition=1 offset=1 applied=false
received id=event-2 partition=1 offset=2 applied=true
{"job-a":2,"job-b":1}
{"job-a":2,"job-b":1}
~~~

The new group had no committed offsets, so it started at the beginning of each partition (`AtStart`, from lesson 04). It read every record, applied three distinct events, recognised the relay's duplicate, and arrived at exactly the live model's counts. The live model was built in three runs with a crash in the middle; the rebuild in one clean pass. The same answer from both is the evidence the projection is right.

Kafka now knows about all the groups that have read this topic:

~~~bash
k kafka-consumer-groups.sh --bootstrap-server localhost:19092 --list
~~~

~~~text
rebuild
console-consumer-48672
nodedup
live
~~~

Each group's offsets are separate, and none of them changed the topic. The console consumer from lesson 03 made a group with a random name; Kafka removes the offsets of empty groups after a while (seven days by default).

### Step 2: Why the old group can't rebuild

Ask the `live` group for one more record:

~~~bash
time ./streams project -group live
~~~

~~~text
poll Kafka: context deadline exceeded

real	0m40.030s
~~~

It waited the full 40-second deadline and gave up. `live` has committed offsets at the end of every partition, so from its point of view there's nothing new. Pointed at the old group, a "rebuild" sees only the future, never the past.

### Step 3: How long can you rebuild from?

A rebuild can only replay what the topic still holds. Look at the topic's retention settings:

~~~bash
k kafka-configs.sh --bootstrap-server localhost:19092 --entity-type topics --entity-name switchyard-history --describe --all \
  | grep -E 'retention.(ms|bytes)='
~~~

~~~text
  delete.retention.ms=86400000 sensitive=false synonyms={DEFAULT_CONFIG:log.cleaner.delete.retention.ms=86400000}
  local.retention.bytes=-2 sensitive=false synonyms={DEFAULT_CONFIG:log.local.retention.bytes=-2}
  local.retention.ms=-2 sensitive=false synonyms={DEFAULT_CONFIG:log.local.retention.ms=-2}
  retention.bytes=-1 sensitive=false synonyms={}
  retention.ms=604800000 sensitive=false synonyms={}
~~~

`retention.ms=604800000` is 7 days, Kafka's default, and `retention.bytes=-1` means no size limit. After 7 days, Kafka deletes old records. A rebuild a month from now would start at whatever is left and produce counts that are quietly too low. (The other lines are for compacted topics and tiered storage, which this unit doesn't use.)

So a real system needs an answer to "how far back must we be able to rebuild?" There are three common answers:

- **Keep the topic for that long**, with longer retention or no limit, and pay for the disk.
- **Snapshot the read model** regularly, with the offsets it reflects. A rebuild starts from the latest snapshot and replays only the records after it.
- **Rebuild from the source of truth** instead. Here that's `job_history` in PostgreSQL, which never expires.

When you've finished, stop the lab:

~~~bash
docker rm -fv lab-kafka lab-pg
~~~

## Check it

1. You rebuild with `-group rebuild`, then fix a bug and want to rebuild again. Can you reuse the name `rebuild`?
2. What would a rebuild produce if lesson 04's command had separate flags for the group and the projection, and someone passed a new group but the old projection?
3. The retention period is 7 days and a rebuild runs after 10. What does the new read model show, and would anything report an error?
4. Why does the rebuild's agreement with the live model count as evidence, when both run the same code?

<details>
<summary>Answers</summary>

1. No. `rebuild` has committed offsets at the end of the log and an inbox full of claimed events, so it would read nothing new. Use a new name, such as `rebuild-2`, or delete both the group's offsets and the projection's rows first.
2. Zero changes: it would read every record from the start, but each event ID is already in the old projection's inbox, so every record is `applied=false`. A silent rebuild that counts nothing.
3. Only the last 7 days of events. The counts would be too low, and nothing would fail: Kafka simply starts the new group at the oldest record it still has. That's why retention is a decision, not a default.
4. The live model was built in pieces, through a crash, a reread and a duplicate. The rebuild read everything once, in one pass. If the inbox or the offset handling were wrong, those two very different histories would give different counts. Agreement doesn't prove the counting rule is what the business wants, only that it's applied consistently.

</details>

This proves a fresh group and projection rebuild the same read model from the retained log, and why reusing either half fails. It doesn't make rebuilds safe past retention: that's a design decision you now know to make.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| A rebuild prints nothing and times out | The group name was used before | Use a new `-group` name |
| A rebuild reads every record but `applied=false` throughout | The projection already exists in the inbox | Use a new name, so group and projection are both fresh |
| The rebuild's counts are lower than the live model's | Records older than the retention period were deleted | Check `retention.ms`; rebuild from a snapshot or from `job_history` |
| `k: command not found` | The helper function is from lesson 03's shell | Define `k` again in this shell |

Read more: Kafka documentation, [Design](https://kafka.apache.org/41/design/design/), the sections on log retention and compaction.
