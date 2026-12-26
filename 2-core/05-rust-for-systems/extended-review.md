# Core 05 · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 04: Move work to a single owner

1. Define `Send` and `Sync`. Why isn't `Rc` `Send`?
2. What does `move` do in `thread::spawn(move || ...)`, and why is it needed?
3. How does the appender guarantee one writer without a lock around the file?
4. Explain the deadlock from lesson 04's break-it

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 04 | Define `Send` and `Sync`. Why does `Mutex<T>` contain its data? | | |
| 04 | Explain the deadlock from lesson 04's break-it | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Your ring buffer has one producer and one consumer. Now a second thread should write into it as well. All your tests still pass with two producers. Do you ship it?

<details>
<summary>One good answer</summary>

No. The ring has no lock *because* there's only one producer. Two of them can read the same `write` counter, put their values into the same slot, and move the counter on by one. One value is lost, and that's the harmless case.

Passing tests mean little here. In the [evidence](evidence/README.md), a ring with one wrong memory ordering passed all plain tests, and Loom, Miri and TSan each found it. Write a Loom model with two producers before anything else, and watch it fail. Then choose: a ring for each producer, with a consumer that looks at both, or a bounded channel, which allows many senders and costs a little more. [lesson 06](lessons/06-build-an-spsc-ring.md) and [lesson 07](lessons/07-verify-the-systems-code.md)

</details>

**2.** The service moves from x86-64 to ARM servers. Which of your checks tell you that the ring still works there, and which don't?

<details>
<summary>One good answer</summary>

The plain tests on your laptop don't. An x86 processor keeps stores in order with other stores, so a missing `Release` or `Acquire` hardly ever shows. ARM is allowed to reorder them, and does. [lesson 05](lessons/05-publish-data-with-atomics.md) has a program with this mistake that ran 20,000 times without a failure on x86.

Loom's answer doesn't depend on your processor: it goes through the orders that the *language* allows. Miri and TSan look for a missing "happens before", and not for a bad result, so they find it on x86 too. Run the plain tests on ARM as well, but trust the tools. [lesson 07](lessons/07-verify-the-systems-code.md)

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| 100 records from 4 threads, all intact | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
