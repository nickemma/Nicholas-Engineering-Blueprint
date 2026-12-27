# 03 What a compiler sees

> ML systems track · Time 3 weeks at 12–15 hours a week · Builds on [Attention without the big matrix](../02-attention-without-the-big-matrix/README.md) · Status ready, T4 measurements pending

## What you'll build

A small compiler for models. It records what a function does to its tensors, joins operations that can share a loop, and writes one Triton kernel for each group. Random programs then find the mistakes in it. After that you plug it into `torch.compile`, and find out when that one line gives you a tenth of the running time, and when it gives you nothing but a slow start.

**You don't need a GPU for the lessons.** Your kernels run in Triton's interpreter, and `torch.compile` writes C++ for your CPU. The T4's timings come from one free Google Colab session, for which you write down every prediction first. If Colab has no GPU for you, the module still counts as done.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Record a model as a graph](lessons/01-record-a-model-as-a-graph.md) | Stand-ins without values, a list of 13 operations, and four things that get lost on the way. |
| 1 | 02 | [Fuse operations yourself](lessons/02-fuse-operations-yourself.md) | A program that writes Triton kernels. The bytes that they no longer move. |
| 2 | 03 | [Check that a fused graph means the same](lessons/03-check-that-a-fused-graph-means-the-same.md) | Two hundred random programs, two bugs they find, and an answer in 16 bits that's better than the original's. |
| 2 | 04 | [Graph breaks, guards and recompiles](lessons/04-graph-breaks-guards-and-recompiles.md) | Your fuser behind `torch.compile`. Eleven cases whose graph counts you predict, and a step that looks compiled and isn't. |
| 3 | 05 | [When compiling loses](lessons/05-when-compiling-loses.md) | The number of calls after which compiling pays, and the T4 session. |
| 3 | 06 | [The same model in XLA and TVM](lessons/06-the-same-model-in-xla-and-tvm.md) | Two other compilers on the same block, compared group by group. |

## The review lab

A teammate has given your fuser a cache for its kernels, and a pass that simplifies the graph first. Eighteen of eighteen calls agree. Review it, reproduce what's wrong, and fix it. [Review lab](review-lab.md)

**The lab is required:** the module is done when both gates pass.

## The gate

- Record functions that the lessons don't have, and run the graphs.
- Fuse 150 random programs of the gate's own, and compare them with PyTorch.
- Count the kernels of the block, and the bytes that its maps move.
- Compute in halves with values that overflow one by one.
- Count the graphs that `torch.compile` makes of your step for ten sizes.
- Plant seven bugs, one per copy. Each must be caught.

It needs no GPU, and it judges no timings. [Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Explain what fusion saves, and tell a graph break from a recompile in a log. |
| Intermediate | Get a real model step into one graph, keep it there when sizes change, and predict from the bytes whether compiling will help. |
| Senior | Say what a graph took for granted, find the case where two "equal" programs differ, and decide whether a compiler belongs in a given system at all. |

## Practice

- Fuse the sum of squares into the norm, and write kernels that fit every size. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
