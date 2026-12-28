# 07 Against cuBLAS

## The problem

Your best kernel has a predicted roof of 3,200 GFLOP/s. Is that good? You could compare it with lesson 02's kernel and feel great. The comparison that matters is with **cuBLAS**, the library that NVIDIA's own engineers tune for every chip, and that PyTorch calls for its matrix multiplies.

You'll probably lose, and that's fine. The gap is information. If you can say where each part of it goes, you understand the machine, and you know whether closing it is worth your time. In this lesson you'll make a budget of cycles for one tile, find the biggest waste, write a kernel that removes it, and catch the compiler undoing your work. Then you'll set up the comparison.

## The mental model

- **A roof assumes perfect overlap.** It says how fast you'd be if the slowest part never waited for the others. Work done one after the other adds up instead.
- **A cycle budget** says how long each part of a step takes, and which parts happen at the same time. It explains the distance between the roof and the measurement.
- **A load doesn't stop a thread.** The thread goes on until it *uses* the number. So if you start a load early, and have other work to do meanwhile, the wait costs nothing.
- **The compiler may move your loads.** It keeps the meaning, not the order. Only the machine code shows what happens when.
- **A fair comparison** has the same input, the same precision, the same clock and the same way of timing, and it checks that both answers agree.

## The pattern

Write down the budget. Attack the largest part that's pure waiting. Check in the machine code that your change is really there. Then compare with the best that exists, and explain what's left.

## Build it

### Step 1. A budget for one tile

Create `py/budget.py`. It splits one step of lesson 04's 64, 4 kernel into its parts, for one SM:

<!-- file: py/budget.py -->
~~~python
"""Where an SM's cycles go in one step of the 64 x 64 tiled matmul, and what that allows.

The measured inputs are predictions until lesson 08's session. Replace them then.
"""
TILE, PATCH, BLOCKS = 64, 4, 2  # lesson 04's best kernel: two blocks on each SM
SMS, CLOCK = 40, 1.25e9
GLOBAL = 240e9  # bytes per second, for the whole GPU
UNITS = 64  # bytes per cycle from shared memory, for each SM

adds = TILE**3
fill = 2 * TILE**2 * 4 / (GLOBAL / SMS / CLOCK)  # both tiles, in this SM's share of global memory
shared = adds * 8 / PATCH / UNITS  # the loads from shared memory
arithmetic = adds / 64  # 64 multiply-adds per cycle
print(f"one tile step, in cycles: fill {fill:.0f}, shared loads {shared:.0f}, arithmetic {arithmetic:.0f}")

use = max(shared, arithmetic)  # these two overlap: the loads go on while the units calculate
for name, cycles in {
    "fill, then use, one after the other": fill + use,
    "one block fills while the other uses its tile": max(fill, use),
}.items():
    speed = 2 * adds / cycles * SMS * CLOCK
    print(f"{name:46} {cycles:6.0f} cycles, {speed / 1e9:5.0f} GFLOP/s")
~~~

<!-- run: python3 py/budget.py | grep -q ' 1745 GFLOP/s' -->

~~~bash
python3 py/budget.py
~~~

~~~text
$ python3 py/budget.py
one tile step, in cycles: fill 6827, shared loads 8192, arithmetic 4096
fill, then use, one after the other             15019 cycles,  1745 GFLOP/s
one block fills while the other uses its tile    8192 cycles,  3200 GFLOP/s
~~~

The roof of 3,200 is the last line. It needs two blocks that take turns perfectly: while one waits for its tile, the other calculates. The line above it is what you get if nothing overlaps. The truth is somewhere between, and nothing in our kernel makes the blocks take turns. We leave it to luck.

### Step 2. Start the next tile early

A block could overlap with itself. While it calculates with one tile, the loads for the next can already be on their way, into registers. Create `csrc/matmul_ahead.cuh`:

<!-- file: csrc/matmul_ahead.cuh -->
~~~cpp
// matmul_registers, but the next tile is already on its way while this one is used.
#pragma once

template <int T, int R>
__global__ void matmul_ahead(const float* __restrict__ a, const float* __restrict__ b, float* __restrict__ c,
                             int n) {
  __shared__ float tile_a[T][T], tile_b[T][T];
  const int y = threadIdx.y * R, x = threadIdx.x * R;
  const int row = blockIdx.y * T + y, col = blockIdx.x * T + x;
  float sum[R][R] = {}, next_a[R][R], next_b[R][R];

  // Starts this thread's loads for one step. The numbers arrive in registers, later.
  const auto fetch = [&](int step) {
#pragma unroll
    for (int i = 0; i < R; ++i)
#pragma unroll
      for (int j = 0; j < R; ++j) {
        next_a[i][j] = row + i < n && step + x + j < n ? a[(row + i) * n + step + x + j] : 0.f;
        next_b[i][j] = step + y + i < n && col + j < n ? b[(step + y + i) * n + col + j] : 0.f;
      }
  };

  fetch(0);
  for (int step = 0; step < n; step += T) {
#pragma unroll
    for (int i = 0; i < R; ++i)
#pragma unroll
      for (int j = 0; j < R; ++j) {
        tile_a[y + i][x + j] = next_a[i][j];
        tile_b[y + i][x + j] = next_b[i][j];
      }
    __syncthreads();  // both tiles are complete
    fetch(step + T);  // don't wait for these: there's work to do
#pragma unroll
    for (int k = 0; k < T; ++k) {
      float left[R], top[R];
#pragma unroll
      for (int i = 0; i < R; ++i) left[i] = tile_a[y + i][k];
#pragma unroll
      for (int j = 0; j < R; ++j) top[j] = tile_b[k][x + j];
#pragma unroll
      for (int i = 0; i < R; ++i)
#pragma unroll
        for (int j = 0; j < R; ++j) sum[i][j] += left[i] * top[j];
    }
    __syncthreads();  // nobody still reads them
  }
#pragma unroll
  for (int i = 0; i < R; ++i)
#pragma unroll
    for (int j = 0; j < R; ++j)
      if (row + i < n && col + j < n) c[(row + i) * n + col + j] = sum[i][j];
}
~~~

`fetch` starts a thread's 32 loads. The loop puts the numbers that have arrived into shared memory, starts the next loads, and calculates while they travel.

That's what the source says. Now read what the compiler made of it. This prints the kernel's instructions in order, with neighbours of the same kind counted together, and `use` for shared loads and arithmetic:

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; mkdir -p build && printf '#include "matmul_ahead.cuh"\ntemplate __global__ void matmul_ahead<64, 4>(const float*, const float*, float*, int);\n' > build/ahead.cu && $NV/nvcc -Icsrc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/ahead.cubin build/ahead.cu 2>&1 | grep -q 'Used 72 registers' -->

~~~bash
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
cat > build/ahead.cu << 'E'
#include "matmul_ahead.cuh"
template __global__ void matmul_ahead<64, 4>(const float*, const float*, float*, int);
E
cat > build/order.sh << 'E'
$1/nvcc -Icsrc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/ahead.cubin build/ahead.cu 2>&1 |
    grep -o 'Used [0-9]* registers'
$1/nvdisasm -c build/ahead.cubin | grep -oE '\b(LDG|STS|BAR|LDS|FFMA)\b' | sed -E 's/LDS|FFMA/use/' |
    uniq -c | awk '{printf "%s %s, ", $1, $2} END {print ""}' | fold -sw 100
E
./tools/lab bash build/order.sh $NV
~~~

~~~text
$ ./tools/lab bash build/order.sh $NV
Used 72 registers
32 LDG, 32 STS, 1 BAR, 928 use, 1 LDG, 17 use, 3 LDG, 62 use, 1 LDG, 28 use, 1 LDG, 2 use, 1 LDG, 1 
use, 1 LDG, 46 use, 1 LDG, 3 use, 3 LDG, 7 use, 1 LDG, 6 use, 1 LDG, 2 use, 1 LDG, 2 use, 1 LDG, 2 
use, 2 LDG, 2 use, 1 LDG, 10 use, 1 LDG, 1 use, 2 LDG, 8 use, 1 LDG, 9 use, 3 LDG, 4 use, 2 LDG, 6 
use, 3 LDG, 1 BAR, 2 use, 1 LDG, 4 use,
~~~

Before you open the answer: where are the 32 loads that `fetch` starts after the first barrier?

<details>
<summary>Answer</summary>

Nearly at the end. The first one comes after 928 of the 1,152 `use` instructions, and the rest are scattered behind it. The compiler saw that nobody needs these numbers before the next step. Holding them costs registers, so it moved each load as far back as it liked. That's a good decision for almost any program. Here it takes away most of the head start that we wrote this kernel for. The register count gives it away too: 72, the same as for the kernel that doesn't load ahead.

</details>

### Step 3. Say that you mean it

Tell the compiler to load at this point and not later. Reading through a pointer to `volatile` does that:

<!-- edit: csrc/matmul_ahead.cuh -->
~~~cpp
  const auto fetch = [&](int step) {
#pragma unroll
    for (int i = 0; i < R; ++i)
#pragma unroll
      for (int j = 0; j < R; ++j) {
        next_a[i][j] = row + i < n && step + x + j < n ? a[(row + i) * n + step + x + j] : 0.f;
        next_b[i][j] = step + y + i < n && col + j < n ? b[(step + y + i) * n + col + j] : 0.f;
~~~
~~~cpp
  const auto fetch = [&](int step) {
    const volatile float *from_a = a, *from_b = b;  // volatile: load them here, not when it suits you
#pragma unroll
    for (int i = 0; i < R; ++i)
#pragma unroll
      for (int j = 0; j < R; ++j) {
        next_a[i][j] = row + i < n && step + x + j < n ? from_a[(row + i) * n + step + x + j] : 0.f;
        next_b[i][j] = step + y + i < n && col + j < n ? from_b[(step + y + i) * n + col + j] : 0.f;
~~~

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -Icsrc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/ahead.cubin build/ahead.cu 2>&1 | grep -q 'Used 96 registers' -->

~~~bash
./tools/lab bash build/order.sh $NV
~~~

~~~text
$ ./tools/lab bash build/order.sh $NV
Used 96 registers
32 LDG, 32 STS, 1 BAR, 2 LDG, 1 use, 1 LDG, 2 use, 1 LDG, 1 use, 19 LDG, 1 use, 9 LDG, 1147 use, 1 
BAR,
~~~

Now the loads come right after the barrier, with nearly all of the calculation behind them. The price is 24 more registers for each thread. Does it still fit? Two blocks have 512 threads, and 512 × 96 is 49,152 of 65,536. It does.

Add the kernel to `csrc/check_kernels.cpp`:

<!-- edit: csrc/check_kernels.cpp -->
~~~cpp
#include "matmul_naive.cuh"
~~~
~~~cpp
#include "matmul_ahead.cuh"
#include "matmul_naive.cuh"
~~~

<!-- edit: csrc/check_kernels.cpp -->
~~~cpp
static double largest_error(Launch launch, int n) {
~~~
~~~cpp
template <int T, int R>
static void ahead(const float* a, const float* b, float* c, int n) {
  run_on_cpu(blocks(n, T, T), {T / R, T / R}, [=] { matmul_ahead<T, R>(a, b, c, n); });
}

static double largest_error(Launch launch, int n) {
~~~

<!-- edit: csrc/check_kernels.cpp -->
~~~cpp
      {"64, 8", registers<64, 8>},
~~~
~~~cpp
      {"64, 8", registers<64, 8>},
      {"ahead", ahead<64, 4>},
~~~

Check it, with ThreadSanitizer too. The name after the program picks one kernel:

<!-- run: g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp && ./build/check | grep '^0 of 45' && g++ -std=c++20 -O1 -g -fsanitize=thread -Wno-unknown-pragmas -pthread -o build/check-tsan csrc/check_kernels.cpp && setarch -R ./build/check-tsan ahead | grep '^0 of ' -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
./tools/lab ./build/check | tail -2
./tools/lab g++ -std=c++20 -O1 -g -fsanitize=thread -Wno-unknown-pragmas -pthread -o build/check-tsan csrc/check_kernels.cpp
./tools/lab setarch -R ./build/check-tsan ahead | tail -1
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
$ ./tools/lab ./build/check | tail -2
ok   ahead     n  70: largest error 8.7e-07
0 of 45 cases failed
$ ./tools/lab g++ -std=c++20 -O1 -g -fsanitize=thread -Wno-unknown-pragmas -pthread -o build/check-tsan csrc/check_kernels.cpp
$ ./tools/lab setarch -R ./build/check-tsan ahead | tail -1
0 of 5 cases failed
~~~

And add it to `csrc/matmul.cu`, for the T4:

<!-- edit: csrc/matmul.cu -->
~~~cpp
#include "gpu.h"
~~~
~~~cpp
#include "gpu.h"
#include "matmul_ahead.cuh"
~~~

<!-- edit: csrc/matmul.cu -->
~~~cpp
static std::vector<float> random_matrix(int n, unsigned seed) {
~~~
~~~cpp
template <int T, int R>
static void ahead(const float* a, const float* b, float* c, int n) {
  matmul_ahead<T, R><<<blocks(n, T, T), dim3(T / R, T / R)>>>(a, b, c, n);
}

static std::vector<float> random_matrix(int n, unsigned seed) {
~~~

<!-- edit: csrc/matmul.cu -->
~~~cpp
      {"64, 8", registers<64, 8>},
~~~
~~~cpp
      {"64, 8", registers<64, 8>},
      {"ahead", ahead<64, 4>},
~~~

### Step 4. The comparison

Create `csrc/against_cublas.cu`:

<!-- file: csrc/against_cublas.cu -->
~~~cpp
// Our best matmuls against NVIDIA's cuBLAS, on the same numbers.
//
// usage: against-cublas [N]   with N, launch each once at that size, for the profiler
#include <dlfcn.h>

#include <algorithm>
#include <random>
#include <vector>

#include "gpu.h"
#include "matmul_ahead.cuh"
#include "matmul_half.cuh"
#include "matmul_registers.cuh"

// The three functions we need, as cublas_v2.h declares them. 0 means "not transposed", and "it worked".
using Create = int (*)(void**);
template <class T>
using Gemm = int (*)(void*, int, int, int, int, int, const T*, const T*, int, const T*, int, const T*, T*, int);

template <class F>
static F find(void* library, const char* name) {
  const auto f = library ? reinterpret_cast<F>(dlsym(library, name)) : nullptr;
  if (!f) {
    std::fprintf(stderr, "%s\n", dlerror());
    std::exit(1);
  }
  return f;
}

template <class T>
static std::vector<T> random_matrix(int n, unsigned seed) {
  std::minstd_rand gen(seed);
  std::uniform_real_distribution<float> values(0, 1);
  std::vector<T> m(static_cast<size_t>(n) * n);
  for (T& v : m) v = T(values(gen));
  return m;
}

static bool once = false;

// Times one matmul. Returns its result, so that two can be compared.
template <class T, class Launch>
static std::vector<T> run(const char* name, int n, Launch launch) {
  const auto a = random_matrix<T>(n, 1), b = random_matrix<T>(n, 2);
  std::vector<T> c(a.size());
  const size_t bytes = a.size() * sizeof(T);
  T *ga, *gb, *gc;
  for (T** p : {&ga, &gb, &gc}) CHECK(cudaMalloc(p, bytes));
  CHECK(cudaMemcpy(ga, a.data(), bytes, cudaMemcpyHostToDevice));
  CHECK(cudaMemcpy(gb, b.data(), bytes, cudaMemcpyHostToDevice));
  Timing t{};
  if (once)
    launch(ga, gb, gc);
  else
    t = sustained([&] { launch(ga, gb, gc); }, 2);
  CHECK(cudaGetLastError());
  CHECK(cudaMemcpy(c.data(), gc, bytes, cudaMemcpyDeviceToHost));
  for (T* p : {ga, gb, gc}) CHECK(cudaFree(p));
  if (!once)
    std::printf("%-22s n %4d: %8.3f ms  %7.1f GFLOP/s at %.0f MHz\n", name, n, t.seconds * 1e3,
                2.0 * n * n * n / t.seconds / 1e9, t.mhz);
  return c;
}

template <class T>
static double largest_difference(const std::vector<T>& x, const std::vector<T>& y) {
  double worst = 0;
  for (size_t i = 0; i < x.size(); ++i) {
    const double error = std::fabs(static_cast<float>(x[i]) - static_cast<float>(y[i])) / static_cast<float>(y[i]);
    if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
  }
  return worst;
}

int main(int argc, char** argv) {
  void* library = dlopen("libcublas.so.13", RTLD_NOW);
  const auto create = find<Create>(library, "cublasCreate_v2");
  const auto sgemm = find<Gemm<float>>(library, "cublasSgemm_v2");
  const auto hgemm = find<Gemm<__half>>(library, "cublasHgemm");
  void* handle;
  if (const int error = create(&handle)) return std::fprintf(stderr, "cublasCreate: error %d\n", error), 1;

  // cuBLAS stores matrices column by column, and we store them row by row. Read our way, its
  // "B x A" is our A x B, so A and B trade places.
  const auto cublas = [&](auto gemm, auto one, auto zero, int n) {
    return [=](auto* a, auto* b, auto* c) {
      if (gemm(handle, 0, 0, n, n, n, &one, b, n, a, n, &zero, c, n)) std::exit(1);
    };
  };
  std::vector<int> sizes = {1000, 2048, 4096};
  if (argc > 1) {
    once = true;
    sizes = {std::atoi(argv[1])};
  }
  for (const int n : sizes) {
    const dim3 blocks((n + 63) / 64, (n + 63) / 64), threads(16, 16);
    const auto best = run<float>("cuBLAS, float", n, cublas(sgemm, 1.f, 0.f, n));
    const auto patch = run<float>("ours, 64 4", n, [=](float* a, float* b, float* c) {
      matmul_registers<64, 4><<<blocks, threads>>>(a, b, c, n);
    });
    const auto ahead = run<float>("ours, 64 4, ahead", n, [=](float* a, float* b, float* c) {
      matmul_ahead<64, 4><<<blocks, threads>>>(a, b, c, n);
    });
    const auto best16 = run<__half>("cuBLAS, half", n, cublas(hgemm, __half(1.f), __half(0.f), n));
    const auto ours16 = run<__half>("ours, half sums", n, [=](__half* a, __half* b, __half* c) {
      matmul_half<HalfSums><<<blocks, threads>>>(a, b, c, n);
    });
    std::printf("largest difference from cuBLAS: %.1e, %.1e ahead, %.1e in half\n\n", largest_difference(patch, best),
                largest_difference(ahead, best), largest_difference(ours16, best16));
  }
}
~~~

- **It opens the library while it runs**, with `dlopen`. So you can compile it here, without downloading cuBLAS. Three functions are all we need, and `Create` and `Gemm` describe how to call them.
- **A and B trade places.** cuBLAS comes from Fortran's world, where matrices are stored column by column. If you hand it our rows, it takes them for columns, so it sees each matrix transposed. The product of two transposed matrices, in the other order, is the transposed product: exactly our C, stored our way.
- **`largest_difference`** compares the answers. If A and B were in the wrong order, every time would look fine, and this number wouldn't.
- **The same for everybody:** the same numbers, the same `sustained`, and the clock beside each result.

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/against-cublas csrc/against_cublas.cu && $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-gpu csrc/matmul.cu -->

~~~bash
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/against-cublas csrc/against_cublas.cu
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-gpu csrc/matmul.cu
~~~

### Step 5. Predict the gap

| | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Loading ahead, against 64, 4 | Faster: from about 2,000 to 2,700 GFLOP/s, and never above 3,200 | Slower: 1,738 against 1,990 GFLOP/s |
| cuBLAS, float | About 5,000 GFLOP/s, near the peak that the 70 W allow | 3,210 GFLOP/s, and 3,369 at *n* = 4,096 |
| So we reach | About half of it | 62% |
| cuBLAS, half | Faster than its float version, but not twice | 19,052 GFLOP/s: six times its float version |
| What the gap is | Shared memory. At 64 bytes per cycle it feeds only 32 of an SM's 64 multiply-adds, so cuBLAS must use each float that it loads more often | It fits: cuBLAS keeps the SMs 95% busy, and we keep them 39% busy |

When the counters are in, you'll see how busy the SMs and global memory were in both, and whether that last row survives.

**Measured on Colab's T4, 2026-12-27.** Three of the five rows are wrong, and each one teaches something:

- **cuBLAS in float is held up by power.** At *n* = 4,096 its clock fell to 690 MHz. That sounds bad, but it did 122 of the 128 operations that an SM can do in a cycle. It hardly ever waits, so it burns the 70 W at a low clock. Under the profiler, where each launch starts at a high clock, it was 2.3 times as fast as our kernel, and not 1.6.
- **cuBLAS in halves uses other hardware.** `HFMA2` could reach 16.3 TFLOP/s at the T4's highest clock. cuBLAS did 23.6 at 660 MHz. That only works on the **tensor cores**, units that multiply small matrices in one instruction. The profiler shows a different kernel for it, too. We've ignored them in this module, and for a product in halves, no kernel without them can keep up.
- **Loading ahead gained nothing.** At nearly the same clock it took 5.84 ms, against 5.51 without it. The budget says there was something to win, so the budget leaves something out. We don't know what.

## Break it

**Fetch one tile too many.** The last `fetch` in the loop is for a step that doesn't exist. The conditions inside it make it load zeros. Take one away, as you might if you thought that `col + j < n` was enough. In `csrc/matmul_ahead.cuh`:

<!-- edit: csrc/matmul_ahead.cuh -->
~~~cpp
        next_b[i][j] = step + y + i < n && col + j < n ? from_b
~~~
~~~cpp
        next_b[i][j] = col + j < n ? from_b
~~~

<!-- run: g++ -std=c++20 -O1 -g -fsanitize=address -Wno-unknown-pragmas -pthread -o build/check-asan csrc/check_kernels.cpp && ! setarch -R ./build/check-asan ahead > build/asan.txt 2>&1 && grep -q heap-buffer-overflow build/asan.txt -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
./tools/lab ./build/check ahead
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
$ ./tools/lab ./build/check ahead
FAIL ahead     n   1: largest error inf
ok   ahead     n  15: largest error 1.1e-07
FAIL ahead     n  16: largest error inf
FAIL ahead     n  33: largest error inf
FAIL ahead     n  70: largest error inf
4 of 5 cases failed
exit 1
~~~

Run it a few times. In our runs, sizes 1, 16 and 70 failed every time, and 15 and 33 only sometimes. The kernel reads past the end of B, and what it finds there depends on what the program put behind it. Most of the time even that does no harm, because A's side of the tile is padded with zeros, and zero times any normal number is zero. Zero times `NaN` is `NaN`, and the check fills C with `NaN` before each run. So the test only fails if something like that happens to lie behind B.

A correct answer doesn't prove that a program stayed inside its arrays. AddressSanitizer checks every access, whatever the answer is:

~~~bash
./tools/lab g++ -std=c++20 -O1 -g -fsanitize=address -Wno-unknown-pragmas -pthread -o build/check-asan csrc/check_kernels.cpp
./tools/lab setarch -R ./build/check-asan ahead 2>&1 | grep -E 'ERROR|^READ|located|SUMMARY' | cut -c1-110
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O1 -g -fsanitize=address -Wno-unknown-pragmas -pthread -o build/check-asan csrc/check_kernels.cpp
$ ./tools/lab setarch -R ./build/check-asan ahead 2>&1 | grep -E 'ERROR|^READ|located|SUMMARY' | cut -c1-110
==7==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x502000000034 at pc 0x55555556a2a6 bp 0x7ffff41
READ of size 4 at 0x502000000034 thread T1
0x502000000034 is located 0 bytes after 4-byte region [0x502000000030,0x502000000034)
allocated by thread T0 here:
SUMMARY: AddressSanitizer: heap-buffer-overflow csrc/matmul_ahead.cuh:20 in matmul_ahead<64, 4>(float const*,
~~~

It names the line. On the T4, `compute-sanitizer --tool memcheck` looks for the same thing, and lesson 08 runs it on the float kernels. Put the condition back:

<!-- edit: csrc/matmul_ahead.cuh -->
~~~cpp
        next_b[i][j] = col + j < n ? from_b
~~~
~~~cpp
        next_b[i][j] = step + y + i < n && col + j < n ? from_b
~~~

<!-- run: g++ -std=c++20 -O1 -g -fsanitize=address -Wno-unknown-pragmas -pthread -o build/check-asan csrc/check_kernels.cpp && setarch -R ./build/check-asan ahead | grep '^0 of ' -->

## Check it

`budget.py` gives 1,745 and 3,200 GFLOP/s. The kernel's loads come right after its first barrier, and it uses 96 registers. All 45 cases pass, ThreadSanitizer and AddressSanitizer are silent, and the comparison compiles. Your prediction of the gap is written down, with a reason.

**Explain it:** Why can a kernel be far below its roof although nothing is wrong with the roof? What do two blocks on an SM do for each other? Why can a thread start a load and go on? How did you notice that the compiler had moved the loads? What does `volatile` promise, and what does it cost here? Why do A and B trade places for cuBLAS? What makes the comparison fair? Why did some sizes pass with the bad read, and only sometimes?

**Read.** Kazushige Goto and Robert van de Geijn, [*Anatomy of high-performance matrix multiplication*](https://doi.org/10.1145/1356052.1356053) (2008), on how the fast CPU libraries do it: a tile for each level of memory, and a small kernel in registers. NVIDIA's [cuBLAS documentation](https://docs.nvidia.com/cuda/cublas/), on `gemm` and its column-major storage.

Next: seven lessons of predictions are waiting. Lesson 08 runs them all.
