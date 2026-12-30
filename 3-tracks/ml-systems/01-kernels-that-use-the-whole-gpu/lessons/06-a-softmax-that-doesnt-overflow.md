# 06 A softmax that doesn't overflow

## The problem

After the matrix multiply come the shares. Attention turns each row of scores into numbers between 0 and 1 that add up to 1, and so does the last layer of every language model. That's **softmax**: take `exp` of each score, and divide by the sum. Two lines of code.

And `exp(89)` doesn't fit in a float. One score of 89 makes the sum infinite, and infinity divided by infinity isn't a number. From there it spreads to everything that touches it. Often you only find out much later, when a training run prints `loss: nan`. In this lesson you'll write the two lines, break them, write a version that can't overflow, and find out whether your tests would notice the difference.

## The mental model

- **Softmax only cares about differences.** Add the same number to every score, and every `exp` grows by the same factor, which cancels out in the division. So you may shift the scores wherever you like.
- **Take off the largest score**, and the largest `exp` is `exp(0)` = 1. The sum is then between 1 and *n*. It can't overflow, and it can't be zero.
- **`NaN` isn't equal to anything, or smaller, or larger.** Every such comparison with it is false. That includes the comparison in your test.
- **A mask** sets scores to minus infinity, for tokens that a word may not look at. `exp` of that is 0, which is just right.
- A row is longer than a warp, so its sum takes two stages, as in your RMSNorm: shuffles inside each warp, then shared memory for the block.

## The pattern

Find the step that can leave the format's range, and change the formula so that it can't. Then test with numbers that would have broken the old one, and make sure that your test fails when the answer is `NaN`.

## Build it

### Step 1. Shuffles on the CPU

The kernel uses `__shfl_down_sync`, which `csrc/cpu_cuda.h` doesn't know yet. Add it after `__syncthreads`:

<!-- edit: csrc/cpu_cuda.h -->
~~~cpp
inline void __syncthreads() { pthread_barrier_wait(&block_barrier); }
~~~
~~~cpp
inline void __syncthreads() { pthread_barrier_wait(&block_barrier); }

// Each thread gets the value of the one `distance` lanes further on in its warp.
// All warps of the block have to shuffle together here; on a GPU, only the 32 threads do.
inline float __shfl_down_sync(unsigned /*mask*/, float value, int distance) {
  static float lanes[1024];
  const int me = threadIdx.y * blockDim.x + threadIdx.x, from = me + distance;
  lanes[me] = value;
  __syncthreads();
  if (from / 32 == me / 32) value = lanes[from];  // past the end of the warp, keep your own
  __syncthreads();
  return value;
}
~~~

### Step 2. Two kernels

Create `csrc/softmax.cuh`:

<!-- file: csrc/softmax.cuh -->
~~~cpp
// Softmax of each row: y = exp(x) / sum of exp(x). One block for each row.
#pragma once

// One number from every thread to the whole block, combined by op.
template <class Op>
__device__ float over_block(float mine, float start, Op op) {
  __shared__ float warps[32];
  const int lane = threadIdx.x % 32, warp = threadIdx.x / 32;
  for (int distance = 16; distance; distance /= 2) mine = op(mine, __shfl_down_sync(~0u, mine, distance));
  if (lane == 0) warps[warp] = mine;
  __syncthreads();  // every warp's number is there
  float all = start;
  for (int w = 0; w < blockDim.x / 32; ++w) all = op(all, warps[w]);
  __syncthreads();  // nobody still reads them
  return all;
}

struct Add {
  __device__ float operator()(float a, float b) const { return a + b; }
};
struct Max {
  __device__ float operator()(float a, float b) const { return fmaxf(a, b); }
};

// Straight from the definition. exp overflows at 89.
__global__ void softmax_naive(const float* __restrict__ x, float* __restrict__ y, int n) {
  const float* in = x + static_cast<size_t>(blockIdx.x) * n;
  float* out = y + static_cast<size_t>(blockIdx.x) * n;
  float sum = 0;
  for (int i = threadIdx.x; i < n; i += blockDim.x) sum += expf(in[i]);
  sum = over_block(sum, 0.f, Add());
  for (int i = threadIdx.x; i < n; i += blockDim.x) out[i] = expf(in[i]) / sum;
}

// Takes the row's largest score off first, so the largest exp is 1.
__global__ void softmax(const float* __restrict__ x, float* __restrict__ y, int n) {
  const float* in = x + static_cast<size_t>(blockIdx.x) * n;
  float* out = y + static_cast<size_t>(blockIdx.x) * n;
  float top = -INFINITY;
  for (int i = threadIdx.x; i < n; i += blockDim.x) top = fmaxf(top, in[i]);
  top = over_block(top, -INFINITY, Max());
  float sum = 0;
  for (int i = threadIdx.x; i < n; i += blockDim.x) sum += expf(in[i] - top);
  sum = over_block(sum, 0.f, Add());
  for (int i = threadIdx.x; i < n; i += blockDim.x) out[i] = expf(in[i] - top) / sum;
}
~~~

- **`over_block`** combines one number from each thread into one for the whole block. The sum and the maximum need the same steps, so the operation is a parameter.
- **`start`** has to be a number that doesn't change the result: 0 for a sum, and minus infinity for a maximum. With 0 for the maximum, a row of scores near -1,000 would get 0 as its "largest", and every `exp` would be 0.
- **`softmax`** reads the row three times: for the maximum, for the sum, and to write. The naive one reads it twice.

### Step 3. Rows that are hard

Create `csrc/check_softmax.cpp`. Each case is there for a reason. Before you run it, guess which ones the naive kernel gets wrong:

<!-- file: csrc/check_softmax.cpp -->
~~~cpp
// Runs both softmax kernels on the CPU, on rows of scores chosen to be hard.
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <functional>
#include <random>
#include <vector>

#include "cpu_cuda.h"
#include "softmax.cuh"

struct Case {
  const char* name;
  std::function<float(int, double)> score;  // from the position and a random number between -1 and 1
};

static const Case cases[] = {
    {"small, around 0", [](int, double r) { return r * 5; }},
    {"up to 100", [](int, double r) { return r * 100; }},
    {"up to 10000", [](int, double r) { return r * 10000; }},
    {"all near -1000", [](int, double r) { return r - 1000; }},
    {"all equal", [](int, double) { return 3; }},
    {"half are masked", [](int i, double r) { return i % 2 ? -INFINITY : r * 5; }},
};

template <class Kernel>
static int check(const char* name, Kernel kernel) {
  int failed = 0;
  for (const Case& c : cases)
    for (const int n : {1, 31, 128, 1000}) {
      constexpr int ROWS = 3;
      std::minstd_rand gen(n);
      std::uniform_real_distribution<double> random(-1, 1);
      std::vector<float> x(ROWS * n), y(ROWS * n, NAN);
      for (int i = 0; i < ROWS * n; ++i) x[i] = c.score(i % n, random(gen));
      run_on_cpu({ROWS, 1}, {64, 1}, [&] { kernel(x.data(), y.data(), n); });
      double worst = 0;
      for (int row = 0; row < ROWS; ++row) {
        const float* in = &x[row * n];
        const double top = *std::max_element(in, in + n);
        double sum = 0;
        for (int i = 0; i < n; ++i) sum += std::exp(in[i] - top);
        for (int i = 0; i < n; ++i) {
          const double error = std::fabs(y[row * n + i] - std::exp(in[i] - top) / sum);
          if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
        }
      }
      if (worst < 1e-6) continue;
      ++failed;
      std::printf("FAIL %-8s %-16s n %4d: largest error %.1e\n", name, c.name, n, worst);
    }
  std::printf("%s: %d of 24 cases failed\n", name, failed);
  return failed;
}

int main() {
  check("naive", softmax_naive);  // expected to fail
  return check("softmax", softmax) != 0;
}
~~~

<!-- run: g++ -std=c++20 -O2 -Wall -Wextra -pthread -o build/check-softmax csrc/check_softmax.cpp && ./build/check-softmax > build/softmax.txt && grep '^naive: 11 of 24' build/softmax.txt && grep '^softmax: 0 of 24' build/softmax.txt -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -pthread -o build/check-softmax csrc/check_softmax.cpp
./tools/lab ./build/check-softmax
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -pthread -o build/check-softmax csrc/check_softmax.cpp
$ ./tools/lab ./build/check-softmax
FAIL naive    up to 100        n   31: largest error inf
FAIL naive    up to 100        n  128: largest error inf
FAIL naive    up to 100        n 1000: largest error inf
FAIL naive    up to 10000      n    1: largest error inf
FAIL naive    up to 10000      n   31: largest error inf
FAIL naive    up to 10000      n  128: largest error inf
FAIL naive    up to 10000      n 1000: largest error inf
FAIL naive    all near -1000   n    1: largest error inf
FAIL naive    all near -1000   n   31: largest error inf
FAIL naive    all near -1000   n  128: largest error inf
FAIL naive    all near -1000   n 1000: largest error inf
naive: 11 of 24 cases failed
softmax: 0 of 24 cases failed
~~~

Two different accidents happen here. With scores up to 100, the sum is infinite. Near -1,000 nothing overflows. There every `exp` is so small that it becomes 0, and the kernel divides 0 by 0. Shifting by the largest score cures both.

At *n* = 1 with scores up to 100, the naive kernel passes. None of its three rows drew a score above 88. A bug like this can stay hidden until the day one score is a little higher.

### Step 4. The T4 version

Create `csrc/softmax.cu`, which checks both kernels on the T4 and times them on 8,192 rows of 4,096 scores:

<!-- file: csrc/softmax.cu -->
~~~cpp
// Checks both softmax kernels on the T4, then times them.
#include <algorithm>
#include <random>
#include <vector>

#include "gpu.h"
#include "softmax.cuh"

template <class Kernel>
static void run(const char* name, Kernel launch, float size) {
  constexpr int ROWS = 8192, N = 4096;
  constexpr size_t BYTES = sizeof(float) * ROWS * N;
  std::minstd_rand gen(1);
  std::uniform_real_distribution<float> scores(-size, size);
  std::vector<float> x(ROWS * N), y(ROWS * N);
  for (float& v : x) v = scores(gen);
  float *gx, *gy;
  CHECK(cudaMalloc(&gx, BYTES));
  CHECK(cudaMalloc(&gy, BYTES));
  CHECK(cudaMemcpy(gx, x.data(), BYTES, cudaMemcpyHostToDevice));
  const Timing t = sustained([&] { launch(gx, gy, ROWS, N); });
  CHECK(cudaMemcpy(y.data(), gy, BYTES, cudaMemcpyDeviceToHost));
  double worst = 0;
  for (int row = 0; row < 64; ++row) {
    const float* in = &x[static_cast<size_t>(row) * N];
    const double top = *std::max_element(in, in + N);
    double sum = 0;
    for (int i = 0; i < N; ++i) sum += std::exp(in[i] - top);
    for (int i = 0; i < N; ++i) {
      const double error = std::fabs(y[static_cast<size_t>(row) * N + i] - std::exp(in[i] - top) / sum);
      if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
    }
  }
  std::printf("%-8s scores to %5g: %6.3f ms, %5.1f GB/s if each float moves once, at %.0f MHz, largest error %.1e\n",
              name, size, t.seconds * 1e3, 2 * BYTES / t.seconds / 1e9, t.mhz, worst);
  CHECK(cudaFree(gx));
  CHECK(cudaFree(gy));
}

int main() {
  const auto naive = [](const float* x, float* y, int rows, int n) { softmax_naive<<<rows, 256>>>(x, y, n); };
  const auto safe = [](const float* x, float* y, int rows, int n) { softmax<<<rows, 256>>>(x, y, n); };
  run("naive", naive, 5);
  run("naive", naive, 100);
  run("softmax", safe, 5);
  run("softmax", safe, 100);
}
~~~

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/softmax-gpu csrc/softmax.cu -->

~~~bash
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/softmax-gpu csrc/softmax.cu
~~~

The scores are 134 MB, and so are the results. If each float moves to or from memory once, 268 MB at 240 GB/s take 1.1 ms. Your RMSNorm showed that a second read of a row can come from cache. A row here is only 16 KB, so we expect the same for the third read.

| | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Naive, scores to 5 and to 100 | Right, then infinite error | 6.2e-10, then infinite |
| Safe, scores to 5 and to 100 | Right for both | 5.5e-10 and 9.0e-09 |
| Time of the safe kernel | At least 1.1 ms. We'd say 1.5 | 1.73 ms for scores to 5, and 2.48 ms for scores to 100 |
| Safe against naive | At most 20% slower: one more read from cache, and no more bytes from memory | 6% slower, and 47% slower |

**Measured on Colab's T4, 2026-12-27.** The last row is only right for small scores. With scores to 100, the same kernel moves the same bytes at the same clock, and takes 0.75 ms longer. Only the values have changed.

Our suspect is `exp`. With scores that far apart, most shares are too small for a normal float. We haven't tested that. You could: scores to 20 are still harmless, and if the time jumps somewhere above that, you've found it.

## Break it

**Write the check the way most people do.** In `csrc/check_softmax.cpp`, the largest error is kept in a slightly clumsy way. Tidy it up:

<!-- edit: csrc/check_softmax.cpp -->
~~~cpp
          if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
~~~
~~~cpp
          worst = std::max(worst, error);
~~~

<!-- run: g++ -std=c++20 -O2 -Wall -Wextra -pthread -o build/check-softmax csrc/check_softmax.cpp && ./build/check-softmax > build/softmax.txt && grep '^naive: 3 of 24' build/softmax.txt -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -pthread -o build/check-softmax csrc/check_softmax.cpp
./tools/lab ./build/check-softmax
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -pthread -o build/check-softmax csrc/check_softmax.cpp
$ ./tools/lab ./build/check-softmax
FAIL naive    up to 100        n   31: largest error 2.0e-06
FAIL naive    up to 100        n  128: largest error 3.5e-05
FAIL naive    up to 100        n 1000: largest error 2.2e-06
naive: 3 of 24 cases failed
softmax: 0 of 24 cases failed
~~~

Eight of the eleven failures are gone. In those rows, the numbers that matter are all `NaN`, and `std::max(worst, NaN)` asks whether `worst < NaN`. That's false, so it keeps `worst`, and the error never happened. It gets worse: the three that are left look harmless. An error of 2.0e-06 is what you'd expect from rounding, and you might raise the limit a little to make the test pass. In truth the largest shares in those rows are `NaN`, and all the others are 0. The small error comes from those zeros.

We made nearly the same mistake while writing this module. Our first check had `if (!(error <= worst)) worst = error;`. That does let a `NaN` in. But then `worst` is `NaN`, the next comparison is false as well, and the next good number overwrites it. A row with one `NaN` in the middle passed. That's why the line turns `NaN` into infinity, which no good number can replace.

Put it back:

<!-- edit: csrc/check_softmax.cpp -->
~~~cpp
          worst = std::max(worst, error);
~~~
~~~cpp
          if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
~~~

<!-- run: g++ -std=c++20 -O2 -Wall -Wextra -pthread -o build/check-softmax csrc/check_softmax.cpp && ./build/check-softmax > build/softmax.txt && grep '^naive: 11 of 24' build/softmax.txt -->

## Check it

The naive kernel fails 11 of 24 cases, and the safe one none. With `std::max` in the check, eight of those failures disappear. The T4 program compiles, and your predictions are written down.

**Explain it:** Why may you subtract the same number from every score? Which two different accidents can the naive version have, and why does one shift cure both? Why does a maximum start at minus infinity and not at 0? What does a masked score become, and what would happen in a row where *every* score is masked? Why does `std::max` lose a `NaN`? Why should the third read of a row cost no memory traffic?

**Read.** Pierre Blanchard, Desmond Higham and Nicholas Higham, [*Accurately computing the log-sum-exp and softmax functions*](https://doi.org/10.1093/imanum/draa038) (2021), on when the shift is safe, with an error analysis.

Next: you've made your matmul faster step by step. Lesson 07 puts it beside the one that NVIDIA's engineers wrote.
