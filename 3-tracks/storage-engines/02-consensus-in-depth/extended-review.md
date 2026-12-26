# Consensus in depth · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 01: Give clients a replicated key-value store

1. Define linearizability. How is it different from serializability?
2. Predict: a leader answers reads from its own copy during a partition. What can a client see?

### Lesson 02: Compact a log and install a snapshot

3. What does a snapshot contain? When does InstallSnapshot keep the follower's later entries?
4. Explain the `next`/`match` bug the simulator found, and why the fix needed a regression test.

### Lesson 03: Recover across the snapshot and log boundary

5. List the steps of replacing a file atomically. What does each one protect against?

### Lesson 04: Keep an election from disrupting a healthy majority

6. Describe the disruptive returner. What term did it come back with, and what did it cost?
7. Describe the partial partition that keeps deposing leaders.
8. How does PreVote work? Why must a peer refuse if it heard from a leader recently?
9. Why did only the idle test catch the missing leader check?
10. What does CheckQuorum do, and what does it protect clients from?

### Lesson 05: Check client histories for linearizability

11. How does Porcupine check a history? Why does partitioning by key make it fast?

### Lesson 06: Model election safety with TLA+

12. What are `Init`, `Next`, and an invariant? What does `'` mean?
13. What does TLC prove, and what doesn't it?
14. Read the counterexample for a double vote, step by step.
15. Why is TLC's counterexample the shortest possible?

### Lesson 08: Recover a transaction across two shards

16. Walk through two-phase commit. Where exactly does the change commit?
17. Why does 2PC block? What does presumed abort decide on recovery?
18. Why is `max_prepared_transactions` off by default?
19. What is a saga? What does a compensation do that a rollback doesn't?
20. 2PC or saga: choose for (a) moving money between two shards of one database, (b) booking a flight and a hotel with two companies. Explain.

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 02 | What does a snapshot replace, and who makes it? | | |
| 02 | When does a follower keep entries after a snapshot, and when must it drop them? | | |
| 02 | Explain the `next`/`match` bug, and why it needed a regression test | | |
| 03 | Why does replacing a file atomically need a rename and a directory `fsync`? | | |
| 04 | What does PreVote prevent, and why does it need the leader check? | | |
| 04 | What does CheckQuorum add? | | |
| 04 | Trace one round of disruption in the partial partition without PreVote | | |
| 05 | Define linearizability, including the part about real time | | |
| 05 | How do sessions make a retried `append` happen once, and why are they in the snapshot? | | |
| 06 | What does TLC check that the storm tests don't, and the other way round? | | |
| 06 | Why does the model need the `elected` history variable? | | |
| 06 | What did the model leave out, and why is that acceptable? | | |
| 08 | Walk through 2PC; what may a participant do after preparing? | | |
| 08 | Why does 2PC block, and what does presumed abort decide? | | |
| 08 | When would you choose a saga, and what do you give up? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** One of your three peers has a bad disk. Each sync takes 200 ms, where the others need 4. What do your clients notice?

<details>
<summary>One good answer</summary>

It depends on who leads. If the slow one is a follower, hardly anything: the leader and the quick follower are a majority, and nobody waits for the third. If it leads, every write waits for its disk.

So nobody complains, until an election makes it the leader. And there's a hidden cost: if one of the *quick* ones fails, every majority includes the slow disk. On paper you survive one failure. In fact you survive it at a fiftieth of the speed. Replace the disk, and watch how long each peer takes to save, not only whether it's alive. [lesson 04](lessons/04-protect-a-healthy-majority.md) for what decides who leads.

</details>

**2.** A transfer between two shards uses prepared transactions. The coordinator is gone, and nobody can bring it back before tomorrow. What's happening on the shards, and would a saga have been better?

<details>
<summary>One good answer</summary>

Both shards have promised to be able to commit, so they hold their locks. In the [evidence](evidence/README.md), another transaction that wanted the same row failed with `55P03`. Everyone who touches these accounts waits until tomorrow, or until a person decides by hand. That's dangerous, because the coordinator may have recorded another decision.

A saga would hold no locks. But the debit would be visible while the credit is missing, and somebody would have to undo it if the second step never works. So ask what's worse here: accounts that nobody can touch, or a sum that's wrong for a while. For seats and orders it's often the first, and for a balance sheet the second. [lesson 09](lessons/09-recover-a-cross-shard-transfer.md)

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| A lagging follower catches up from a snapshot | | |
| PreVote: zero elections during a partial partition | | |
| Porcupine passes for the store, and catches local reads and missing sessions | | |
| TLC's counterexample for a double vote, read as a story | | |
| A crashed 2PC coordinator leaves locks held until recovery | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
