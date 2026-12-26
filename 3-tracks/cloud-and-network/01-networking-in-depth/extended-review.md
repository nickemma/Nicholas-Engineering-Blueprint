# Networking in depth · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 08: Diagnose a partial partition

1. What does `tc qdisc ... netem delay` on an interface change, and in which direction?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Your link to London has been upgraded from 20 Mbit/s to 1 Gbit/s. The round trip is still 40 ms, and a single transfer still gets about 4 Mbit/s. The provider says that the line is fine. Who is right?

<details>
<summary>One good answer</summary>

Probably the provider. A sender may only have so many bytes on their way before it has to wait for an answer. If that's 16 KiB, it sends them and waits 40 ms, whatever the line could do. In the [evidence](evidence/README.md), a buffer of this size gave 4.6 Mbit/s, and not a single packet was sent twice.

That's how you tell the causes apart: with loss, you'd see packets sent again. Without them, look at the window. To fill 1 Gbit/s at 40 ms, 5 MB have to be on their way at any time. So raise the buffers on both sides, and measure again. If one transfer still can't do it, several at once will show whether the line can. [lesson 02](lessons/02-separate-window-limits-from-loss.md), and [lesson 01](lessons/01-calibrate-a-network-you-can-break.md) for the byte budget.

</details>

**2.** Every evening, a backup runs, and then your colleagues can't use video calls. The backup needs the full speed. What do you change?

<details>
<summary>One good answer</summary>

Not the backup, but the queue. It fills the buffer in front of the slowest link, and each packet of a call has to wait behind all of it. In the [evidence](evidence/README.md), the round trip went from 40 to 121 ms this way. The link isn't too slow, the line in front of it is too long.

With FQ-CoDel, each connection gets a queue of its own, and none may stand for long. The round trip stayed at 40.5 ms, and the big transfer lost about 2% of its speed, 18.5 and not 18.9 Mbit/s. It has to run where the queue builds up, which is the router in front of the slow link, and not the computer that sends the backup. [lesson 04](lessons/04-measure-a-deep-queue-under-load.md)

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| A partial partition: terms unchanged; a new leader when isolated | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
