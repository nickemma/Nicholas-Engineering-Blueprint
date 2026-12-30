# Kubernetes and delivery · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 01: Run Switchyard on kind

1. Liveness vs readiness: what does failing each do? Predict: a liveness probe pings the database, and the database is slow for a minute. What happens?
2. Requests vs limits: which does the scheduler use, and which does the kernel enforce?
3. Predict: you roll out a version whose Pods never become ready. What do users see, and why?

### Lesson 03: Deploy the jobs path with persistent storage

4. What does a StatefulSet guarantee that a Deployment doesn't?
5. Why run migrations as a Job, or a hook, rather than in the service?

### Lesson 04: Give each Raft peer a stable identity

6. Why does `metad` need `podManagementPolicy: Parallel` and `publishNotReadyAddresses`?
7. What does a PodDisruptionBudget protect against, and what doesn't it?

### Lesson 05: Roll out a canary with Helm

8. This unit's canary gets traffic only on an explicit `/candidate/` route. What does that give up compared with sending a random share of real users to it, and what does it gain?
9. What's the difference between `--reuse-values` and `--reset-then-reuse-values`?

### Lesson 06: Build once and promote by digest

10. Tag and digest: define each. Which does the cluster run when you deploy by digest?

### Lesson 08: Alert on budget burn

11. Explain the multi-window, multi-burn-rate page. Why both windows?

### Lesson 09: Reconcile worker replicas against backlog

12. What makes the reconciler level-triggered? Why does that make it safe to crash and restart?
13. Why scale up at once and down slowly? Why does a bad sample reset the count of quiet readings?
14. What RBAC does the autoscaler have, exactly?
15. Why must the chart stop setting `replicas`? What happened on the upgrade that stopped setting it?

### Lesson 10: Enforce the deployment boundary

16. This unit's policies allow listed ingress to selected Pods. What would a default-deny policy for the whole namespace add, and why would DNS then need its own egress rule?
17. What does Pod Security's `restricted` level require?
18. Why remove a token from a Pod whose account can do almost nothing?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 01 | Liveness vs readiness: what goes wrong if a liveness probe checks a database? | | |
| 02 | What does an HTTP router in front of Services see that a Service can't, and what does it cost? | | |
| 03 | Why run migrations as a Job, and why were the API Pods ready with no schema? | | |
| 05 | Why can a rolling update hide a failed canary, and which signal still caught it? | | |
| 06 | Tags and digests: what is each, and which do you deploy? | | |
| 06 | Why build once and pass the file between jobs? | | |
| 06 | Why must a promotion done with `kubectl set image` be recorded in Helm, and what did `--force-conflicts` do? | | |
| 09 | What makes the reconciler level-triggered, and why is that safe to restart? | | |
| 09 | Why does scale-down wait for three quiet readings, and what resets the count? | | |
| 09 | What can the reconciler's service account do, and what can't it? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Losing up to a minute of confirmed jobs was fine. A new contract allows five seconds. You archive PostgreSQL's WAL to a store outside the cluster. What do you change, and what will it cost?

<details>
<summary>One good answer</summary>

Archiving sends whole segments, and after a set time even one that isn't full. You could force one every five seconds. Each is 16 MB, however little is in it. On a busy day, that's 17,000 segments, nearly all of them mostly empty, and one failed upload already breaks the promise.

Below some point, archives are the wrong tool. Let a second PostgreSQL outside the cluster receive the WAL as a stream. It's usually behind by less than a second. If *nothing* may be lost, each commit has to wait for that copy, and then every job pays for the distance, all year, for a day that may never come. Whichever you choose, lose the cluster on purpose and measure. [lesson 11](lessons/11-lose-the-cluster-and-restore-it-in-another.md)

</details>

**2.** Every morning at nine, 3,000 jobs arrive at once. Each takes two seconds. Your controller allows four workers. When are they done, and what do you do if that's too late?

<details>
<summary>One good answer</summary>

The rule is `min(4, 1 + backlog/3)`, so all four start at once. 3,000 × 2 / 4 = 1,500 seconds, 25 minutes. The controller does what it can, and its upper bound decides.

You could raise the bound to 20, and be done in five minutes. But the bound protects somebody: each worker needs connections to PostgreSQL and room on the nodes. So look there first, then raise it, and keep a number that a bug can't exceed. If the jobs always come at nine, ask whether they have to come at once. [lesson 09](lessons/09-reconcile-worker-replicas-against-backlog.md)

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| A drain refused by the disruption budget | | |
| A failed canary: its route `503`, stable `200`, and `rollout status` timing out | | |
| The same digest under two tags; a tag moved | | |
| One request's spans from the entry and a stable frontend, with the parent link | | |
| Every promtool test passing; one that failed first, and why | | |
| The canary alert firing and clearing, with stable never alerting | | |
| A burst: the reconciler's decisions and the backlog over time | | |
| A client Pod before and after network policy: entry allowed, jobs and PostgreSQL timing out | | |
| A root Pod refused by Pod Security | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
