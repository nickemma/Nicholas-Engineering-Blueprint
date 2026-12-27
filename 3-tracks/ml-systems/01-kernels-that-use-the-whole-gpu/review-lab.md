# Review lab: a kernel that promises both

> Module: Kernels that use the whole GPU · Time: ~5 h · Builds on: lessons 03 to 07 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

Lesson 05 left you with a choice. `matmul_half` with sums in half does two multiply-adds per instruction and loses digits. With sums in float it keeps them, at half the rate. A teammate has opened a pull request that promises both, and loads that overlap the arithmetic as well. The code is short and has good comments. Its check passes, ThreadSanitizer is silent, and so is the module's gate.

Your job is to decide whether it can merge. You can't time it, because you have no GPU here. You have what this module gave you: a run on the CPU, a reference in double, and the T4's machine code. Kernels are easy to generate now, by a teammate or by an AI assistant, and a wrong one still gives you a matrix full of numbers. Judging it is the work that's left.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its check passes.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate on it. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#12 A 16-bit matrix multiply with both advantages**
>
> `matmul_half` makes us choose between the speed of half sums and the accuracy of float sums. `matmul_fast` has both.
>
> - Products are added up in half, two at a time, but only within one tile. Each tile's sums then go into a float, so a long sum doesn't lose its small terms.
> - There are two copies of the tiles. While the block calculates with one, it fills the other, so the next tiles travel during the arithmetic and a step never waits for memory.
> - Because no copy is read and written in the same step, one barrier per step is enough.
> - Threads outside the matrix return at once, so padding costs nothing.
>
> **Testing:** `csrc/check_fast.cpp` compares it with sums in double at three sizes, and the error stays below 0.01. ThreadSanitizer finds nothing. `nvcc` compiles it for `sm_75` without spilled registers. The module's gate passes. I haven't timed it on a T4 yet.

The diff, against the lab that lessons 00–08 leave you with:

<!-- file: pr-12.patch -->
~~~diff
diff --git a/csrc/check_fast.cpp b/csrc/check_fast.cpp
new file mode 100644
index 0000000..9c3b4c6
--- /dev/null
+++ b/csrc/check_fast.cpp
@@ -0,0 +1,33 @@
+// Checks matmul_fast on the CPU against sums in double.
+#include <algorithm>
+#include <cmath>
+#include <cstdio>
+#include <random>
+#include <vector>
+
+#include "cpu_cuda.h"
+#include "matmul_fast.cuh"
+
+int main() {
+  int failed = 0;
+  for (const int n : {64, 128, 192}) {
+    std::minstd_rand gen(1);
+    std::uniform_real_distribution<float> values(-0.5f, 0.5f);
+    std::vector<__half> a(n * n), b(n * n), c(n * n);
+    for (auto* m : {&a, &b})
+      for (__half& v : *m) v = __float2half(values(gen));
+    const int blocks = (n + HT - 1) / HT;
+    run_on_cpu({blocks, blocks}, {HT / HR, HT / HR}, [&] { matmul_fast(a.data(), b.data(), c.data(), n); });
+    double worst = 0;
+    for (int row = 0; row < n; ++row)
+      for (int col = 0; col < n; ++col) {
+        double want = 0;
+        for (int i = 0; i < n; ++i) want += static_cast<double>(a[row * n + i]) * b[i * n + col];
+        worst = std::max(worst, std::fabs(c[row * n + col] - want));
+      }
+    const bool ok = worst < 0.01;
+    failed += !ok;
+    std::printf("%-4s fast n %3d: largest error %.1e\n", ok ? "ok" : "FAIL", n, worst);
+  }
+  return failed != 0;
+}
diff --git a/csrc/matmul_fast.cuh b/csrc/matmul_fast.cuh
new file mode 100644
index 0000000..98f1bcc
--- /dev/null
+++ b/csrc/matmul_fast.cuh
@@ -0,0 +1,57 @@
+// matmul_half with float sums' accuracy and half sums' speed. 64 x 64 tiles, 4 x 4 patches.
+//
+// Two copies of the tiles take turns: while the block calculates with one, it fills the
+// other, so a step needs only one barrier and never waits for memory. The products are
+// added up in half, two at a time, and each tile's sums then go into a float.
+#pragma once
+#include "matmul_half.cuh"
+
+__global__ void matmul_fast(const __half* __restrict__ a, const __half* __restrict__ b, __half* __restrict__ c,
+                            int n) {
+  __shared__ __half tile_a[2][HT][HT];
+  __shared__ __half2 tile_b[2][HT][HT / 2];
+  const int y = threadIdx.y * HR, x = threadIdx.x * HR;
+  const int row = blockIdx.y * HT + y, col = blockIdx.x * HT + x;
+  if (row >= n || col >= n) return;  // nothing to do outside the matrix
+
+  const __half zero = __float2half(0.f);
+  const auto fill = [&](int turn, int step) {
+#pragma unroll
+    for (int i = 0; i < HR; ++i)
+#pragma unroll
+      for (int j = 0; j < HR; j += 2) {
+        const bool in_a = row + i < n, in_b = step + y + i < n;
+        const __half* from_a = a + static_cast<size_t>(row + i) * n + step + x + j;
+        const __half* from_b = b + static_cast<size_t>(step + y + i) * n + col + j;
+        tile_a[turn][y + i][x + j] = in_a && step + x + j < n ? from_a[0] : zero;
+        tile_a[turn][y + i][x + j + 1] = in_a && step + x + j + 1 < n ? from_a[1] : zero;
+        tile_b[turn][y + i][(x + j) / 2] = __halves2half2(in_b && col + j < n ? from_b[0] : zero,
+                                                          in_b && col + j + 1 < n ? from_b[1] : zero);
+      }
+  };
+
+  float sum[HR][HR] = {};
+  fill(0, 0);
+  for (int step = 0, turn = 0; step < n; step += HT, turn ^= 1) {
+    __syncthreads();            // this turn's tiles are complete, and nobody reads the others
+    fill(turn ^ 1, step + HT);  // the next tiles travel while we calculate
+    HalfSums sums[HR];
+#pragma unroll
+    for (int k = 0; k < HT; ++k) {
+      __half2 top[HR / 2];
+#pragma unroll
+      for (int j = 0; j < HR / 2; ++j) top[j] = tile_b[turn][k][x / 2 + j];
+#pragma unroll
+      for (int i = 0; i < HR; ++i) sums[i].add(tile_a[turn][y + i][k], top);
+    }
+#pragma unroll
+    for (int i = 0; i < HR; ++i)
+#pragma unroll
+      for (int j = 0; j < HR; ++j) sum[i][j] += __half2float(sums[i].get(j));
+  }
+#pragma unroll
+  for (int i = 0; i < HR; ++i)
+#pragma unroll
+    for (int j = 0; j < HR; ++j)
+      if (row + i < n && col + j < n) c[static_cast<size_t>(row + i) * n + col + j] = __float2half(sum[i][j]);
+}
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. Commit what you have first:

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 01 finished" -->

~~~bash
git add -A && git commit -m "Part 01 finished"
~~~

Save the diff above as `pr-12.patch` at the top of your lab (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-12 && git apply pr-12.patch && rm pr-12.patch -->

~~~bash
git switch -c pr-12
git apply --check pr-12.patch && git apply pr-12.patch && rm pr-12.patch
git status --short
~~~

~~~text
Switched to a new branch 'pr-12'
?? csrc/check_fast.cpp
?? csrc/matmul_fast.cuh
~~~

It only adds two files, so it applies whatever your own code looks like. It does use `HT`, `HR` and `HalfSums` from your `matmul_half.cuh`.

Run the check that the author ran:

<!-- run: g++ -std=c++20 -O2 -march=native -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check-fast csrc/check_fast.cpp && ./build/check-fast -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -march=native -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check-fast csrc/check_fast.cpp
./tools/lab ./build/check-fast
~~~

~~~text
ok   fast n  64: largest error 6.5e-03
ok   fast n 128: largest error 7.7e-03
ok   fast n 192: largest error 8.9e-03
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "A 16-bit matrix multiply with both advantages (PR #12)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. Note what the change promises and what it depends on. Then ask, for each part:

- **Each thread:** which jobs does it do for itself, and which for the other 255? What happens to the others if it leaves?
- **Each barrier:** what does it wait for? The kernels in lesson 03 needed two. Is one enough here? Try to prove it either way.
- **Each 16-bit number:** how large can it get, and how many digits has it left by then?
- **Each load:** which instruction is the first to need its result? "It travels while we calculate" is a claim about the machine code, so look there.
- **Each array in shared memory:** what does it cost, and what does that do to the number of blocks on an SM?
- **The check:** which sizes, which values, which limit? What's the worst result that it would still call `ok`?
- **Each claim in the description:** is it true, and does the testing section show it?

Then **run it**. Copy the author's check to `build/try.cpp`, and change its sizes, its values and the way it measures the error. `-Icsrc` lets the copy find the headers:

~~~bash
cp csrc/check_fast.cpp build/try.cpp
./tools/lab g++ -std=c++20 -O2 -march=native -Wno-unknown-pragmas -pthread -Icsrc -o build/try build/try.cpp
./tools/lab timeout 20 ./build/try; echo "exit $?"
~~~

Your `run_on_cpu` waits at a barrier for all of a block's threads, so a run may never finish. `timeout` ends it with exit code 124. Think about what the T4 would do in the same place: its barrier doesn't wait for threads that have ended.

For the machine code, use `nvdisasm` as in [lesson 07](lessons/07-against-cublas.md), and compare the order of the instructions with `matmul_ahead`'s.

Write what you find in `REVIEW.md` at the top of your lab, in the format from [How to review a change](../../../review-labs/README.md#write-each-finding-so-it-can-be-checked). The gate checks that it has at least three findings, and that each has a severity, a `file:line` from the diff, and a reproduction in a code block. It can't check that you're right. Step 5 is for that.

Write the review **before** you change any code. You'll come back to it in step 5, so commit it as written:

~~~bash
git add REVIEW.md && git commit -m "Review of PR #12"
~~~

## Step 3: Run the gate on the pull request as written

The gate runs the kernel on the CPU at sizes and values of its own, reads the T4's machine code, and gives the pull request's check some broken kernels to catch. At the end it runs the module's own gate, because a fix mustn't break what you built.

The program that checks `REVIEW.md` is written in Go, and the lab's container has no Go. Build it once, outside the container:

~~~bash
CGO_ENABLED=0 go build -C "$blueprint/review-labs/check-review" -o "$PWD/build/check-review" .
~~~

Then run the gate. It takes about two minutes:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/01-kernels-that-use-the-whole-gpu/gate/review-lab.sh" "$PWD"
~~~

On the pull request as written, the review lab's own checks print:

~~~text
PASS  REVIEW.md: 5 findings (4 blocking, 1 nit), each with a location and a reproduction
FAIL  every size works, not only multiples of 64
      drive 30461 1 -0.5 0.5: never finished
      drive 30461 70 -0.5 0.5: never finished
      drive 30461 130 -0.5 0.5: never finished
FAIL  the error is at most one rounding to half
      n = 128, values from -0.5 to 0.5: error 1.8e-03 of the largest result
      n = 64, values from 0 to 1: error 2.7e-03 of the largest result
      n = 128, values from 0 to 1: error 2.5e-03 of the largest result
      n = 192, values from 0 to 1: error 2.0e-03 of the largest result
      n = 128, values from -10 to 10: error 2.0e-03 of the largest result
PASS  no data race
PASS  no access outside the arrays
FAIL  the block calculates while the next tiles travel
      72 registers, 32768 bytes of shared memory, 0 bytes spilled: 2 blocks fit on an SM
      24 stores into shared memory come between the barrier and the first multiply-add.
      Each needs a number that's still on its way, so the arithmetic waits for the loads.
PASS  check_fast passes your kernel
FAIL  check_fast notices three broken kernels
      it passes these:
      a kernel that writes NaN into its last row
      a kernel whose threads return early outside the matrix
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/01-kernels-that-use-the-whole-gpu/gate/review-lab.sh" "$PWD" > review-gate.out 2>&1; status=$?; { test $status = 1 && test "$(grep -c '^FAIL  ' review-gate.out)" = 5 && grep -q '^FAIL  REVIEW.md' review-gate.out && grep -q '^FAIL  every size works' review-gate.out && grep -q '^FAIL  the error is at most' review-gate.out && grep -q '^FAIL  the block calculates while' review-gate.out && grep -q '^FAIL  check_fast notices' review-gate.out && grep -q '^kernel gate: pass' review-gate.out; } || { cat review-gate.out; exit 1; }; rm review-gate.out -->

After those come the module's gate, which passes on this code, and then `review lab failed`. The pull request breaks nothing that the module's gate looks at.

[The gate's page](gate/review-lab.md) says what each check does. Put the gate's failures next to your review. For each failure, did you have a finding, with a reproduction? For each of your findings, does the gate measure it? A finding the gate doesn't measure isn't wrong. The gate checks a few measurable things, and a review covers more.

## Step 4: Fix it

What fixed means here:

- **Every size works,** from 1 upwards, with zeros for everything outside the matrix.
- **The result is off by one rounding to half at most,** for values around zero, for positive ones, and for values up to 10. That's what lesson 05's kernel with float sums reaches.
- **The loads for the next step really overlap the arithmetic.** In the machine code, no store into shared memory comes between the barrier and the first multiply-add, and at least 16 loads start before a quarter of the arithmetic is done.
- **At least two blocks fit on an SM,** and nothing is spilled.
- **The check would have caught it.** `check_fast` passes your kernel and fails one that writes `NaN`, one that adds up in half, and one whose threads return early.

Keep the kernel's name, its arguments, its tiles of 64 and its blocks of 16 × 16 threads. The rest is yours to change.

You may find that "both advantages" isn't possible, and that you have to give one of them up. Say so in the kernel's comment and in the pull request's description. A slower kernel with an honest comment can merge.

Then run the gate again. A pass looks like:

~~~text
PASS  REVIEW.md: 5 findings (4 blocking, 1 nit), each with a location and a reproduction
PASS  every size works, not only multiples of 64
PASS  the error is at most one rounding to half
PASS  no data race
PASS  no access outside the arrays
PASS  the block calculates while the next tiles travel
      96 registers, 16384 bytes of shared memory, 0 bytes spilled: 2 blocks fit on an SM
      32 loads start early, and nothing waits for them
PASS  check_fast passes your kernel
PASS  check_fast notices three broken kernels
~~~

That's followed by the module's gate, which must pass too, and then `review lab passed`.

`git diff main` now shows the pull request with your fixes. Commit them on the branch. Your `REVIEW.md` stays as you wrote it in step 2.

### If it goes wrong

| Symptom | Likely cause | What to check |
|---|---|---|
| `every size works` still says `never finished` | Some thread leaves before the last barrier | Every `return` and every barrier inside an `if` |
| `every size works` fails with a large error, and nothing hangs | A patch at the edge holds old data, not zeros | Does the condition cover each element, or only the patch's first one? |
| `the error is at most one rounding` fails only for values from 0 to 1 | A sum is still in half somewhere | Which type holds the running sum *inside* a tile? |
| `stores into shared memory come between the barrier and the first multiply-add` | The loaded numbers go straight into shared memory, so the store waits for them, and the arithmetic waits for the store | Where could a number wait until the step is over? Lesson 07 has a place for it |
| `only 0 loads start` though the loads come first in your source | The compiler moved them back | Lesson 07, "Break it" and what cured it |
| `check_fast notices three broken kernels` names the one with `NaN` | A comparison with `NaN` is false, and `std::max` keeps its first argument | Lesson 06's test had the same hole |
| `REVIEW.md has the right shape` says there's no `build/check-review` | The checker isn't built, or `build/` was emptied | The `go build` line in step 3 |

## Step 5: Compare with a worked review

Compare only after your own `REVIEW.md` is committed. Note what you missed and what you found that this review doesn't have. Both are normal: two good reviewers rarely write the same list.

<details>
<summary>A worked review</summary>

In a `REVIEW.md`, each finding's heading starts with `##`. They're smaller here to fit inside this page.

**Review of #12: A 16-bit matrix multiply with both advantages**

Request changes: four blocking findings and one nit. Adding up in float after each tile is a good idea that doesn't go far enough, and the loads start early in the source but hold up the arithmetic on the GPU. Sizes that aren't a multiple of 64 give wrong results. The check passes because it uses three multiples of 64, values around zero, and an absolute limit.

I also tried to break the single barrier, and couldn't. In each step, everyone writes one copy and reads the other, and they swap at the barrier. ThreadSanitizer agrees. That part of the design is right.

Every reproduction below runs from the top of the lab with the pull request applied, after this line:

```bash
try() { ./tools/lab g++ -std=c++20 -O2 -march=native -Wno-unknown-pragmas -pthread -Icsrc -o build/try build/try.cpp && ./tools/lab timeout 10 ./build/try; echo "exit $?"; }
```

#### 1. [blocking] csrc/matmul_fast.cuh:15 Sizes that aren't a multiple of 64 give wrong results

A thread whose patch lies outside the matrix returns at once. But each thread also loads a patch of both tiles, and all 256 threads read those. For *n* = 70, the second block of a row covers columns 64 to 127. The threads for columns 72 and up return, and columns 8 to 63 of `tile_a` stay unwritten. The threads for columns 64 to 71 need them for every sum.

On the CPU the run never finishes, because the barrier waits for the threads that have gone. On the T4, a barrier only waits for threads that are still running. So it wouldn't hang there: it would add up whatever was left in shared memory and return it, with no error.

Why the check passes: 64, 128 and 192 have no edge.

Reproduce:

```bash
sed 's/{64, 128, 192}/{70}/' csrc/check_fast.cpp > build/try.cpp && try
```

```text
exit 124
```

Fix: remove the line. The conditions in `fill` already write zeros outside the matrix, and the last loop already skips results outside it.

#### 2. [blocking] csrc/matmul_fast.cuh:38 The sums within a tile lose digits

`HalfSums` adds 64 products in half before anything goes into a float. With values from 0 to 1 such a sum reaches about 16, where neighbouring halves are 1/64 apart, so each addition can lose up to 1/128. The error of the finished result is about six times that of `matmul_half<FloatSums>` on the same data. The description promises the float version's accuracy.

Why the check passes: its values lie between -0.5 and 0.5, so the sums stay near zero, where halves are dense. And its limit of 0.01 is absolute (`csrc/check_fast.cpp:28`), which says little about results of this size.

Reproduce: values from 0 to 1 and the relative error, first for this kernel, then for the one from lesson 05:

```bash
sed -e 's/values(-0.5f, 0.5f)/values(0, 1)/' -e 's/want));/want) \/ want);/' csrc/check_fast.cpp > build/try.cpp && try
sed -i 's/matmul_fast(a.data/matmul_half<FloatSums>(a.data/' build/try.cpp && try
```

```text
ok   fast n  64: largest error 3.5e-03
ok   fast n 128: largest error 2.8e-03
ok   fast n 192: largest error 2.6e-03
exit 0
ok   fast n  64: largest error 4.9e-04
ok   fast n 128: largest error 4.9e-04
ok   fast n 192: largest error 4.1e-04
exit 0
```

Fix: `FloatSums`. That gives up two multiply-adds per instruction. Adding up in half over only 8 products at a time isn't enough: in my runs the error was still up to 6.6e-4, and one rounding is 4.9e-4.

#### 3. [blocking] csrc/matmul_fast.cuh:37 The arithmetic waits for the loads

`fill` runs before the arithmetic, and it writes what it loads into shared memory. A store needs the number, so the thread stops at its first store until the load has arrived. Only then does it get to the arithmetic. The machine code of the whole kernel, in order, with each run of the same instruction counted once:

Reproduce:

```bash
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
echo '#include "matmul_fast.cuh"' > build/fast.cu
./tools/lab $NV/nvcc -Icsrc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/fast.cubin build/fast.cu 2>&1 | grep Used
./tools/lab $NV/nvdisasm -c build/fast.cubin | grep -oE '\b(LDG|STS|BAR|LDS|HFMA2)\b' | sed -E 's/LDS|HFMA2/arithmetic/' | uniq -c
```

```text
ptxas info    : Used 72 registers, used 1 barriers, 32768 bytes smem, 380 bytes cmem[0]
     32 LDG
     24 STS
      1 BAR
     22 LDG
      2 STS
      1 LDG
      2 STS
      1 LDG
      4 STS
      8 LDG
     16 STS
    704 arithmetic
```

After the barrier come 32 loads for the next step and 24 stores that need them, and only then the arithmetic. The description says that a step never waits for memory. Every step does, for its full latency. The second copy of the tiles bought nothing.

Why the check passes: it checks results, and these are the same either way.

Fix: load into registers, and move them into shared memory at the start of the next step. Then nothing in this step needs them. The compiler moves plain loads back down to their first use, so they have to be `volatile`, as in lesson 07. It needs a second barrier again, and only one copy of the tiles.

#### 4. [blocking] csrc/check_fast.cpp:26 The check can't see a NaN

`std::max(worst, error)` returns `worst` if the error is `NaN`, because every comparison with `NaN` is false. A kernel that writes `NaN` passes. The matrix `c` also starts as zeros, so a result that was never written looks like a small one.

Reproduce: put a `NaN` into the finished result:

```bash
sed 's/^    double worst = 0;/    c[5] = NAN;\n&/' csrc/check_fast.cpp > build/try.cpp && try
```

```text
ok   fast n  64: largest error 6.5e-03
ok   fast n 128: largest error 7.7e-03
ok   fast n 192: largest error 8.9e-03
exit 0
```

Fix: `if (!(error <= worst))`, and count a `NaN` as infinite. Fill `c` with `NaN` before the run. Add sizes with an edge, positive values and a relative limit of one rounding, and findings 1 and 2 fail the check as well.

#### 5. [nit] csrc/matmul_fast.cuh:11 Two copies of the tiles take twice the shared memory

Two copies are 32,768 bytes for each block. An SM has 65,536, so two blocks fit, where four of `matmul_half` do. Fewer warps can cover for each other while one waits. It may be worth it if the overlap works. It needs a line in the description, and a measurement.

Reproduce:

```bash
echo '#include "matmul_half.cuh"
template __global__ void matmul_half<HalfSums>(const __half*, const __half*, __half*, int);' > build/half-only.cu
for k in fast half-only; do ./tools/lab $NV/nvcc -Icsrc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/$k.cubin build/$k.cu 2>&1 | grep Used; done
```

```text
ptxas info    : Used 72 registers, used 1 barriers, 32768 bytes smem, 380 bytes cmem[0]
ptxas info    : Used 64 registers, used 1 barriers, 16384 bytes smem, 380 bytes cmem[0]
```

Suggestion: with the fix for finding 3, one copy is enough. The registers for the waiting numbers then become the limit, still at two blocks. Say so, and time both on the T4 before anyone relies on it.

</details>

## What you practised

- Reading a kernel for what each thread does for the others, not only for its own result.
- Taking a claim about speed to the machine code, and finding the instruction that waits.
- Choosing data that a check can fail on: sizes with an edge, sums that only grow, and results that start as `NaN`.
- Trying to break a part that looked wrong, and saying in the review that it's right.

Next: back to [the module](README.md) and its [gate](gate/README.md), or on to the [exercises](exercises.md).
