# 04 Training on many machines

> ML systems track · Time 4 weeks at 12–15 hours a week · Builds on [Serving and scaling models](../../ai-infrastructure/02-serving-and-scaling-models/README.md), lesson 10 · Status ready

## What you'll build

A training job that runs in several processes and agrees to the last bit. You write the all-reduce that everything rests on, over plain TCP, and predict its time on a link that you slow down yourself. You send gradients while the next ones are being computed, and split the optimiser so that nobody holds all of it. Then you start killing processes. By the end, a job that loses one in the middle of a checkpoint ends with the same weights as one that ran in peace.

**There's no GPU part.** The "machines" are processes on your computer, and `tc` makes the network between them as slow as you like. What this module can't show is how fast real GPUs talk to each other. We didn't measure that, and the lessons say so. One optional step in lesson 07 is for a rented machine with two GPUs.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [All-reduce in a ring](lessons/01-all-reduce-in-a-ring.md) | Two rounds over TCP. The bytes match a formula, all ranks have the same bits, and a hang waits for big messages. |
| 1 | 02 | [What the ring costs](lessons/02-what-the-ring-costs.md) | Two numbers that predict the time over a millionfold range of sizes. A clock that beats physics. |
| 2 | 03 | [Send while you compute](lessons/03-send-while-you-compute.md) | Gradients leave before the backward pass ends, and the weights stay right. |
| 2 | 04 | [Shard the optimiser](lessons/04-shard-the-optimiser.md) | A quarter of the state on each rank, for no extra bytes. One line that assumed it could see everything. |
| 3 | 05 | [A checkpoint that no rank can spoil](lessons/05-a-checkpoint-no-rank-can-spoil.md) | Parts, a barrier and a note. A kill at every point of a save. |
| 3 | 06 | [Kill a rank, and carry on](lessons/06-kill-a-rank-and-carry-on.md) | A supervisor, a dead process, a silent one, and how often to save. |
| 4 | 07 | [Read NCCL](lessons/07-read-nccl.md) | Your loops and your formula in NVIDIA's library, and five kinds of hang. |

## The review lab

A teammate saves checkpoints in a background thread, so that the training doesn't wait. The loaded state is equal, bit by bit. Review it, reproduce what's wrong, and fix it. [Review lab](review-lab.md)

**The lab is required:** the module is done when both gates pass.

## The gate

- Add up lists of awkward lengths on two and five ranks, and count the bytes.
- Send 200 MB between two ranks without a hang.
- Train in all three ways against one process that sees every example.
- Kill a rank at four points around a save, damage a part, and change the number of ranks.
- Freeze a rank, and see whether the job goes on.
- Plant seven bugs, one per copy. Each must be caught.

It judges no timings. [Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Explain what an all-reduce does, and why every rank has to make the same calls in the same order. |
| Intermediate | Predict the communication time of a step from bandwidth and delay, split the optimiser's state, and write checkpoints that survive a kill at any point. |
| Senior | Find the rank that a hang started at, choose a checkpoint distance and a timeout with reasons, and tell which parts of a design stop being right when no rank sees everything. |

## Practice

- Keep only your own weights, and fetch the rest layer by layer. Then add up sums in a tree. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
