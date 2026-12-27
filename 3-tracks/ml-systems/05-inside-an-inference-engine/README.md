# 05 Inside an inference engine

> ML systems track · Time 5 weeks at 12–15 hours a week · Builds on [Attention without the big matrix](../02-attention-without-the-big-matrix/README.md) · Status ready, T4 measurements pending

## What you'll build

The program around a language model that decides who gets memory and whose turn it is. You start with a plain loop that writes the same story as llama.cpp, and every later version has to write the same tokens. You cut the memory into pages, mix requests in batches that change at every step, and take pages away when they run out. You make the weights four times smaller and measure what that does to the model's opinions. You let a cheap guesser run ahead, and prove that it can't change a word. At the end, Part 02's attention kernel reads your pages where they are.

**You don't need a GPU to finish the module.** The model has 292,800 weights and runs on any CPU. The gate runs the kernel in Triton's interpreter. One optional Colab session measures it on a T4 with the shape of a real model. Colab had no T4 for us yet, so our own numbers are still missing.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [The plain loop, and the memory it wastes](lessons/01-the-plain-loop-and-the-memory-it-wastes.md) | A real model in 130 lines, checked against llama.cpp. A server that uses a seventh of its memory. |
| 1 | 02 | [Pages and a page table](lessons/02-pages-and-a-page-table.md) | A pool, users for each page, and copies only on writing. A bug that looks like an improvement. |
| 2 | 03 | [Batches that change at every step](lessons/03-batches-that-change-at-every-step.md) | An engine. A budget that keeps a long prompt from stopping everybody, and a leak between users. |
| 2 | 04 | [Out of pages: evict, and recompute](lessons/04-out-of-pages-evict-and-recompute.md) | Overbooking. Twice the speed with the same memory, and why the newest has to go. |
| 3 | 05 | [int8 weights, and what quality costs](lessons/05-int8-weights-and-what-quality-costs.md) | A distance between two models, a kernel for bytes, and a model that writes perfect English about eating people. |
| 4 | 06 | [Guess ahead with a small model](lessons/06-guess-ahead-with-a-small-model.md) | Twice the tokens per second for one user, with the same words and the same odds. |
| 5 | 07 | [Attention that reads pages, on the T4](lessons/07-attention-that-reads-pages.md) | A kernel with a page table, and a session that's ready to run. |

## The review lab

A teammate keeps the pages of finished requests, so that a known beginning isn't read again. It reads seven times less, and the answers in its check are the same. Review it, reproduce what's wrong, and fix it. [Review lab](review-lab.md)

**The lab is required:** the module is done when both gates pass.

## The gate

- Write what llama.cpp writes, with and without a cache.
- Read, fork, cut and leave at random, on pages of two sizes, and lose none.
- Serve crowds with too little memory, and compare every answer with the model's own best tokens.
- Keep an old request's place, whatever its size.
- Measure int8 against the exact sum, and guesses against the exact odds.
- Read pages in random order with the kernel.
- Plant seven bugs, one per copy. Each must be caught.

It judges no timings. [Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Explain what a KV cache holds, how large it gets, and why requests share a batch. |
| Intermediate | Build a page table with shared pages, choose a step's work under a budget, and prove that no change altered the answers. |
| Senior | Predict from bytes and FLOPs what batching, int8 and guessing are worth on a given GPU, and choose an eviction rule with an eye on the unlucky request, not only on the average. |

## Practice

- Guess inside the engine. Then swap pages out instead of recomputing them. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
