# 04 Registers and occupancy

## The problem

Lesson 03 moved the floats close, into shared memory, and then fetched both of them again for every multiply-add. That gives the T4 about 800 GFLOP/s, if our prediction is right, and it can calculate at 6,400. There's one place that's closer still: a thread's own registers.

But registers aren't free. All the threads on an SM share one pool, and if each of them wants more, fewer fit. "Use more registers" and "run more threads" are both good advice, and they pull against each other. In this lesson you'll write one kernel with two dials, read from the compiler what each setting costs, and work out which one should win.

## The mental model

- **Occupancy** is how many warps are on an SM at the same time. On a T4, at most 32, which is 1,024 threads.
- Whole blocks move onto an SM, and four things can run out first: **blocks** (16), **threads** (1,024), **registers** (65,536 for all threads together), and **shared memory** (64 KB). Whichever runs out first sets the occupancy.
- **Why more than one warp?** A warp that waits for its last result, or for memory, does nothing. Another one can use the units meanwhile. Once there's always somebody ready, more warps don't help.
- **Unrolling** writes out a loop's steps one after another. It saves the counting and jumping, and it lets the compiler see all the steps at once. The compiler can then keep a float in a register from one step to the next.
- **A spill** is what happens when a thread needs more than the 255 registers it may have. The compiler puts the rest in *local memory*, which is a friendly name for the GPU's slowest memory.

## The pattern

Let every float do more work while it's in a register. After each change, ask the compiler what a block takes now, and work out how many still fit. Stop when the thing you lose is worth more than the thing you gain.

## Build it

### Step 1. A patch for each thread

In lesson 03, a thread worked out one element of C. Give it a patch of `R` × `R` elements instead. For each step of the sum it loads `R` floats of A's column and `R` of B's row, and every pair of them is needed: `R`² multiply-adds from 2`R` loads. Create `csrc/matmul_registers.cuh`:

<!-- file: csrc/matmul_registers.cuh -->
~~~cpp
// C = A x B, one block per T x T tile of C, and an R x R patch of it per thread.
//
// A thread loads R floats of A and R of B, and uses each of them R times
// while they are in its registers.
#pragma once

template <int T, int R>
__global__ void matmul_registers(const float* __restrict__ a, const float* __restrict__ b,
                                 float* __restrict__ c, int n) {
  __shared__ float tile_a[T][T], tile_b[T][T];
  const int y = threadIdx.y * R, x = threadIdx.x * R;  // this thread's corner of the tile
  const int row = blockIdx.y * T + y, col = blockIdx.x * T + x;
  float sum[R][R] = {};
  for (int step = 0; step < n; step += T) {
#pragma unroll
    for (int i = 0; i < R; ++i)
#pragma unroll
      for (int j = 0; j < R; ++j) {
        tile_a[y + i][x + j] = row + i < n && step + x + j < n ? a[(row + i) * n + step + x + j] : 0.f;
        tile_b[y + i][x + j] = step + y + i < n && col + j < n ? b[(step + y + i) * n + col + j] : 0.f;
      }
    __syncthreads();  // both tiles are complete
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

- **`left`, `top` and `sum` are small arrays, but no memory is behind them.** All the loops over them are unrolled, so the compiler knows every index, and each element becomes a register.
- **The block has fewer threads**, (`T` / `R`)², and each does more. The tile and its two barriers are the same as before.

Check it on the CPU first. Add it to `csrc/check_kernels.cpp`, in three places, with five settings of the dials `T, R`:

<!-- edit: csrc/check_kernels.cpp -->
~~~cpp
#include "matmul_naive.cuh"
~~~
~~~cpp
#include "matmul_naive.cuh"
#include "matmul_registers.cuh"
~~~

<!-- edit: csrc/check_kernels.cpp -->
~~~cpp
static double largest_error(Launch launch, int n) {
~~~
~~~cpp
template <int T, int R>
static void registers(const float* a, const float* b, float* c, int n) {
  run_on_cpu(blocks(n, T, T), {T / R, T / R}, [=] { matmul_registers<T, R>(a, b, c, n); });
}

static double largest_error(Launch launch, int n) {
~~~

<!-- edit: csrc/check_kernels.cpp -->
~~~cpp
      {"tiled 32", tiled<32>},
~~~
~~~cpp
      {"tiled 32", tiled<32>},
      {"32, 2", registers<32, 2>},
      {"32, 4", registers<32, 4>},
      {"32, 8", registers<32, 8>},
      {"64, 4", registers<64, 4>},
      {"64, 8", registers<64, 8>},
~~~

<!-- run: g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp && ./build/check | grep '^0 of 40' -->

~~~bash
./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
./tools/lab ./build/check | tail -11
~~~

~~~text
$ ./tools/lab g++ -std=c++20 -O2 -Wall -Wextra -Wno-unknown-pragmas -pthread -o build/check csrc/check_kernels.cpp
$ ./tools/lab ./build/check | tail -11
ok   64, 4     n   1: largest error 3.4e-09
ok   64, 4     n  15: largest error 1.1e-07
ok   64, 4     n  16: largest error 1.8e-07
ok   64, 4     n  33: largest error 2.2e-07
ok   64, 4     n  70: largest error 8.7e-07
ok   64, 8     n   1: largest error 3.4e-09
ok   64, 8     n  15: largest error 1.1e-07
ok   64, 8     n  16: largest error 1.8e-07
ok   64, 8     n  33: largest error 2.2e-07
ok   64, 8     n  70: largest error 8.7e-07
0 of 40 cases failed
~~~

### Step 2. What the compiler made of it

Create `csrc/matmul_variants.cu`. It has no `main`. It only asks for each kernel, so that you can read what the compiler says about it:

<!-- file: csrc/matmul_variants.cu -->
~~~cpp
// Every tiled kernel, for reading: ptxas reports what each one needs.
#include "matmul_tiled.cuh"
#include "matmul_registers.cuh"

#define KERNEL(...) template __global__ void __VA_ARGS__(const float*, const float*, float*, int)
KERNEL(matmul_tiled<16>);
KERNEL(matmul_tiled<32>);
KERNEL(matmul_registers<32, 2>);
KERNEL(matmul_registers<32, 4>);
KERNEL(matmul_registers<32, 8>);
KERNEL(matmul_registers<64, 4>);
KERNEL(matmul_registers<64, 8>);
~~~

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/variants.cubin csrc/matmul_variants.cu 2>&1 | c++filt > build/variants.txt && test "$(grep -c 'Used' build/variants.txt)" = 7 -->

~~~bash
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
./tools/lab sh -c "$NV/nvcc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/variants.cubin csrc/matmul_variants.cu 2>&1 | c++filt" > build/variants.txt
grep -A2 'properties for void matmul_registers<64, 4>' build/variants.txt
~~~

~~~text
$ ./tools/lab sh -c "$NV/nvcc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/variants.cubin csrc/matmul_variants.cu 2>&1 | c++filt" > build/variants.txt
$ grep -A2 'properties for void matmul_registers<64, 4>' build/variants.txt
ptxas info    : Function properties for void matmul_registers<64, 4>(float const*, float const*, float*, int)
    0 bytes stack frame, 0 bytes spill stores, 0 bytes spill loads
ptxas info    : Used 72 registers, used 1 barriers, 32768 bytes smem, 380 bytes cmem[0]
~~~

Now count loads and multiply-adds in the machine code of all seven:

~~~bash
./tools/lab sh -c "$NV/nvdisasm -c build/variants.cubin | c++filt" | awk '
  /^[ \t]+\.global/ {name = $0; gsub(/.*matmul_|\(.*/, "", name)}
  /LDS/ {loads[name]++}
  /FFMA/ {adds[name]++}
  END {for (n in adds) printf "%-16s %4d LDS for %4d FFMA: %.3f\n", n, loads[n], adds[n], loads[n] / adds[n]}' | sort -t: -k2 -nr
~~~

~~~text
$ ./tools/lab sh -c "$NV/nvdisasm -c build/variants.cubin | c++filt" | awk '
  /^[ \t]+\.global/ {name = $0; gsub(/.*matmul_|\(.*/, "", name)}
  /LDS/ {loads[name]++}
  /FFMA/ {adds[name]++}
  END {for (n in adds) printf "%-16s %4d LDS for %4d FFMA: %.3f\n", n, loads[n], adds[n], loads[n] / adds[n]}' | sort -t: -k2 -nr
tiled<32>          40 LDS for   32 FFMA: 1.250
tiled<16>          20 LDS for   16 FFMA: 1.250
registers<32, 2>   48 LDS for  128 FFMA: 0.375
registers<64, 4>  128 LDS for 1024 FFMA: 0.125
registers<32, 4>   64 LDS for  512 FFMA: 0.125
registers<64, 8>  256 LDS for 4096 FFMA: 0.062
registers<32, 8>  128 LDS for 2048 FFMA: 0.062
~~~

With patches of 4, one load serves eight multiply-adds. In lesson 03 it was less than one. Some of that is the patch, and some is the compiler: it now fetches B's row four floats at a time as well, because one thread wants four neighbours.

### Step 3. What fits

Fewer loads, more registers. Is that a good trade? Work it out for every kernel. Create `py/limits.py`:

<!-- file: py/limits.py -->
~~~python
"""What fits on one SM of a T4, and which limit each tiled matmul should meet first.

usage: limits.py FILE, with what ptxas said about each kernel (nvcc -Xptxas -v, through c++filt)
"""
import re
import sys

# One SM, compute capability 7.5, from NVIDIA's documentation.
FITS = {"blocks": 16, "threads": 1024, "registers": 64 * 1024, "shared": 64 * 1024}
SMS, CLOCK = 40, 1.25e9  # the clock is lesson 01's guess
GLOBAL = 240e9  # bytes per second, lesson 01's prediction
UNITS = 64  # bytes of shared memory per cycle, if the 16 load/store units count bytes

KERNEL = re.compile(
    r"properties for void matmul_\w+<([\d, ]+)>.*\n"
    r".* (\d+) bytes spill stores.*\n"
    r".*Used (\d+) registers.* (\d+) bytes smem"
)
kernels = []
for sizes, *numbers in KERNEL.findall(open(sys.argv[1]).read()):
    tile, patch = ([int(s) for s in sizes.split(",")] + [1])[:2]
    kernels.append((patch, tile, *map(int, numbers)))

print("            what one block takes    |  what fits on an SM         |  the roofs, GFLOP/s")
print("tile patch  threads  regs  shared   |  blocks  warps  limited by  |  global  shared  arithmetic")
for patch, tile, spilled, registers, shared in sorted(kernels):
    threads = (tile // patch) ** 2
    lanes = -(-threads // 32) * 32  # half a warp takes the place of a whole one
    takes = {"blocks": 1, "threads": lanes, "registers": registers * lanes, "shared": shared}
    blocks = {what: FITS[what] // takes[what] for what in FITS}
    limit = min(blocks, key=blocks.get)
    warps = blocks[limit] * lanes // 32
    from_global = tile / 4 * GLOBAL  # lesson 03's intensity
    from_shared = UNITS / (8 / patch) * 2 * SMS * CLOCK  # 8 bytes for every `patch` multiply-adds
    arithmetic = 128 * threads / lanes * SMS * CLOCK  # an empty lane does no work
    print(f"{tile:4} {patch:5}  {threads:7} {registers:5} {shared:7}   | {blocks[limit]:7} {warps:6}  {limit:10}  |"
          f" {from_global / 1e9:7.0f} {from_shared / 1e9:7.0f} {arithmetic / 1e9:11.0f}"
          + (f"   spills {spilled} bytes" if spilled else ""))
~~~

- **`FITS`** has the four things that can run out, and `takes` what one block needs of each. The smallest quotient is how many blocks fit.
- **`lanes`**: the SM hands out whole warps. A block of 16 threads takes a warp of 32, and half of its lanes do nothing.
- **The roofs** are lessons 01 and 03 again: global memory, shared memory and arithmetic, each for this kernel's tile and patch.

<!-- run: python3 py/limits.py build/variants.txt | grep -Eq '^  64     4 +256 .* 2     16  shared' -->

~~~bash
python3 py/limits.py build/variants.txt
~~~

~~~text
$ python3 py/limits.py build/variants.txt
            what one block takes    |  what fits on an SM         |  the roofs, GFLOP/s
tile patch  threads  regs  shared   |  blocks  warps  limited by  |  global  shared  arithmetic
  16     1      256    39    2048   |       4     32  threads     |     960     800        6400
  32     1     1024    42    8192   |       1     32  threads     |    1920     800        6400
  32     2      256    62    8192   |       4     32  threads     |    1920    1600        6400
  32     4       64    65    8192   |       8     16  shared      |    1920    3200        6400
  64     4      256    72   32768   |       2     16  shared      |    3840    3200        6400
  32     8       16   167    8192   |       8      8  shared      |    1920    6400        3200
  64     8       64   168   32768   |       2      4  shared      |    3840    6400        6400
~~~

Read it from top to bottom, and look at the lowest of the three roofs in each row. Before you open the answer: which setting would you choose, and what's wrong with the last two?

<details>
<summary>Answer</summary>

- **32, 1 to 32, 2:** the loads from shared memory halve, and the roof doubles, from 800 to 1,600.
- **32, 4:** shared memory now allows 3,200. But tiles of 32 only do 8 operations per byte of *global* memory, and that stops at 1,920. The old limit is back.
- **64, 4:** a bigger tile lifts global memory to 3,840, so now it's 3,200. That's the best row. The price is 32 KB of shared memory for each block, so only two fit, and 16 warps instead of 32.
- **32, 8:** a block has only 16 threads, half a warp. Half of the arithmetic units have nobody to work for.
- **64, 8:** the best roofs of all, on paper. But only two blocks fit, with two warps each. Four warps have to hide every wait, for memory and at the barriers. The roofs don't show that.

</details>

### Step 4. How many warps are enough?

"16 warps instead of 32" sounds like a loss. Is it? For arithmetic you can work it out. Create `py/warps.py`, a small model of an SM's four schedulers:

<!-- file: py/warps.py -->
~~~python
"""How many warps keep an SM's arithmetic busy, if every step needs the one before?

An SM has 4 schedulers with 16 float units each. A warp's multiply-add keeps its
16 units for 2 cycles (32 threads), and its result is ready after 4.
"""
SCHEDULERS, LATENCY, CYCLES = 4, 4, 4000


def operations_per_cycle(warps, occupied):
    done = 0
    for scheduler in range(SCHEDULERS):
        ready = [0] * len(range(scheduler, warps, SCHEDULERS))  # when each of its warps can go on
        free = 0  # when its units can start the next instruction
        for cycle in range(CYCLES):
            waiting = [w for w, at in enumerate(ready) if at <= cycle]
            if waiting and free <= cycle:
                w = min(waiting, key=ready.__getitem__)  # the one that has waited longest
                ready[w], free = cycle + LATENCY, cycle + occupied
                done += 32 * 2
    return done / CYCLES


print("warps  units busy for 2 cycles  if they were busy for 1")
for warps in (1, 2, 4, 6, 8, 12, 16, 24, 32):
    print(f"{warps:5} {operations_per_cycle(warps, 2):24.0f} {operations_per_cycle(warps, 1):24.0f}")
~~~

<!-- run: python3 py/warps.py | grep -Eq '^ +8 +128 +128$' -->

~~~bash
python3 py/warps.py
~~~

~~~text
$ python3 py/warps.py
warps  units busy for 2 cycles  if they were busy for 1
    1                       16                       16
    2                       32                       32
    4                       64                       64
    6                       96                       96
    8                      128                      128
   12                      128                      192
   16                      128                      256
   24                      128                      256
   32                      128                      256
~~~

Look at the first column. Up to 8 warps, each one adds its full share. From 8 on, the units are never free, and more warps change nothing. This is lesson 01's `GROUPS` again. There, one CPU core needed eight independent chains, and here an SM needs eight warps.

NVIDIA's tuning guide says **16** warps, if every instruction needs the one before. That fits the second column, where an instruction keeps its units for one cycle and not two. For float multiply-adds, 16 units and 32 threads make two cycles, so we expect 8. Create `csrc/occupancy.cu`, and the T4 will tell us:

<!-- file: csrc/occupancy.cu -->
~~~cpp
// One block for each SM, with more and more warps in it, each a chain of multiply-adds.
#include <vector>

#include "gpu.h"

constexpr int STEPS = 64, LOOPS = 2000;

__global__ void chain(float* x) {
  const int i = blockIdx.x * blockDim.x + threadIdx.x;
  float v = x[i];
  for (int l = 0; l < LOOPS; ++l) {
#pragma unroll
    for (int s = 0; s < STEPS; ++s) v = v * 0.999f + 0.001f;
  }
  x[i] = v;
}

int main() {
  cudaDeviceProp gpu;
  CHECK(cudaGetDeviceProperties(&gpu, 0));
  const int sms = gpu.multiProcessorCount;
  std::vector<float> host(static_cast<size_t>(sms) * 1024, 0.5f);
  float* x;
  CHECK(cudaMalloc(&x, host.size() * sizeof(float)));
  CHECK(cudaMemcpy(x, host.data(), host.size() * sizeof(float), cudaMemcpyHostToDevice));
  std::printf("%s, %d SMs\nwarps  operations per cycle and SM\n", gpu.name, sms);
  for (const int warps : {1, 2, 4, 6, 8, 12, 16, 24, 32}) {
    const Timing t = sustained([&] { chain<<<sms, warps * 32>>>(x); });
    const double operations = 2.0 * STEPS * LOOPS * warps * 32;  // per SM
    std::printf("%5d  %6.1f  at %.0f MHz\n", warps, operations / (t.seconds * t.mhz * 1e6), t.mhz);
  }
  CHECK(cudaFree(x));
}
~~~

It starts one block for each SM, and the chain of multiply-adds never touches memory. So nothing but the warps' waiting is measured.

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/occupancy csrc/occupancy.cu -->

~~~bash
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/occupancy csrc/occupancy.cu
~~~

### Step 5. Predict the T4

Add the kernel to `csrc/matmul.cu` as well, in the same three places:

<!-- edit: csrc/matmul.cu -->
~~~cpp
#include "matmul_naive.cuh"
~~~
~~~cpp
#include "matmul_naive.cuh"
#include "matmul_registers.cuh"
~~~

<!-- edit: csrc/matmul.cu -->
~~~cpp
static std::vector<float> random_matrix(int n, unsigned seed) {
~~~
~~~cpp
template <int T, int R>
static void registers(const float* a, const float* b, float* c, int n) {
  matmul_registers<T, R><<<blocks(n, T, T), dim3(T / R, T / R)>>>(a, b, c, n);
}

static std::vector<float> random_matrix(int n, unsigned seed) {
~~~

<!-- edit: csrc/matmul.cu -->
~~~cpp
      {"tiled 32", tiled<32>},
~~~
~~~cpp
      {"tiled 32", tiled<32>},
      {"32, 2", registers<32, 2>},
      {"32, 4", registers<32, 4>},
      {"32, 8", registers<32, 8>},
      {"64, 4", registers<64, 4>},
      {"64, 8", registers<64, 8>},
~~~

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-gpu csrc/matmul.cu -->

~~~bash
./tools/lab $NV/nvcc -arch=sm_75 -O3 -std=c++20 -o build/matmul-gpu csrc/matmul.cu
~~~

| | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Warps that keep the arithmetic busy | 8, at 128 operations per cycle for each SM. If the guide's 16 is right for `FFMA`, 8 warps give only half of the most we see | 8, at 126 operations per cycle. More warps added nothing |
| Fastest setting | 64, 4 | 64, 4 |
| Its speed | Below its roof of 3,200 GFLOP/s, because the threads also wait at barriers. We'd say 2,000 | 1,963 GFLOP/s at *n* = 2,000, and 2,142 at 2,048 |
| 32, 8 against 32, 4 | Slower, though it makes half as many loads | 1,008 against 1,277 |
| 64, 8 against 64, 4 | Slower, with only 4 warps on each SM | 1,562 against 1,963 |

**Measured on Colab's T4, 2026-12-27.** All five held. The table didn't ask about one odd thing: 32, 2 and 32, 4 are equally fast, 1,256 and 1,277 GFLOP/s, although the second has twice the roof for shared memory. So something else holds it up, and the roofs don't say what.

## Break it

**Ask for more than there is.** If patches of 4 are good and 8 are possible, why not 16? Add one line to the end of `csrc/matmul_variants.cu`:

<!-- append: csrc/matmul_variants.cu -->
~~~cpp
KERNEL(matmul_registers<32, 16>);
~~~

<!-- run: NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin; $NV/nvcc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/greedy.cubin csrc/matmul_variants.cu 2>&1 | c++filt > build/greedy.txt && python3 py/limits.py build/greedy.txt | grep -q spills -->

~~~bash
./tools/lab sh -c "$NV/nvcc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/greedy.cubin csrc/matmul_variants.cu 2>&1 | c++filt" > build/greedy.txt
python3 py/limits.py build/greedy.txt | tail -1
./tools/lab sh -c "$NV/nvdisasm -c build/greedy.cubin | c++filt" | awk '/^[ \t]+\.global/ {on = /<32, 16>/} on' | grep -oE '\b(LDS|FFMA|LDL|STL)\b' | sort | uniq -c
~~~

~~~text
$ ./tools/lab sh -c "$NV/nvcc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o build/greedy.cubin csrc/matmul_variants.cu 2>&1 | c++filt" > build/greedy.txt
$ python3 py/limits.py build/greedy.txt | tail -1
  32    16        4   255    8192   |       8      8  registers   |    1920   12800         800   spills 9792 bytes
$ ./tools/lab sh -c "$NV/nvdisasm -c build/greedy.cubin | c++filt" | awk '/^[ \t]+\.global/ {on = /<32, 16>/} on' | grep -oE '\b(LDS|FFMA|LDL|STL)\b' | sort | uniq -c
   8192 FFMA
   2348 LDL
    256 LDS
   2448 STL
~~~

It compiled, with no warning. The patch has 256 sums, and a thread may use 255 registers for everything. So 9,792 bytes for each thread went to local memory. For each step, a thread now makes 256 loads from shared memory, the fewest of all for its 8,192 multiply-adds, and 4,796 loads and stores for the spilled floats. Local memory is ordinary device memory behind the L1 cache. You moved the floats close, and the compiler had to move them away again.

The roofs don't show this either. They say that this kernel's shared-memory loads allow 12,800 GFLOP/s. That's why `limits.py` prints the spills, and why it's worth reading the line `bytes spill stores` whenever a kernel gets slower after you've made it "better".

Take the line out again. In `csrc/matmul_variants.cu`:

<!-- edit: csrc/matmul_variants.cu -->
~~~cpp
KERNEL(matmul_registers<64, 8>);

KERNEL(matmul_registers<32, 16>);
~~~
~~~cpp
KERNEL(matmul_registers<64, 8>);
~~~

## Check it

All 40 cases pass on the CPU. The 64, 4 kernel uses 72 registers and makes one shared-memory load for eight multiply-adds. `py/limits.py` shows two blocks and 16 warps for it, held back by shared memory. `py/warps.py` stops growing at 8 warps. Your T4 predictions are written down.

**Explain it:** Which four things can limit how many blocks an SM holds? Why does a patch of `R` × `R` need only 2`R` floats for `R`² multiply-adds? Why did global memory become the limit again at 32, 4? Why does a block of 16 threads waste half of its warp? Why are 8 warps enough for a chain of multiply-adds, and why might a real kernel need more? What is a spill, and how would you notice one?

**Read.** NVIDIA's [*Tuning CUDA Applications for Turing*](https://docs.nvidia.com/cuda/archive/13.4.3/turing-tuning-guide/index.html), on instruction scheduling and occupancy: it's where the 16 warps and most of `FITS` come from. The [*CUDA Programming Guide*](https://docs.nvidia.com/cuda/cuda-programming-guide/05-appendices/compute-capabilities.html)'s tables of compute capabilities, for the same limits on other GPUs.

Next: every float so far has had 32 bits. Lesson 05 cuts them in half, which halves the bytes, and looks at the numbers that get lost.
