# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the pull request, reviewed and fixed in your own lab directory.

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/02-attention-without-the-big-matrix/gate/review-lab.sh" "$PWD"
~~~

It needs no GPU. When its own checks are done, it runs the [module's gate](README.md) on the same code.

## What it checks

1. `REVIEW.md` has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line`, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right. The lab's worked review is for that.
2. **Every window gives numbers.** It runs `window_attention` with windows of 1, 37, 100 and 200 tokens, in both types, and looks for `NaN`.
3. **A token sees as many tokens as the window says.** It changes the value of the first token that should be out of reach, and of the last one that shouldn't, and looks at one result.
4. **Large scores survive 16 bits:** queries and keys of size 12 and 50 in float16, with an error of at most 1e-2.
5. **Tiles outside the window cost nothing.** It fills them with `NaN`. The last block of the prompt has to stay clean.
6. **`bench_window` compares kernels that do the same job.** Every entry of `WAYS` except the window kernel itself is called with a window of 100, and has to match the reference.
7. **`check_window` does its job.** It passes your kernel, and a right one that isn't written in Triton. It fails three broken ones: one with `NaN` for windows that aren't a multiple of 64, one whose window is a token too long, and one that keeps its scores in half.
8. The [module's gate](README.md) passes on the same code.

You may change how the kernel works. The names of the files, `window_attention` with its arguments, and `WAYS` have to stay.
