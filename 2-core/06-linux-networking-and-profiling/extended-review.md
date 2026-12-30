# Core 06 · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 01: A slow service, and the USE method

1. Explain the USE method, and apply it to Switchyard's workers and its database pool.

### Lesson 10: Watch TCP on a lossy link

2. Describe the three packets of a TCP handshake.
3. Why is HTTP/1.1 readable in `tcpdump` but gRPC isn't?
4. What's an ephemeral port?

### Lesson 13: Trace and profile the wire

5. Define a trace and a span. What does a `traceparent` header contain?
6. Gateway collector or sidecar: what does each cost and buy?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 01 | Name the U, the S and the E for Switchyard's workers | | |
| 10 | Describe a handshake you captured, packet by packet | | |
| 10 | Did your SYN capture explain the seven-second tail Core 02 left open? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** You replaced the slow checksum, and p99 fell from about 25 ms to 9 on a link that loses 0.05% of its packets. Now the service runs over a link that loses 2%. What do you expect from your fix, and what do you look at?

<details>
<summary>One good answer</summary>

Hardly anything at p99. With 2% loss, more than one request in a hundred loses a packet, and then waits until TCP sends it again. If no later packet shows the gap, that's a timer of about 200 ms on Linux. So the slowest hundredth is waiting for the network, whichever checksum you use.

Look at the retransmits before you profile anything: in the [evidence](evidence/README.md), a clean run had none, and the lossy one 17. The fix is still worth keeping, since it saves processor time. But the next one has to be about the network: fewer round trips, or a second try before the timer. A result belongs to its conditions, so write them next to it. [lesson 10](lessons/10-watch-tcp-on-a-lossy-link.md) and [lesson 14](lessons/14-measure-the-fix-under-contention.md)

</details>

**2.** Marketing expects 650 requests a second. Your comparison ran at 95. Can you promise it?

<details>
<summary>One good answer</summary>

Not from this comparison. At 650, the slow build timed out, and even the load generator fell behind, so nobody has seen how the fast one behaves there ([evidence](evidence/README.md)). What you do know is a reason for hope: the checksum took 790 of 860 ms of processor time, and that's nearly gone.

So find the knee for the new build. Raise the rate in steps until latency bends upwards or requests fail, and check at each step that the generator kept up. Then promise something well below that point. [lesson 01](lessons/01-a-slow-service-and-the-use-method.md) for the knee, [lesson 08](lessons/08-the-method-end-to-end.md) for the method.

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| `tcpdump` shows the handshake and the HTTP request | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
