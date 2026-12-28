# 06 Against PyTorch's own

## The problem

One line of PyTorch does what your kernel does: `F.scaled_dot_product_attention`. Someone will ask why you wrote yours. "To learn how it works" is a fine answer, but you should also know what you'd lose by using it.

There's a trap in the comparison. Behind that line are several kernels, and PyTorch picks one for you. On some GPUs it's FlashAttention. On a T4 it isn't. If you don't check, you'll compare yourself with something else than you think. In this lesson you'll find out which one runs, measure on your CPU what the big table costs in time, and predict all three on the T4.

## The mental model

- **PyTorch has a list of attention kernels**, and takes the first one that accepts your GPU, types, shapes and mask. If none of the fast ones does, it falls back to **math**, which is the formula with the whole matrix.
- **FlashAttention in PyTorch needs a newer GPU than the T4.** Its source accepts compute capability 8.0 and up. The T4 has 7.5.
- **"Memory-efficient attention"** is the one that the T4 gets. It comes from the xFormers library, and it's also tiled, with a running softmax. So it's a fair opponent.
- **Compare at sizes where it matters.** At 512 tokens, launching and warming up blur everything. At 32,768 the table alone would take 16 GiB in halves.

## The pattern

First name your opponent, from its own source or its own report. Then compare at growing sizes, and look at the growth as well as at the single numbers. The growth tells you which formula you're looking at.

## Build it

### Step 1. Read who may run

Open [`sdp_utils.cpp`](https://github.com/pytorch/pytorch/blob/v2.15.0/aten/src/ATen/native/transformers/cuda/sdp_utils.cpp) at the version you use, and find these three things:

1. In `check_flash_attention_hardware_support`: which GPUs it accepts.
2. In `check_mem_efficient_hardware_support`: the same for the other one.
3. Near the end, in `select_sdp_backend`: the loop over the list, and what it does if nobody accepts.

You don't have to believe the source alone. PyTorch lets you allow just one kernel, and then it refuses to run if that one can't. Create `py/backends.py`:

<!-- file: py/backends.py -->
~~~python
"""Which of PyTorch's attention kernels run here, in 16 bits with a causal mask?"""
import warnings

import torch
import torch.nn.functional as F
from torch.nn.attention import SDPBackend, sdpa_kernel

warnings.simplefilter("ignore")  # it explains every refusal at length
dev = "cuda" if torch.cuda.is_available() else "cpu"
q, k, v = (torch.randn(1, 8, 512, 64, dtype=torch.float16, device=dev) for _ in range(3))
for backend in (SDPBackend.FLASH_ATTENTION, SDPBackend.EFFICIENT_ATTENTION, SDPBackend.MATH):
    try:
        with sdpa_kernel(backend):
            F.scaled_dot_product_attention(q, k, v, is_causal=True)
        print(f"{dev}: {backend.name} runs")
    except RuntimeError as error:
        print(f"{dev}: {backend.name} refuses: {str(error).splitlines()[0]}")
~~~

<!-- run: .venv/bin/python py/backends.py | grep -c runs -->

~~~bash
./tools/lab .venv/bin/python py/backends.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/backends.py
cpu: FLASH_ATTENTION runs
cpu: EFFICIENT_ATTENTION refuses: No viable backend for scaled_dot_product_attention was found. This is likely due to turning off both the math kernel and the fused kernels.
cpu: MATH runs
~~~

That's the CPU's list, which is shorter: PyTorch has a tiled kernel for CPUs too, and calls it flash. The question about the T4 waits for the session. The refusal is worth remembering, though. You asked for one kernel by name, and got an error instead of a quiet replacement.

### Step 2. The benchmark

Create `py/bench.py`. Everything that you predicted in this module gets measured by it:

<!-- file: py/bench.py -->
~~~python
"""Attention as the prompt grows: time, and the memory it needs on top of its inputs.

usage: bench.py [--sizes 512,1024]   the whole matrix, PyTorch's kernel and ours
       bench.py --tiles [T]          our kernel's settings, in both types
       bench.py --causal [SIZES]     causal against full
       bench.py --once T             one launch of our kernel in 16 bits, for the profiler
"""
import statistics
import sys
import time

import torch
import torch.nn.functional as F
from attention import whole_matrix
from flash import attention
from memory import peak

HEADS, D = 8, 64
gpu = torch.cuda.is_available()
dev = "cuda" if gpu else "cpu"


def pytorch(q, k, v):
    return F.scaled_dot_product_attention(q[None], k[None], v[None], is_causal=True)[0]


def inputs(t, dtype):
    torch.manual_seed(1)
    return [torch.randn(HEADS, t, D, dtype=dtype, device=dev) for _ in range(3)]


def wait():
    if gpu:
        torch.cuda.synchronize()


def ms(call):
    """The median of at least 3 runs and about half a second, after one to warm up."""
    call()
    times = []
    while len(times) < 3 or sum(times) < 500:
        wait()
        start = time.perf_counter()
        call()
        wait()
        times.append((time.perf_counter() - start) * 1e3)
    return statistics.median(times)


def extra(way, t, dtype):
    if not gpu:
        return peak(way, t)
    x = inputs(t, dtype)
    torch.cuda.empty_cache()
    torch.cuda.reset_peak_memory_stats()
    before = torch.cuda.memory_allocated()
    way(*x)
    return torch.cuda.max_memory_allocated() - before


def grow(sizes):
    ways = {"whole matrix": whole_matrix, "PyTorch": pytorch, "ours": attention}
    if not gpu:
        ways.pop("ours")  # the interpreter's speed says nothing
        for way in ways.values():
            peak(way, 64)
    dtype = torch.float16 if gpu else torch.float32
    print(f"{dev}, {str(dtype)[6:]}, {HEADS} heads of {D}, causal")
    for t in sizes:
        for name, way in ways.items():
            try:
                memory = extra(way, t, dtype)
                x = inputs(t, dtype)
                print(f"{t:6} tokens  {name:13} {ms(lambda: way(*x)):9.2f} ms {memory / 2 ** 20:8.0f} MiB", flush=True)
            except torch.OutOfMemoryError:
                print(f"{t:6} tokens  {name:13} out of memory", flush=True)


def tiles(t):
    for dtype in (torch.float32, torch.float16):
        x = inputs(t, dtype)
        for tile in (64, 32):
            for warps in (4, 8):
                took = ms(lambda: attention(*x, tile=tile, warps=warps))
                print(f"{t} tokens, {str(dtype)[6:]}, tiles of {tile}, {warps} warps: {took:9.2f} ms", flush=True)


def causal(sizes):
    for t in sizes:
        x = inputs(t, torch.float32)
        half, full = (ms(lambda: attention(*x, causal=c)) for c in (True, False))
        print(f"{t} tokens: causal {half:.2f} ms, full {full:.2f} ms, {half / full:.2f} of it", flush=True)


if __name__ == "__main__":
    mode, value = (sys.argv[1:] + ["", ""])[:2]
    if mode == "--tiles":
        tiles(int(value or 32768))
    elif mode == "--causal":
        causal([int(t) for t in (value or "512,4096").split(",")])
    elif mode == "--once":
        x = inputs(int(value), torch.float16)
        attention(*x)
        wait()
    else:
        sizes = value or ("512,2048,4096,8192,16384,32768" if gpu else "512,1024,2048,4096")
        grow([int(t) for t in sizes.split(",")])
~~~

- **`ms`** waits for the GPU before and after each run, because a launch returns before the work is done.
- **`grow`** leaves your kernel out on a CPU. The interpreter runs it in NumPy, and its time says nothing.
- **`--once`** is for Nsight Compute, which runs a launch several times by itself.

### Step 3. On your CPU

PyTorch's CPU kernel is tiled as well. So even without a GPU, you can compare a table with tiles:

<!-- run: .venv/bin/python py/bench.py --sizes 512,1024 -->

~~~bash
./tools/lab .venv/bin/python py/bench.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/bench.py
cpu, float32, 8 heads of 64, causal
   512 tokens  whole matrix      14.06 ms       19 MiB
   512 tokens  PyTorch            3.09 ms        2 MiB
  1024 tokens  whole matrix      78.39 ms       69 MiB
  1024 tokens  PyTorch           10.03 ms        7 MiB
  2048 tokens  whole matrix     260.05 ms      272 MiB
  2048 tokens  PyTorch           29.25 ms        9 MiB
  4096 tokens  whole matrix    1112.88 ms     1056 MiB
  4096 tokens  PyTorch          149.86 ms       13 MiB
~~~

Both take three to six times as long for twice the prompt, and four is what *T*² predicts. Tiles don't change that, because the number of pairs still grows with the square. But the tiled kernel is seven times as fast at 4,096 tokens, and its memory hardly grows. Your timings will differ. Ours varied by a third from run to run.

Not all of that comes from the table. `whole_matrix` also works on the future half and then masks it, which explains a factor of two. We'd put most of the rest down to moving a table that's far bigger than any cache, but we didn't separate it from PyTorch's better-tuned loops.

### Step 4. Predict the T4

**Your kernel.** At 4,096 tokens, 8 heads have 8 × 4,096² / 2 = 67 million pairs. Each costs 64 multiply-adds for the score and 64 for the value, so 256 operations: 17.2 GFLOP in all. In the first module we hoped for 2,000 GFLOP/s from a kernel with 64-tiles and 4 × 4 patches. This one also needs an `exp` for each pair, and keeps two products in the air, so we'd say 1,000 to 2,000. That's 9 to 17 ms.

**The whole matrix.** It works on all pairs, 34.4 GFLOP, but with cuBLAS. At 4,000 GFLOP/s that's 9 ms. Then the table: in 16 bits it's 268 MB, and it's written or read about eight times on its way through the lines. 2.1 GB at 240 GB/s is another 9 ms. So moving the table costs as much as all the arithmetic.

| On the T4, float16, 8 heads of 64, causal | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Flash refuses, efficient and math run | Yes, from the source | Yes |
| Ours at 4,096 tokens | 9 to 17 ms | 22.6 ms |
| Ours at 32,768 tokens | 64 times as long: 0.6 to 1.1 s | 1.41 s, 62 times as long |
| Whole matrix at 4,096 tokens | 18 ms | 16.0 ms |
| Whole matrix at 32,768 tokens | Out of memory | Out of memory |
| Ours, extra memory at 32,768 tokens | The result, 32 MiB, and nothing else | 32 MiB |
| PyTorch's kernel against ours | Within a factor of 2. We don't know which way | PyTorch's is 14 times as fast: 1.62 ms at 4,096 tokens |
| Bytes read from memory by ours, at 4,096 tokens | About 13 MB, the inputs once. The other loads, over 500 MB, come from the L2 cache | 14.4 MB |

**Measured on Colab's T4, 2026-12-27.** The memory is what we'd promised, and the speed isn't. PyTorch's kernel is 14 times as fast. Even the whole matrix beats ours, as long as it fits.

So what is ours waiting for? Not for global memory: it used 0.3% of the bandwidth. We asked Nsight Compute for its reasons, with `--section WarpStateStats --section SchedulerStats`:

| | At 4,096 tokens |
|---|---:|
| Cycles in which a scheduler had nothing it could start | 92% |
| Cycles between two instructions of a warp | 25.4 |
| Of those, waiting for a place in the queue for shared memory and special functions | 19.4 |
| How busy the L1 cache was. Shared memory is a part of it | 95% |
| Warps for each scheduler, of at most 8 | 2 |

It's the limit from the first module again: shared memory. `tl.dot` keeps both tiles there, and only one block fits on an SM, so nobody else can work in the meantime.

PyTorch does 17.2 GFLOP in 1.62 ms, which is 10.6 TFLOP/s. No kernel can do that in float32 on this chip, where 8.1 is the most. So it must work in halves, and we suspect the tensor cores, as with cuBLAS. Ours keeps its scores in 32 bits. That's worth a few digits, and here you can see what they cost.

## Break it

**Compare with the wrong opponent.** You want to be sure that PyTorch masks exactly what you mask, so you hand it the mask yourself. It's the same mask, so nothing should change:

<!-- edit: py/bench.py -->
~~~python
    return F.scaled_dot_product_attention(q[None], k[None], v[None], is_causal=True)[0]
~~~
~~~python
    allowed = torch.ones(q.shape[1], q.shape[1], dtype=torch.bool, device=q.device).tril()
    return F.scaled_dot_product_attention(q[None], k[None], v[None], attn_mask=allowed)[0]
~~~

<!-- run: .venv/bin/python py/bench.py --sizes 512,1024 -->

~~~bash
./tools/lab .venv/bin/python py/bench.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/bench.py
cpu, float32, 8 heads of 64, causal
   512 tokens  whole matrix      13.59 ms       19 MiB
   512 tokens  PyTorch            3.33 ms        4 MiB
  1024 tokens  whole matrix      73.25 ms       70 MiB
  1024 tokens  PyTorch           13.65 ms       13 MiB
  2048 tokens  whole matrix     263.83 ms      272 MiB
  2048 tokens  PyTorch           51.97 ms       32 MiB
  4096 tokens  whole matrix     952.38 ms     1064 MiB
  4096 tokens  PyTorch          237.35 ms       95 MiB
~~~

PyTorch's kernel now takes 1.6 times as long at 4,096 tokens, and its memory suddenly grows like the table's. It went up by 82 MiB. Our mask has a byte for each pair, which is 16 MiB. A copy with a float for each pair would be another 64, and that's nearly all of it.

The results are the same, so no test would have complained. But a mask that you pass is just data. PyTorch can't know that it's a triangle, so it can't skip the upper half. `is_causal=True` says so in one word. If you'd published the second table, you'd have claimed a win over a kernel that you had slowed down yourself.

Put it back:

<!-- edit: py/bench.py -->
~~~python
    allowed = torch.ones(q.shape[1], q.shape[1], dtype=torch.bool, device=q.device).tril()
    return F.scaled_dot_product_attention(q[None], k[None], v[None], attn_mask=allowed)[0]
~~~
~~~python
    return F.scaled_dot_product_attention(q[None], k[None], v[None], is_causal=True)[0]
~~~

<!-- run: .venv/bin/python py/bench.py --sizes 512 -->

## Check it

You know which kernel PyTorch runs on a T4, from its source. On your CPU, the tiled kernel's extra memory grows with *T*, and the table's with *T*². Every number that the T4 should give is written down.

**Explain it:** Why doesn't PyTorch use FlashAttention on a T4? What does it use instead, and why is that a fair opponent? Both attentions need *T*² time, so what did the tiles save? Why does the table cost time as well as memory? What did your own mask do to PyTorch's kernel?

**Read.** PyTorch's documentation of [`scaled_dot_product_attention`](https://docs.pytorch.org/docs/2.15/generated/torch.nn.functional.scaled_dot_product_attention.html): the list of kernels, and how to allow just one.

Next: one session on the T4, to find out how wrong all these predictions are.
