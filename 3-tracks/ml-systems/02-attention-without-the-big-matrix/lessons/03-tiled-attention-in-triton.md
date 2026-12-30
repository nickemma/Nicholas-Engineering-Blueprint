# 03 Tiled attention in Triton

## The problem

You have a state that never grows. Now a GPU has to update thousands of them at once. Each block could take one row and look at one key at a time, but then it would load a whole key for a single dot product. The first module taught you what that costs: the arithmetic waits for memory.

So a block takes 64 rows and 64 keys at a time. The scores of such a tile are a small matrix multiply, and the tile lives and dies on the chip. In CUDA you'd write tiles in shared memory, patches in registers and two barriers, as you did for matmul. In Triton it's one line, `tl.dot`. In this lesson you'll write the kernel, check it on the CPU, and then read what that line cost.

## The mental model

- **One program works out `M` rows of one head.** The launch grid has two dimensions: the row tiles, and the heads.
- **It walks along the keys**, `N` at a time. Each step loads `N` keys and `N` values, makes `M` × `N` scores, and updates `M` states: `top` and `total` with `M` numbers each, `acc` with `M` × *d*.
- **`tl.dot(a, b)`** is a matrix multiply of two blocks. On a T4 it compiles to tiles in shared memory, much like yours. Both blocks need sides of at least 16.
- **Blocks have fixed sizes, prompts don't.** Most prompts end in the middle of a tile. The mask of `tl.load` keeps those lanes from reading past the end, and gives them zeros instead.
- **A zero isn't harmless here.** A key of zeros has a score of 0, and `exp(0)` is a share like any other. A key that doesn't exist must get a score of minus infinity.

## The pattern

Write the update for one row first, and test it. Then give the same update a dimension more, and let blocks of rows take part. Every place where a tile sticks out past the data needs a value that doesn't change the result. Ask at each step which value that is: 0 for a sum, minus infinity for a score.

## Build it

### Step 1. The kernel

Create `py/flash.py`. Read `absorb` from the last lesson beside the loop:

<!-- file: py/flash.py -->
~~~python
"""Attention in tiles: the T x T scores never exist as a whole."""
import torch
import triton
import triton.language as tl


@triton.jit
def attention_kernel(q_ptr, k_ptr, v_ptr, out_ptr, t, d, scale,
                     M: tl.constexpr, N: tl.constexpr, D: tl.constexpr):
    # One program works out M rows of one head.
    first = tl.program_id(0) * M
    head = tl.program_id(1).to(tl.int64) * t * d
    rows = first + tl.arange(0, M)
    dims = tl.arange(0, D)
    mine = (rows[:, None] < t) & (dims[None, :] < d)
    q = tl.load(q_ptr + head + rows[:, None] * d + dims[None, :], mask=mine, other=0.0)
    top = tl.full([M], float("-inf"), tl.float32)  # the largest score so far
    total = tl.zeros([M], tl.float32)              # the sum of exp(score - top)
    acc = tl.zeros([M, D], tl.float32)             # the same sum, with each value in it
    for start in range(0, t, N):
        keys = start + tl.arange(0, N)
        inside = (keys[:, None] < t) & (dims[None, :] < d)
        at = head + keys[:, None] * d + dims[None, :]
        k = tl.load(k_ptr + at, mask=inside, other=0.0)
        v = tl.load(v_ptr + at, mask=inside, other=0.0)
        score = tl.dot(q, tl.trans(k), out_dtype=tl.float32) * scale
        score = tl.where(keys[None, :] < t, score, float("-inf"))  # keys that don't exist
        new_top = tl.maximum(top, tl.max(score, axis=1))
        shrink = tl.exp(top - new_top)  # what the old sums are worth under the new top
        p = tl.exp(score - new_top[:, None])
        total = total * shrink + tl.sum(p, axis=1)
        acc = acc * shrink[:, None] + tl.dot(p.to(v.dtype), v, out_dtype=tl.float32)
        top = new_top
    result = acc / total[:, None]
    tl.store(out_ptr + head + rows[:, None] * d + dims[None, :], result.to(out_ptr.dtype.element_ty), mask=mine)


def attention(q, k, v, tile=64, warps=4):
    """q, k and v are (heads, T, D). Tiles of `tile` rows and as many keys."""
    heads, t, d = q.shape
    q, k, v = (x.contiguous() for x in (q, k, v))
    out = torch.empty_like(q)
    grid = ((t + tile - 1) // tile, heads)
    attention_kernel[grid](q, k, v, out, t, d, d ** -0.5, M=tile, N=tile, D=max(16, triton.next_power_of_2(d)),
                           num_warps=warps, enable_fp_fusion=True)
    return out
~~~

- **`head`** is where this head's numbers start. With 16 heads, 65,536 tokens and 64 numbers each, that's more than 60 million. For the next model it may not fit into 32 bits, so it's an `int64` from the start.
- **`top - new_top`** compares old with new for `M` rows at once. Each row has its own top.
- **`p.to(v.dtype)`** turns the exponentials into the values' type, because `tl.dot` wants both sides alike. With values in 16 bits, that rounds. Lesson 05 comes back to it.
- **`acc` and `total` stay in float32**, whatever the inputs are. You know why from lesson 05 of the first module.

### Step 2. Check it on the CPU

Create `py/check_flash.py`:

<!-- file: py/check_flash.py -->
~~~python
"""Compare the tiled kernel with the reference, on the CPU or on a GPU."""
import sys

import torch
from attention import reference
from flash import attention

dev = "cuda" if torch.cuda.is_available() else "cpu"
torch.manual_seed(1)
failed = 0
for heads, t, d in ((2, 1, 16), (2, 64, 32), (3, 65, 32), (2, 200, 48), (1, 130, 64)):
    for tile in (64, 32):
        q, k, v = (torch.randn(heads, t, d, device=dev) for _ in range(3))
        error = (attention(q, k, v, tile).double() - reference(q, k, v, causal=False)).abs().max().item()
        ok = error < 2e-6  # false for NaN too
        failed += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {heads} heads, T {t:3}, D {d}, tiles of {tile}: largest error {error:.1e}")
print(f"{failed} of 10 failed on {dev}")
sys.exit(bool(failed))
~~~

The sizes aren't random. One token is the smallest prompt, 64 fills a tile exactly, 65 sticks out by one, and 48 isn't a power of two.

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py
ok   2 heads, T   1, D 16, tiles of 64: largest error 0.0e+00
ok   2 heads, T   1, D 16, tiles of 32: largest error 0.0e+00
ok   2 heads, T  64, D 32, tiles of 64: largest error 5.3e-07
ok   2 heads, T  64, D 32, tiles of 32: largest error 2.7e-07
ok   3 heads, T  65, D 32, tiles of 64: largest error 4.9e-07
ok   3 heads, T  65, D 32, tiles of 32: largest error 4.9e-07
ok   2 heads, T 200, D 48, tiles of 64: largest error 4.1e-07
ok   2 heads, T 200, D 48, tiles of 32: largest error 2.5e-07
ok   1 heads, T 130, D 64, tiles of 64: largest error 2.8e-07
ok   1 heads, T 130, D 64, tiles of 32: largest error 5.1e-07
0 of 10 failed on cpu
~~~

As before, the interpreter proves that the indexes, the masks and the order of the steps are right. It says nothing about the T4's own arithmetic, or about speed.

### Step 3. What a block needs

An SM of the T4 has 64 KiB of shared memory and 65,536 registers. In the last module you worked out how many blocks fit. Now the compiler made the tiles, so ask it. Create `py/inspect_flash.py`, which compiles the kernel for the T4 in both types, with both tile sizes, and with 4 or 8 warps in a block:

<!-- file: py/inspect_flash.py -->
~~~python
"""Compile the attention kernel for the T4, without one, and say what a block needs."""
import re
import subprocess
from concurrent.futures import ProcessPoolExecutor
from itertools import product
from pathlib import Path

import triton
from flash import attention_kernel
from triton.backends.compiler import GPUTarget
from triton.compiler import ASTSource, compile

TOOLS = Path(triton.__file__).parent / "backends/nvidia/bin"
SHARED, REGISTERS = 64 * 1024, 65536  # what an SM of the T4 has


def inspect(setting, d=64):
    kind, tile, warps = setting
    signature = {name: f"*{kind}" for name in ("q_ptr", "k_ptr", "v_ptr", "out_ptr")}
    signature |= {"t": "i32", "d": "i32", "scale": "fp32", "M": "constexpr", "N": "constexpr", "D": "constexpr"}
    # The four pointers and d are multiples of 16, as in a real launch.
    attrs = {(i,): [["tt.divisibility", 16]] for i in (0, 1, 2, 3, 5)}
    source = ASTSource(fn=attention_kernel, signature=signature, constexprs={"M": tile, "N": tile, "D": d}, attrs=attrs)
    kernel = compile(source, target=GPUTarget("cuda", 75, 32), options={"num_warps": warps, "enable_fp_fusion": True})
    cubin = Path(f"build/flash-{kind}-{tile}-{warps}.cubin")
    cubin.write_bytes(kernel.asm["cubin"])
    usage = subprocess.run([TOOLS / "cuobjdump", "-res-usage", cubin], capture_output=True, text=True, check=True).stdout
    registers, spilled = (int(n) for n in re.search(r"REG:(\d+) STACK:(\d+)", usage).groups())
    shared = kernel.metadata.shared
    blocks = min(SHARED // shared, REGISTERS // (registers * 32 * warps))
    return (f"{kind} {tile:5} {warps:6} {shared:7} {registers:10} {spilled:8} {blocks:7} {blocks * warps:9}")


if __name__ == "__main__":
    Path("build").mkdir(exist_ok=True)
    print("type  tile  warps  shared  registers  spilled  blocks  warps/SM")
    with ProcessPoolExecutor(4) as pool:
        print(*pool.map(inspect, product(("fp32", "fp16"), (64, 32), (4, 8))), sep="\n")
~~~

`shared` is in bytes for each block. `registers` is for each thread. `spilled` is in bytes for each thread: numbers that found no register and live in memory instead. The last two columns say how many blocks fit on an SM, and how many warps that makes.

<!-- run: .venv/bin/python py/inspect_flash.py > build/inspect.txt && grep -E '^fp32 +64 +8 +49152 +[0-9]+ +[0-9] +1 ' build/inspect.txt && [ $(wc -l < build/inspect.txt) = 9 ] -->

~~~bash
./tools/lab .venv/bin/python py/inspect_flash.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/inspect_flash.py
type  tile  warps  shared  registers  spilled  blocks  warps/SM
fp32    64      4   49152        168     2704       1         4
fp32    64      8   49152        255        8       1         8
fp32    32      4   24576        106        0       2         8
fp32    32      8   24576         64        0       2        16
fp16    64      4   32768         64     3576       2         8
fp16    64      8   32768        255      240       1         8
fp16    32      4   16384        217        0       2         8
fp16    32      8   16384        188        0       1         8
~~~

Triton uses 4 warps unless you say otherwise. Look at the 64-tiles in that setting:

- **In 32 bits, 2,704 bytes are spilled.** Each of the 128 threads has to look after 32 of the 4,096 numbers in `acc`, and as many of `q`, besides the keys and values it's working on. They don't all fit. A thread can't have more than 255 registers.
- **In 16 bits it says 64 registers.** That looks wonderfully small, until you see the next column: 3,576 bytes are spilled. The registers are few *because* the rest is in memory. Why the compiler stopped at 64, when it had 255, we don't know.

A low register count is only good news if little was spilled. With 8 warps, each thread looks after half as many numbers. The 64-tile in 32 bits then fits almost completely, with two numbers left over and one block on an SM. The 32-tiles never spill at all.

### Step 4. Choose

So should it be small tiles? They need more traffic. For each tile, a block loads `N` keys and `N` values of *D* numbers, and does 2 *M N D* multiply-adds with them. That makes 2 *M* floating-point operations for each number it loads:

| | Bytes per number | Tiles of 64 | Tiles of 32 |
|---|---|---|---|
| float32 | 4 | 32 per byte | 16 per byte |
| float16 | 2 | 64 per byte | 32 per byte |

You predicted the ridge of the T4's roofline in the first module: from 5,000 to 6,400 GFLOP/s at 240 GB/s, it's at 21 to 27 operations per byte. Only one entry is below it: 32-tiles in 32 bits would wait for memory.

That's true for long prompts. For short ones there's the T4's L2 cache, with 4 MiB. The blocks of one head start one after another, so we expect all SMs to work on the same head at a time, and to load the same keys and values. In float32, those take 512 bytes for each token, and 8,192 tokens fill the cache. Below that, most loads never get as far as the memory, and small tiles may well do better.

Long prompts are what this kernel is for. So take tiles of 64 for float32, and of 32 for float16, both with 8 warps. They hardly spill, and both are right of the ridge. Make them the defaults in `py/flash.py`:

<!-- edit: py/flash.py -->
~~~python
def attention(q, k, v, tile=64, warps=4):
    """q, k and v are (heads, T, D). Tiles of `tile` rows and as many keys."""
~~~
~~~python
def attention(q, k, v, tile=None, warps=8):
    """q, k and v are (heads, T, D). Tiles of `tile` rows and as many keys."""
    tile = tile or (64 if q.dtype == torch.float32 else 32)  # see py/inspect_flash.py
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py -->

| On the T4, 8 heads of 64, 32,768 tokens | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Fastest in float32 | Tiles of 64 with 8 warps | Tiles of 64 with 8 warps: 796 ms |
| Fastest in float16 | Tiles of 32 with 8 warps | Tiles of 32 with 4 warps: 908 ms. With 8 warps it was 1,413 |
| Tiles of 64 in float16, 4 warps against 8 | 8 is clearly faster, because 4 spills fifteen times as much | 7,597 ms against 1,060 |

**Measured on Colab's T4, 2026-12-27.** The second row is wrong, and the table above could have told us. For halves in tiles of 32, both settings put 8 warps on an SM. With 4 warps for each block, though, *two* blocks fit, so the SM works on two tiles at a time and not on one. We'd only looked at the spilled bytes, and neither setting spills. On a T4, pass `warps=4` for halves.

And spilling is as bad as it looked: 3,576 bytes for each thread made the kernel seven times slower.

## Break it

**Trust the zeros.** The loads already give zeros for keys that don't exist, so the `tl.where` looks like one check too many. Take it out:

<!-- edit: py/flash.py -->
~~~python
        score = tl.dot(q, tl.trans(k), out_dtype=tl.float32) * scale
        score = tl.where(keys[None, :] < t, score, float("-inf"))  # keys that don't exist
~~~
~~~python
        score = tl.dot(q, tl.trans(k), out_dtype=tl.float32) * scale
~~~

<!-- run: ! TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py
FAIL 2 heads, T   1, D 16, tiles of 64: largest error 1.8e+00
FAIL 2 heads, T   1, D 16, tiles of 32: largest error 1.8e+00
ok   2 heads, T  64, D 32, tiles of 64: largest error 5.3e-07
ok   2 heads, T  64, D 32, tiles of 32: largest error 2.7e-07
FAIL 3 heads, T  65, D 32, tiles of 64: largest error 3.3e-01
FAIL 3 heads, T  65, D 32, tiles of 32: largest error 1.9e-01
FAIL 2 heads, T 200, D 48, tiles of 64: largest error 7.1e-02
FAIL 2 heads, T 200, D 48, tiles of 32: largest error 3.6e-02
FAIL 1 heads, T 130, D 64, tiles of 64: largest error 1.3e-01
FAIL 1 heads, T 130, D 64, tiles of 32: largest error 8.1e-02
8 of 10 failed on cpu
exit 1
~~~

Eight of ten fail. A key that doesn't exist has a score of 0. Its value is zero, so it adds nothing to `acc`, but it does add to `total`, and every result comes out too small. With one token, 63 keys that aren't there each take a share, and nearly nothing is left.

The two cases with 64 tokens pass, because no tile sticks out. If you had tested with "nice" sizes only, like 64, 128 and 1,024, you'd have shipped this.

Put it back:

<!-- edit: py/flash.py -->
~~~python
        score = tl.dot(q, tl.trans(k), out_dtype=tl.float32) * scale
~~~
~~~python
        score = tl.dot(q, tl.trans(k), out_dtype=tl.float32) * scale
        score = tl.where(keys[None, :] < t, score, float("-inf"))  # keys that don't exist
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py -->

## Check it

Ten of ten cases match the reference, with tiles of 64 and of 32. Without the `tl.where`, only the prompt that fills its tiles exactly still passes. You chose the tile size and the warps for each type from the compiler's own numbers.

**Explain it:** What does one program work out, and what does it keep between two tiles? Which lines of the kernel are `absorb`? Why can a low register count be bad news? Why do 8 warps spill less than 4? Why does a key that doesn't exist need minus infinity, when its value is zero anyway? Which prompt length hides that mistake?

**Read.** Triton's own tutorial, [*Fused attention*](https://triton-lang.org/main/getting-started/tutorials/04-fused-attention.html). It has the same loop, plus the backward pass. Look for how it handles the mask.

Next: half of this work is thrown away by a causal mask. Lesson 04 puts the mask in, and then doesn't do the work.
