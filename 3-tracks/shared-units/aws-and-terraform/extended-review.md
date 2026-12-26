# AWS and Terraform · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### The whole module

1. What does `terraform plan` compare? What is the state file for?
2. Public and private subnets: which resources go in which here, and why?
3. Execution role vs task role.
4. Map each AWS service to the part of the local stack it replaces, and name one thing you had to rebuild.
5. Why does SQS not need the attempt header? How does the adapter delay a retry?
6. Roughly what does this configuration cost a day, and what protects you from forgetting it?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| — | What does `terraform plan` compare, and with what? | | |
| — | Execution role vs task role: what does each allow? | | |
| — | Which part of the local stack does each AWS resource replace, and what did you have to rebuild? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Your plan has one database without a standby (`multi_az = false`) and one task for each service, to keep the lab cheap. Now there's a paying customer. They accept a minute without service, and no lost orders. What do you change first, and what's still not covered?

<details>
<summary>One good answer</summary>

The database comes first. With `multi_az = true` there's a standby in a second zone, and a commit waits for both. If a zone fails, the standby takes over in a minute or two, and nothing that was confirmed is lost. Then `desired_count` goes from 1 to 2 for the API, or the minute is spent waiting for a new task.

A whole *region* isn't covered. The copy in another region runs behind, so its last seconds would be missing, and "no lost orders" isn't true for that case. Say so, with a price for the alternative, and let the customer decide. [lesson 04](lessons/04-run-fargate-with-rds.md)

</details>

**2.** Jobs used to take ten seconds. A new kind takes three minutes. The queue's visibility timeout is 60 seconds. What happens?

<details>
<summary>One good answer</summary>

After a minute SQS believes that the worker has died, and gives the message to another one, while the first is still busy. After two minutes, a third one gets it. Every long job is done up to three times, and may end in the dead-letter queue although nothing failed.

The timeout is a lease. Make it longer than the longest job, or let the worker extend it while it works. The second is better if times vary, because a worker that really dies is then noticed quickly. And keep the handler safe to repeat, because a late delete can always happen. [lesson 05](lessons/05-delivery-and-observability.md)

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| An offline Terraform plan | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
