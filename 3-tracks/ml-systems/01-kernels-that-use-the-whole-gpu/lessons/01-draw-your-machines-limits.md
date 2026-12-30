# 01 Draw your machine's limits

## The problem

Your kernel runs at 40 GFLOP/s, 40 billion floating-point operations a second. Is that good? The datasheet says the chip can do 680. So you spend a week on the arithmetic, and it still runs at 40, because it was waiting for memory the whole time.

A speed means nothing until you know the limit that applies to it. In the deep dive you compared RMSNorm with the T4's **ridge point**, and both peaks came from a datasheet. In this lesson you'll measure the two limits yourself, on your own CPU. Then you'll test whether they really predict how fast other code runs.

## The mental model

- A processor has two speeds that matter here: how fast it **calculates** (operations per second), and how fast it **moves data** to and from memory (bytes per second).
- **Arithmetic intensity** ties them together: how many operations a loop does for each byte it moves.
- A loop can't beat either limit. So the best it can reach is the smaller of two numbers: *peak*, or *bandwidth × intensity*. Draw that against intensity and you get a slope that turns into a flat line. That's the **roofline**.
- The corner is the **ridge point**, *peak ÷ bandwidth*. Left of it, memory is the limit, and faster arithmetic won't help. Right of it, arithmetic is the limit, and saving bytes won't help.
- A multiply-add has a **latency**: a few cycles pass before its result is ready. The hardware can start new ones in the meantime, but only if they don't need that result. So reaching the peak takes many calculations that are independent of each other.

## The pattern

Measure the two limits with a loop so simple that nothing else can slow it down. Predict the speeds in between, then measure those too. If the prediction holds, you can trust the roof when you put real code under it.

## Build it

### Step 1. One loop with a dial

Create `csrc/roofline.cpp`. Each pass loads every float, does `K` multiply-adds on it, and stores it back. That's 2`K` operations for 8 bytes, so the intensity is `K`/4. Turning `K` up adds arithmetic and leaves the memory traffic alone:

<!-- file: csrc/roofline.cpp -->
~~~cpp
// Measures how fast this CPU runs one loop at different arithmetic intensities.
//
// Every pass loads each float, does K multiply-adds on it, and stores it back:
// 2K operations for 8 bytes moved. K sets the intensity, and nothing else changes.
#include <algorithm>
#include <barrier>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <thread>
#include <vector>

#ifndef GROUPS
#define GROUPS 8  // vectors worked on side by side
#endif
typedef float Vec __attribute__((vector_size(32)));  // 8 floats, one AVX register
constexpr float A = 0.999f, B = 0.001f, START = 0.5f;  // x moves towards 1, never to 0 or infinity

template <int K>
__attribute__((noinline)) void pass(float* x, size_t n) {
  for (Vec* p = reinterpret_cast<Vec*>(x); p < reinterpret_cast<Vec*>(x + n); p += GROUPS) {
    Vec v[GROUPS];
#pragma GCC unroll 16
    for (int g = 0; g < GROUPS; ++g) v[g] = p[g];
#pragma GCC unroll 1
    for (int k = 0; k < K; ++k)
#pragma GCC unroll 16
      for (int g = 0; g < GROUPS; ++g) v[g] = v[g] * A + B;
#pragma GCC unroll 16
    for (int g = 0; g < GROUPS; ++g) p[g] = v[g];
  }
}

// The median time of one pass, in seconds, with every thread on its own part.
template <int K>
double measure(int threads, size_t floats_each) {
  const size_t bytes = floats_each * sizeof(float);
  // Enough passes per sample to last about 20 ms, whatever the size and K.
  const double guess = std::max(bytes / 4e9, floats_each * 2.0 * K / 40e9);
  const int passes = std::max(1, static_cast<int>(0.02 / guess)), samples = 5;
  std::vector<double> seconds;
  std::vector<int> wrong(threads);
  std::barrier sync(threads);
  auto work = [&](int id) {
    std::unique_ptr<float[], decltype(&std::free)> x(
        static_cast<float*>(std::aligned_alloc(4096, bytes)), &std::free);
    std::fill_n(x.get(), floats_each, START);  // the thread that uses the memory touches it first
    for (int s = 0; s < samples; ++s) {
      sync.arrive_and_wait();
      const auto start = std::chrono::steady_clock::now();
      for (int p = 0; p < passes; ++p) pass<K>(x.get(), floats_each);
      sync.arrive_and_wait();
      if (id == 0)
        seconds.push_back(std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count() / passes);
    }
    float want = START;  // the same arithmetic, one value at a time
    for (long i = 0; i < static_cast<long>(samples) * passes * K; ++i) want = std::fma(want, A, B);
    for (size_t i = 0; i < floats_each; ++i) wrong[id] += x[i] != want;
  };
  std::vector<std::thread> pool;
  for (int t = 0; t < threads; ++t) pool.emplace_back(work, t);
  for (auto& t : pool) t.join();
  for (int w : wrong)
    if (w) {
      std::fprintf(stderr, "K=%d: %d values are wrong\n", K, w);
      std::exit(1);
    }
  std::nth_element(seconds.begin(), seconds.begin() + samples / 2, seconds.end());
  return seconds[samples / 2];
}

template <int K>
void row(const char* where, int threads, size_t floats_each) {
  const double s = measure<K>(threads, floats_each), n = static_cast<double>(floats_each) * threads;
  std::printf("%s,%d,%.2f,%.2f,%.2f\n", where, K, K / 4.0, 2.0 * K * n / s / 1e9, 8.0 * n / s / 1e9);
  std::fflush(stdout);
}

template <int... K>
void sweep(const char* where, int threads, size_t floats_each) {
  (row<K>(where, threads, floats_each), ...);
}

int main(int argc, char** argv) {
  const int threads = argc > 1 ? std::atoi(argv[1]) : 1;
  std::printf("where,k,ops_per_byte,gflops,gbytes\n");
  // 128 MB in total: far more than the last cache holds, so every pass goes to memory.
  sweep<1, 2, 4, 8, 16, 32, 64, 128, 256>("memory", threads, (128u << 20) / sizeof(float) / threads);
  // 16 KB per thread: it stays in the first cache, so memory can't be the limit.
  sweep<1, 2, 4, 8, 16, 32, 64, 128, 256>("cache", threads, (16u << 10) / sizeof(float));
}
~~~

- **`Vec`** is eight floats in one AVX register, and `v[g] * A + B` compiles to one instruction for all eight. `GROUPS` keeps eight of those registers going side by side. Step 3 shows why.
- **Two sizes.** 128 MB doesn't fit in any cache, so its passes go to memory. 16 KB stays in the core's first cache, so there memory can't be the limit, and we see the arithmetic.
- **Each thread fills its own part**, so its pages are in place before the clock starts. The `barrier` starts and stops all threads together.
- **It checks the answer.** Afterwards, every float must equal the same arithmetic done one value at a time. A compiler may delete work whose result nobody uses, and deleted work looks very fast.

Build it, and run it on one thread:

<!-- run: g++ -std=c++20 -O3 -march=native -Wall -Wextra -pthread -o build/roofline csrc/roofline.cpp && ./build/roofline 1 > build/cpu-1.csv && test "$(wc -l < build/cpu-1.csv)" = 19 -->

~~~bash
./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -pthread -o build/roofline csrc/roofline.cpp
./tools/lab ./build/roofline 1 | tee build/cpu-1.csv
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -pthread -o build/roofline csrc/roofline.cpp
$ ./tools/lab ./build/roofline 1 | tee build/cpu-1.csv
where,k,ops_per_byte,gflops,gbytes
memory,1,0.25,4.26,17.03
memory,2,0.50,7.96,15.92
memory,4,1.00,15.99,15.99
memory,8,2.00,30.76,15.38
memory,16,4.00,58.57,14.64
memory,32,8.00,93.55,11.69
memory,64,16.00,100.64,6.29
memory,128,32.00,100.80,3.15
memory,256,64.00,101.39,1.58
cache,1,0.25,41.62,166.50
cache,2,0.50,61.10,122.20
cache,4,1.00,84.00,84.00
cache,8,2.00,109.98,54.99
cache,16,4.00,106.35,26.59
cache,32,8.00,103.47,12.93
cache,64,16.00,101.91,6.37
cache,128,32.00,100.93,3.15
cache,256,64.00,100.59,1.57
~~~

`-march=native` lets the compiler use everything your CPU has. This loop needs AVX2 and FMA, which PC processors have had since about 2013. On an ARM machine it still runs, but slower: `Vec` is split into two registers.

Before you go on, look at the `memory` rows. From `K` = 1 to 16, the arithmetic grows 16 times. What happens to the last column, and what does that tell you?

<details>
<summary>Answer</summary>

GB/s hardly changes. Memory delivers bytes at the same pace, and the extra arithmetic fits in the time spent waiting for them. It's free. That's the slope of the roof.

</details>

### Step 2. Draw it, and test it

Create `py/roofline.py`. Only two numbers set the roof: the bandwidth, from the memory row with `K` = 1, and the peak, the best row of all. Every other memory row tests the model:

<!-- file: py/roofline.py -->
~~~python
"""Draw a roofline from two measured limits, and test it on the rows in between.

usage: roofline.py CSV, with the columns where,k,ops_per_byte,gflops,gbytes
"""
import csv
import math
import sys

HEIGHT, STEP = 14, 6  # the chart's lines, and its columns per doubling of intensity

with open(sys.argv[1]) as f:
    rows = [{k: v if k == "where" else float(v) for k, v in r.items()} for r in csv.DictReader(f)]
memory = sorted((r for r in rows if r["where"] == "memory"), key=lambda r: r["k"])

# Two rows set the roofs. Every other memory row is a test of them.
bandwidth = memory[0]["gbytes"]  # the fewest operations per byte
peak = max(r["gflops"] for r in rows)
print(f"bandwidth {bandwidth:.1f} GB/s, peak {peak:.0f} GFLOP/s, "
      f"ridge point {peak / bandwidth:.1f} operations per byte\n")


def roof(intensity):
    return min(peak, bandwidth * intensity)


print("ops/byte  roof GFLOP/s  measured  of the roof  limited by")
for r in memory:
    x = r["ops_per_byte"]
    limit = "memory" if bandwidth * x < peak else "arithmetic"
    print(f"{x:8.2f}  {roof(x):12.1f}  {r['gflops']:8.1f}  {r['gflops'] / roof(x):10.0%}   {limit}")

# Both axes are logarithmic, so the slope of the memory roof is a straight line.
low, high = math.log2(memory[0]["gflops"]) - 0.5, math.log2(peak) + 0.5
first, last = (math.log2(memory[i]["ops_per_byte"]) for i in (0, -1))
grid = [[" "] * (round((last - first) * STEP) + 1) for _ in range(HEIGHT)]


def put(intensity, gflops, mark):
    line = round((high - math.log2(gflops)) / (high - low) * (HEIGHT - 1))
    if 0 <= line < HEIGHT:
        grid[line][round((math.log2(intensity) - first) * STEP)] = mark


for column in range(len(grid[0])):
    x = 2 ** (first + column / STEP)
    put(x, roof(x), "-" if bandwidth * x >= peak else "/")
for r in memory:
    put(r["ops_per_byte"], r["gflops"], "o")
print("\nGFLOP/s (o measured, / and - the roof)")
for i, line in enumerate(grid):
    print(f"{2 ** (high - i / (HEIGHT - 1) * (high - low)):7.0f} |{''.join(line).rstrip()}")
print(f"{'':8}+{'-' * len(grid[0])}\n{'':9}" + "".join(f"{r['ops_per_byte']:<{STEP}g}" for r in memory) + " operations per byte")
~~~

<!-- run: python3 py/roofline.py build/cpu-1.csv | grep -q 'ridge point' -->

~~~bash
python3 py/roofline.py build/cpu-1.csv
~~~

~~~text
$ python3 py/roofline.py build/cpu-1.csv
bandwidth 17.0 GB/s, peak 110 GFLOP/s, ridge point 6.5 operations per byte

ops/byte  roof GFLOP/s  measured  of the roof  limited by
    0.25           4.3       4.3        100%   memory
    0.50           8.5       8.0         93%   memory
    1.00          17.0      16.0         94%   memory
    2.00          34.1      30.8         90%   memory
    4.00          68.1      58.6         86%   memory
    8.00         110.0      93.5         85%   arithmetic
   16.00         110.0     100.6         92%   arithmetic
   32.00         110.0     100.8         92%   arithmetic
   64.00         110.0     101.4         92%   arithmetic

GFLOP/s (o measured, / and - the roof)
    156 |
    115 |                            /-------o-----o-----o
     85 |                         ///  o
     63 |                      //o
     46 |                    //
     34 |                 /o/
     25 |               //
     19 |            o//
     14 |         ///
     10 |       //
      7 |    //o
      6 | ///
      4 |o
      3 |
        +-------------------------------------------------
         0.25  0.5   1     2     4     8     16    32    64     operations per byte
~~~

Two measured numbers predicted eight other rows to within 15%. On the slope, code can't be faster than its bytes allow. On the flat part, more operations per byte change nothing.

The rows on both sides of the corner, 4 and 8, fall furthest below the roof. The model says that loading and calculating overlap perfectly, so only the slower one counts. Near the ridge point both take about the same time, and any moment when they don't overlap shows. Real roofs have a rounded corner.

Now use all your cores. `lscpu` counts them: use cores, not threads, because two threads on one core share its arithmetic units.

<!-- run: ./build/roofline 2 > build/cpu-all.csv && python3 py/roofline.py build/cpu-all.csv > /dev/null -->

~~~bash
lscpu | grep 'Core(s)'
./tools/lab ./build/roofline 8 > build/cpu-all.csv
python3 py/roofline.py build/cpu-all.csv
~~~

~~~text
$ lscpu | grep 'Core(s)'
Core(s) per socket:                      8
$ ./tools/lab ./build/roofline 8 > build/cpu-all.csv
$ python3 py/roofline.py build/cpu-all.csv
bandwidth 15.5 GB/s, peak 675 GFLOP/s, ridge point 43.6 operations per byte

ops/byte  roof GFLOP/s  measured  of the roof  limited by
    0.25           3.9       3.9        100%   memory
    0.50           7.7       7.6         98%   memory
    1.00          15.5      15.2         98%   memory
    2.00          30.9      30.4         98%   memory
    4.00          61.8      58.2         94%   memory
    8.00         123.7     110.9         90%   memory
   16.00         247.4     224.3         91%   memory
   32.00         494.7     409.4         83%   memory
   64.00         674.6     473.3         70%   arithmetic

GFLOP/s (o measured, / and - the roof)
    954 |
    608 |                                          ///----
    388 |                                      ////o     o
    247 |                                   /o/
    158 |                               ////
    100 |                           ///o
     64 |                       /o//
     41 |                   ////
     26 |               ///o
     17 |           /o//
     11 |       ////
      7 |   ///o
      4 |o//
      3 |
        +-------------------------------------------------
         0.25  0.5   1     2     4     8     16    32    64     operations per byte
~~~

The peak went up six times, from 110 to 675. The bandwidth didn't go up at all: one core already takes everything this laptop's memory can deliver. So the ridge point moved from 6.5 to 43.6 operations per byte. A loop with 16 operations per byte is limited by arithmetic on one core, and by memory on eight. Adding cores can change what you should optimise.

**How far to trust the last row.** It reached only 70% of the roof. In other runs the same row came out anywhere from 425 to 644 GFLOP/s. We repeated one all-arithmetic row for 25 seconds. On eight cores it moved between 407 and 657 GFLOP/s, and on one core it stayed between 97 and 101. We don't know why: Windows shares these cores, and a laptop has a power limit. So don't read a 10% difference out of an all-core run. Repeat it, or measure on one core.

### Step 3. Why eight registers at once

The CPU can start two of these multiply-adds every cycle, but each takes about four cycles to finish. In a chain `v = v * A + B`, each step waits for the one before. One chain keeps the units busy for only one start in eight. So we run eight chains side by side. Take them away:

<!-- run: g++ -std=c++20 -O3 -march=native -DGROUPS=1 -pthread -o build/roofline-1 csrc/roofline.cpp -->

~~~bash
./tools/lab g++ -std=c++20 -O3 -march=native -DGROUPS=1 -pthread -o build/roofline-1 csrc/roofline.cpp
./tools/lab ./build/roofline-1 1 | grep cache
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O3 -march=native -DGROUPS=1 -pthread -o build/roofline-1 csrc/roofline.cpp
$ ./tools/lab ./build/roofline-1 1 | grep cache
cache,1,0.25,49.05,196.21
cache,2,0.50,60.99,121.98
cache,4,1.00,30.86,30.86
cache,8,2.00,57.01,28.51
cache,16,4.00,48.23,12.06
cache,32,8.00,37.04,4.63
cache,64,16.00,27.82,1.74
cache,128,32.00,22.86,0.71
cache,256,64.00,18.83,0.29
~~~

At `K` = 256, one chain gets 18.8 GFLOP/s, and eight got 100.6. With a small `K` the loss is smaller. There the CPU looks ahead, sees that the next eight floats don't depend on these, and starts on them early. With 256 steps in the chain, the next eight floats are too far away to see. (The dip at `K` = 4 was there each time we ran it. We haven't explained it.)

A GPU solves the same problem in another way. It doesn't look for independent work inside a thread. It holds many warps on each SM, and when one waits, it switches to another. That's why GPU code needs thousands of threads, and lesson 04 measures how many are enough.

### Step 4. The same dial on a GPU

First, what every GPU program in this module needs. Create `csrc/gpu.h`:

<!-- file: csrc/gpu.h -->
~~~cpp
// What every GPU program in this lab needs: checked CUDA calls, and honest timing.
#pragma once
#include <cuda_runtime.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <thread>

#define CHECK(call)                                                                   \
  do {                                                                                \
    const cudaError_t e = (call);                                                     \
    if (e != cudaSuccess) {                                                           \
      std::fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, cudaGetErrorString(e)); \
      std::exit(1);                                                                   \
    }                                                                                 \
  } while (0)

// The SM clock in MHz, as nvidia-smi sees it.
inline double read_clock() {
  double mhz = 0;
  FILE* p = popen("nvidia-smi --id=0 --query-gpu=clocks.sm --format=csv,noheader,nounits", "r");
  if (!p || std::fscanf(p, "%lf", &mhz) != 1) mhz = NAN;
  if (p) pclose(p);
  return mhz;
}

struct Timing {
  double seconds;  // per launch
  double mhz;      // the SM clock while it ran
  long launches;   // all of them, the warm-up too
};

// Keeps the GPU busy with one kernel: a second for the clock to settle, then at
// least a second that counts, and until nvidia-smi has read the clock.
template <class Launch>
Timing sustained(Launch launch, int per_batch = 20) {
  using clock = std::chrono::steady_clock;
  const auto since = [](clock::time_point t) { return std::chrono::duration<double>(clock::now() - t).count(); };
  long launches = 0;
  const auto batch = [&] {
    for (int i = 0; i < per_batch; ++i) launch();
    CHECK(cudaGetLastError());
    CHECK(cudaDeviceSynchronize());
    launches += per_batch;
  };
  for (const auto t = clock::now(); since(t) < 1;) batch();

  double mhz = 0;
  std::atomic<bool> read{false};
  std::thread reader([&] { mhz = read_clock(); read = true; });
  const long before = launches;
  const auto start = clock::now();
  while (since(start) < 1 || !read) batch();
  const double seconds = since(start) / static_cast<double>(launches - before);
  reader.join();
  return {seconds, mhz, launches};
}
~~~

`sustained` runs a kernel for two seconds. The deep dive's lesson 11 showed a T4 waking up at 585 MHz. So it warms up for a second, then measures, and reads the SM clock with `nvidia-smi` while the GPU is still working.

Now create `csrc/roofline.cu`. One thread handles one float. There are no vectors and no groups here, because the GPU's warps do both jobs:

<!-- file: csrc/roofline.cu -->
~~~cpp
// The same loop on an NVIDIA GPU: one thread per float, K multiply-adds each.
#include <vector>

#include "gpu.h"

constexpr float A = 0.999f, B = 0.001f, START = 0.5f;
constexpr int BLOCK = 256;
constexpr size_t FLOATS = (128u << 20) / sizeof(float);  // 128 MB; the T4's L2 cache holds 4

template <int K>
__global__ void pass(float* x) {
  const size_t i = static_cast<size_t>(blockIdx.x) * BLOCK + threadIdx.x;
  float v = x[i];
#pragma unroll
  for (int k = 0; k < K; ++k) v = v * A + B;
  x[i] = v;
}

template <int K>
void row(float* x, std::vector<float>& host) {
  std::fill(host.begin(), host.end(), START);
  CHECK(cudaMemcpy(x, host.data(), FLOATS * sizeof(float), cudaMemcpyHostToDevice));
  const Timing t = sustained([&] { pass<K><<<FLOATS / BLOCK, BLOCK>>>(x); });

  float want = START;
  for (long i = 0; i < t.launches * K; ++i) want = std::fma(want, A, B);
  CHECK(cudaMemcpy(host.data(), x, FLOATS * sizeof(float), cudaMemcpyDeviceToHost));
  long wrong = 0;
  for (const float v : host) wrong += v != want;
  if (wrong) {
    std::fprintf(stderr, "K=%d: %ld values are wrong\n", K, wrong);
    std::exit(1);
  }
  std::printf("memory,%d,%.2f,%.1f,%.1f\n", K, K / 4.0, 2.0 * K * FLOATS / t.seconds / 1e9, 8.0 * FLOATS / t.seconds / 1e9);
  std::fprintf(stderr, "K=%d: %.3f ms a launch at %.0f MHz\n", K, t.seconds * 1e3, t.mhz);
}

template <int... K>
void sweep(float* x, std::vector<float>& host) {
  (row<K>(x, host), ...);
}

int main() {
  float* x;
  CHECK(cudaMalloc(&x, FLOATS * sizeof(float)));
  std::vector<float> host(FLOATS);
  std::printf("where,k,ops_per_byte,gflops,gbytes\n");
  sweep<1, 2, 4, 8, 16, 32, 64, 128, 256, 512>(x, host);
  CHECK(cudaFree(x));
}
~~~

- **It checks every float**, as the CPU version does.
- **`K` goes up to 512**, because a GPU's ridge point is further right.

Compile it for the T4, then count the multiply-adds in the machine code. There should be exactly `K` in each kernel:

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/roofline-gpu csrc/roofline.cu && $NV/nvcc -arch=sm_75 -O3 -std=c++20 -cubin -o build/roofline.cubin csrc/roofline.cu && test "$($NV/nvdisasm -c build/roofline.cubin | grep -c FFMA)" = 1023 -->

~~~bash
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/roofline-gpu csrc/roofline.cu
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -cubin -o build/roofline.cubin csrc/roofline.cu
./tools/lab sh -c "$NV/nvdisasm -c build/roofline.cubin | c++filt" | awk '/^[ \t]+\.global/ {name = $3} /FFMA/ {n[name]++} END {for (k in n) print k, n[k]}' | sort -V
~~~

~~~text
$ ./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/roofline-gpu csrc/roofline.cu
$ ./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -cubin -o build/roofline.cubin csrc/roofline.cu
$ ./tools/lab sh -c "$NV/nvdisasm -c build/roofline.cubin | c++filt" | awk '/^[ \t]+\.global/ {name = $3} /FFMA/ {n[name]++} END {for (k in n) print k, n[k]}' | sort -V
pass<1>(float*) 1
pass<2>(float*) 2
pass<4>(float*) 4
pass<8>(float*) 8
pass<16>(float*) 16
pass<32>(float*) 32
pass<64>(float*) 64
pass<128>(float*) 128
pass<256>(float*) 256
pass<512>(float*) 512
~~~

`FFMA` is the T4's multiply-add for floats. The compiler kept all of them, so the kernel does the work we'll divide by.

### Step 5. Predict the T4

Write these down before the Colab session. A T4 has 40 SMs, and each can start 64 float multiply-adds per cycle:

~~~text
peak = 40 SMs x 64 x 2 operations x clock
     = 8.1 TFLOP/s at 1,590 MHz, the datasheet's number
     = 6.4 TFLOP/s at 1,250 MHz, about where the deep dive's kernels settled
~~~

| | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Bandwidth at `K` = 1 | About 240 GB/s, 75% of the 320 on the datasheet. The deep dive's best kernel got 195 | 245 GB/s |
| Peak | 5 to 6.4 TFLOP/s, because the 70 W limit holds the clock down | 7.05 TFLOP/s |
| Ridge point | 21 to 27 operations per byte, so between `K` = 64 and `K` = 128 | 28.8, between `K` = 64 and 128 |
| SM clock | Lower at `K` = 512 than at `K` = 1 | 1,590 MHz at `K` = 1, 1,500 at 512. The lowest was 1,425, at 64 and 128 |

**Measured on Colab's T4, 2026-12-27.** The bandwidth was right, and the peak was too low. We'd taken the clock from kernels that move a lot of data. This one hardly moves any at `K` = 512, and the clock stayed at 1,500 MHz. At that clock, 40 SMs could do 7.68 TFLOP/s, so the kernel reached 92% of what's possible.

So the T4 has no fixed peak. How high it gets depends on what else the kernel spends its 70 W on. Keep that in mind for lesson 07.

## Break it

**Leave the vectors to the compiler.** This is our own first version of `pass`. It says the same thing with plain floats, and trusts `-O3` to find the vectors:

<!-- edit: csrc/roofline.cpp -->
~~~cpp
template <int K>
__attribute__((noinline)) void pass(float* x, size_t n) {
  for (Vec* p = reinterpret_cast<Vec*>(x); p < reinterpret_cast<Vec*>(x + n); p += GROUPS) {
    Vec v[GROUPS];
#pragma GCC unroll 16
    for (int g = 0; g < GROUPS; ++g) v[g] = p[g];
#pragma GCC unroll 1
    for (int k = 0; k < K; ++k)
#pragma GCC unroll 16
      for (int g = 0; g < GROUPS; ++g) v[g] = v[g] * A + B;
#pragma GCC unroll 16
    for (int g = 0; g < GROUPS; ++g) p[g] = v[g];
  }
}
~~~
~~~cpp
constexpr int LANES = 64;  // floats worked on side by side

template <int K>
__attribute__((noinline)) void pass(float* x, size_t n) {
  for (size_t i = 0; i < n; i += LANES) {
    float v[LANES];
    for (int j = 0; j < LANES; ++j) v[j] = x[i + j];
    for (int k = 0; k < K; ++k)
      for (int j = 0; j < LANES; ++j) v[j] = v[j] * A + B;
    for (int j = 0; j < LANES; ++j) x[i + j] = v[j];
  }
}
~~~

~~~bash
./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -pthread -o build/roofline csrc/roofline.cpp
./tools/lab ./build/roofline 8 > build/broken.csv
python3 py/roofline.py build/broken.csv | head -13
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -pthread -o build/roofline csrc/roofline.cpp
$ ./tools/lab ./build/roofline 8 > build/broken.csv
$ python3 py/roofline.py build/broken.csv | head -13
bandwidth 15.1 GB/s, peak 172 GFLOP/s, ridge point 11.4 operations per byte

ops/byte  roof GFLOP/s  measured  of the roof  limited by
    0.25           3.8       3.8        100%   memory
    0.50           7.6       7.6        100%   memory
    1.00          15.1      14.4         95%   memory
    2.00          30.2      28.7         95%   memory
    4.00          60.4      43.4         72%   memory
    8.00         120.9      35.0         29%   memory
   16.00         171.6      25.6         15%   arithmetic
   32.00         171.6      22.3         13%   arithmetic
   64.00         171.6      17.8         10%   arithmetic
~~~

No warning, and every value is correct. But the peak is a quarter of the real one, and any code you compared with it would look good. The chart does give one hint: right of the ridge point the rows should lie on the flat roof, and these fall further below it with every step. The machine code shows the cause. Look at the multiply-adds in the `K` = 16 version:

<!-- run: g++ -std=c++20 -O3 -march=native -pthread -o build/roofline csrc/roofline.cpp && objdump -d build/roofline > /dev/null -->

~~~bash
./tools/lab objdump -d -C --no-show-raw-insn build/roofline | awk '/<void pass<16>.*>:$/ {on = 1} /^$/ {on = 0} on && /vfmadd/ {print $2}' | sort | uniq -c
~~~

~~~text
$ ./tools/lab objdump -d -C --no-show-raw-insn build/roofline | awk '/<void pass<16>.*>:$/ {on = 1} /^$/ {on = 0} on && /vfmadd/ {print $2}' | sort | uniq -c
     16 vfmadd132ss
~~~

`ss` means *scalar single*: one float at a time, where `ps`, *packed single*, does eight. The compiler unrolled the loop over `k` and didn't turn the lanes into vectors. Before you call a number a peak, read the instructions that produced it. Put the vectors back:

<!-- edit: csrc/roofline.cpp -->
~~~cpp
constexpr int LANES = 64;  // floats worked on side by side

template <int K>
__attribute__((noinline)) void pass(float* x, size_t n) {
  for (size_t i = 0; i < n; i += LANES) {
    float v[LANES];
    for (int j = 0; j < LANES; ++j) v[j] = x[i + j];
    for (int k = 0; k < K; ++k)
      for (int j = 0; j < LANES; ++j) v[j] = v[j] * A + B;
    for (int j = 0; j < LANES; ++j) x[i + j] = v[j];
  }
}
~~~
~~~cpp
template <int K>
__attribute__((noinline)) void pass(float* x, size_t n) {
  for (Vec* p = reinterpret_cast<Vec*>(x); p < reinterpret_cast<Vec*>(x + n); p += GROUPS) {
    Vec v[GROUPS];
#pragma GCC unroll 16
    for (int g = 0; g < GROUPS; ++g) v[g] = p[g];
#pragma GCC unroll 1
    for (int k = 0; k < K; ++k)
#pragma GCC unroll 16
      for (int g = 0; g < GROUPS; ++g) v[g] = v[g] * A + B;
#pragma GCC unroll 16
    for (int g = 0; g < GROUPS; ++g) p[g] = v[g];
  }
}
~~~

<!-- run: g++ -std=c++20 -O3 -march=native -Wall -Wextra -pthread -o build/roofline csrc/roofline.cpp -->

~~~bash
./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -pthread -o build/roofline csrc/roofline.cpp
./tools/lab objdump -d -C --no-show-raw-insn build/roofline | awk '/<void pass<16>.*>:$/ {on = 1} /^$/ {on = 0} on && /vfmadd/ {print $2}' | sort | uniq -c
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -pthread -o build/roofline csrc/roofline.cpp
$ ./tools/lab objdump -d -C --no-show-raw-insn build/roofline | awk '/<void pass<16>.*>:$/ {on = 1} /^$/ {on = 0} on && /vfmadd/ {print $2}' | sort | uniq -c
      8 vfmadd132ps
~~~

## Check it

Your chart has a slope and a flat part, and the rows well away from the corner are close to the roof. `objdump` shows `ps` instructions. The T4 program compiles, with 1,023 `FFMA`s in total. Your T4 predictions are written down.

**Explain it:** What are the two limits, and what decides which one applies to a loop? Why is extra arithmetic free on the slope? Why does a row near the ridge point fall below the roof? Why did using all the cores move the ridge point? Why does one chain of multiply-adds reach only a fraction of the peak? What does a GPU do instead? How can a benchmark give the right answers and a false peak?

**Read.** Samuel Williams, Andrew Waterman and David Patterson, [*Roofline: An Insightful Visual Performance Model for Multicore Architectures*](https://doi.org/10.1145/1498765.1498785) (2009). You've now built its first figure. Look at how they add lower ceilings for code without vectors, which is what Break it ran into.
