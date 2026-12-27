# 01 Kernels that use the whole GPU

> ML systems track · Time 4 weeks at 12–15 hours a week · Builds on the [C++ and CUDA deep dive](../../ai-infrastructure/deep-dives/cpp-and-cuda/README.md) · Status ready, T4 measurements pending

## What you'll build

Matrix multiply and softmax in CUDA, the two kernels that a language model spends most of its time in. You start with the obvious version and make it faster in steps: tiles in shared memory, patches in registers, 16-bit floats, and loads that start early. Before each step you work out which of the hardware's limits is holding you back. At the end you put your best kernel beside cuBLAS and explain the gap.

**You don't need a GPU for the lessons.** Your kernels run on your own CPU, where ThreadSanitizer finds a missing barrier by its line. The compiler shows you the T4's machine code without a T4. The timings come from one free Google Colab session, for which you write down every prediction first. If Colab has no GPU for you, the module still counts as done.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Draw your machine's limits](lessons/01-draw-your-machines-limits.md) | A roofline from your own measurements. A benchmark with right answers and a false peak. |
| 1 | 02 | [Matrix multiply the obvious way](lessons/02-matrix-multiply-the-obvious-way.md) | Two loops with the same arithmetic, one many times faster. A small cache model that says why, and a size that breaks it. |
| 2 | 03 | [Tiles in shared memory](lessons/03-tiles-in-shared-memory.md) | A CUDA kernel that you run and check on the CPU. Lose a barrier, and let ThreadSanitizer find it. |
| 2 | 04 | [Registers and occupancy](lessons/04-registers-and-occupancy.md) | One kernel with two dials, and a table of what fits on an SM. Ask for too many registers. |
| 3 | 05 | [Half precision, and the numbers it loses](lessons/05-half-precision.md) | The same kernel in 16 bits, added up in two ways. One of them loses half of a long sum. |
| 3 | 06 | [A softmax that doesn't overflow](lessons/06-a-softmax-that-doesnt-overflow.md) | Two kernels, 24 rows chosen to be hard, and a test that can't see `NaN`. |
| 4 | 07 | [Against cuBLAS](lessons/07-against-cublas.md) | A budget of cycles, loads that start early, and a compiler that moves them back. |
| 4 | 08 | [One session on the T4](lessons/08-one-session-on-the-t4.md) | Every T4 step in one script, which refuses to run a step without a prediction. |

## The review lab

A teammate has a 16-bit matrix multiply that promises the speed of one of your kernels and the accuracy of the other. Its check passes. Review it, reproduce what's wrong, and fix it. [Review lab](review-lab.md)

**The lab is required:** the module is done when both gates pass.

## The gate

- Run your kernels on the CPU against sums in double, at sizes and values that the lessons don't use.
- Run them again under ThreadSanitizer and AddressSanitizer.
- Read the T4's machine code: few loads for each multiply-add, no spilled registers, and the next tile's loads before the arithmetic.
- Look for a prediction for every step of the T4 session.
- Plant six bugs, one per copy. Each must be caught.

It needs no GPU, and it judges no timings. [Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Place a kernel on a roofline, say whether memory or arithmetic limits it, and explain what each barrier in a tiled kernel waits for. |
| Intermediate | Work out a tile's intensity and an SM's occupancy from the compiler's output, choose where 16 bits are enough, and check a kernel without a GPU. |
| Senior | Predict which limit comes next before you change a kernel, find in the machine code why a good idea didn't help, and tell a wrong model from a wrong measurement. |

## Practice

- A loss that keeps its small values, and matrix multiply in bfloat16. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
