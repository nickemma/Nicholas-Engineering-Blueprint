# 05 Half precision, and the numbers it loses

## The problem

Three of the limits so far were about bytes: global memory, shared memory, and how many blocks fit. A float takes four of them. Store it in two, and every one of those limits doubles at once. The T4 can even do two 16-bit multiply-adds in place of one. That's why almost every model runs in 16 bits.

It sounds too good, and there's a price. A 16-bit float has about three decimal digits, and it can't go above 65,504. Used in the wrong place, it gives you a matrix multiply that's twice as fast and loses half of the answer. In this lesson you'll find out which place is the wrong one.

## The mental model

- **A float is digits and an exponent.** The digits say how *precise* a number is, the exponent how *large or small* it can get. With 16 bits, you choose how to share them.
- **Half** (fp16) has 10 bits of digits and 5 of exponent: more precise, but a small range. **Bfloat16** has 7 and 8: the range of a float, and barely two digits.
- **Storing** a number in 16 bits costs one small rounding. **Adding up** in 16 bits rounds at every step, and something worse can happen: when the sum is large and the next number small, the sum doesn't change at all.
- So people speak of **mixed precision**: 16 bits for the data, which is where the bytes are, and 32 for the sum, which stays in a register and costs no memory traffic.

## The pattern

Keep the many numbers small and the few sums wide. Before you trust a format, ask it two questions: what's the largest value it will meet, and how long is the longest sum? Then measure the error on data that's *hard* for it, not on data that happens to cancel out.

## Build it

### Step 1. What 16 bits can hold

Create `csrc/half.cpp`. It has the three formats, and an experiment: one long sum of products, as for one element of C, with the data in one format and the sum in another:

<!-- file: csrc/half.cpp -->
~~~cpp
// What a 16-bit float can hold, and what a long sum in it loses.
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <random>

struct Float {
  static float round(double x) { return static_cast<float>(x); }
};
struct Half {  // 1 sign bit, 5 for the exponent, 10 for the digits
  static float round(double x) { return static_cast<_Float16>(x); }
};
struct Bfloat {  // 1 sign bit, 8 for the exponent, 7 for the digits: the top half of a float
  static float round(double x) {
    const float f = static_cast<float>(x);
    uint32_t bits;
    std::memcpy(&bits, &f, 4);
    bits += 0x7fff + (bits >> 16 & 1);  // to the nearest, and a tie goes to the even one
    bits &= 0xffff0000;
    float out;
    std::memcpy(&out, &bits, 4);
    return out;
  }
};

template <class F>
void limits(const char* name) {
  double ones = 0;
  while (F::round(ones + 1) != ones) ones = F::round(ones + 1);
  double largest = 1, smallest = 1;
  while (std::isfinite(F::round(largest * 2))) largest *= 2;
  for (double step = largest; step >= 1; step /= 2)
    if (std::isfinite(F::round(largest + step / 2)) && F::round(largest + step / 2) == largest + step / 2) largest += step / 2;
  while (F::round(smallest / 2) > 0) smallest /= 2;
  std::printf("%-8s largest %8.3g   smallest %8.2g   adding ones stops at %.0f\n", name, largest, smallest, ones);
}

// A sum of n products, as one element of a matmul: the data in one format, the sum in another.
template <class Data, class Sum>
double relative_error(int n, double low, double high) {
  double worst = 0;
  for (unsigned seed = 1; seed <= 50; ++seed) {
    std::minstd_rand gen(seed);
    std::uniform_real_distribution<double> values(low, high);
    double exact = 0, size = 0;
    float sum = 0;
    for (int i = 0; i < n; ++i) {
      const float a = Data::round(values(gen)), b = Data::round(values(gen));
      const double product = static_cast<double>(a) * b;
      exact += product;
      size += std::fabs(product);
      sum = Sum::round(sum + product);  // one multiply-add, rounded once
    }
    worst = std::max(worst, std::fabs(sum - exact) / size);
  }
  return worst;
}

int main() {
  limits<Float>("float");
  limits<Half>("half");
  limits<Bfloat>("bfloat16");
  for (const double low : {-1.0, 0.0}) {
    std::printf("\nvalues from %g to 1: largest error of 50 sums, as a share of the numbers added\n", low);
    std::printf("%6s %12s %17s %12s %18s\n", "n", "float", "half, float sum", "half", "bfloat16");
    for (const int n : {64, 1024, 4096, 16384, 65536})
      std::printf("%6d %12.1e %17.1e %12.1e %18.1e\n", n, relative_error<Float, Float>(n, low, 1),
                  relative_error<Half, Float>(n, low, 1), relative_error<Half, Half>(n, low, 1),
                  relative_error<Bfloat, Bfloat>(n, low, 1));
  }
}
~~~

`relative_error` compares with the exact sum of the *rounded* data. So it shows only what the adding loses, not what storing the data in 16 bits costs.

<!-- run: g++ -std=c++20 -O2 -march=native -Wall -Wextra -o build/half csrc/half.cpp && ./build/half | grep -q 'half     largest 6.55e+04 .* stops at 2048' -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -march=native -Wall -Wextra -o build/half csrc/half.cpp
./tools/lab ./build/half
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O2 -march=native -Wall -Wextra -o build/half csrc/half.cpp
$ ./tools/lab ./build/half
float    largest  3.4e+38   smallest  1.4e-45   adding ones stops at 16777216
half     largest 6.55e+04   smallest    6e-08   adding ones stops at 2048
bfloat16 largest 3.39e+38   smallest  9.2e-41   adding ones stops at 256

values from -1 to 1: largest error of 50 sums, as a share of the numbers added
     n        float   half, float sum         half           bfloat16
    64      8.5e-08           6.4e-08      8.7e-04            6.7e-03
  1024      3.3e-08           4.2e-08      9.2e-04            5.5e-03
  4096      7.3e-08           6.9e-08      4.4e-04            4.7e-03
 16384      1.1e-07           8.3e-08      6.9e-04            4.4e-03
 65536      9.4e-08           7.9e-08      6.0e-04            4.2e-03

values from 0 to 1: largest error of 50 sums, as a share of the numbers added
     n        float   half, float sum         half           bfloat16
    64      2.5e-07           2.6e-07      2.2e-03            2.0e-02
  1024      1.1e-06           9.5e-07      1.3e-02            2.7e-01
  4096      2.0e-06           1.9e-06      8.3e-02            7.6e-01
 16384      4.0e-06           4.7e-06      5.1e-01            9.4e-01
 65536      1.0e-05           7.9e-06      8.8e-01            9.8e-01
~~~

Start with `adding ones stops at 2048`. In half, 2,048 + 1 is 2,048. The next number that it can hold is 2,050, and 2,049 is rounded back. Count to a million this way and you get 2,048. In bfloat16 it happens at 256.

Now the sums. Before you open the answer: why is `half, float sum` as good as `float`? And why is the last table so much worse than the one above it, for the same formats?

<details>
<summary>Answer</summary>

The product of two halves has at most 22 digits in binary, and a float holds 24. So the products are exact, and only the float sum rounds.

Between -1 and 1, the products cancel out and the sum stays small, near the size of the numbers it adds. Between 0 and 1 it only grows. At 4,096 products it should be about 1,024, where halves are 1 apart, so each product, about 0.25, tends to be rounded away. The sum gets stuck. At 16,384 it has lost half of the answer, and there was no error message.

</details>

Random numbers around zero are what most tests use. They're the easy case.

### Step 2. Two kernels, one difference

CUDA's 16-bit types come from its own header. For the CPU checks we need a few of them, so create `csrc/cpu_half.h`. `_Float16` is the compiler's half:

<!-- file: csrc/cpu_half.h -->
~~~cpp
// CUDA's half types for the CPU, as far as this lab's kernels need them.
#pragma once
#include <cmath>

using __half = _Float16;
struct __half2 {
  __half x, y;
};

inline float __half2float(__half h) { return h; }
inline __half __float2half(float f) { return static_cast<__half>(f); }
inline __half2 __halves2half2(__half x, __half y) { return {x, y}; }
inline __half __low2half(__half2 h) { return h.x; }
inline __half __high2half(__half2 h) { return h.y; }

// a * b + c, twice, each rounded once. A double holds the exact a * b.
inline __half2 __hfma2(__half2 a, __half2 b, __half2 c) {
  const auto one = [](double a, double b, double c) { return static_cast<__half>(a * b + c); };
  return {one(a.x, b.x, c.x), one(a.y, b.y, c.y)};
}
~~~

In `csrc/cpu_cuda.h`, add the word that marks functions which only run on the GPU:

<!-- edit: csrc/cpu_cuda.h -->
~~~cpp
#define __global__
~~~
~~~cpp
#define __global__
#define __device__
~~~

Now `csrc/matmul_half.cuh`. It's lesson 04's kernel with 64 × 64 tiles and 4 × 4 patches, in 16 bits. How it adds up is a template parameter:

<!-- file: csrc/matmul_half.cuh -->
~~~cpp
// C = A x B in 16-bit floats, with 64 x 64 tiles and a 4 x 4 patch for each thread.
//
// The two kernels load the same bytes. One adds up in float, the other in half.
#pragma once
#ifdef __CUDACC__
#include <cuda_fp16.h>
#else
#include "cpu_half.h"
#endif

constexpr int HT = 64, HR = 4;  // the tile and the patch

// Four floats' worth of sums for one row of the patch.
struct FloatSums {
  float s[HR] = {};
  __device__ void add(__half left, const __half2* top) {
    const float l = __half2float(left);
#pragma unroll
    for (int j = 0; j < HR / 2; ++j) {
      s[2 * j] += l * __half2float(__low2half(top[j]));
      s[2 * j + 1] += l * __half2float(__high2half(top[j]));
    }
  }
  __device__ __half get(int j) const { return __float2half(s[j]); }
};

struct HalfSums {
  __half2 s[HR / 2] = {};
  __device__ void add(__half left, const __half2* top) {
    const __half2 l = __halves2half2(left, left);
#pragma unroll
    for (int j = 0; j < HR / 2; ++j) s[j] = __hfma2(l, top[j], s[j]);  // two multiply-adds at once
  }
  __device__ __half get(int j) const { return j % 2 ? __high2half(s[j / 2]) : __low2half(s[j / 2]); }
};

template <class Sums>
__global__ void matmul_half(const __half* __restrict__ a, const __half* __restrict__ b, __half* __restrict__ c,
                            int n) {
  __shared__ __half tile_a[HT][HT];
  __shared__ __half2 tile_b[HT][HT / 2];  // a row's floats in pairs
  const int y = threadIdx.y * HR, x = threadIdx.x * HR;
  const int row = blockIdx.y * HT + y, col = blockIdx.x * HT + x;
  const __half zero = __float2half(0.f);
  Sums sums[HR];
  for (int step = 0; step < n; step += HT) {
#pragma unroll
    for (int i = 0; i < HR; ++i)
#pragma unroll
      for (int j = 0; j < HR; j += 2) {
        const bool in_a = row + i < n, in_b = step + y + i < n;
        const __half* from_a = a + static_cast<size_t>(row + i) * n + step + x + j;
        const __half* from_b = b + static_cast<size_t>(step + y + i) * n + col + j;
        tile_a[y + i][x + j] = in_a && step + x + j < n ? from_a[0] : zero;
        tile_a[y + i][x + j + 1] = in_a && step + x + j + 1 < n ? from_a[1] : zero;
        tile_b[y + i][(x + j) / 2] = __halves2half2(in_b && col + j < n ? from_b[0] : zero,
                                                    in_b && col + j + 1 < n ? from_b[1] : zero);
      }
    __syncthreads();  // both tiles are complete
#pragma unroll
    for (int k = 0; k < HT; ++k) {
      __half left[HR];
      __half2 top[HR / 2];
#pragma unroll
      for (int i = 0; i < HR; ++i) left[i] = tile_a[y + i][k];
#pragma unroll
      for (int j = 0; j < HR / 2; ++j) top[j] = tile_b[k][x / 2 + j];
#pragma unroll
      for (int i = 0; i < HR; ++i) sums[i].add(left[i], top);
    }
    __syncthreads();  // nobody still reads them
  }
#pragma unroll
  for (int i = 0; i < HR; ++i)
#pragma unroll
    for (int j = 0; j < HR; ++j)
      if (row + i < n && col + j < n) c[static_cast<size_t>(row + i) * n + col + j] = sums[i].get(j);
}
~~~

- **`FloatSums`** turns both numbers into floats and adds up in float. Only the final result is rounded to half.
- **`HalfSums`** uses `__hfma2`, which does two multiply-adds in one instruction, on a **pair** of halves in one 32-bit register. That's where the T4's double speed comes from, and why `tile_b` holds pairs.

Create `csrc/check_half.cpp`. It's strict with the first kernel: its error may be one rounding to half, and nothing more:

<!-- file: csrc/check_half.cpp -->
~~~cpp
// Runs the 16-bit kernels on the CPU, against sums in double.
//
// usage: check-half [LOW HIGH]   the range of the values; -1 to 1 if you don't say
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <random>
#include <vector>

#include "cpu_cuda.h"
#include "matmul_half.cuh"

template <class Sums>
static bool check(const char* name, int n, double low, double high, double allowed) {
  std::minstd_rand gen(1);
  std::uniform_real_distribution<double> values(low, high);
  std::vector<__half> a(n * n), b(n * n), c(n * n, static_cast<__half>(NAN));
  for (auto* m : {&a, &b})
    for (__half& v : *m) v = static_cast<__half>(values(gen));
  const int blocks = (n + HT - 1) / HT;
  run_on_cpu({blocks, blocks}, {HT / HR, HT / HR},
             [&] { matmul_half<Sums>(a.data(), b.data(), c.data(), n); });

  double worst = 0;  // the error, as a share of the numbers added up
  int infinite = 0;
  for (int row = 0; row < n; ++row)
    for (int col = 0; col < n; ++col) {
      double want = 0, size = 0;
      for (int i = 0; i < n; ++i) {
        const double product = static_cast<double>(a[row * n + i]) * b[i * n + col];
        want += product;
        size += std::fabs(product);
      }
      const double got = c[row * n + col];
      infinite += std::isinf(got);
      const double error = std::fabs(got - want) / size;
      if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
    }
  const bool ok = worst <= allowed;
  std::printf("%-4s %-10s n %3d: largest error %.1e", ok ? "ok" : "FAIL", name, n, worst);
  if (infinite) std::printf(", %d of %d results are infinite", infinite, n * n);
  std::printf("\n");
  return ok;
}

int main(int argc, char** argv) {
  const double low = argc > 2 ? std::atof(argv[1]) : -1, high = argc > 2 ? std::atof(argv[2]) : 1;
  bool ok = true;
  for (const int n : {1, 15, 64, 65, 130}) {
    // Rounding the result to half costs up to 2^-11 of it. The sum may add nothing to that.
    ok &= check<FloatSums>("float sums", n, low, high, 0x1.01p-11);
    ok &= check<HalfSums>("half sums", n, low, high, 0.01);
  }
  std::puts(ok ? "all ok" : "FAILED");
  return !ok;
}
~~~

<!-- run: g++ -std=c++20 -O2 -march=native -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check-half csrc/check_half.cpp && ./build/check-half && ./build/check-half 0 1 && ! ./build/check-half 0 64 > /dev/null -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -march=native -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check-half csrc/check_half.cpp
./tools/lab ./build/check-half 0 1
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O2 -march=native -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check-half csrc/check_half.cpp
$ ./tools/lab ./build/check-half 0 1
ok   float sums n   1: largest error 7.9e-07
ok   half sums  n   1: largest error 7.9e-07
ok   float sums n  15: largest error 4.6e-04
ok   half sums  n  15: largest error 1.5e-03
ok   float sums n  64: largest error 4.8e-04
ok   half sums  n  64: largest error 3.6e-03
ok   float sums n  65: largest error 4.8e-04
ok   half sums  n  65: largest error 3.1e-03
ok   float sums n 130: largest error 4.8e-04
ok   half sums  n 130: largest error 5.6e-03
all ok
~~~

At *n* = 130 the float sums are still as good as a half can be. The half sums are 12 times worse, and step 1 showed you where that goes as *n* grows.

### Step 3. What they cost

Create `csrc/matmul_half.cu`, which checks and times both on the T4. Its values are all positive, the hard case:

<!-- file: csrc/matmul_half.cu -->
~~~cpp
// Checks the 16-bit kernels on the T4 against sums in double, then times them.
#include <algorithm>
#include <random>
#include <vector>

#include "gpu.h"
#include "matmul_half.cuh"

template <class Sums>
static void run(const char* name) {
  const auto launch = [](const __half* a, const __half* b, __half* c, int n) {
    const int blocks = (n + HT - 1) / HT;
    matmul_half<Sums><<<dim3(blocks, blocks), dim3(HT / HR, HT / HR)>>>(a, b, c, n);
  };
  for (const int n : {130, 1000, 2048}) {
    const size_t count = static_cast<size_t>(n) * n, bytes = count * sizeof(__half);
    std::minstd_rand gen(1);
    std::uniform_real_distribution<float> values(0, 1);  // all positive: the hard case for a long sum
    std::vector<__half> a(count), b(count), c(count);
    for (auto* m : {&a, &b})
      for (__half& v : *m) v = __float2half(values(gen));
    __half *ga, *gb, *gc;
    for (__half** p : {&ga, &gb, &gc}) CHECK(cudaMalloc(p, bytes));
    CHECK(cudaMemcpy(ga, a.data(), bytes, cudaMemcpyHostToDevice));
    CHECK(cudaMemcpy(gb, b.data(), bytes, cudaMemcpyHostToDevice));
    const Timing t = sustained([&] { launch(ga, gb, gc, n); }, 2);
    CHECK(cudaMemcpy(c.data(), gc, bytes, cudaMemcpyDeviceToHost));
    double worst = 0;
    for (int row = 0; row < std::min(n, 32); ++row)
      for (int col = 0; col < n; ++col) {
        double want = 0;
        for (int i = 0; i < n; ++i)
          want += static_cast<double>(__half2float(a[row * n + i])) * __half2float(b[i * n + col]);
        const double error = std::fabs(__half2float(c[row * n + col]) - want) / want;
        if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
      }
    std::printf("%-10s n %4d: %8.3f ms  %7.1f GFLOP/s at %.0f MHz, largest error %.1e\n", name, n, t.seconds * 1e3,
                2.0 * n * n * n / t.seconds / 1e9, t.mhz, worst);
    for (__half* p : {ga, gb, gc}) CHECK(cudaFree(p));
  }
}

int main() {
  run<FloatSums>("float sums");
  run<HalfSums>("half sums");
}
~~~

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-half csrc/matmul_half.cu && $NV/nvcc -arch=sm_75 -O3 -std=c++20 -cubin -o build/half.cubin csrc/matmul_half.cu && test "$($NV/nvdisasm -c build/half.cubin | grep -c HFMA2)" = 512 -->

~~~bash
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-half csrc/matmul_half.cu
./tools/lab sh -c "$NV/nvcc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/half.cubin csrc/matmul_half.cu 2>&1 | c++filt" | grep -E 'properties|Used'
./tools/lab sh -c "$NV/nvdisasm -c build/half.cubin | c++filt" | awk '
  /^[ \t]+\.global/ {name = /FloatSums/ ? "float sums" : "half sums "}
  match($0, /(FFMA|HFMA2|HADD2|LDS)/) {n[name "  " substr($0, RSTART, RLENGTH)]++}
  END {for (k in n) print k, n[k]}' | sort
~~~

~~~text
$ ./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-half csrc/matmul_half.cu
$ ./tools/lab sh -c "$NV/nvcc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/half.cubin csrc/matmul_half.cu 2>&1 | c++filt" | grep -E 'properties|Used'
ptxas info    : Function properties for void matmul_half<HalfSums>(__half const*, __half const*, __half*, int)
ptxas info    : Used 64 registers, used 1 barriers, 16384 bytes smem, 380 bytes cmem[0]
ptxas info    : Function properties for void matmul_half<FloatSums>(__half const*, __half const*, __half*, int)
ptxas info    : Used 64 registers, used 1 barriers, 16384 bytes smem, 380 bytes cmem[0]
$ ./tools/lab sh -c "$NV/nvdisasm -c build/half.cubin | c++filt" | awk '
  /^[ \t]+\.global/ {name = /FloatSums/ ? "float sums" : "half sums "}
  match($0, /(FFMA|HFMA2|HADD2|LDS)/) {n[name "  " substr($0, RSTART, RLENGTH)]++}
  END {for (k in n) print k, n[k]}' | sort
float sums  FFMA 1024
float sums  HADD2 512
float sums  LDS 192
half sums   HFMA2 512
half sums   LDS 192
~~~

Both do 1,024 multiply-adds for each tile. `HFMA2` does them in 512 instructions. The float version needs 1,024 `FFMA`, and 512 `HADD2` on top: those add zero to a half to turn it into a float. So precision isn't free here, even without any more memory traffic.

Now put both next to lesson 04's best kernel, which also has 64 × 64 tiles and 4 × 4 patches:

~~~text
                          32 bits     16 bits, float sums    16 bits, half sums
shared memory a block     32 KB       16 KB                  16 KB
blocks and warps an SM    2, 16       4, 32                  4, 32
global memory allows      3,840       7,680                  7,680   GFLOP/s
shared memory allows      3,200       6,400                  6,400
arithmetic allows         6,400       4,270 (see below)      12,800
~~~

The third line comes from tile and bytes, as before. The 4,270 is a guess: if the conversions run on the same units as the multiply-adds, three instructions do the work of two. And look at the registers: 64 for each thread, with 1,024 threads. That's 65,536, all that an SM has. One more register for each thread, and a block fewer would fit.

### Step 4. Predict the T4

| | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Float sums, *n* = 2,048 | Faster than the 32-bit kernel, but not twice: up to 4,270 GFLOP/s. We'd say 2,800 | 2,450 GFLOP/s |
| Half sums, *n* = 2,048 | The fastest so far. We'd say 4,000 | 3,293 GFLOP/s |
| Error of the float sums | At most 4.9e-04 at every size: one rounding | 4.9e-04 at every size |
| Error of the half sums | About 1% at 1,000, and a few percent at 2,048 | 2.0% at 1,000, and 4.2% at 2,048 |

**Measured on Colab's T4, 2026-12-27.** The order was right, and both speeds were lower than we'd said. The clock explains it: it fell to 765 MHz for the float sums and 975 for the half sums, and we'd counted on 1,250. For each cycle, both kernels did *more* than we'd predicted.

## Break it

**Meet the largest number.** You've seen the digits run out. Now the exponent. Use values up to 64, which is nothing special:

~~~bash
./tools/lab ./build/check-half 0 64
~~~

~~~text
$ ./tools/lab ./build/check-half 0 64
ok   float sums n   1: largest error 7.9e-07
ok   half sums  n   1: largest error 7.9e-07
ok   float sums n  15: largest error 4.6e-04
ok   half sums  n  15: largest error 1.5e-03
FAIL float sums n  64: largest error inf, 2227 of 4096 results are infinite
FAIL half sums  n  64: largest error inf, 2227 of 4096 results are infinite
FAIL float sums n  65: largest error inf, 2426 of 4225 results are infinite
FAIL half sums  n  65: largest error inf, 2425 of 4225 results are infinite
FAIL float sums n 130: largest error inf, 16900 of 16900 results are infinite
FAIL half sums  n 130: largest error inf, 16900 of 16900 results are infinite
FAILED
~~~

The products are about 1,024 on average, and 64 of them come to 65,536. A half ends at 65,504. So about half of the results at *n* = 64 are infinite, and at 130 all of them. The float sums don't help, because they were right until the last step, when `__float2half` had to put them into 16 bits.

There are three ways out. Keep the *result* in 32 bits when it can be large. Scale the data down first, and remember the factor. Or use bfloat16, whose exponent is as wide as a float's. New GPUs calculate in it directly. The T4 doesn't, and your RMSNorm in the deep dive had to convert it to float.

Infinity spreads. In a language model, the next step after this multiply is often a softmax, and infinity divided by infinity isn't a number. Lesson 06 starts there.

## Check it

`half` stops counting at 2,048, and its sum of 16,384 positive products loses half of the answer, while the same data with a float sum loses nothing you'd notice. Both kernels pass on the CPU for values from 0 to 1, and fail for values up to 64. The machine code has 512 `HFMA2` in one kernel, and 1,024 `FFMA` with 512 `HADD2` in the other. Your T4 predictions are written down.

**Explain it:** What do you lose with fewer digits, and what with a smaller exponent? Why does 2,048 + 1 give 2,048? Why are values from -1 to 1 a weak test for a sum? What is mixed precision, and why doesn't the wide sum cost memory traffic? How does the T4 do two 16-bit multiply-adds at once? Why did halving the bytes also change the occupancy? Why didn't float sums save the results in Break it?

**Read.** Paulius Micikevicius and others, [*Mixed Precision Training*](https://arxiv.org/abs/1710.03740) (2017), on which parts of training stay in 32 bits, and why the loss is scaled. NVIDIA's [half-precision intrinsics](https://docs.nvidia.com/cuda/cuda-math-api/), for the functions that `cpu_half.h` imitates.

Next: attention turns scores into shares with a softmax, and its `exp` is even better at making infinities. Lesson 06 writes one that doesn't overflow.
