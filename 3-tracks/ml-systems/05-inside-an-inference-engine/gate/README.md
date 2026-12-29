# Gate · Inside an inference engine

From your lab directory, after [lesson 07](../lessons/07-attention-that-reads-pages.md)'s rehearsal, run:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/05-inside-an-inference-engine/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint, and `tools/lab` mounts it read-only, as you set it up in the deep dive's lesson 08. The gate leaves your code alone, and works with copies in a temporary directory. It needs no GPU, and takes less than a minute.

The first line of its output names the seed. To repeat a run, set it inside the container: `./tools/lab env GATE_SEED=7 bash ...`.

An answer is right if each of its tokens is the model's best one, worked out in one pass without any cache. Scores that are within a thousandth of each other count as equal.

| Check | Passing result |
|---|---|
| The model | It writes llama.cpp's story. Text with letters that aren't in the list comes back unchanged. Both loops write the best tokens for random prompts |
| Pages | At least 250 random reads, forks, cuts and goodbyes on pages of 16 and of 5 tokens: right scores, copies when needed, nothing changed by a failed `grow`, and every page comes back |
| The engine | 30 random requests, three times, with much memory and with little: all answers are right, no page is lost, no step goes over its budget. With dice, answers don't depend on who else is there. An answer ends with the stop token |
| The order | A long request among short ones is done in about the order it came |
| int8 | No weight is off by more than half a step, the kernels agree with the exact sum, and a step per row beats one step for all |
| Guesses | The model's best tokens with 1, 3 and 8 guesses, fewer passes, and odds that are off by less than a millionth |
| The paged kernel | It agrees with attention on a copy, for pages in random order and lengths around the edge of a page |
| Planted bugs | Seven copies with one bug each are caught: writing in a shared page, giving back half a page, evicting the oldest, one dice for all, one code too many, keeping wrong guesses, and the wrong key head |

It can't tell you how fast your engine is on a GPU.

The [review lab](../review-lab.md) has its own gate, `gate/review-lab.sh`. Its checks are on [a separate page](review-lab.md), because each one is named after the problem it looks for: read it after you've written your review.

A pass looks like this:

~~~text
== your code, with random texts from seed 7
PASS  like llama.cpp: Once upon a time, there was a little girl named Lily. She loved to play
PASS  letters that aren't in the list survive
PASS  plain: 40 best tokens for prompts of 43, 19, 10, 61
PASS  forgetful: 40 best tokens for prompts of 43, 19, 10, 61
PASS  a table that can't grow is left as it was
PASS  pages of 16: 250 random reads, forks, cuts: scores off by 2.1e-05, 23 copies, 29 times full
PASS  pages of 16: all 25 pages came back
PASS  a table that can't grow is left as it was
PASS  pages of 5: 250 random reads, forks, cuts: scores off by 1.8e-05, 19 copies, 5 times full
PASS  pages of 5: all 80 pages came back
PASS  300 pages of 16: 0 of 30 answers wrong, 0 evictions, 0 pages lost, at most 64 tokens a step
PASS  18 pages of 16: 0 of 30 answers wrong, 4 evictions, 0 pages lost, at most 40 tokens a step
PASS  40 pages of 7: 0 of 30 answers wrong, 3 evictions, 0 pages lost, at most 9 tokens a step
PASS  with dice: 12 answers are the same alone and in a crowd
PASS  an answer ends with the stop token
PASS  a long request came as number 4 and was done as number 4 of 31
PASS  no weight of (40, 108) is off by more than half a step: 0.500
PASS  floats: the kernel is off by 6.2e-09
PASS  bytes: the kernel is off by 1.8e-07
PASS  distance on random texts: 0.0010 with a step per row, 0.0050 with one for all
PASS  1 ahead: 5 answers are the model's best, with 187 passes for 300 tokens
PASS  3 ahead: 5 answers are the model's best, with 131 passes for 300 tokens
PASS  8 ahead: 5 answers are the model's best, with 98 passes for 300 tokens
PASS  good guesses save passes
PASS  the rule keeps the odds: off by up to 1.1e-07 for 50 random pairs
PASS  with dice and a model that's sure: 5 answers are its best tokens
PASS  4 heads on 2, d = 8, pages of 16, 1, 16, 17, 30 tokens: off by 1.3e-07
PASS  3 heads on 3, d = 16, pages of 8, 1, 8, 9, 31 tokens: off by 1.8e-07
PASS  4 heads on 1, d = 4, pages of 16, 1, 16, 17, 22 tokens: off by 1.8e-07
== planted bugs
caught: evicts the oldest: a long request came as number 4 and was done as number 26 of 31
caught: gives back half a page: IndexError: list index out of range
caught: keeps wrong guesses: OutOfPages: 
caught: one code too many: no weight of (40, 108) is off by more than half a step: 256.000
caught: one dice for all: with dice: 12 answers are the same alone and in a crowd
caught: the wrong key head: 4 heads on 2, d = 8, pages of 16, 1, 16, 17, 30 tokens: off by 1.6e+00
caught: writes in a shared page: pages of 16: 250 random reads, forks, cuts: scores off by 2.5e+00, 6 copies, 0 times full
engine gate: pass
~~~
