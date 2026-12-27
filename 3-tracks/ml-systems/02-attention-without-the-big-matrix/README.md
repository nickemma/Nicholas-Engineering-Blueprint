# 02 Attention without the big matrix

> ML systems track · Time 4 weeks at 12–15 hours a week · Builds on [Kernels that use the whole GPU](../01-kernels-that-use-the-whole-gpu/README.md) · Status ready, T4 measurements pending

## What you'll build

An attention kernel in Triton whose memory doesn't grow with the square of the prompt. You start with the formula as it's written, predict the prompt that breaks it, and break it. Then you find a small state that replaces the big matrix, first on paper, then in Python, then in tiles on a GPU. It's the idea behind FlashAttention. You'll also learn which wrong digits are your fault, and which kernel PyTorch really runs when you call its attention.

**You don't need a GPU for the lessons.** Triton's interpreter runs your kernel on the CPU, and its compiler shows you what the T4 would run. The timings come from one free Google Colab session, for which you write down every prediction first. If Colab has no GPU for you, the module still counts as done.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Attention that writes the whole matrix](lessons/01-attention-that-writes-the-whole-matrix.md) | The formula, a reference that shares no line with it, and a prompt length that runs out of memory where you said it would. |
| 1 | 02 | [A running softmax](lessons/02-a-running-softmax.md) | Three numbers and a vector that replace a row of the matrix. A test that knows where to put the largest score. |
| 2 | 03 | [Tiled attention in Triton](lessons/03-tiled-attention-in-triton.md) | The kernel, checked on the CPU. Tile and warps chosen from the compiler's numbers, and a low register count that's bad news. |
| 2 | 04 | [The causal mask, and work you can skip](lessons/04-the-causal-mask-and-work-you-can-skip.md) | Half the work gone, and a test that changes the future. |
| 3 | 05 | [Where wrong numbers come from](lessons/05-where-wrong-numbers-come-from.md) | The step that loses the digits, found by swapping one at a time. An error limit that means something. |
| 3 | 06 | [Against PyTorch's own](lessons/06-against-pytorchs-own.md) | Which kernel PyTorch picks, read from its source. A benchmark that you can spoil with one innocent argument. |
| 4 | 07 | [One session on the T4](lessons/07-one-session-on-the-t4.md) | Every T4 step in one script, rehearsed at home. A rehearsal that couldn't fail, and one that can. |

## The review lab

A teammate has added attention over a sliding window, so that the time grows with the prompt and not with its square. Twelve of twelve checks pass. Review it, reproduce what's wrong, and fix it. [Review lab](review-lab.md)

**The lab is required:** the module is done when both gates pass.

## The gate

- Run your kernel in Triton's interpreter against the gate's own reference in double, at sizes and scores that the lessons don't use.
- Change the future, and compare the past bit by bit. Fill later tiles with `NaN`, and see whether your kernel touches them.
- Compile your settings for the T4: they have to fit, and hardly spill.
- Rehearse the T4 session, with a prediction for every step.
- Plant six bugs, one per copy. Each must be caught.

It needs no GPU, and it judges no timings. [Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Work out what attention costs in memory and time for a given prompt, and explain why a running softmax gives the same answer as the whole matrix. |
| Intermediate | Write and check a tiled attention kernel, choose its tile and warps from the compiler's output, and set an error limit that follows the difficulty of the input. |
| Senior | Say which kernel a framework will pick and why, spot a benchmark whose two sides do different work, and find two bugs that hide each other. |

## Practice

- Attention for one new token against cached keys, and a kernel that tells you which token was looked at most. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
