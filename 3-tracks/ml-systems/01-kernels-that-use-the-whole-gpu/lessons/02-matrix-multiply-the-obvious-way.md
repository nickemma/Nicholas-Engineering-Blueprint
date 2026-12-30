# 02 Matrix multiply the obvious way

## The problem

Most of the arithmetic in a language model is matrix multiply. Multiplying two *n* × *n* matrices takes 2*n*³ operations on 3*n*² floats. For *n* = 1,024, that's 171 operations per byte if each float crosses to memory once: far to the right of every ridge point in lesson 01. So it should run at the machine's peak.

Write it straight from the definition, and on our laptop it runs at 0.50 GFLOP/s. The peak of one core is 110. Nothing is wrong with the arithmetic. In this lesson you'll find where the time goes, by counting which memory serves each load. Then you'll write the same thing for the T4 and predict what will happen there.

## The mental model

- **Intensity belongs to the code, not to the formula.** The formula needs each float many times. Whether it comes from memory once or a thousand times depends on whether it's still in a cache the next time you need it.
- Memory moves in **cache lines** of 64 bytes, 16 floats. Reading along a row uses all 16. Reading down a column uses one float from each line, and by the time you want its neighbour, the line may be gone.
- A cache is split into **sets**. A line can only go into one set, chosen by its address, and a set has a few places, its **ways**. Addresses a round power of two apart fall into the same few sets. They push each other out while the rest of the cache stays empty.
- **Far below the roof means that neither limit is what's holding you.** The roofline rules out bandwidth and arithmetic. Then look for waiting: loads that take long to arrive, or steps that wait for each other.

## The pattern

Don't guess where the loads go. Count them with a model small enough to understand. Then change one thing that the model says matters, and check that the real time follows.

## Build it

### Step 1. The definition, and one swap

Create `csrc/matmul.cpp`:

<!-- file: csrc/matmul.cpp -->
~~~cpp
// C = A x B for float matrices with n columns, one thread, in two loop orders.
//
// Works out `rows` rows of C. A row starts `stride` floats after the one before.
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <random>
#include <vector>

using Matmul = void (*)(const float*, const float*, float*, size_t, size_t, size_t);

// The definition: each element of C is a row of A times a column of B.
__attribute__((noinline)) void by_element(const float* __restrict__ a, const float* __restrict__ b,
                                          float* __restrict__ c, size_t rows, size_t n, size_t stride) {
  for (size_t row = 0; row < rows; ++row)
    for (size_t col = 0; col < n; ++col) {
      float sum = 0;
      for (size_t i = 0; i < n; ++i) sum += a[row * stride + i] * b[i * stride + col];
      c[row * stride + col] = sum;
    }
}

// The same multiply-adds, with the two inner loops swapped.
__attribute__((noinline)) void by_row(const float* __restrict__ a, const float* __restrict__ b,
                                      float* __restrict__ c, size_t rows, size_t n, size_t stride) {
  for (size_t row = 0; row < rows; ++row) {
    std::fill_n(c + row * stride, n, 0.f);
    for (size_t i = 0; i < n; ++i) {
      const float left = a[row * stride + i];
      for (size_t col = 0; col < n; ++col) c[row * stride + col] += left * b[i * stride + col];
    }
  }
}

static std::vector<float> random_floats(size_t count, unsigned seed) {
  std::minstd_rand gen(seed);
  std::vector<float> m(count);
  for (float& v : m) v = static_cast<float>(gen()) / static_cast<float>(gen.max()) - 0.5f;
  return m;
}

// The largest error against the same sums in double. Infinite if an element was never written.
static double largest_error(Matmul run, size_t rows, size_t n, size_t stride) {
  const auto a = random_floats(rows * stride, 1), b = random_floats(n * stride, 2);
  std::vector<float> c(rows * stride, NAN);
  run(a.data(), b.data(), c.data(), rows, n, stride);
  double worst = 0;
  for (size_t row = 0; row < rows; ++row)
    for (size_t col = 0; col < n; ++col) {
      double want = 0;
      for (size_t i = 0; i < n; ++i) want += static_cast<double>(a[row * stride + i]) * b[i * stride + col];
      const double error = std::fabs(c[row * stride + col] - want);
      if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
    }
  return worst;
}

// Every row of C costs the same, so time a few of them, for half a second.
static void time_rows(const char* name, Matmul run, size_t n, size_t stride, size_t rows = 4) {
  const auto a = random_floats(rows * stride, 1), b = random_floats(n * stride, 2);
  std::vector<float> c(rows * stride);
  run(a.data(), b.data(), c.data(), rows, n, stride);  // fill the caches
  double runs = 0, s = 0;
  const auto start = std::chrono::steady_clock::now();
  do {
    run(a.data(), b.data(), c.data(), rows, n, stride);
    ++runs;
    s = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
  } while (s < 0.5);
  const double adds = runs * static_cast<double>(rows * n * n);
  std::printf("%-11s n %5zu  stride %5zu  %6.2f GFLOP/s  %6.2f ns per multiply-add\n", name, n, stride,
              2 * adds / s / 1e9, s / adds * 1e9);
}

int main(int argc, char** argv) {
  const std::pair<const char*, Matmul> orders[] = {{"by_element", by_element}, {"by_row", by_row}};
  if (argc == 3) {
    for (const auto& [name, run] : orders)
      time_rows(name, run, std::strtoull(argv[1], nullptr, 10), std::strtoull(argv[2], nullptr, 10));
    return 0;
  }
  int cases = 0;
  for (const auto& [name, run] : orders)
    for (const size_t n : {1, 7, 64, 100, 257})
      for (const size_t stride : {n, n + 16}) {
        const double error = largest_error(run, std::min<size_t>(n, 9), n, stride);
        if (!(error < 1e-5)) return std::printf("FAIL %s n %zu stride %zu: error %g\n", name, n, stride, error), 1;
        ++cases;
      }
  std::printf("%d cases match a double reference\n", cases);
}
~~~

- **`by_element`** is the definition: a row of A times a column of B, for each element of C.
- **`by_row`** does exactly the same multiply-adds with the two inner loops swapped. It takes one float of A and adds that many times a whole row of B to a row of C. Its inner loop only walks along rows.
- **`stride`** is how far apart two rows start. It's normally *n*. You'll need it in step 4.
- **`time_rows`** times four rows of C, not all of them. Every row costs the same, and this way *n* = 6,000 takes a second, not a minute.

<!-- run: g++ -std=c++20 -O3 -march=native -Wall -Wextra -o build/matmul csrc/matmul.cpp && ./build/matmul | grep -q '^20 cases match' && ./build/matmul 256 256 > /dev/null -->

~~~bash
./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -o build/matmul csrc/matmul.cpp
./tools/lab ./build/matmul
for n in 256 512 1000 1024; do ./tools/lab ./build/matmul $n $n; done
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O3 -march=native -Wall -Wextra -o build/matmul csrc/matmul.cpp
$ ./tools/lab ./build/matmul
20 cases match a double reference
$ for n in 256 512 1000 1024; do ./tools/lab ./build/matmul $n $n; done
by_element  n   256  stride   256    1.44 GFLOP/s    1.39 ns per multiply-add
by_row      n   256  stride   256   53.11 GFLOP/s    0.04 ns per multiply-add
by_element  n   512  stride   512    0.92 GFLOP/s    2.18 ns per multiply-add
by_row      n   512  stride   512   40.07 GFLOP/s    0.05 ns per multiply-add
by_element  n  1000  stride  1000    2.58 GFLOP/s    0.77 ns per multiply-add
by_row      n  1000  stride  1000   37.03 GFLOP/s    0.05 ns per multiply-add
by_element  n  1024  stride  1024    0.50 GFLOP/s    3.98 ns per multiply-add
by_row      n  1024  stride  1024   36.04 GFLOP/s    0.06 ns per multiply-add
~~~

The swap alone is worth a factor of 14 at *n* = 1,000, and 72 at 1,024. And something else is odd. Look at `by_element`: from 1,000 to 1,024, the work per element grows by 2%. The time for each multiply-add grows five times. Before you go on, write down what could cause that.

`by_row` stops at 37 GFLOP/s for these sizes, a third of the peak, and lesson 01 explains it. Look at your `cache` row with `K` = 1: one load, one multiply-add and one store gave 41.6. `by_row` loads and stores C for each multiply-add in the same way. Even in the cache, moving data costs time.

### Step 2. Count the loads

Your CPU's caches have sizes and ways. Ask Linux for them:

~~~bash
grep . /sys/devices/system/cpu/cpu0/cache/index{0,2,3}/{size,ways_of_associativity}
~~~

~~~text
$ grep . /sys/devices/system/cpu/cpu0/cache/index{0,2,3}/{size,ways_of_associativity}
/sys/devices/system/cpu/cpu0/cache/index0/size:32K
/sys/devices/system/cpu/cpu0/cache/index0/ways_of_associativity:8
/sys/devices/system/cpu/cpu0/cache/index2/size:512K
/sys/devices/system/cpu/cpu0/cache/index2/ways_of_associativity:8
/sys/devices/system/cpu/cpu0/cache/index3/size:16384K
/sys/devices/system/cpu/cpu0/cache/index3/ways_of_associativity:16
~~~

Create `csrc/cachesim.cpp`. It has no matrices in it, only addresses. It walks through the same loads and stores as the two loops, and notes which level had each line:

<!-- file: csrc/cachesim.cpp -->
~~~cpp
// Counts which cache level serves each load and store of the two matmul loops.
//
// usage: cachesim N STRIDE SIZE_KB,WAYS [SIZE_KB,WAYS ...]   (first level first)
// Every level holds 64-byte lines and throws out the least recently used one.
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <vector>

constexpr uint64_t LINE = 64;

struct Level {
  uint64_t sets, ways;
  std::vector<uint64_t> lines;  // each set's lines, most recently used first

  Level(uint64_t kb, uint64_t w) : sets(kb * 1024 / LINE / w), ways(w), lines(sets * w, ~0ull) {}

  // True if the line was there. Either way, it's the set's most recent one now.
  bool touch(uint64_t line) {
    const auto set = lines.begin() + static_cast<long>(line % sets * ways);  // the only places it may be
    const auto end = set + static_cast<long>(ways);
    const auto at = std::find(set, end, line);
    const bool hit = at != end;
    std::rotate(set, hit ? at : end - 1, hit ? at + 1 : end);
    *set = line;
    return hit;
  }
};

struct Machine {
  std::vector<Level> levels;
  std::vector<uint64_t> served;  // accesses served by each level; the last entry is memory

  void access(uint64_t address) {
    size_t l = 0;
    while (l < levels.size() && !levels[l].touch(address / LINE)) ++l;
    ++served[l];
  }
};

int main(int argc, char** argv) {
  if (argc < 4) return std::fprintf(stderr, "usage: cachesim N STRIDE SIZE_KB,WAYS ...\n"), 2;
  const uint64_t n = std::strtoull(argv[1], nullptr, 10), stride = std::strtoull(argv[2], nullptr, 10);
  std::vector<Level> levels;
  for (int i = 3; i < argc; ++i) {
    unsigned long kb, ways;
    if (std::sscanf(argv[i], "%lu,%lu", &kb, &ways) != 2) return std::fprintf(stderr, "bad level: %s\n", argv[i]), 2;
    levels.emplace_back(kb, ways);
  }
  for (const bool by_element : {true, false}) {
    Machine m{levels, std::vector<uint64_t>(levels.size() + 1)};
    const uint64_t size = n * stride * 4, a = 1 << 30, b = a + size + 4096, c = b + size + 4096;
    // Two rows of C to fill the caches, then one row that counts.
    for (uint64_t row = 0; row < 3; ++row) {
      if (row == 2) std::fill(m.served.begin(), m.served.end(), 0);
      for (uint64_t x = 0; x < n; ++x)
        for (uint64_t y = 0; y < n; ++y) {
          if (by_element) {  // x is the column, y is i
            m.access(a + (row * stride + y) * 4);
            m.access(b + (y * stride + x) * 4);
          } else {  // x is i, y is the column
            m.access(b + (x * stride + y) * 4);
            m.access(c + (row * stride + y) * 4);
          }
        }
    }
    const double adds = static_cast<double>(n * n);
    const double lines = static_cast<double>(m.served.back());
    std::printf("%-11s n %5s  stride %5s  per 1000:", by_element ? "by_element" : "by_row", argv[1], argv[2]);
    for (size_t l = 0; l < levels.size(); ++l)
      std::printf("  L%zu %4.0f", l + 1, static_cast<double>(m.served[l]) / adds * 1000);
    std::printf("  memory %3.0f", lines / adds * 1000);
    if (lines) std::printf("  (%.2f operations per byte)", 2 * adds / (lines * LINE));
    std::printf("\n");
  }
}
~~~

`touch` is the whole idea. The address picks a set. If the line is among that set's ways, it's a hit. If not, it takes the place of the line that wasn't used for the longest time.

Run it with your own caches, first level first:

<!-- run: g++ -std=c++20 -O3 -Wall -Wextra -o build/cachesim csrc/cachesim.cpp && ./build/cachesim 1000 1000 32,8 512,8 16384,16 | grep by_element | grep -q 'L2 1000  L3   62' && ./build/cachesim 1024 1024 32,8 512,8 16384,16 | grep by_element | grep -q 'L2    0  L3 1001' && ./build/cachesim 1024 1040 32,8 512,8 16384,16 | grep by_element | grep -q 'L2 1000  L3   62' -->

~~~bash
./tools/lab g++ -std=c++20 -O3 -Wall -Wextra -o build/cachesim csrc/cachesim.cpp
CACHES="32,8 512,8 16384,16"
for n in 1000 1024; do ./tools/lab ./build/cachesim $n $n $CACHES; done
~~~

(In zsh, write `${=CACHES}`: it doesn't split a variable into words by itself.)

~~~text
$ for n in 1000 1024; do ./tools/lab ./build/cachesim $n $n $CACHES; done
by_element  n  1000  stride  1000  per 1000:  L1  937  L2 1000  L3   62  memory   0  (496.03 operations per byte)
by_row      n  1000  stride  1000  per 1000:  L1 1937  L2    0  L3   62  memory   0  (496.03 operations per byte)
by_element  n  1024  stride  1024  per 1000:  L1  999  L2    0  L3 1001  memory   0  (512.00 operations per byte)
by_row      n  1024  stride  1024  per 1000:  L1 1937  L2    0  L3   62  memory   0  (512.00 operations per byte)
~~~

Each multiply-add makes two accesses, so every line adds up to about 2,000.

- **`by_row`** finds 1,937 of 2,000 in the first cache. The other 62 are the first touch of a new line, one float in 16.
- **`by_element` at 1,000** gets nearly every float of B from L2. The column's 1,000 lines don't fit in L1, which holds 512.
- **`by_element` at 1,024** gets every float of B from L3. L2 holds 8,192 lines, and we need 1,024. Why aren't they there?

<details>
<summary>Answer</summary>

Rows of 1,024 floats are 4,096 bytes apart, so exactly 64 lines. L2 has 1,024 sets (512 KB ÷ 64 bytes ÷ 8 ways), and steps of 64 only ever reach 16 of them. 16 sets with 8 ways hold 128 lines. The column needs 1,024, so each line is pushed out long before the next column wants it. At *n* = 1,000 the rows are 62.5 lines apart, and the column spreads over the whole cache.

</details>

### Step 3. Put them under the roof

Lesson 01 gave one core 17.0 GB/s and a peak of 110 GFLOP/s. For the big sizes, B no longer fits in the 16 MB of L3:

~~~bash
for n in 3000 6000; do ./tools/lab ./build/cachesim $n $n $CACHES; ./tools/lab ./build/matmul $n $n; done
~~~

~~~text
$ for n in 3000 6000; do ./tools/lab ./build/cachesim $n $n $CACHES; ./tools/lab ./build/matmul $n $n; done
by_element  n  3000  stride  3000  per 1000:  L1  937  L2 1000  L3    0  memory  63  (0.50 operations per byte)
by_row      n  3000  stride  3000  per 1000:  L1 1937  L2    0  L3    0  memory  63  (0.50 operations per byte)
by_element  n  3000  stride  3000    0.36 GFLOP/s    5.54 ns per multiply-add
by_row      n  3000  stride  3000   10.85 GFLOP/s    0.18 ns per multiply-add
by_element  n  6000  stride  6000  per 1000:  L1  938  L2 1000  L3    0  memory  63  (0.50 operations per byte)
by_row      n  6000  stride  6000  per 1000:  L1 1875  L2   62  L3    0  memory  63  (0.50 operations per byte)
by_element  n  6000  stride  6000    0.31 GFLOP/s    6.53 ns per multiply-add
by_row      n  6000  stride  6000    8.77 GFLOP/s    0.23 ns per multiply-add
~~~

Both loops come to 0.50 operations per byte, so the roof is 17.0 × 0.50 = 8.5 GFLOP/s:

- **`by_row` at 6,000** gets 8.77 GFLOP/s. That's the roof, within 3%. It waits for memory's bytes and for nothing else. Faster arithmetic won't help, and only better reuse will.
- **`by_row` at 3,000** gets 10.85, which is *above* the roof. No code can beat a real limit, so either the roof or the 0.50 must be wrong. We suspected the roof first: perhaps reading alone is faster than reading and writing. It isn't: we measured about 17 GB/s for both. So it's the 0.50. Our model always throws out the oldest line. When a loop goes round and round data that's a bit too big, that rule loses every line just before it's needed again. The real L3 seems to be less strict, and keeps part of B. That should matter less as B grows, and at 6,000 the extra speed is gone.
- **`by_element`** gets 0.36 and 0.31, over 20 times *below* the same roof. So bandwidth isn't what holds it, and neither is arithmetic. It's waiting, load by load.

But what is it waiting for? The model says that the columns come from L2, just as at *n* = 1,000, and there a multiply-add took 0.77 ns. Here it takes 5.54 and 6.53. The model must have left something out.

Your program's addresses aren't the memory's real ones. The CPU translates each address, a **page** of 4 KB at a time, and it keeps recent translations in a small table, the **TLB**. Rows of 3,000 floats are 12,000 bytes apart, so every step down a column lands on another page, and thousands of pages don't fit in the table. Linux can also hand out pages of 2 MB. This setting makes glibc's `malloc` ask for them, with no change to the program:

~~~bash
for n in 1000 3000 6000; do ./tools/lab env GLIBC_TUNABLES=glibc.malloc.hugetlb=1 ./build/matmul $n $n | grep by_element; done
~~~

~~~text
$ for n in 1000 3000 6000; do ./tools/lab env GLIBC_TUNABLES=glibc.malloc.hugetlb=1 ./build/matmul $n $n | grep by_element; done
by_element  n  1000  stride  1000    2.64 GFLOP/s    0.76 ns per multiply-add
by_element  n  3000  stride  3000    0.83 GFLOP/s    2.41 ns per multiply-add
by_element  n  6000  stride  6000    0.51 GFLOP/s    3.94 ns per multiply-add
~~~

Compare each with its time before. At 1,000 nothing changes. At 3,000 it falls from 5.54 ns to 2.41, and at 6,000 from 6.53 to 3.94. So translating addresses was a large part of the wait. It wasn't all of it, and we haven't found the rest. The model doesn't explain every small case either: at 256 it also says L2, and a multiply-add takes 1.39 ns there, longer than at 1,000.

### Step 4. Test the explanation

If the sets are the reason for the jump at 1,024, then 16 floats at the end of each row that nobody uses should cure it. The arithmetic is the same, and there's slightly *more* memory:

~~~bash
./tools/lab ./build/cachesim 1024 1040 $CACHES
./tools/lab ./build/matmul 1024 1040
~~~

~~~text
$ ./tools/lab ./build/cachesim 1024 1040 $CACHES
by_element  n  1024  stride  1040  per 1000:  L1  938  L2 1000  L3   62  memory   0  (512.00 operations per byte)
by_row      n  1024  stride  1040  per 1000:  L1 1937  L2    0  L3   62  memory   0  (512.00 operations per byte)
$ ./tools/lab ./build/matmul 1024 1040
by_element  n  1024  stride  1040    2.58 GFLOP/s    0.77 ns per multiply-add
by_row      n  1024  stride  1040   38.26 GFLOP/s    0.05 ns per multiply-add
~~~

From 3.98 ns to 0.77, five times as fast, as if *n* were 1,000 again. The model said that the columns would move from L3 back to L2, and the clock agrees. It's a common trick in numerical code.

### Step 5. The same definition on a GPU

Create `csrc/matmul_naive.cuh`, one thread for each element of C:

<!-- file: csrc/matmul_naive.cuh -->
~~~cpp
// C = A x B, one thread per element of C, straight from the definition.
#pragma once

__global__ void matmul_naive(const float* __restrict__ a, const float* __restrict__ b, float* __restrict__ c,
                             int n) {
  const int row = blockIdx.y * blockDim.y + threadIdx.y;
  const int col = blockIdx.x * blockDim.x + threadIdx.x;
  if (row >= n || col >= n) return;  // the last blocks hang over the edge
  float sum = 0;
  for (int i = 0; i < n; ++i) sum += a[row * n + i] * b[i * n + col];
  c[row * n + col] = sum;
}
~~~

Create `csrc/matmul.cu`. It checks the kernel against a double reference, then times it with lesson 01's `sustained`:

<!-- file: csrc/matmul.cu -->
~~~cpp
// Checks each CUDA matmul against a double reference, then times it.
#include <algorithm>
#include <random>
#include <vector>

#include "gpu.h"
#include "matmul_naive.cuh"

using Launch = void (*)(const float*, const float*, float*, int);

static dim3 blocks(int n, int wide, int high) { return dim3((n + wide - 1) / wide, (n + high - 1) / high); }

static void naive(const float* a, const float* b, float* c, int n) {
  // A block is 32 columns by 8 rows of C, so a warp is 32 neighbours in one row.
  matmul_naive<<<blocks(n, 32, 8), dim3(32, 8)>>>(a, b, c, n);
}

static std::vector<float> random_matrix(int n, unsigned seed) {
  std::minstd_rand gen(seed);
  std::vector<float> m(static_cast<size_t>(n) * n);
  for (float& v : m) v = static_cast<float>(gen()) / static_cast<float>(gen.max()) - 0.5f;
  return m;
}

struct OnGpu {
  float* data = nullptr;
  size_t bytes;
  explicit OnGpu(const std::vector<float>& m) : bytes(m.size() * sizeof(float)) {
    CHECK(cudaMalloc(&data, bytes));
    CHECK(cudaMemcpy(data, m.data(), bytes, cudaMemcpyHostToDevice));
  }
  OnGpu(const OnGpu&) = delete;
  ~OnGpu() { cudaFree(data); }
};

// Compares the first `rows` rows of C. The kernel works out all of them.
static double largest_error(Launch launch, int n, int rows) {
  const auto a = random_matrix(n, 1), b = random_matrix(n, 2);
  std::vector<float> c(a.size(), NAN);
  OnGpu ga(a), gb(b), gc(c);
  launch(ga.data, gb.data, gc.data, n);
  CHECK(cudaGetLastError());
  CHECK(cudaMemcpy(c.data(), gc.data, gc.bytes, cudaMemcpyDeviceToHost));
  double worst = 0;
  std::vector<double> want(n);
  for (int row = 0; row < rows; ++row) {
    std::fill(want.begin(), want.end(), 0);
    for (int i = 0; i < n; ++i)
      for (int col = 0; col < n; ++col) want[col] += static_cast<double>(a[row * n + i]) * b[i * n + col];
    for (int col = 0; col < n; ++col) {
      const double error = std::fabs(c[row * n + col] - want[col]);
      if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
    }
  }
  return worst;
}

int main() {
  const std::pair<const char*, Launch> kernels[] = {
      {"naive", naive},
  };
  for (const auto& [name, launch] : kernels)
    for (const int n : {1, 31, 32, 100, 513}) {
      const double error = largest_error(launch, n, n);
      std::printf("%-9s n %4d: largest error %.1e\n", name, n, error);
      if (!(error < 1e-4)) return std::puts("FAIL"), 1;
    }
  for (const auto& [name, launch] : kernels)
    for (const int n : {2000, 2048}) {
      const auto m = random_matrix(n, 1);
      OnGpu a(m), b(m), c(m);
      const Timing t = sustained([&] { launch(a.data, b.data, c.data, n); }, 2);
      std::printf("%-9s n %4d: %8.2f ms  %7.1f GFLOP/s at %.0f MHz\n", name, n, t.seconds * 1e3,
                  2.0 * n * n * n / t.seconds / 1e9, t.mhz);
    }
}
~~~

A block is 32 columns wide and 8 rows high. So a warp is 32 neighbours in one row of C. Sizes such as 31 and 513 leave blocks hanging over the edge, which is what the `return` in the kernel is for.

Compile it, and read what one warp does. `awk` stops at the first 16 multiply-adds, the main loop's body, which the compiler unrolled:

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-gpu csrc/matmul.cu && $NV/nvcc -arch=sm_75 -O3 -std=c++20 -cubin -o build/matmul.cubin csrc/matmul.cu && $NV/nvdisasm -c build/matmul.cubin | awk '/FFMA/ {f++} /LDG/ {l++} END {exit !(f == 29 && l == 58)}' -->

~~~bash
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-gpu csrc/matmul.cu
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -cubin -o build/matmul.cubin csrc/matmul.cu
./tools/lab $NV/nvdisasm -c build/matmul.cubin | grep -E 'LDG|FFMA' | awk '/FFMA/ {f++} f <= 16' | sed 's/  */ /g' | head -48
~~~

~~~text
$ ./tools/lab $NV/nvdisasm -c build/matmul.cubin | grep -E 'LDG|FFMA' | awk '/FFMA/ {f++} f <= 16' | sed 's/  */ /g' | head -48
 /*0230*/ LDG.E.CONSTANT.SYS R24, [R4] ;
 /*0260*/ LDG.E.CONSTANT.SYS R26, [R6] ;
 /*0290*/ LDG.E.CONSTANT.SYS R28, [R8] ;
 /*02a0*/ LDG.E.CONSTANT.SYS R25, [R2] ;
 /*02c0*/ LDG.E.CONSTANT.SYS R27, [R2+0x4] ;
 /*02e0*/ LDG.E.CONSTANT.SYS R29, [R2+0x8] ;
 /*02f0*/ LDG.E.CONSTANT.SYS R30, [R10] ;
 /*0310*/ LDG.E.CONSTANT.SYS R31, [R2+0xc] ;
 /*0330*/ LDG.E.CONSTANT.SYS R32, [R40] ;
 /*0340*/ LDG.E.CONSTANT.SYS R33, [R2+0x10] ;
 /*0360*/ LDG.E.CONSTANT.SYS R34, [R42] ;
 /*0380*/ LDG.E.CONSTANT.SYS R35, [R2+0x14] ;
 /*0390*/ LDG.E.CONSTANT.SYS R36, [R12] ;
 /*03b0*/ LDG.E.CONSTANT.SYS R37, [R2+0x18] ;
 /*03d0*/ LDG.E.CONSTANT.SYS R38, [R14] ;
 /*03e0*/ LDG.E.CONSTANT.SYS R39, [R2+0x1c] ;
 /*0400*/ LDG.E.CONSTANT.SYS R20, [R20] ;
 /*0410*/ LDG.E.CONSTANT.SYS R41, [R2+0x20] ;
 /*0420*/ LDG.E.CONSTANT.SYS R40, [R4] ;
 /*0430*/ LDG.E.CONSTANT.SYS R43, [R2+0x24] ;
 /*0450*/ LDG.E.CONSTANT.SYS R7, [R6] ;
 /*0460*/ LDG.E.CONSTANT.SYS R42, [R2+0x28] ;
 /*0480*/ LDG.E.CONSTANT.SYS R8, [R8] ;
 /*0490*/ LDG.E.CONSTANT.SYS R44, [R2+0x2c] ;
 /*04a0*/ LDG.E.CONSTANT.SYS R10, [R10] ;
 /*04b0*/ LDG.E.CONSTANT.SYS R21, [R2+0x30] ;
 /*04d0*/ LDG.E.CONSTANT.SYS R12, [R12] ;
 /*04e0*/ LDG.E.CONSTANT.SYS R45, [R2+0x34] ;
 /*04f0*/ LDG.E.CONSTANT.SYS R14, [R14] ;
 /*0500*/ LDG.E.CONSTANT.SYS R6, [R2+0x38] ;
 /*0510*/ LDG.E.CONSTANT.SYS R46, [R2+0x3c] ;
 /*0520*/ LDG.E.CONSTANT.SYS R9, [R4] ;
 /*0590*/ FFMA R24, R24, R25, R0 ;
 /*05a0*/ FFMA R24, R26, R27, R24 ;
 /*05b0*/ FFMA R24, R28, R29, R24 ;
 /*05c0*/ FFMA R24, R30, R31, R24 ;
 /*05d0*/ FFMA R24, R32, R33, R24 ;
 /*05e0*/ FFMA R24, R34, R35, R24 ;
 /*05f0*/ FFMA R24, R36, R37, R24 ;
 /*0600*/ FFMA R24, R38, R39, R24 ;
 /*0610*/ FFMA R20, R20, R41, R24 ;
 /*0620*/ FFMA R20, R40, R43, R20 ;
 /*0630*/ FFMA R7, R7, R42, R20 ;
 /*0640*/ FFMA R7, R8, R44, R7 ;
 /*0650*/ FFMA R7, R10, R21, R7 ;
 /*0660*/ FFMA R7, R12, R45, R7 ;
 /*0670*/ FFMA R6, R14, R6, R7 ;
 /*0680*/ FFMA R0, R9, R46, R6 ;
~~~

Two loads for every multiply-add. The loads with an offset, `[R2+0x4]`, `[R2+0x8]`, are A: 16 neighbours along a row, from one address register. The others are B. Each needs an address of its own, because the next float down a column is a whole row away.

### Step 6. Predict the T4

For each step of `i`, all 32 threads of a warp read the same float of A, and 32 neighbouring floats of B:

~~~text
sectors per load request = (1 for A + 4 for B) / 2 = 2.5
a warp's step            = 64 operations, 128 bytes of B, and 4 of A
nothing found in a cache = 64 / 132 = 0.48 operations per byte
a block's 8 warps share B's 128 bytes = 512 / 160 = 3.2 operations per byte
~~~

Lesson 01 predicted 240 GB/s, so the two cases give roofs of 116 and 768 GFLOP/s. Write yours down beside ours:

| | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Sectors per load request | 2.50 | 2.46 at 2,000 and 2.50 at 2,048 |
| Speed at *n* = 2,000 | Between 116 and 768 GFLOP/s. We'd say 300 | 442 GFLOP/s |
| Speed at *n* = 2,048 | Slower than 2,000: rows 8 KB apart share few sets, as on the CPU | 459 GFLOP/s, so not slower |
| Share of the T4's peak | Under 10% | 6% |

The third row tests something that the deep dive had to leave open. In its lesson 11, one thread per row read every sector six or seven times, and we guessed that rows exactly 8 KB apart compete for the same places in the cache.

**Measured on Colab's T4, 2026-12-27.** The third row is wrong. Rows 8 KB apart cost this kernel nothing: for each multiply-add, it even read a little less from memory at 2,048 than at 2,000. So this test doesn't support our guess about the deep dive's kernel, and that question stays open.

The profiler also counted 6.2 GB read from memory for 16 GFLOP, so 2.6 operations per byte. That's close to our 3.2, and far from 0.48. The warps of a block do share what they load.

## Break it

**Leave out the ways.** Many explanations of caches only mention their size. Give the model the same sizes, but let a line go anywhere: one set, with as many ways as there are lines.

~~~bash
for n in 1000 1024; do ./tools/lab ./build/cachesim $n $n 32,512 512,8192; done
~~~

~~~text
$ for n in 1000 1024; do ./tools/lab ./build/cachesim $n $n 32,512 512,8192; done
by_element  n  1000  stride  1000  per 1000:  L1  937  L2 1000  memory  63  (0.50 operations per byte)
by_row      n  1000  stride  1000  per 1000:  L1 1937  L2    0  memory  63  (0.50 operations per byte)
by_element  n  1024  stride  1024  per 1000:  L1  938  L2 1000  memory  63  (0.50 operations per byte)
by_row      n  1024  stride  1024  per 1000:  L1 1937  L2    0  memory  63  (0.50 operations per byte)
~~~

Now 1,000 and 1,024 look the same, and `by_element` finds its columns in L2 both times. This model is simpler, it sounds right, and it can't see a slowdown of five times that you measured yourself. (Without an L3, `memory` stands for everything after L2.) When a model and a measurement disagree, the measurement wins, and what the model left out is where to look.

## Check it

All 20 cases match the double reference. The model puts `by_element`'s column reads in L2 at *n* = 1,000 and in L3 at 1,024, and padding moves them back. The T4 program compiles, with two `LDG` for each `FFMA`. Your T4 predictions are written down.

**Explain it:** Why can one formula have two intensities? What does `by_row` change, and what stays the same? Why does a column of 1,024 floats not fit in a cache with room for 8,192 lines? Why does padding help, when it uses more memory? Both loops have the same roof at *n* = 6,000. Why is only one of them near it? Why did `by_row` beat its roof at *n* = 3,000? What did pages of 2 MB change, and why not at 1,000? On the T4, why does a load of A cost one sector and a load of B four?

**Read.** Ulrich Drepper, [*What Every Programmer Should Know About Memory*](https://people.freebsd.org/~lstewart/articles/cpumemory.pdf) (2007), section 3 on caches and their sets, and section 6.2.1, where he takes this same loop apart.

Next: `by_row` still loads and stores C for every multiply-add, and for a big B it's back to the speed of memory. Lesson 03 keeps small tiles where they can be used again and again.
