# Exercises · Kernels that use the whole GPU

Two separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) and the [review lab](review-lab.md)'s gate pass. Neither needs a GPU. Copy `csrc/`, `tools/` and `.cuda-tools` from your lab into a new directory for each.

## Exercise 1: a loss that keeps its small values

Training needs one number for each row of scores: how surprised the model was by the right answer. That's the **cross-entropy loss**, minus the logarithm of the right token's softmax share. The obvious way is to call lesson 06's softmax and take the logarithm. It never overflows, and it's still wrong in two ways.

### What you hand in

- **`csrc/loss.cuh`**, with a kernel `loss(const float* x, const int* target, float* y, int n)`. `x` has rows of `n` scores, `target` has one position for each row, and `y` gets one loss for each row. One block handles one row.
- **`csrc/check_loss.cpp`**, which runs it on the CPU against a reference in `long double`. It also runs the obvious way, softmax and then logarithm.
- **`NOTES.md`**: the two ways in which the obvious version goes wrong, each with the line of your check's output that shows it, and why your formula has neither.

### Done when

1. The *relative* error is below 1e-6 for rows of 1, 100 and 1,000 scores, with five kinds of scores: between -5 and 5, between -200 and 200, all near -1,000, with every second one masked by minus infinity, and with a target of 18 where all other scores are 0.
2. For scores up to 200, the obvious version gives infinity in some rows. Your check says so, and yours is finite.
3. For the row with 18 and zeros, the obvious version is off by about 5% at *n* = 100. Yours is right to six digits.
4. A target that is itself masked gives a loss of plus infinity, and not `NaN`.
5. ThreadSanitizer is silent, and the kernel compiles for `sm_75` with no spilled registers.

### Hints

What's the logarithm of a share so small that a float calls it 0? Write the loss as a sum of two terms before you write any code, and see which exponentials you still need. For the second problem, ask what 1 + 0.0000015 becomes in a float, and look up `log1pf`. It needs the sum *without* the largest score, so exactly one thread has to leave one out, even if several scores are equally large.

## Exercise 2: matrix multiply in bfloat16

Lesson 05 ended with values up to 64, and results that a half can't hold. Bfloat16 can. The T4 can't calculate in it, but it can store it: load 16 bits, turn them into a float, and turn the sums back at the end.

### What you hand in

- **`csrc/matmul_bf16.cuh`**, with 64 × 64 tiles, 4 × 4 patches and sums in float. The matrices are arrays of `unsigned short`, and the two conversions are your own functions, with integer operations only.
- **`csrc/check_bf16.cpp`**, for the CPU.
- **`NOTES.md`**: the compiler's register count, how many blocks fit on an SM, the instructions that the conversions cost for each tile, and a predicted speed on the T4 beside lesson 05's two kernels, with your reasons.

### Done when

1. For values from 0 to 1 and from 0 to 64, at *n* = 64 and 130, every result is finite, and its relative error is at most 3.91e-3. That's one rounding to bfloat16.
2. A version that only cuts off the lower 16 bits has an error of up to 7.8e-3. Your check fails it.
3. Your conversion back to 16 bits agrees with a reference for every 16-bit pattern, for the numbers halfway between two neighbours, and for infinity. A `NaN` stays a `NaN`.
4. ThreadSanitizer and AddressSanitizer are silent.
5. `NOTES.md` has the instruction counts from `nvdisasm`, not from the source.

### Hints

A bfloat16 is the upper half of a float, so one direction is a shift. For the other, think about what to add before you shift, and what must happen when a number lies exactly halfway. The carry may run into the exponent. Check whether that's a problem.
