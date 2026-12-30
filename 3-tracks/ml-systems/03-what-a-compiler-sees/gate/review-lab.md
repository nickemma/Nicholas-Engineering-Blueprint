# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the pull request, reviewed and fixed in your own lab directory.

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/03-what-a-compiler-sees/gate/review-lab.sh" "$PWD"
~~~

It needs no GPU. When its own checks are done, it runs the [module's gate](README.md) on the same code.

## What it checks

1. `REVIEW.md` has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line`, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right. The lab's worked review is for that.
2. **A graph with another number gets its own kernels.** It calls one function three times, with another Python number each time.
3. **A graph in another type gets its own kernels.** Float32, then float16, then float32 again.
4. **`a - b` and `b - a` are different**, also within one graph.
5. **Zero times infinity is still `NaN`,** and so is zero times `NaN`.
6. **The same block is built once, and equal work is done once.** That's what the pull request is for. Three calls of the block with different weights must build one set of kernels. And `(x + w) * (w + x) * 1` has to come down to two operations.
7. **`check_cache` does its job.** It passes your cache, and a right one that runs PyTorch's operations. It fails four broken ones: one that ignores numbers, one that ignores types, one for which anything times 0 is 0, and one that confuses `a - b` with `b - a`.
8. The [module's gate](README.md) passes on the same code.

You may change how the cache works. The names of the files, `call(function, *tensors)` and `KNOWN` have to stay, and `cache.py` has to build its kernels with `Fused`.
