# Core 02 · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 08: Repeat runs and confidence intervals

1. What is the experimental unit in a benchmark, and why does treating its individual requests as samples mislead?
2. What does an A/A experiment tell you before you look for any effect?
3. Predict: you run all of A, then all of B, while another program warms the machine up. What does the comparison say, and what does interleaving change?
4. What does a percentile bootstrap do? Why is a ratio of medians a sensible statistic for run times?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 08 | Why is a benchmark run one measurement, not one per request? | | |
| 08 | What does an A/A experiment measure, and what did yours find? | | |
| 08 | Why did running the conditions in sequence fake a difference, and why did interleaving remove it? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** You raise the load from 500 to 50,000 requests a second. The report shows a lovely p99, and `kload` exits with status 3. What may you tell your team?

<details>
<summary>One good answer</summary>

Only that `kload` couldn't keep up. Status 3 means that it sent its requests later than planned, so the numbers describe your load generator, and not the server. In the broken copy in the [evidence](evidence/README.md), latency was counted from the late sending time, and 99,500 requests looked quicker than their own delay.

Go down until the send lag is gone, and report that rate as the highest you could test. If you need more, use several machines to send. [lesson 06](lessons/06-load-on-a-schedule-open-and-closed-loops.md)

</details>

**2.** A colleague ran version A, then version B, once each. B is 3% faster, and they want to ship it. The change that made it faster is ugly. What do you ask for?

<details>
<summary>One good answer</summary>

An A/A test first: the same version against itself. If that also shows 3%, you've measured the noise. Then several runs of each, in a random order, because whatever runs second meets a warmer machine. And then the confidence interval of the difference, and not the difference alone. If it contains zero, nobody has shown anything.

An ugly change needs a reason that's bigger than the noise. [lesson 08](lessons/08-repeat-runs-and-confidence-intervals.md), with Switchyard's two builds as the example.

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| The noise floor from an A/A run, with its interval | | |
| A fake difference from a fixed run order, gone when the order is randomised | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
