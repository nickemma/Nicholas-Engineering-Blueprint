# 12 The same kernel in Triton

## The problem

Lesson 09's kernel took a page of CUDA C++: thread indices, a loop that strides by the block size, a warp shuffle, a slot per warp in shared memory, two barriers, and a C++ wrapper with a build behind it. A lot of the GPU code in AI infrastructure isn't written that way any more. `torch.compile` turns PyTorch code into Triton kernels for NVIDIA GPUs, and serving engines such as vLLM keep some of their kernels in Triton beside the CUDA ones.

In Triton you write what one block does to a whole block of values, and the compiler decides which thread holds which value, how wide each load is, and how the sum crosses threads. That's less code, but every one of those choices is now made where you can't see it, and they decide the speed. In this lesson you'll write RMSNorm in Triton, check it with lesson 08's check without a GPU, then read what the compiler made of it for the T4 and compare it with your CUDA kernel, line for line.

## The mental model

- A Triton **program** is one running copy of the kernel, like a CUDA block. The launch grid says how many there are: here, one per row. `tl.program_id(0)` is `blockIdx.x`.
- Inside a program, values come in **blocks**. `tl.arange(0, BLOCK)` is BLOCK indices at once, and `tl.load` on BLOCK pointers gives BLOCK values. There's no `threadIdx`. BLOCK must be a power of two, and a `tl.constexpr`: known when the kernel is compiled.
- A **mask** turns off the lanes past the end of the row. A masked-off load gives `other`, and a masked-off store writes nothing.
- The compiler works in stages, and each one is a text file you can read. **Triton IR** (TTIR) is the kernel as block operations, with no threads in it. **TritonGPU IR** (TTGIR) adds a **layout**: which thread holds which values. Then **LLVM IR**, then **PTX**, then the **cubin** that the GPU runs.
- A kernel is **specialized**: compiled again for each set of constexpr values and argument types, and for which integer and pointer arguments are multiples of 16. A launch with new facts compiles a new kernel. Each compiled kernel is cached on disk, in `~/.triton/cache`.
- `torch.library.triton_op` registers a Python function that launches Triton kernels as a PyTorch operator, here `torch.ops.lab.rms_norm_triton`. `wrap_triton` marks the launch inside it, so `torch.compile` can see the kernel instead of an opaque call.
- `TRITON_INTERPRET=1` runs a kernel on the CPU in NumPy, one program after another. It checks the indexing, the masks and the arithmetic. It compiles nothing for the GPU: no layouts, no vector loads, and none of the GPU's own arithmetic.

## The pattern

Write the kernel at block level. Check it on the CPU with the interpreter, against the same reference as before. Then compile it for the real GPU and read what you got: the layout, the loads, the reduction, and the arithmetic. Compare it with the CUDA you wrote by hand, and turn each difference into a prediction to measure.

## Build it

### Step 1. Install Triton

The CUDA build of PyTorch requires Triton, so `.venv-gpu` gets it with no change. The CPU-only build doesn't. Add it to the end of `requirements.txt`:

<!-- append: requirements.txt -->
~~~text
# Triton, for lesson 12: the version PyTorch 2.15.0 for CUDA requires.
triton==3.9.0
~~~

<!-- run: uv pip install -q --python .venv -r requirements.txt -->
<!-- run: .venv/bin/python -c "import triton; assert triton.__version__ == '3.9.0'" -->

~~~bash
./tools/lab .venv/bin/pip install -q -r requirements.txt
./tools/lab .venv/bin/python -c "import torch, triton; print(torch.__version__, triton.__version__)"
~~~

~~~text
$ ./tools/lab .venv/bin/python -c "import torch, triton; print(torch.__version__, triton.__version__)"
2.15.0+cpu 3.9.0
~~~

### Step 2. The kernel

Create `py/rms_triton.py`:

<!-- file: py/rms_triton.py -->
~~~python
"""RMSNorm in Triton, registered as the PyTorch operator lab::rms_norm_triton.

One program per row, like lesson 09's block per row. The whole row is one
block of BLOCK values, a power of two, so it stays in registers between the
sum and the scaling.
"""
import torch
import triton
import triton.language as tl
from torch.library import triton_op, wrap_triton


@triton.jit
def rms_norm_kernel(x_ptr, w_ptr, y_ptr, x_row_stride, y_row_stride, n, eps,
                    BLOCK: tl.constexpr):
    row = tl.program_id(0)
    cols = tl.arange(0, BLOCK)
    mask = cols < n  # BLOCK can be longer than the row
    x = tl.load(x_ptr + row * x_row_stride + cols, mask=mask, other=0.0).to(tl.float32)
    mean_sq = tl.sum(x * x, axis=0) / n
    scale = 1.0 / tl.sqrt(mean_sq + eps)
    w = tl.load(w_ptr + cols, mask=mask, other=0.0).to(tl.float32)
    y = x * scale * w
    tl.store(y_ptr + row * y_row_stride + cols, y.to(y_ptr.dtype.element_ty), mask=mask)


def launch_settings(n: int) -> tuple[int, int]:
    """BLOCK covers the row. Longer rows get more warps: 8 to 16 values a thread."""
    block = triton.next_power_of_2(n)
    warps = 4 if block < 2048 else 8 if block < 8192 else 16
    return block, warps


@triton_op("lab::rms_norm_triton", mutates_args=())
def rms_norm_triton(x: torch.Tensor, w: torch.Tensor, eps: float) -> torch.Tensor:
    n = x.shape[-1]
    torch._check(w.dim() == 1 and w.shape[0] == n, lambda: "w must be 1-D, as long as x's last dimension")
    torch._check(w.dtype == x.dtype, lambda: "w and x must have the same dtype")
    if x.stride(-1) != 1:  # the kernel needs each row's values next to each other
        x = x.contiguous()
    x2 = x.reshape(-1, n)  # the rows as one 2-D view; copies only if it has to
    y = torch.empty_like(x2)
    block, warps = launch_settings(n)
    wrap_triton(rms_norm_kernel)[(x2.shape[0],)](
        x2, w, y, x2.stride(0), y.stride(0), n, eps, BLOCK=block, num_warps=warps,
        # Let the compiler fuse a multiply and an add into one FMA, as nvcc did
        # for lesson 09's kernel. Triton 3.10 stops doing it unless asked.
        enable_fp_fusion=True)
    return y.view(x.shape)
~~~

Read it beside `rms_norm_kernel` in `csrc/rms_norm.cuh`:

- `row = tl.program_id(0)` is `blockIdx.x`: one program per row.
- `cols` is every index of the row at once. One `tl.load` replaces lesson 09's loop, `for (int i = threadIdx.x; i < n; i += blockDim.x)`. Which thread loads which values is the compiler's choice now.
- `tl.sum(x * x, axis=0)` replaces `warp_sum` and `block_sum`: the shuffles, the shared memory and the barriers.
- `x` is loaded once, and used for both the sum and the scaling. Lesson 09's kernel read each row twice. With 4096 values and 256 threads, each thread keeps 16 of them in registers between the two.
- `.to(tl.float32)` is lesson 08's opmath: convert, compute in float, and round once at the end, in the store.
- `other=0.0` makes the masked-off lanes zeros, so they add nothing to the sum. The mean still divides by `n`, the row's real length.
- `launch_settings` picks BLOCK, the row length rounded up to a power of two, and the number of warps. `num_warps` is a launch option, not a kernel argument, because it sets how many threads the compiler lays the block across.
- The wrapper does what lesson 08's C++ did: it checks the arguments, and makes a copy only when the last dimension isn't packed. It passes each row's stride to the kernel, so, unlike lesson 09's kernel, rows don't have to sit one right after another in memory.

### Step 3. Check it on the CPU

Load it in lesson 08's check. In `py/check_rms.py`:

<!-- edit: py/check_rms.py -->
~~~python
import lab_ops  # noqa: F401  (loads the operators)
~~~
~~~python
import lab_ops  # noqa: F401  (loads the operators)
import rms_triton  # noqa: F401  (registers lab::rms_norm_triton)
~~~

Run it on the new operator as it is:

~~~bash
./tools/lab .venv/bin/python py/check_rms.py --op rms_norm_triton 2>&1 | tail -1
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_rms.py --op rms_norm_triton 2>&1 | tail -1
RuntimeError: 0 active drivers ([]). There should only be one.
~~~

A launch looks for a GPU backend, NVIDIA's or AMD's, to compile for, and there isn't one. Run it again in the interpreter:

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_rms.py --op rms_norm_triton -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_rms.py --op rms_norm_triton
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_rms.py --op rms_norm_triton
rms_norm_triton on cpu: float32  12 cases, largest error 1.99 ulp
rms_norm_triton on cpu: float16  12 cases, largest error 0.83 ulp
rms_norm_triton on cpu: bfloat16 12 cases, largest error 0.99 ulp
~~~

The same 36 cases as lesson 08: three dtypes, four shapes, three layouts. They pass, so the indexing, the masks and the order of the arithmetic are right. That's all the interpreter can say. Each program ran on its own, in NumPy, so nothing in it tells you what the T4 will run.

### Step 4. Compile it for the T4, without a GPU

A launch compiles the kernel for the arguments in front of it. With no GPU you can't launch, but you can call the compiler directly, and give it the facts a launch would. Create `py/triton_inspect.py`:

<!-- file: py/triton_inspect.py -->
~~~python
"""Compile lab::rms_norm_triton's kernel for the T4 (sm_75), with no GPU.

A launch compiles the kernel for what it learns from the arguments: their
types, and which pointers and integers are multiples of 16. This script gives
the compiler the same facts a launch on n-long bfloat16 rows would, then
saves each stage of the compile in build-triton/n<N>/.
"""
import argparse
from pathlib import Path

from rms_triton import launch_settings, rms_norm_kernel
from triton.backends.compiler import GPUTarget
from triton.compiler import ASTSource, compile

parser = argparse.ArgumentParser()
parser.add_argument("--n", type=int, default=4096, help="row length")
args = parser.parse_args()
block, warps = launch_settings(args.n)

signature = {"x_ptr": "*bf16", "w_ptr": "*bf16", "y_ptr": "*bf16", "x_row_stride": "i32",
             "y_row_stride": "i32", "n": "i32", "eps": "fp32", "BLOCK": "constexpr"}
# PyTorch's allocations start on a multiple of 16 bytes, so the three pointers
# do. The two row strides and n are all n, which may be a multiple of 16 too.
multiple_of_16 = [0, 1, 2] + ([3, 4, 5] if args.n % 16 == 0 else [])
attrs = {(i,): [["tt.divisibility", 16]] for i in multiple_of_16}
source = ASTSource(fn=rms_norm_kernel, signature=signature, constexprs={"BLOCK": block}, attrs=attrs)
kernel = compile(source, target=GPUTarget("cuda", 75, 32), options={"num_warps": warps, "enable_fp_fusion": True})

out = Path("build-triton") / f"n{args.n}"
out.mkdir(parents=True, exist_ok=True)
for stage in ("ttir", "ttgir", "llir", "ptx"):
    (out / f"rms_norm.{stage}").write_text(kernel.asm[stage])
(out / "rms_norm.cubin").write_bytes(kernel.asm["cubin"])
print(f"n={args.n}: BLOCK={block}, {warps} warps, {block // (32 * warps)} values a thread, "
      f"{kernel.metadata.shared} bytes of shared memory -> {out}")
~~~

`GPUTarget("cuda", 75, 32)` is the T4: compute capability 7.5, 32 threads to a warp. `tt.divisibility` 16 is the fact a launch passes for each pointer and integer that's a multiple of 16. The build goes in `build-triton/`, which lesson 00's `/build-*/` line in `.gitignore` already covers.

<!-- run: .venv/bin/python py/triton_inspect.py | grep -q '16 values a thread, 32 bytes' -->

~~~bash
./tools/lab .venv/bin/python py/triton_inspect.py
ls build-triton/n4096
~~~

~~~text
$ ./tools/lab .venv/bin/python py/triton_inspect.py
n=4096: BLOCK=4096, 8 warps, 16 values a thread, 32 bytes of shared memory -> build-triton/n4096
$ ls build-triton/n4096
rms_norm.cubin
rms_norm.llir
rms_norm.ptx
rms_norm.ttgir
rms_norm.ttir
~~~

32 bytes of shared memory is one float for each of the 8 warps. Lesson 09's kernel used 132: 32 slots and the total.

Read the first two stages:

~~~bash
grep -E 'tt.func|tt.load|tt.reduce"|tt.store' build-triton/n4096/rms_norm.ttir | sed 's/ loc(.*//'
grep '#blocked =' build-triton/n4096/rms_norm.ttgir
~~~

~~~text
$ grep -E 'tt.func|tt.load|tt.reduce"|tt.store' build-triton/n4096/rms_norm.ttir | sed 's/ loc(.*//'
  tt.func public @rms_norm_kernel(%x_ptr: !tt.ptr<bf16> {tt.divisibility = 16 : i32}
    %x_4 = tt.load %x_3, %mask_0, %cst : tensor<4096x!tt.ptr<bf16>>
    %mean_sq_6 = "tt.reduce"(%mean_sq) <{axis = 0 : i32}> ({
    %w_13 = tt.load %w_12, %mask_0, %cst : tensor<4096x!tt.ptr<bf16>>
    tt.store %3, %4, %mask_0 : tensor<4096x!tt.ptr<bf16>>
$ grep '#blocked =' build-triton/n4096/rms_norm.ttgir
#blocked = #ttg.blocked<{sizePerThread = [8], threadsPerWarp = [32], warpsPerCTA = [8], order = [0]}>
~~~

- TTIR is your code as block operations: one load of 4096 pointers, one reduce, one store. There are no threads in it. `x_ptr` carries `tt.divisibility = 16`, the fact you gave the compiler.
- TTGIR's `#blocked` layout is the compiler's choice of who holds what: 8 neighbouring values per thread, 32 threads per warp, 8 warps. That covers 2048 values, so the 4096-value row wraps round twice, and each thread holds two runs of 8: 16 values. Eight bfloat16 values are 16 bytes, the widest load a thread can make.

Now the machine code. Triton's wheel brings its own copies of NVIDIA's tools, in `triton/backends/nvidia/bin`:

~~~bash
TB=.venv/lib/python3.12/site-packages/triton/backends/nvidia/bin
./tools/lab $TB/cuobjdump -res-usage build-triton/n4096/rms_norm.cubin | grep REG
./tools/lab $TB/nvdisasm -c build-triton/n4096/rms_norm.cubin 2>/dev/null | grep -E '(LDG|STG|SHFL|STS|LDS|BAR|MUFU|EXIT)[. ]'
~~~

~~~text
$ TB=.venv/lib/python3.12/site-packages/triton/backends/nvidia/bin
$ ./tools/lab $TB/cuobjdump -res-usage build-triton/n4096/rms_norm.cubin | grep REG
  REG:36 STACK:0 SHARED:0 LOCAL:0 CONSTANT[0]:408 TEXTURE:0 SURFACE:0 SAMPLER:0
$ ./tools/lab $TB/nvdisasm -c build-triton/n4096/rms_norm.cubin 2>/dev/null | grep -E '(LDG|STG|SHFL|STS|LDS|BAR|MUFU|EXIT)[. ]'
        /*0140*/              @!P1 LDG.E.128.SYS R8, [R18] ;
        /*0150*/              @!P0 LDG.E.128.SYS R4, [R18+0x1000] ;
        /*0470*/                   SHFL.BFLY PT, R5, R4, 0x10, 0x1f ;
        /*0490*/                   SHFL.BFLY PT, R6, R5, 0x8, 0x1f ;
        /*04c0*/                   SHFL.BFLY PT, R7, R6, 0x4, 0x1f ;
        /*04e0*/                   SHFL.BFLY PT, R7, R8, 0x2, 0x1f ;
        /*0530*/                   SHFL.BFLY PT, R10, R9, 0x1, 0x1f ;
        /*0550*/                   STS [R30], R27 ;
        /*0560*/                   BAR.SYNC 0x0 ;
        /*0570*/              @!P1 LDG.E.128.SYS R4, [R28] ;
        /*05a0*/              @!P0 LDG.E.128.SYS R8, [R28+0x1000] ;
        /*0620*/                   LDS.U R3, [R3] ;
        /*0690*/                   MUFU.RCP R31, R31 ;
        /*06a0*/                   SHFL.BFLY PT, R30, R3, 0x4, 0x1f ;
        /*06d0*/                   SHFL.BFLY PT, R27, R30, 0x2, 0x1f ;
        /*06f0*/                   SHFL.BFLY PT, R32, R27, 0x1, 0x1f ;
        /*0740*/                   MUFU.SQRT R30, R32 ;
        /*07b0*/                   MUFU.RCP R30, R30 ;
        /*1100*/              @!P1 STG.E.128.SYS [R2], R4 ;
        /*1170*/               @P0 EXIT ;
        /*1180*/                   STG.E.128.SYS [R2+0x1000], R12 ;
        /*1190*/                   EXIT ;
~~~

Put it beside lesson 09's machine code:

- **Loads.** `LDG.E.128` loads 16 bytes, where lesson 09's `LDG.E.U16` loaded 2. A warp's load covers 512 neighbouring bytes: 16 sectors per request, against lesson 09's 2. The second load of each pair is `+0x1000`, 4096 bytes on: the second run of 8 values.
- **x once.** There are four loads in all. The first two are `x`. The two after the barrier are `w`, and the compiler moved them up, so they're on their way while the sum finishes. `x` is never loaded again: it stays in registers. That's most of the 36 registers, against lesson 09's 14.
- **The sum.** `SHFL.BFLY` is a butterfly: each lane swaps with the lane `offset` away, so after five steps every lane holds the warp's total, not just lane 0. Each warp writes its total to shared memory (`STS`), and after one barrier every warp reads all 8 back (`LDS`) and finishes with three more butterfly steps, one for each halving of 8. Every thread ends up with the total, so there's no second barrier and no slot for it. Lesson 09's kernel needed 10 `SHFL.DOWN` and two barriers.
- **The arithmetic.** `MUFU` is the special function unit: `MUFU.RCP` for the division by `n`, `MUFU.SQRT`, then `MUFU.RCP` for `1 / sqrt`. Those are hardware approximations.

How approximate? Compare the PTX for the square root and the divisions with lesson 09's, which you compile to PTX this time:

~~~bash
grep -oE '(sqrt|div|rcp)\.[a-z0-9.]+' build-triton/n4096/rms_norm.ptx | sort | uniq -c
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
./tools/lab $NV/nvcc -arch=sm_75 -O3 -ptx -o build-cuda/inspect.ptx csrc/inspect.cu
grep -oE '(sqrt|div|rcp)\.[a-z0-9.]+' build-cuda/inspect.ptx | sort | uniq -c
~~~

~~~text
$ grep -oE '(sqrt|div|rcp)\.[a-z0-9.]+' build-triton/n4096/rms_norm.ptx | sort | uniq -c
      2 div.full.f32
      1 sqrt.approx.ftz.f32
$ NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
$ ./tools/lab $NV/nvcc -arch=sm_75 -O3 -ptx -o build-cuda/inspect.ptx csrc/inspect.cu
$ grep -oE '(sqrt|div|rcp)\.[a-z0-9.]+' build-cuda/inspect.ptx | sort | uniq -c
      4 div.rn.f32
      4 rcp.rn.f32
      4 sqrt.rn.f32
~~~

nvcc's are `.rn`: correctly rounded, as IEEE 754 defines them. It only uses the fast forms if you ask, with `--use_fast_math`. Triton's `tl.sqrt` is documented as a fast square root, and its `/` on floats is `div.full.f32`, which NVIDIA's PTX guide puts within 2 ulps. `tl.sqrt_rn` and `tl.div_rn` give the correctly rounded forms when you need them. For bfloat16 output, an ulp or two of float32 is far below what rounding to bfloat16 throws away. For float32 output, it can show up in the check's largest error. The interpreter did this arithmetic in NumPy, correctly rounded, so step 3 couldn't see it. The check on the T4 can.

### Step 5. When the facts change

The kernel you just read was compiled for 4096-long rows. Compile it for 4100, which isn't a multiple of 16, and for 65536, then count each one's memory instructions:

<!-- run: .venv/bin/python py/triton_inspect.py --n 4100 | grep -q '16384 bytes of shared memory' -->

~~~bash
for n in 4100 65536; do ./tools/lab .venv/bin/python py/triton_inspect.py --n $n; done
TB=.venv/lib/python3.12/site-packages/triton/backends/nvidia/bin
for n in 4096 4100 65536; do echo "n=$n:" $(./tools/lab $TB/nvdisasm -c build-triton/n$n/rms_norm.cubin 2>/dev/null | grep -oE '(LDG|STG|LDL|STL)[.A-Z0-9]*|BAR\.SYNC' | sort | uniq -c); done
grep -E '#blocked1? =|convert_layout' build-triton/n4100/rms_norm.ttgir | sed 's/ loc(.*//'
~~~

~~~text
$ for n in 4100 65536; do ./tools/lab .venv/bin/python py/triton_inspect.py --n $n; done
n=4100: BLOCK=8192, 16 warps, 16 values a thread, 16384 bytes of shared memory -> build-triton/n4100
n=65536: BLOCK=65536, 16 warps, 128 values a thread, 64 bytes of shared memory -> build-triton/n65536
$ TB=.venv/lib/python3.12/site-packages/triton/backends/nvidia/bin
$ for n in 4096 4100 65536; do echo "n=$n:" $(./tools/lab $TB/nvdisasm -c build-triton/n$n/rms_norm.cubin 2>/dev/null | grep -oE '(LDG|STG|LDL|STL)[.A-Z0-9]*|BAR\.SYNC' | sort | uniq -c); done
n=4096: 1 BAR.SYNC 4 LDG.E.128.SYS 2 STG.E.128.SYS
n=4100: 3 BAR.SYNC 32 LDG.E.U16.SYS 16 STG.E.U16.SYS
n=65536: 1 BAR.SYNC 32 LDG.E.128.SYS 38 LDL.LU 16 STG.E.128.SYS 38 STL
$ grep -E '#blocked1? =|convert_layout' build-triton/n4100/rms_norm.ttgir | sed 's/ loc(.*//'
#blocked = #ttg.blocked<{sizePerThread = [8], threadsPerWarp = [32], warpsPerCTA = [16], order = [0]}>
#blocked1 = #ttg.blocked<{sizePerThread = [1], threadsPerWarp = [32], warpsPerCTA = [16], order = [0]}>
    %5 = ttg.convert_layout %4 : tensor<8192xbf16, #blocked> -> tensor<8192xbf16, #blocked1>
~~~

- **n = 4100.** BLOCK rounds up to 8192, so almost half the lanes are masked off. Each row starts 8200 bytes after the last, and 8200 isn't a multiple of 16, so the compiler can't prove 8 neighbouring values are 16-byte aligned. Every load is 2 bytes now: 16 for `x` and 16 for `w` per thread. For the store it chose a second layout, `#blocked1`, one value per thread, so a warp's 32 stores land on 64 neighbouring bytes. `convert_layout` moves the values into it through 16 KiB of shared memory, and that costs two more barriers. Four extra values in a row changed the whole kernel.
- **n = 65536.** 128 values a thread. 16 warps of 32 threads at 128 registers each is 65,536 registers, the whole register file of one of the T4's SMs, and the row doesn't fit. `STL` and `LDL` are **spills**: values parked in local memory, which lives in device memory, behind the caches. A kernel for any row length loops over the row in chunks of BLOCK, as lesson 09's did, and reads `x` twice.

### Step 6. On the T4

`.venv-gpu` already has Triton 3.9.0, because its PyTorch requires it. The first launch compiles the kernel, plus a small C launcher built with the machine's C compiler, and caches both in `~/.triton/cache`. Check it on the GPU:

~~~bash
.venv-gpu/bin/python py/check_rms.py --device cuda --op rms_norm_triton
~~~

~~~text
$ .venv-gpu/bin/python py/check_rms.py --device cuda --op rms_norm_triton
rms_norm_triton on cuda: float32  12 cases, largest error 2.00 ulp
rms_norm_triton on cuda: float16  12 cases, largest error 0.87 ulp
rms_norm_triton on cuda: bfloat16 12 cases, largest error 0.68 ulp
~~~

The float32 largest error is 2.00 ulps, against the interpreter's 1.99. Two things could have moved it: the approximate square root and divisions from step 4, and the GPU adding the row in a different order. Between them, they changed almost nothing.

Add it to lesson 09's benchmark, with a row length you can choose. In `py/bench_cuda.py`:

<!-- edit: py/bench_cuda.py -->
~~~python
"""Time RMSNorm on the GPU three ways, and turn each time into bytes per second.
~~~
~~~python
"""Time RMSNorm on the GPU four ways, and turn each time into bytes per second.
~~~

<!-- edit: py/bench_cuda.py -->
~~~python
import statistics

import lab_ops  # noqa: F401  (loads the operators)
import torch
import torch.nn.functional as F

ROWS, N, DTYPE, EPS = 8192, 4096, torch.bfloat16, 1e-5
~~~
~~~python
import argparse
import statistics

import lab_ops  # noqa: F401  (loads the operators)
import rms_triton  # noqa: F401  (registers lab::rms_norm_triton)
import torch
import torch.nn.functional as F

parser = argparse.ArgumentParser()
parser.add_argument("--n", type=int, default=4096, help="row length")
ROWS, N, DTYPE, EPS = 8192, parser.parse_args().n, torch.bfloat16, 1e-5
~~~

<!-- edit: py/bench_cuda.py -->
~~~python
    "lab thread per row": lambda: torch.ops.lab.rms_norm_thread_per_row(x, w, EPS),
~~~
~~~python
    "lab thread per row": lambda: torch.ops.lab.rms_norm_thread_per_row(x, w, EPS),
    "lab triton": lambda: torch.ops.lab.rms_norm_triton(x, w, EPS),
~~~

<!-- run: python3 -m py_compile py/bench_cuda.py -->

Before you run it, write down two predictions. At 4096, Triton should be at least as fast as your block-per-row kernel: it reads `x` once, 16 bytes at a time. At 4100, Triton should lose more than your CUDA kernels, which load 2 bytes at a time whatever the row length.

~~~bash
.venv-gpu/bin/python py/bench_cuda.py
.venv-gpu/bin/python py/bench_cuda.py --n 4100
~~~

~~~text
$ .venv-gpu/bin/python py/bench_cuda.py
Tesla T4: x is 8192 x 4096 bfloat16, at least 134 MB moved per call
  torch F.rms_norm       0.778 ms   172.5 GB/s
  lab block per row      1.456 ms    92.2 GB/s
  lab thread per row    10.916 ms    12.3 GB/s
  lab triton             0.713 ms   188.4 GB/s
$ .venv-gpu/bin/python py/bench_cuda.py --n 4100
Tesla T4: x is 8192 x 4100 bfloat16, at least 134 MB moved per call
  torch F.rms_norm       0.827 ms   162.5 GB/s
  lab block per row      1.503 ms    89.4 GB/s
  lab thread per row     7.191 ms    18.7 GB/s
  lab triton             0.768 ms   174.9 GB/s
~~~

The first prediction holds, and by a lot: 0.71 ms against 1.46, twice as fast.

The second is harder to judge. Triton lost 8% and your block-per-row kernel 3%. That looks like a yes. But in our two earlier sessions, that kernel once lost 23% and once *won* 14%. Lesson 11 showed how much the clock does to it. So a difference of a few percent says nothing here, and we'd call this one not confirmed. What we can say: even with 2-byte loads, twice as many lanes as values, and two more barriers, Triton's kernel stays the fastest of the four. Step 5 looked much worse than it was.

Last, profile it with lesson 11's counters. In `py/profile_rms.py`:

<!-- edit: py/profile_rms.py -->
~~~python
import lab_ops  # noqa: F401  (loads the operators)
~~~
~~~python
import lab_ops  # noqa: F401  (loads the operators)
import rms_triton  # noqa: F401  (registers lab::rms_norm_triton)
~~~

<!-- edit: py/profile_rms.py -->
~~~python
    "thread_per_row": lambda: torch.ops.lab.rms_norm_thread_per_row(x, w, EPS),
~~~
~~~python
    "thread_per_row": lambda: torch.ops.lab.rms_norm_thread_per_row(x, w, EPS),
    "triton": lambda: torch.ops.lab.rms_norm_triton(x, w, EPS),
~~~

and the same two lines in `py/clocks.py`:

<!-- edit: py/clocks.py -->
~~~python
import lab_ops  # noqa: F401  (loads the operators)
~~~
~~~python
import lab_ops  # noqa: F401  (loads the operators)
import rms_triton  # noqa: F401  (registers lab::rms_norm_triton)
~~~

<!-- edit: py/clocks.py -->
~~~python
    "thread_per_row": lambda: torch.ops.lab.rms_norm_thread_per_row(x, w, EPS),
~~~
~~~python
    "thread_per_row": lambda: torch.ops.lab.rms_norm_thread_per_row(x, w, EPS),
    "triton": lambda: torch.ops.lab.rms_norm_triton(x, w, EPS),
~~~

<!-- run: python3 -m py_compile py/profile_rms.py py/clocks.py -->

Predict first. `x` is 8192 × 4096 bfloat16, 67.1 MB, which is 2,097,152 sectors of 32 bytes. Each row also reads all of `w`, the same amount again in total. Your block-per-row kernel reads `x` twice and `w` once: 6,291,456 sectors, at 2 per request. Triton reads each once: 4,194,304 sectors, at 16 per request, so 262,144 requests against 3,145,728. Bytes from device memory should be close to lesson 11's best case, 67.1 MB, since `w` stays in cache.

~~~bash
M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
K='Device 0|__bytes|__t_|Frequency|Cycles  |DRAM Throughput|Compute|Duration|ERR'
ncu --nvtx --nvtx-include "triton/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py | grep -E "$K"
~~~

~~~text
$ M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
$ K='Device 0|__bytes|__t_|Frequency|Cycles  |DRAM Throughput|Compute|Duration|ERR'
$ ncu --nvtx --nvtx-include "triton/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py | grep -E "$K"
  rms_norm_kernel (8192, 1, 1)x(256, 1, 1), Context 1, Stream 7, Device 0, CC 7.5
    dram__bytes_read.sum                                  Mbyte        75.35
    dram__bytes_write.sum                                 Mbyte        74.21
    l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum                  262,144
    l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum       sector    4,194,800
    DRAM Frequency                  Ghz         4.94
    SM Frequency                    Ghz         1.59
    Elapsed Cycles                cycle      901,697
    DRAM Throughput                   %        83.79
    Duration                         us       564.99
    SM Active Cycles              cycle   879,525.15
    Compute (SM) Throughput           %        13.06
~~~

All of it as predicted: 262,144 requests, 16.00 sectors each, and 75 MB read from memory.

Now put it beside your kernel from lesson 11. Both read about the same number of bytes from memory. Triton needs 0.90 million cycles where yours needs 1.19, and gets 84% of the peak bandwidth instead of 64%. Two things are different: twelve times fewer requests, because each one carries 16 bytes a thread, and no second read of `x`. Which of the two matters more? We didn't separate them. You could: write 16-byte loads into your CUDA kernel, or keep the values in registers, one at a time, and measure each.

## Break it

**Divide by the block, not the row.** In `py/rms_triton.py`:

<!-- edit: py/rms_triton.py -->
~~~python
    mean_sq = tl.sum(x * x, axis=0) / n
~~~
~~~python
    mean_sq = tl.sum(x * x, axis=0) / BLOCK  # the padded length, not the row
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_rms.py --op rms_norm_triton | grep -q '^FAIL bfloat16 (3, 7)' -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_rms.py --op rms_norm_triton
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_rms.py --op rms_norm_triton
FAIL float32  (3, 7)       row-major    Mismatched elements: 21 / 21 (100.0%)
FAIL float32  (3, 7)       column-major Mismatched elements: 21 / 21 (100.0%)
FAIL float32  (3, 7)       every other  Mismatched elements: 21 / 21 (100.0%)
rms_norm_triton on cpu: float32  12 cases, largest error 1.99 ulp
FAIL float16  (3, 7)       row-major    Mismatched elements: 21 / 21 (100.0%)
FAIL float16  (3, 7)       column-major Mismatched elements: 21 / 21 (100.0%)
FAIL float16  (3, 7)       every other  Mismatched elements: 21 / 21 (100.0%)
rms_norm_triton on cpu: float16  12 cases, largest error 0.83 ulp
FAIL bfloat16 (3, 7)       row-major    Mismatched elements: 21 / 21 (100.0%)
FAIL bfloat16 (3, 7)       column-major Mismatched elements: 21 / 21 (100.0%)
FAIL bfloat16 (3, 7)       every other  Mismatched elements: 21 / 21 (100.0%)
rms_norm_triton on cpu: bfloat16 12 cases, largest error 0.99 ulp
~~~

The masked-off lanes are zeros, so the sum is still right. The mean divides it by 8 where the row has 7 values, so every value comes out about 7% too large. Only one of the four shapes has a length that isn't a power of two, and only its 9 cases fail. A check that used only 64 and 4096 would have passed this bug. This is why lesson 08's shapes include `(3, 7)`, and why a check for a padded kernel needs a length the padding doesn't divide. Put it back:

<!-- edit: py/rms_triton.py -->
~~~python
    mean_sq = tl.sum(x * x, axis=0) / BLOCK  # the padded length, not the row
~~~
~~~python
    mean_sq = tl.sum(x * x, axis=0) / n
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_rms.py --op rms_norm_triton -->

## Check it

Without a GPU: the interpreter passes all 36 cases. The compile for 4096 gives 8 warps, 16 values a thread, 32 bytes of shared memory, 36 registers, and four `LDG.E.128`. The compile for 4100 falls back to `LDG.E.U16`, and the one for 65536 spills. Dividing by BLOCK fails only the `(3, 7)` cases. On the T4, in lesson 13: the check passes on `cuda`, both benchmark runs are recorded, and the counters are set beside the predictions from step 6, each marked as confirmed or not, and why.

**Explain it:** What is a Triton program, and what does it correspond to in CUDA? Who decides which thread holds which value, and where can you see the decision? Why does the Triton kernel read `x` once when lesson 09's read it twice, and what does that cost? What's the difference between `SHFL.DOWN` and `SHFL.BFLY`, and why does it save a barrier? Why did a row of 4100 values lose the 16-byte loads? What is a register spill? What can the interpreter check, and what can't it? Why can float32 errors on the GPU differ from the interpreter's? Why did dividing by BLOCK pass every power-of-two shape?

**Read.** The Triton tutorials [*Fused Softmax*](https://triton-lang.org/main/getting-started/tutorials/02-fused-softmax.html) and [*Layer Normalization*](https://triton-lang.org/main/getting-started/tutorials/05-layer-norm.html): the second is RMSNorm's sibling, written to loop over long rows. PyTorch's [*Using User-Defined Triton Kernels with torch.compile*](https://docs.pytorch.org/tutorials/recipes/torch_compile_user_defined_triton_kernel_tutorial.html), on `triton_op` and `wrap_triton`. NVIDIA's [*PTX ISA*](https://docs.nvidia.com/cuda/parallel-thread-execution/), on `div` and `sqrt` and their rounding. Philippe Tillet, H. T. Kung and David Cox, [*Triton: An Intermediate Language and Compiler for Tiled Neural Network Computations*](https://doi.org/10.1145/3315508.3329973) (2019).
