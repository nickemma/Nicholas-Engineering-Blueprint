# Event streams · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 01: Name the event and its partition key

1. What is lag, and what does growing lag tell you?
2. Why does a failed record stop the consumer instead of being skipped? What's the alternative?

### Lesson 02: Commit the event with the write

3. What is the dual-write problem? Why doesn't swapping the order fix it?
4. How does the transactional outbox close it? Why is it at least once rather than exactly once?
5. Why can relays running on several instances deliver one job's events out of order?

### Lesson 03: Relay and resend after a crash

6. Define topic, partition, offset, key and consumer group.
7. How does Kafka keep one job's events in order? What order does it *not* promise?

### Lesson 04: Apply the event, then commit its offset

8. Why can't a worker reliably remember "I already did this"? What does the inbox pattern do?
9. A topic has 3 partitions and a group has 5 members. How many are busy?

### Lesson 05: Rebuild the read model from the log

10. How do you replay a stream into a new read model? Why can't you do that with a RabbitMQ queue?
11. Why does the projector need an inbox when Switchyard's job handlers didn't? Why must the inbox insert be in the same transaction as the count?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 01 | Why key events by job ID? | | |
| 01 | Why does counting need an inbox when the job handlers didn't? | | |
| 01 | Name two things a log can do that a queue can't | | |
| 02 | Why can't you fix the dual-write problem by publishing first? | | |
| 02 | Why is the outbox at least once, and why is that acceptable here? | | |
| 04 | What does a committed offset record, and what happens when a group member leaves? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** One customer's job produces 80% of all events, and its reader falls behind. A colleague wants to go from 3 partitions to 30. Does that help?

<details>
<summary>One good answer</summary>

No. All events of a job have the same key, so they're all in one partition, and one reader handles it. With 30 partitions, 29 share the other 20%, and the busy one is as busy as before. And with a new number of partitions, old keys go to new places, so the order of events around the change is lost.

Look at what the order is for. If only the steps within one *task* of the job must stay in order, make the task part of the key, and the load spreads. If the whole job really needs one order, then make each event cheaper: read many at a time, and write them in one transaction. [lesson 01](lessons/01-name-the-event-and-its-key.md) for keys, [lesson 04](lessons/04-apply-then-commit-the-offset.md) for the transaction.

</details>

**2.** The projection has had a bug for three weeks. You've fixed it, and want to rebuild from the topic. The topic keeps seven days. What now?

<details>
<summary>One good answer</summary>

A rebuild can only read what's still there. If you start the new projection at the beginning, it has the right counts for one week, and nothing before. That looks finished and is wrong.

The events came from somewhere: in this unit, the history is in PostgreSQL, written in the same transaction as the outbox. So build the old part from there, and let the topic do the rest. The inbox takes care of events that come from both. And afterwards, decide how long the topic keeps its records by asking how late you usually find bugs. [lesson 05](lessons/05-rebuild-the-read-model.md) for rebuilding, [lesson 02](lessons/02-commit-the-event-with-the-write.md) for the history.

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| A job and its event commit together, or not at all | | |
| Killing the API between commit and send loses no job | | |
| A projection rebuilt under a new group matches the original | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
