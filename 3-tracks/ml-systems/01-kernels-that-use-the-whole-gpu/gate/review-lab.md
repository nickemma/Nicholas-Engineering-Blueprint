# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the pull request, reviewed and fixed in your own lab directory.

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/01-kernels-that-use-the-whole-gpu/gate/review-lab.sh" "$PWD"
~~~

It needs no GPU. When its own checks are done, it runs the [module's gate](README.md) on the same code.

## What it checks

1. `REVIEW.md` has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line`, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right. The lab's worked review is for that.
2. **Every size works.** It runs `matmul_fast` on the CPU at *n* = 1, 63, 70 and 130. A kernel that hasn't finished after 20 seconds has failed.
3. **The error is at most one rounding to half**, for values around zero, for positive ones, and for values up to 10.
4. No data race and no access outside the arrays.
5. **The block calculates while the next tiles travel.** In the T4's machine code, no store into shared memory comes between the barrier and the first multiply-add, and at least 16 loads start before a quarter of the arithmetic is done. At least two blocks fit on an SM, and nothing is spilled.
6. **`check_fast` does its job.** It passes your kernel and fails three broken ones: one that writes `NaN` into its last row, one that adds up in half from the first product to the last, and one whose threads return early outside the matrix.
7. The [module's gate](README.md) passes on the same code.

You may change how the kernel works. Its name, its arguments, its tiles of 64 and its blocks of 16 × 16 threads have to stay.
