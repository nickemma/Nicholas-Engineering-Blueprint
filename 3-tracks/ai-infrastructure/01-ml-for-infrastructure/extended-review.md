# ML for infrastructure · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 01: Capture admission and completion

1. What may change in a data contract without a new version? Give one change that needs one.
2. Why partition by event hour, and what's a late event's journey through the pipeline?

### Lesson 02: Build private Parquet snapshots

3. Why commit Kafka offsets after the write? What does that oblige every reader to do?
4. Predict: Kafka goes down for a minute while jobs keep running. What happens to the outbox, the jobs and the pipeline, and what's in the Parquet files afterwards?

### Lesson 03: Split by time and plan the comparison

5. Why keep only jobs old enough that all of them have finished, rather than the ones that have?
6. Why does a random split flatter a model? What did it hide in lesson 03?

### Lesson 05: Promote versioned artifacts

7. What are aliases for? Describe a promotion and a rollback.

### Lesson 07: Test scheduling utility and input drift

8. Why does shortest job first lower the mean wait? Why did strict priority not starve long jobs here, and when would it?

### Lesson 09: Run the lifecycle gate

9. Why must the gate compare champion and challenger on jobs neither trained on, job by job, with an interval? What would a point estimate have promoted?
10. What do the inputs' fingerprints let a reader of the report do?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 01 | What may a writer change without a new contract version, and what may it not? | | |
| 01 | Why partition by event time? Where did your late events land? | | |
| 02 | Why commit the Kafka offset after writing, and what does that make you handle? | | |
| 02 | Why quarantine a bad event rather than drop it or stop? | | |
| 03 | What is leakage? Which test caught it, and which test missed it? | | |
| 03 | Why split by time, and what did the random split hide? | | |
| 04 | Why standardise inputs, and with whose statistics? | | |
| 05 | What do the four fingerprints identify, and why all four? | | |
| 05 | Why did version 1 go so wrong on the holdout? | | |
| 07 | Why does shortest job first lower the mean wait? What does it risk? | | |
| 07 | What was the feedback loop with the served prediction, and what fixed it? | | |
| 07 | Data drift vs concept drift: which can a check on inputs find? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** A third pool of machines is added, with processors that your model has never seen. Its average error is still 8.3 ms, and the drift alert goes off. What do you do this afternoon, and what next week?

<details>
<summary>One good answer</summary>

This afternoon: don't let the model decide for the new pool. The 8.3 ms come from the two old pools, 7.75 and 8.77 ms ([evidence](evidence/README.md)), and the new one hardly counts in an average yet. Send its jobs to the simple baseline by size. It's worse, at 67 ms, but it doesn't invent anything. That's also why you keep a baseline that works.

The alert says only that the *input* has changed. Whether the predictions are bad, you learn when jobs have finished and you know how long they took. So next week: collect those, look at the error for each pool by itself, train again with a split by time, and let the usual rules decide about the new version. [lesson 07](lessons/07-test-scheduling-utility-and-input-drift.md) for drift, [lesson 05](lessons/05-promote-versioned-artifacts.md) for the rules.

</details>

**2.** Running the shortest predicted job first has cut the mean wait by 28%. One customer sends only long jobs, and is furious. Are they right?

<details>
<summary>One good answer</summary>

Yes. The mean got better *because* long jobs wait: each of them now lets every shorter one pass. If short jobs keep coming, a long one may never start. The mean doesn't show that, and neither does a simulation in which all jobs are there at the start and the queue runs empty.

So look at the longest waits, and for each customer. Then give waiting a price: a job moves up with every minute, or none may be passed more than so many times. That costs a part of the 28%, and it's the part that somebody else was paying for. [lesson 07](lessons/07-test-scheduling-utility-and-input-drift.md)

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| The contract test on both sides; a breaking change refused | | |
| The gate promoting one model version and refusing a weaker one | | |
| A rollback, live | | |
| `lab report`, and every verdict that changed | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
