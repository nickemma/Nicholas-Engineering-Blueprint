# Self-check · Inside an inference engine

| Lesson | Explain from memory |
|---|---|
| 01 | Why can keys and values be kept? How many bytes does a token need, in general? How do you know that two loops really write the same, if their scores differ? |
| 02 | What's in a pool, and what's in a table? When must a page be copied? What does `grow` do if there aren't enough pages? |
| 03 | What's the only difference between a request that reads its prompt and one that writes? What does the budget do for whom? What separates two requests in one batch? |
| 04 | Why can the engine let in more requests than it has room for? Who's evicted, and why does that let everybody finish? What does an eviction cost? |
| 05 | What are a code and a step? How do you measure what a smaller model gets wrong? When are bytes slower than floats? |
| 06 | Why is checking five tokens as cheap as writing one? What's the rule for keeping a guess if the model rolls dice, and what do you draw from after a refusal? |
| 07 | What does the kernel load first? Why are about 27 requests nearly free on a T4? What did the copy cost, and where? |

## Rebuild it from memory

Draw a pool of eight pages for 4 tokens each. Request A reads 10 tokens. Fork it into B. A writes 3 more tokens, then B writes 1. Then A leaves. After each step, write down both tables, the users of each page, and the free list.

Then plan a server. A model has 8 billion weights in float16 and needs 128 KiB per token for keys and values. The GPU has 24 GB of memory, 800 GB/s, and does 40 TFLOP/s in float16. How much memory is left for pages, and for how many tokens? How long does a step take for one request, at least? From how many requests on does arithmetic decide? What changes in each answer if the weights are int8?

Last, write the eviction rule in one sentence, and then a second sentence that proves that every request gets done.

Check the drawing with `print(table.pages, pool.users)` in a small program, and the plan with the formulas in [lesson 01](lessons/01-the-plain-loop-and-the-memory-it-wastes.md) and [lesson 07](lessons/07-attention-that-reads-pages.md).
