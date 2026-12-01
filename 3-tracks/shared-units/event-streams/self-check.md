# Event streams · Self-check

Answer from memory, then check yourself against the lessons.

## Per lesson

### 01 Name the event and its partition key

1. Which value identifies a business event? Which values identify one Kafka record? Give an example where two records refer to the same event.
2. Why is the job ID the key? What breaks if the partition count changes while the system runs?

### 02 Commit the event with the write

3. What is the dual-write problem, and why doesn't swapping the order of the two writes fix it?
4. Why is the outbox insert inside the job transaction? What remains if that transaction rolls back?
5. In the lesson's "Break it", the retry of the broken writer *succeeded*. Why was that worse than the first failure?

### 03 Relay and resend after a crash

6. Why can a relay publish a record twice even with an idempotent producer? Where does the second copy land?
7. Why does the relay mark a row sent *after* publishing, not before?

### 04 Apply the event, then commit its offset

8. What happens if the projector commits its Kafka offset before its PostgreSQL transaction? And in the order the lesson uses?
9. A **reread** and a **duplicate** both reached the projector in lesson 04. How do they differ in the log, and why does one mechanism handle both?
10. What does a group's committed offset of 1 mean for a partition?

### 05 Rebuild the read model from the log

11. What does a new group change about offsets? Why does the rebuild need its own inbox too?
12. How can retention limit a rebuild, and what are the three ways to plan for it?

## From memory

Draw Kafka and the two PostgreSQL transactions. Mark the points where the writer can roll back, the relay can republish, and the projector can reread. Predict the pending rows, offsets and count at each point, then compare your predictions with a live gate run.

## After the extensions

If you did [Extend what you built](exercises.md#extend-what-you-built), answer these out loud or in writing, as you would to a reviewer:

1. Which decision in your extension would you defend, and what alternative did you reject?
2. What was the hardest bug, and how did you find it?
3. How do you know it works? Name the test or captured run that would fail if someone broke it tomorrow.

For more questions and a place to record your evidence, use the [extended review](extended-review.md).
