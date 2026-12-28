# 03 Tiles in shared memory

## The problem

Lesson 02 left two loops at the speed of memory. On the CPU, `by_row` reads all of B again for every row of C, and once B is bigger than the cache, 8.8 GFLOP/s is the most it can get. On the T4, the kernel makes two loads for every multiply-add, and it depends on luck whether they come from a cache.

The arithmetic allows so much more. Each float of B is needed *n* times. The trick is to bring it close once, and use it many times before you let it go. In this lesson you'll cut the matrices into tiles, first on the CPU, where you can measure it, then on the GPU, in shared memory. And you'll run your CUDA kernel without a GPU, to prove that it's right.

## The mental model

- **A tile** is a piece of a matrix small enough to stay in fast memory while you use it again and again. The arithmetic doesn't change, only its order.
- **Reuse sets the intensity.** A float that's loaded once and used *r* times does 2*r* operations for its 4 bytes.
- On a CPU, the cache decides what stays, and you can only arrange the loop so that it's likely to. On a GPU, **shared memory** is yours: up to 64 KB for each SM, and a float stays there until you overwrite it.
- Shared memory is filled by all threads of a block together, so a block needs **two barriers** for each tile: one after filling it, before anyone reads, and one after reading, before anyone fills it with the next tile.
- **Removing one limit uncovers the next.** When global memory no longer holds you back, something else will.

## The pattern

Pick the tile so that it fits in the fast memory. Fill it, wait, use every float in it as often as you can, wait, go on. Then work out the new intensity, and ask which limit comes next.

## Build it

### Step 1. Tiles on the CPU

Add a third loop to `csrc/matmul.cpp`. It's `by_row`, but it finishes with one tile of B, 64 rows by 512 columns, before it goes to the next:

<!-- edit: csrc/matmul.cpp -->
~~~cpp
static std::vector<float> random_floats(size_t count, unsigned seed) {
~~~
~~~cpp
// by_row on one tile of B at a time. A tile stays in L2 while every row of C uses it.
__attribute__((noinline)) void by_tile(const float* __restrict__ a, const float* __restrict__ b,
                                       float* __restrict__ c, size_t rows, size_t n, size_t stride) {
  constexpr size_t HIGH = 64, WIDE = 512;  // 128 KB
  for (size_t row = 0; row < rows; ++row) std::fill_n(c + row * stride, n, 0.f);
  for (size_t top = 0; top < n; top += HIGH)
    for (size_t first = 0; first < n; first += WIDE)
      for (size_t row = 0; row < rows; ++row)
        for (size_t i = top; i < std::min(top + HIGH, n); ++i) {
          const float left = a[row * stride + i];
          for (size_t col = first; col < std::min(first + WIDE, n); ++col)
            c[row * stride + col] += left * b[i * stride + col];
        }
}

static std::vector<float> random_floats(size_t count, unsigned seed) {
~~~

A tile is 128 KB, so it fits in the 512 KB of L2. Every row of C uses it once. So the more rows of C there are, the more often each float of B is used. To see that, let the program take the number of rows:

<!-- edit: csrc/matmul.cpp -->
~~~cpp
{"by_row", by_row}};
  if (argc == 3) {
~~~
~~~cpp
{"by_row", by_row}, {"by_tile", by_tile}};
  if (argc == 4) {  // N STRIDE ROWS: by_row and by_tile, on that many rows of C
    for (const auto& [name, run] : {orders[1], orders[2]})
      time_rows(name, run, std::strtoull(argv[1], nullptr, 10), std::strtoull(argv[2], nullptr, 10),
                std::strtoull(argv[3], nullptr, 10));
    return 0;
  }
  if (argc == 3) {
~~~

<!-- run: g++ -std=c++20 -O3 -march=native -Wall -Wextra -o build/matmul csrc/matmul.cpp && ./build/matmul | grep -q '^30 cases match' && ./build/matmul 500 500 16 | grep -q by_tile -->

~~~bash
./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -o build/matmul csrc/matmul.cpp
./tools/lab ./build/matmul
for rows in 1 4 16 64 256; do ./tools/lab ./build/matmul 6000 6000 $rows | sed "s/^/rows $rows  /"; done
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -o build/matmul csrc/matmul.cpp
$ ./tools/lab ./build/matmul
30 cases match a double reference
$ for rows in 1 4 16 64 256; do ./tools/lab ./build/matmul 6000 6000 $rows | sed "s/^/rows $rows  /"; done
rows 1  by_row      n  6000  stride  6000    6.89 GFLOP/s    0.29 ns per multiply-add
rows 1  by_tile     n  6000  stride  6000    5.93 GFLOP/s    0.34 ns per multiply-add
rows 4  by_row      n  6000  stride  6000    7.00 GFLOP/s    0.29 ns per multiply-add
rows 4  by_tile     n  6000  stride  6000   14.61 GFLOP/s    0.14 ns per multiply-add
rows 16  by_row      n  6000  stride  6000    8.23 GFLOP/s    0.24 ns per multiply-add
rows 16  by_tile     n  6000  stride  6000   27.94 GFLOP/s    0.07 ns per multiply-add
rows 64  by_row      n  6000  stride  6000    6.66 GFLOP/s    0.30 ns per multiply-add
rows 64  by_tile     n  6000  stride  6000   34.77 GFLOP/s    0.06 ns per multiply-add
rows 256  by_row      n  6000  stride  6000    7.93 GFLOP/s    0.25 ns per multiply-add
rows 256  by_tile     n  6000  stride  6000   34.77 GFLOP/s    0.06 ns per multiply-add
~~~

`by_row` doesn't care how many rows there are. It moves between 6.7 and 8.2 GFLOP/s here, and that's the noise of this run: memory gave one core about 16.3 GB/s during it, which puts the roof at 8.1.

`by_tile` climbs from 5.9 to 34.8. Its first row of C pulls the tile in from memory, and the other rows find it in L2. So count one row at memory's pace, 6.89 GFLOP/s, and the rest at the cache's, 34.77:

| Rows of C | Predicted GFLOP/s | Measured |
|---|---|---|
| 4 | 17.3 | 14.61 |
| 16 | 27.8 | 27.94 |
| 64 | 32.7 | 34.77 |
| 256 | 34.2 | 34.77 |

Two rows of the output deserve a second look:

- **With one row, the tile loses.** Nobody reuses it, so there's nothing to win. We think that the jumps cost something too: after every 512 floats the loop moves to another row of B, and the CPU has to notice again which floats to fetch ahead. We haven't tested that.
- **From 64 rows on, nothing more happens.** Memory is no longer the limit, and yet 35 is a third of the 110 that one core can do. It's lesson 02's other limit: the loop loads and stores C for every multiply-add, and even in the cache that costs time. The cure is to keep that part of C in registers, and lesson 04 does it on the GPU.

### Step 2. A tile on the GPU

Create `csrc/matmul_tiled.cuh`. One block works out one tile of C, a thread for each element. In each step it brings in one tile of A and one of B:

<!-- file: csrc/matmul_tiled.cuh -->
~~~cpp
// C = A x B, one block per T x T tile of C.
//
// Each step brings one tile of A and one of B into shared memory. There every
// float is read T times, and it came from global memory once.
#pragma once

template <int T>
__global__ void matmul_tiled(const float* __restrict__ a, const float* __restrict__ b, float* __restrict__ c,
                             int n) {
  __shared__ float tile_a[T][T], tile_b[T][T];
  const int y = threadIdx.y, x = threadIdx.x;
  const int row = blockIdx.y * T + y, col = blockIdx.x * T + x;
  float sum = 0;
  for (int step = 0; step < n; step += T) {
    // Each thread brings one float of each tile. Outside the matrix, zeros.
    tile_a[y][x] = row < n && step + x < n ? a[row * n + step + x] : 0.f;
    tile_b[y][x] = step + y < n && col < n ? b[(step + y) * n + col] : 0.f;
    __syncthreads();  // both tiles are complete
#pragma unroll
    for (int i = 0; i < T; ++i) sum += tile_a[y][i] * tile_b[i][x];
    __syncthreads();  // nobody still reads them
  }
  if (row < n && col < n) c[row * n + col] = sum;
}
~~~

- **Each thread loads one float of A and one of B per step**, and then uses `T` of each. The other threads have loaded the rest.
- **The edges.** If *n* isn't a multiple of `T`, the last tiles hang over the matrix. A thread out there loads zeros, which don't change a sum. It must not `return` early as the naive kernel does. It has no element of C to work out, but it still brings floats that the others need: a thread below the last row of C loads a float of B like any other. If it left, the others would read whatever was in that place before. The barrier wouldn't save them, because on a GPU it doesn't wait for threads that have ended.

For one step, a block loads 2`T`² floats, 8`T`² bytes, and does 2`T`³ operations. So the intensity is `T`/4: 4 operations per byte for tiles of 16, and 8 for tiles of 32. The naive kernel's worst case was 0.48.

### Step 3. Run it without a GPU

Compiling a kernel doesn't show that it's right, and this one has barriers to get wrong. But a CUDA kernel is C++ with a few extra words. If we say what those words mean on a CPU, an ordinary compiler can build it. Create `csrc/cpu_cuda.h`:

<!-- file: csrc/cpu_cuda.h -->
~~~cpp
// Runs a CUDA kernel on the CPU, to check it without a GPU. It says nothing about speed.
//
// Every thread of a block is a real thread, __syncthreads() is a barrier they
// all wait at, and the blocks run one after another.
#pragma once
#include <pthread.h>

#include <thread>
#include <vector>

struct dim3 {
  int x = 1, y = 1, z = 1;
};

#define __global__
#define __shared__ static  // one copy for all threads; only one block runs at a time

inline thread_local dim3 threadIdx, blockIdx, blockDim;
inline pthread_barrier_t block_barrier;
inline void __syncthreads() { pthread_barrier_wait(&block_barrier); }

template <class Kernel>
void run_on_cpu(dim3 blocks, dim3 block, Kernel kernel) {
  const int threads = block.x * block.y;
  pthread_barrier_init(&block_barrier, nullptr, threads);
  std::vector<std::thread> pool;
  for (int t = 0; t < threads; ++t)
    pool.emplace_back([=] {
      threadIdx = {t % block.x, t / block.x, 0};
      blockDim = block;
      for (int y = 0; y < blocks.y; ++y)
        for (int x = 0; x < blocks.x; ++x) {
          blockIdx = {x, y, 0};
          kernel();
          __syncthreads();  // the whole block is done before the next one starts
        }
    });
  for (auto& t : pool) t.join();
  pthread_barrier_destroy(&block_barrier);
}
~~~

`static` is what makes `__shared__` work: inside a function, it means one copy for everybody. On a GPU every block has its own. Here only one block runs at a time, so one copy will do.

Now a check that runs both kernels, the very files that `nvcc` compiles. Create `csrc/check_kernels.cpp`:

<!-- file: csrc/check_kernels.cpp -->
~~~cpp
// Runs the CUDA kernels on the CPU and checks them against a double reference.
//
// usage: check [NAME]   only the kernel with this name
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <random>
#include <string_view>
#include <vector>

#include "cpu_cuda.h"
#include "matmul_naive.cuh"
#include "matmul_tiled.cuh"

using Launch = void (*)(const float*, const float*, float*, int);

static dim3 blocks(int n, int wide, int high) { return {(n + wide - 1) / wide, (n + high - 1) / high}; }

static void naive(const float* a, const float* b, float* c, int n) {
  run_on_cpu(blocks(n, 32, 8), {32, 8}, [=] { matmul_naive(a, b, c, n); });
}

template <int T>
static void tiled(const float* a, const float* b, float* c, int n) {
  run_on_cpu(blocks(n, T, T), {T, T}, [=] { matmul_tiled<T>(a, b, c, n); });
}

static double largest_error(Launch launch, int n) {
  std::minstd_rand gen(1);
  std::vector<float> a(n * n), b(n * n), c(n * n, NAN);
  for (auto* m : {&a, &b})
    for (float& v : *m) v = static_cast<float>(gen()) / static_cast<float>(gen.max()) - 0.5f;
  launch(a.data(), b.data(), c.data(), n);
  double worst = 0;
  for (int row = 0; row < n; ++row)
    for (int col = 0; col < n; ++col) {
      double want = 0;
      for (int i = 0; i < n; ++i) want += static_cast<double>(a[row * n + i]) * b[i * n + col];
      const double error = std::fabs(c[row * n + col] - want);
      if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
    }
  return worst;
}

int main(int argc, char** argv) {
  int cases = 0, failed = 0;
  const std::pair<const char*, Launch> kernels[] = {
      {"naive", naive},
      {"tiled 16", tiled<16>},
      {"tiled 32", tiled<32>},
  };
  for (const auto& [name, launch] : kernels)
    for (const int n : {1, 15, 16, 33, 70}) {
      if (argc > 1 && std::string_view(argv[1]) != name) continue;
      const double error = largest_error(launch, n);
      const bool ok = error < 1e-5;  // it's infinite if an element was never written
      ++cases;
      failed += !ok;
      std::printf("%-4s %-9s n %3d: largest error %.1e\n", ok ? "ok" : "FAIL", name, n, error);
    }
  std::printf("%d of %d cases failed\n", failed, cases);
  return failed != 0;
}
~~~

<!-- run: g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp && ./build/check -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
./tools/lab ./build/check
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
$ ./tools/lab ./build/check
ok   naive     n   1: largest error 3.4e-09
ok   naive     n  15: largest error 1.1e-07
ok   naive     n  16: largest error 1.8e-07
ok   naive     n  33: largest error 2.2e-07
ok   naive     n  70: largest error 8.7e-07
ok   tiled 16  n   1: largest error 3.4e-09
ok   tiled 16  n  15: largest error 1.1e-07
ok   tiled 16  n  16: largest error 1.8e-07
ok   tiled 16  n  33: largest error 2.2e-07
ok   tiled 16  n  70: largest error 8.7e-07
ok   tiled 32  n   1: largest error 3.4e-09
ok   tiled 32  n  15: largest error 1.1e-07
ok   tiled 32  n  16: largest error 1.8e-07
ok   tiled 32  n  33: largest error 2.2e-07
ok   tiled 32  n  70: largest error 8.7e-07
0 of 15 cases failed
~~~

It creates 1,024 threads for a tile of 32, and your CPU runs a few at a time, so it's slow and its speed means nothing. But the arithmetic and the barriers are the real ones. It can't check everything: a GPU's memory rules, its warps and its limits aren't here. The T4 has the last word.

A right answer doesn't prove that the barriers are right either. Threads may just have been lucky. ThreadSanitizer, which you know from C++, watches every access and reports two threads that touch the same float without a barrier between them:

<!-- run: g++ -std=c++20 -O1 -g -fsanitize=thread -Wno-unknown-pragmas -pthread -o build/check-tsan csrc/check_kernels.cpp && setarch -R ./build/check-tsan -->

~~~bash
./tools/lab g++ -std=c++20 -O1 -g -fsanitize=thread -Wno-unknown-pragmas -pthread -o build/check-tsan csrc/check_kernels.cpp
./tools/lab setarch -R ./build/check-tsan | tail -1
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O1 -g -fsanitize=thread -Wno-unknown-pragmas -pthread -o build/check-tsan csrc/check_kernels.cpp
$ ./tools/lab setarch -R ./build/check-tsan | tail -1
0 of 15 cases failed
~~~

No warnings. (`setarch -R` turns off address randomisation. Without it, ThreadSanitizer sometimes stops at once with `unexpected memory mapping`.)

### Step 4. Read what the T4 will run

Add the kernel to `csrc/matmul.cu`, in three places:

<!-- edit: csrc/matmul.cu -->
~~~cpp
#include "matmul_naive.cuh"
~~~
~~~cpp
#include "matmul_naive.cuh"
#include "matmul_tiled.cuh"
~~~

<!-- edit: csrc/matmul.cu -->
~~~cpp
static std::vector<float> random_matrix(int n, unsigned seed) {
~~~
~~~cpp
template <int T>
static void tiled(const float* a, const float* b, float* c, int n) {
  matmul_tiled<T><<<blocks(n, T, T), dim3(T, T)>>>(a, b, c, n);
}

static std::vector<float> random_matrix(int n, unsigned seed) {
~~~

<!-- edit: csrc/matmul.cu -->
~~~cpp
      {"naive", naive},
~~~
~~~cpp
      {"naive", naive},
      {"tiled 16", tiled<16>},
      {"tiled 32", tiled<32>},
~~~

Compile it, and look at one whole step of the 16 × 16 kernel:

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-gpu csrc/matmul.cu && $NV/nvcc -arch=sm_75 -O3 -std=c++20 -cubin -o build/matmul.cubin csrc/matmul.cu && $NV/nvdisasm -c build/matmul.cubin | c++filt | awk '/^[ \t]+\.global/ {on = /tiled<16>/} on && /LDG/ {g++} on && /LDS/ {s++} on && /FFMA/ {f++} on && /BAR/ {b++} END {exit !(g == 2 && s == 20 && f == 16 && b == 2)}' -->

~~~bash
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-gpu csrc/matmul.cu
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -cubin -o build/matmul.cubin csrc/matmul.cu
./tools/lab sh -c "$NV/nvdisasm -c build/matmul.cubin | c++filt" | awk '/^[ \t]+\.global/ {on = /tiled<16>/} on' | grep -E 'LDG|STS|BAR|LDS|FFMA' | sed 's/  */ /g'
~~~

~~~text
$ ./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -cubin -o build/matmul.cubin csrc/matmul.cu
$ ./tools/lab sh -c "$NV/nvdisasm -c build/matmul.cubin | c++filt" | awk '/^[ \t]+\.global/ {on = /tiled<16>/} on' | grep -E 'LDG|STS|BAR|LDS|FFMA' | sed 's/  */ /g'
 /*0230*/ @!P2 LDG.E.CONSTANT.SYS R15, [R8] ;
 /*0240*/ @!P1 LDG.E.CONSTANT.SYS R17, [R12] ;
 /*02b0*/ STS [R24], R15 ;
 /*02c0*/ STS [R24+0x400], R17 ;
 /*02d0*/ BAR.SYNC 0x0 ;
 /*02e0*/ LDS.U R16, [R26] ;
 /*02f0*/ LDS.U.128 R4, [R25] ;
 /*0300*/ LDS.U R18, [R26+0x40] ;
 /*0310*/ LDS.U R27, [R26+0x80] ;
 /*0320*/ LDS.U R28, [R26+0xc0] ;
 /*0330*/ LDS.U R29, [R26+0x100] ;
 /*0340*/ LDS.U.128 R8, [R25+0x10] ;
 /*0350*/ LDS.U R30, [R26+0x140] ;
 /*0360*/ LDS.U R31, [R26+0x180] ;
 /*0370*/ LDS.U R32, [R26+0x1c0] ;
 /*0380*/ FFMA R4, R16, R4, R19 ;
 /*0390*/ LDS.U R33, [R26+0x200] ;
 /*03a0*/ LDS.U.128 R12, [R25+0x20] ;
 /*03b0*/ FFMA R5, R18, R5, R4 ;
 /*03c0*/ FFMA R6, R27, R6, R5 ;
 /*03d0*/ LDS.U R34, [R26+0x240] ;
 /*03e0*/ FFMA R7, R28, R7, R6 ;
 /*03f0*/ LDS.U R35, [R26+0x280] ;
 /*0400*/ LDS.U R4, [R26+0x2c0] ;
 /*0410*/ FFMA R8, R29, R8, R7 ;
 /*0420*/ LDS.U R5, [R26+0x300] ;
 /*0430*/ LDS.U.128 R16, [R25+0x30] ;
 /*0440*/ FFMA R9, R30, R9, R8 ;
 /*0450*/ FFMA R10, R31, R10, R9 ;
 /*0460*/ LDS.U R6, [R26+0x340] ;
 /*0470*/ FFMA R11, R32, R11, R10 ;
 /*0480*/ LDS.U R7, [R26+0x380] ;
 /*0490*/ LDS.U R8, [R26+0x3c0] ;
 /*04a0*/ FFMA R12, R33, R12, R11 ;
 /*04b0*/ FFMA R13, R34, R13, R12 ;
 /*04c0*/ FFMA R14, R35, R14, R13 ;
 /*04d0*/ FFMA R15, R4, R15, R14 ;
 /*04e0*/ FFMA R16, R5, R16, R15 ;
 /*0510*/ FFMA R17, R6, R17, R16 ;
 /*0520*/ FFMA R18, R7, R18, R17 ;
 /*0530*/ FFMA R19, R8, R19, R18 ;
 /*0540*/ BAR.SYNC 0x0 ;
~~~

Two `LDG`, the loads from global memory, for 16 multiply-adds. The naive kernel needed 32. Everything between the barriers happens in shared memory.

Now count the `LDS`, the loads from shared memory. You'd expect 32, two for each multiply-add. There are 20. Why?

<details>
<summary>Answer</summary>

A thread reads a *row* of `tile_a`: 16 neighbours, so the compiler fetches four floats at once, with `LDS.U.128`. That's 4 loads. It reads a *column* of `tile_b`, whose floats are 64 bytes apart, and those take 16 loads. It's lesson 02's row and column again, one level further in.

</details>

### Step 5. Predict the T4

Global memory first, with lesson 01's 240 GB/s. Tiles of 16 give 4 × 240 = 960 GFLOP/s, and tiles of 32 twice that, 1,920. The peak is above 5,000, so on that chart, bigger tiles always win.

But the kernel now loads from shared memory all the time, and that has a limit too. The paper under **Read** says that an SM on a T4 has 16 load/store units. We don't know whether they count loads or bytes, so work out both, at 1,250 MHz on 40 SMs:

~~~text
if they count bytes: 16 units x 4 bytes = 64 bytes per cycle for each SM
                     a multiply-add reads 8 bytes, so 8 of them, 16 operations per cycle
                     16 x 40 x 1.25 GHz = 800 GFLOP/s
if they count loads: 20 loads for 16 multiply-adds, by 32 threads
                     a warp's load takes 2 cycles, so 40 cycles for 1,024 operations
                     25.6 x 40 x 1.25 GHz = 1,280 GFLOP/s
~~~

| | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Tiles of 16 | 800 to 960 GFLOP/s: either limit could come first | 670 GFLOP/s |
| Tiles of 32 | 800 if the units count bytes, 1,280 if they count loads. Not 1,920 | 837 GFLOP/s |
| *n* = 2,048 against 2,000 | About the same. A tile is loaded once, so it matters little which cache lines survive | 653 against 670, and 865 against 837 |
| All of them | Under a quarter of the T4's peak | At most 12% |

**Measured on Colab's T4, 2026-12-27.** The units count bytes. Under the profiler, tiles of 32 did about 16 operations per cycle on each SM, and that's the first of our two limits. The second would have allowed 25.6.

Tiles of 16 hit the same limit at a lower clock. It fell to 1,020 MHz, and 16 × 40 × 1.02 GHz is 653 GFLOP/s. They move more than twice as many bytes from global memory. We think that's where the power went.

## Break it

**Lose the second barrier.** The first one is easy to remember: you can't read a tile before it's there. The second looks as if you could do without it. In `csrc/matmul_tiled.cuh`:

<!-- edit: csrc/matmul_tiled.cuh -->
~~~cpp
    for (int i = 0; i < T; ++i) sum += tile_a[y][i] * tile_b[i][x];
    __syncthreads();  // nobody still reads them
~~~
~~~cpp
    for (int i = 0; i < T; ++i) sum += tile_a[y][i] * tile_b[i][x];
~~~

<!-- run: g++ -std=c++20 -O1 -g -fsanitize=thread -Wno-unknown-pragmas -pthread -o build/check-tsan csrc/check_kernels.cpp && ! TSAN_OPTIONS=halt_on_error=1 setarch -R ./build/check-tsan > build/race.txt 2>&1 && grep -q 'data race' build/race.txt -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
./tools/lab ./build/check | grep tiled
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
$ ./tools/lab ./build/check | grep tiled
ok   tiled 16  n   1: largest error 3.4e-09
ok   tiled 16  n  15: largest error 1.1e-07
ok   tiled 16  n  16: largest error 1.8e-07
FAIL tiled 16  n  33: largest error 1.8e+00
FAIL tiled 16  n  70: largest error 2.4e+00
ok   tiled 32  n   1: largest error 3.4e-09
ok   tiled 32  n  15: largest error 1.1e-07
ok   tiled 32  n  16: largest error 1.8e-07
FAIL tiled 32  n  33: largest error 1.5e+00
FAIL tiled 32  n  70: largest error 2.3e+00
~~~

Every size up to one tile still passes, and the bigger ones fail. With a single step there's no next tile, so nobody overwrites anything. If your tests stop at small sizes, this bug gets through. Choose sizes that take several steps, and some that aren't a multiple of the tile.

The errors say that something's wrong, but not where. ThreadSanitizer does:

~~~bash
./tools/lab g++ -std=c++20 -O1 -g -fsanitize=thread -Wno-unknown-pragmas -pthread -o build/check-tsan csrc/check_kernels.cpp
./tools/lab env TSAN_OPTIONS=halt_on_error=1 setarch -R ./build/check-tsan 2>&1 | grep -E 'WARNING|(Read|Write|write|read) of|matmul_tiled.cuh|Location' | cut -c1-110
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O1 -g -fsanitize=thread -Wno-unknown-pragmas -pthread -o build/check-tsan csrc/check_kernels.cpp
$ ./tools/lab env TSAN_OPTIONS=halt_on_error=1 setarch -R ./build/check-tsan 2>&1 | grep -E 'WARNING|(Read|Write|write|read) of|matmul_tiled.cuh|Location' | cut -c1-110
WARNING: ThreadSanitizer: data race (pid=7)
  Read of size 4 at 0x55555555e4f8 by thread T2096:
    #0 void matmul_tiled<16>(float const*, float const*, float*, int) csrc/matmul_tiled.cuh:20 (check-tsan+0x4
  Previous write of size 4 at 0x55555555e4f8 by thread T2095:
    #0 void matmul_tiled<16>(float const*, float const*, float*, int) csrc/matmul_tiled.cuh:16 (check-tsan+0x4
  Location is global 'matmul_tiled<16>(float const*, float const*, float*, int)::tile_a' of size 1024 at 0x555
SUMMARY: ThreadSanitizer: data race csrc/matmul_tiled.cuh:20 in void matmul_tiled<16>(float const*, float cons
~~~

Line 20 is the sum, and line 16 fills `tile_a`. One thread was still reading a float of the tile, and its neighbour had already put the next step's float there. That's the missing barrier, by line number. On a real GPU, `compute-sanitizer --tool racecheck` does the same job, as in the deep dive's lesson 10. This one runs on any laptop.

Put it back:

<!-- edit: csrc/matmul_tiled.cuh -->
~~~cpp
    for (int i = 0; i < T; ++i) sum += tile_a[y][i] * tile_b[i][x];
~~~
~~~cpp
    for (int i = 0; i < T; ++i) sum += tile_a[y][i] * tile_b[i][x];
    __syncthreads();  // nobody still reads them
~~~

<!-- run: g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp && ./build/check | tail -1 -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
./tools/lab ./build/check | tail -1
~~~

## Check it

All 30 CPU cases match. `by_tile` gets faster as more rows of C share a tile, and passes the 8.5 GFLOP/s that stopped `by_row`. Your CUDA kernels pass 15 of 15 cases on the CPU, and ThreadSanitizer is silent. The 16 × 16 kernel has 2 `LDG`, 20 `LDS`, 16 `FFMA` and 2 `BAR`. Your T4 predictions are written down.

**Explain it:** Why did `by_tile` lose to `by_row` with one row of C? What does the tile's size have to fit into, on the CPU and on the GPU? Where does an intensity of `T`/4 come from? What goes wrong without the first barrier, and without the second? Why must a thread outside the matrix keep working, when it has nothing to write? What does running the kernel on the CPU prove, and what doesn't it? Why are there 20 shared-memory loads and not 32?

**Read.** Zhe Jia and others, [*Dissecting the NVidia Turing T4 GPU via Microbenchmarking*](https://arxiv.org/abs/1903.07486) (2019), on the T4's memories and how fast each one is. NVIDIA's [*Tuning CUDA Applications for Turing*](https://docs.nvidia.com/cuda/archive/13.4.3/turing-tuning-guide/index.html), on how L1 and shared memory divide one block of storage.

Next: every multiply-add still fetches both its floats from shared memory. Lesson 04 keeps them in registers, and asks how many threads an SM needs before more stop helping.
