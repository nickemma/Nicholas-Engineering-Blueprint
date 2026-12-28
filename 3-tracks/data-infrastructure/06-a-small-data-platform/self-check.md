# Self-check · A small data platform

| Lesson | Explain from memory |
|---|---|
| 01 | Which two things are written in one transaction, and why? Why may a day be shipped twice? What does a reader see while three tables change? |
| 02 | What's the promise, in one sentence? Who looks, and from where? When is somebody woken up, and when not? |
| 03 | What grows by itself? What's the simplest thing that would do the same, and what couldn't it promise? |
| Gate | In how many places is a customer? Which law says "delete", and which one says "keep"? |

## Rebuild it from memory

Follow one event from the machine that sent it to an answer on somebody's screen. Write down every place where it's stored, in which format, and what makes sure that it's there exactly once. Then let the power fail at each arrow, and say what the next run does.

Now follow the *same* event backwards. A customer says that their bill for November 9 is too high by one job. Which question do you ask first, and where? How do you find out whether the event came twice, or the price is wrong, or the lake is behind?

Last, you're on call. It's six in the morning, and the check says "the lake and the warehouse don't agree". What are the three most likely reasons, and what do you look at to tell them apart? What do you do first, before you know the reason?

Check the way of the event with [lesson 01](lessons/01-join-it-up.md), and the morning with [lesson 02](lessons/02-keep-the-promise.md).
