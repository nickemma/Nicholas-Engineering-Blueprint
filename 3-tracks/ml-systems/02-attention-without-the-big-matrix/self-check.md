# Self-check · Attention without the big matrix

| Lesson | Explain from memory |
|---|---|
| 01 | What grows with *T* in attention, and what with *T*²? How many copies of the table are alive at once, and why not more? Why must a reference look different from the code it checks? |
| 02 | Which three things does a running softmax keep? What does it multiply the old sums by when a larger score turns up, and why is that enough? Which rows can't show a missing repair? |
| 03 | What does one program work out, and what does it load for each tile? Why must a key that doesn't exist get minus infinity? When is a low register count bad news? |
| 04 | Which tiles need a mask, and which are skipped? How do you test that a model is causal without knowing its right answers? |
| 05 | Which step of attention loses the most digits, and how did you find out? Why is one fixed error limit wrong? What does a second implementation tell you that a reference can't? |
| 06 | Which attention kernel does PyTorch run on a T4, and why not the other one? What does your own mask cost? Why does the table cost time as well as memory? |
| 07 | What does a rehearsal find that a compiler doesn't? What does `pipefail` change? |

## Rebuild it from memory

Write the kernel's loop on paper: the loads, the scores, the mask, the new top, the repair, and the two sums. Next to each line, write its shape, for tiles of `M` rows and `N` keys.

Then take a row with the scores 2, 5, 5 and 1, two at a time, and the values 1, 2, 3 and 4. Work out `top`, `total` and `acc` after each pair, and the result. `py/running.py` knows the answer.

Last, take a model with 16 heads of 64 and a prompt of 10,000 tokens, in 16 bits. How much memory does the whole matrix need for one layer? How much does your kernel need? How many tiles of 32 does one causal head work on?

Check your answers against [lesson 02](lessons/02-a-running-softmax.md), [lesson 01](lessons/01-attention-that-writes-the-whole-matrix.md) and [lesson 04](lessons/04-the-causal-mask-and-work-you-can-skip.md).
