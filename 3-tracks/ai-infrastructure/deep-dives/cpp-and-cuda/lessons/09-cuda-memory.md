# 09 CUDA memory

## The problem

Your RMSNorm operator runs on the CPU. A model running on a GPU calls it on the GPU's own memory: thousands of rows, each 4096 values wide, in bfloat16. A CPU kernel can't touch that memory, so the operator needs a CUDA kernel under the `CUDA` dispatch key.

RMSNorm does very little arithmetic for each byte it reads. Per value, it squares and adds, then multiplies twice: about 4 operations for 4 bytes moved (2 read, 2 written). The [linear-algebra guide](../../../../../math/03-linear-algebra/README.md)'s roofline says what that means: the kernel can only be as fast as memory delivers bytes. An NVIDIA T4, the GPU you'll use, does about 8 trillion float32 operations a second, and moves at most 320 GB a second to and from its memory. That's a hundred bytes every time it could do 2,500 operations. So a memory-bound kernel lives or dies by how its threads read memory, and that's what this lesson is about.

You'll write the kernel, read what the compiler made of it without a GPU, and plug it into the operator. Then you'll check it on a T4 against the reference from lesson 08, and time it against a version that reads memory the wrong way.

You don't have to own or rent that T4: Google Colab lends you one in the browser, for free. Lesson 13 sets it up and runs every GPU step of lessons 09 to 12 in one session. So work through these four lessons on your own machine first. The outputs you see under "On the T4" are from our session.

## The mental model

- A kernel launch runs a **grid** of **blocks**. Each block has up to 1024 **threads**, and each block runs on one **SM** (streaming multiprocessor). A GPU has dozens of SMs, and each SM holds several blocks at once.
- An SM runs a block's threads in **warps** of 32. A warp's threads run the same instruction at the same time, each on its own data. When they all load, the hardware gathers their 32 addresses into one memory request.
- **Global memory** is the GPU's DRAM: gigabytes, hundreds of clock cycles away, and read in **32-byte sectors**. If a warp's 32 addresses fall in a few neighbouring sectors, the load is **coalesced**, and every byte fetched is used. If they're scattered, each thread costs a whole sector.
- **Shared memory** is a small, fast memory on each SM. A block's threads share it, and only that block sees it. `__syncthreads()` is a **barrier**: no thread in the block passes it until all of them reach it. Without it, a thread can read shared memory before another has written it.
- **Registers** are each thread's own. A **warp shuffle**, `__shfl_down_sync`, hands a value from one thread's register to another's, inside a warp, without touching memory.
- A **block reduction** adds one value per thread into one total. Each warp adds its 32 values with shuffles, writes its sum to shared memory, waits at a barrier, and then one warp adds up the partial sums.

## The pattern

For a memory-bound kernel: give neighbouring threads neighbouring addresses, read each byte from memory as few times as possible, and judge the speed against bytes moved divided by the memory bandwidth, not against another kernel.

## Build it

### Step 1. A CUDA compiler without a GPU

NVIDIA publishes its CUDA toolchain on PyPI, in parts. You need the compiler, `nvcc`, and the pieces it runs: `nvvm` turns C++ into PTX, NVIDIA's portable assembly, and `ptxas` turns PTX into one GPU's machine code. Pin every part to one CUDA release. `nvcc` doesn't pin the others itself, and a newer `nvvm` writes PTX that this `ptxas` rejects. Create `requirements-cuda-build.txt`:

<!-- file: requirements-cuda-build.txt -->
~~~text
# What cpp_extension needs to compile CUDA, from PyPI. None of it needs a GPU.
# NVIDIA's CUDA 13.4 compiler, to match the CUDA that PyTorch was built with.
# Its parts are separate packages, which it doesn't pin, so pin them too:
# a newer nvvm writes PTX this ptxas can't read.
nvidia-cuda-nvcc==13.4.92
nvidia-nvvm==13.4.92
nvidia-cuda-crt==13.4.92
nvidia-cuda-runtime==13.4.92
# The CUDA C++ headers that CUDA 13.4 ships with (CCCL 3.4.3). cuda_fp16.h
# needs them.
nvidia-cuda-cccl==13.3.4.3.1
# nvdisasm turns a compiled kernel back into the GPU's instructions.
nvidia-cuda-nvdisasm==13.4.92
ninja==1.13.2
~~~

CUDA 13.4 matches the PyTorch you'll use on the T4: `torch.version.cuda` there is `13.4`. Install it into its own environment, `.cuda-tools`, about 330 MB. Add it, and the GPU environment that lesson 13 makes, to `.gitignore`:

<!-- append: .gitignore -->
~~~text
/.cuda-tools/
/.venv-gpu/
~~~

<!-- run: uv venv -q --python 3.12 .cuda-tools && uv pip install -q --python .cuda-tools -r requirements-cuda-build.txt -->

~~~bash
./tools/lab python3 -m venv .cuda-tools
./tools/lab .cuda-tools/bin/pip install -q -r requirements-cuda-build.txt
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
./tools/lab $NV/nvcc --version | tail -2
~~~

~~~text
$ NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
$ ./tools/lab $NV/nvcc --version | tail -2
Cuda compilation tools, release 13.4, V13.4.92
Build cuda_13.4.r13.4/compiler.38855100_0
~~~

### Step 2. The kernel

Create `csrc/rms_norm.cuh`. It's plain CUDA, with no PyTorch in it, so `nvcc` can compile it on its own:

<!-- file: csrc/rms_norm.cuh -->
~~~cpp
// The RMSNorm CUDA kernels. Only CUDA here, no PyTorch, so nvcc can compile
// this file on its own (csrc/inspect.cu). scalar_t is the element type;
// acc_t is the type the arithmetic runs in: float for float, half and
// bfloat16.
#pragma once

constexpr int kWarp = 32;

// Sum v across the 32 threads of a warp. At each step, every thread adds the
// value held by the thread `offset` lanes above it: 16, 8, 4, 2, 1. After
// five steps, lane 0 holds the warp's total. No memory is touched: the
// values move between the threads' registers.
template <typename acc_t>
__device__ acc_t warp_sum(acc_t v) {
    for (int offset = kWarp / 2; offset > 0; offset /= 2) {
        v += __shfl_down_sync(0xffffffffu, v, offset);
    }
    return v;
}

// Sum v across the whole block, and return the total to every thread.
// Needs blockDim.x to be a multiple of 32, so every warp is full.
template <typename acc_t>
__device__ acc_t block_sum(acc_t v) {
    __shared__ acc_t partial[kWarp];  // one slot per warp: at most 1024 / 32
    __shared__ acc_t total;
    const int lane = threadIdx.x % kWarp;
    const int warp = threadIdx.x / kWarp;

    v = warp_sum(v);
    if (lane == 0) {
        partial[warp] = v;
    }
    __syncthreads();  // every warp's partial sum is in shared memory

    if (warp == 0) {
        const int warps = blockDim.x / kWarp;
        v = warp_sum(lane < warps ? partial[lane] : acc_t(0));
        if (lane == 0) {
            total = v;
        }
    }
    __syncthreads();  // the total is in shared memory
    return total;
}

// One block per row. On each pass of a loop, thread t handles element
// t + k * blockDim.x, so the 32 threads of a warp read 32 neighbouring
// values at once: a coalesced read.
template <typename scalar_t, typename acc_t>
__global__ void rms_norm_kernel(const scalar_t* __restrict__ x,
                                const scalar_t* __restrict__ w,
                                scalar_t* __restrict__ y, int n, acc_t eps) {
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;
    scalar_t* yr = y + static_cast<long long>(blockIdx.x) * n;

    acc_t sum = 0;
    for (int i = threadIdx.x; i < n; i += blockDim.x) {
        const acc_t v = static_cast<acc_t>(xr[i]);
        sum += v * v;
    }
    const acc_t scale = acc_t(1) / sqrt(block_sum(sum) / n + eps);

    for (int i = threadIdx.x; i < n; i += blockDim.x) {
        yr[i] = static_cast<scalar_t>(static_cast<acc_t>(xr[i]) * scale *
                                      static_cast<acc_t>(w[i]));
    }
}
~~~

- `__global__` marks a kernel: a function the CPU launches and the GPU runs, once per thread. `__device__` marks a function only GPU code can call.
- `blockIdx.x` is this block's number in the grid, `threadIdx.x` this thread's number in its block, and `blockDim.x` the number of threads per block. The kernel uses one block per row, so `blockIdx.x` picks the row.
- The loops step by `blockDim.x`. On the first pass, thread 0 reads value 0, thread 1 value 1, and so on: a warp reads 32 neighbouring values. With 1024 threads and a 4096-wide row, each thread makes 4 passes.
- `warp_sum`: `__shfl_down_sync(0xffffffffu, v, offset)` returns `v` from the thread `offset` lanes above. The mask says all 32 lanes take part. Halving the offset, 16, 8, 4, 2, 1, leaves lane 0 with the sum of all 32 in five steps.
- `block_sum`: lane 0 of each warp writes its warp's sum to `partial`, in shared memory. The first barrier waits for every warp's write. Warp 0 adds the partial sums, and lane 0 writes the total. The second barrier waits for that, so no thread reads `total` too early. Every thread of the block must reach both barriers, so `block_sum` is called outside any `if`.
- The arithmetic is lesson 08's, in `acc_t`, except for the sum: each thread adds in float, and the shuffles add the threads' sums in a tree, like vLLM. The order differs from the CPU's, so the results can differ in the last bit. Lesson 08's check allows for that.

### Step 3. What nvcc made of it

Templates only become code when they're instantiated. Create `csrc/inspect.cu`, which instantiates the kernel for float, half and bfloat16 with CUDA's own types:

<!-- file: csrc/inspect.cu -->
~~~cpp
// Compiles the kernels in rms_norm.cuh for float, half and bfloat16, without
// PyTorch, so you can see what nvcc makes of them. There's nothing to run.
#include <cuda_bf16.h>
#include <cuda_fp16.h>

#include "rms_norm.cuh"

template __global__ void rms_norm_kernel<float, float>(
    const float*, const float*, float*, int, float);
template __global__ void rms_norm_kernel<__half, float>(
    const __half*, const __half*, __half*, int, float);
template __global__ void rms_norm_kernel<__nv_bfloat16, float>(
    const __nv_bfloat16*, const __nv_bfloat16*, __nv_bfloat16*, int, float);
~~~

Compile it for the T4, whose compute capability is 7.5 (`sm_75`). `-cubin` stops at machine code, since there's nothing to link, and `-Xptxas -v` asks `ptxas` to report what each kernel uses:

<!-- run: mkdir -p build-cuda && .cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin/nvcc -arch=sm_75 -O3 -Xptxas -v -cubin -o build-cuda/inspect.cubin csrc/inspect.cu -->

~~~bash
./tools/lab $NV/nvcc -arch=sm_75 -O3 -Xptxas -v -cubin -o build-cuda/inspect.cubin csrc/inspect.cu 2>&1 | ./tools/lab c++filt | grep -E 'entry|Used'
~~~

~~~text
$ NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
$ ./tools/lab $NV/nvcc -arch=sm_75 -O3 -Xptxas -v -cubin -o build-cuda/inspect.cubin csrc/inspect.cu 2>&1 | ./tools/lab c++filt | grep -E 'entry|Used'
ptxas info    : Compiling entry function 'void rms_norm_kernel<__nv_bfloat16, float>(__nv_bfloat16 const*, __nv_bfloat16 const*, __nv_bfloat16*, int, float)' for 'sm_75'
ptxas info    : Used 14 registers, used 1 barriers, 132 bytes smem, 384 bytes cmem[0]
ptxas info    : Compiling entry function 'void rms_norm_kernel<__half, float>(__half const*, __half const*, __half*, int, float)' for 'sm_75'
ptxas info    : Used 14 registers, used 1 barriers, 132 bytes smem, 384 bytes cmem[0]
ptxas info    : Compiling entry function 'void rms_norm_kernel<float, float>(float const*, float const*, float*, int, float)' for 'sm_75'
ptxas info    : Used 14 registers, used 1 barriers, 132 bytes smem, 384 bytes cmem[0]
~~~

Each kernel uses 14 registers per thread, 1 barrier, and 132 bytes of shared memory: 32 floats of `partial`, 128 bytes, and `total`, 4 more. These numbers decide how many blocks fit on an SM at once, which lesson 11 comes back to.

Now read the machine code. `nvdisasm` disassembles it, `c++filt` turns the mangled names back into C++, and `awk` keeps the bfloat16 kernel. The `grep` keeps the memory, shuffle and barrier instructions, and `sed` stops at the kernel's first unconditional `EXIT`, before the helper functions the compiler added after it:

<!-- run: .cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin/nvdisasm -c build-cuda/inspect.cubin | c++filt | awk '/^[ \t]+\.global/ {on = /rms_norm_kernel<__nv_bfloat16/} on' | grep -E 'LDG|STG|SHFL|STS|LDS|BAR|EXIT' | sed '/^ *\/\*[0-9a-f]*\*\/ *EXIT ;$/q' | grep -c 'SHFL.DOWN' | grep -qx 10 -->

~~~bash
./tools/lab sh -c "$NV/nvdisasm -c build-cuda/inspect.cubin | c++filt" | awk '/^[ \t]+\.global/ {on = /rms_norm_kernel<__nv_bfloat16/} on' | grep -E 'LDG|STG|SHFL|STS|LDS|BAR|EXIT' | sed '/^ *\/\*[0-9a-f]*\*\/ *EXIT ;$/q'
~~~

~~~text
$ NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
$ ./tools/lab sh -c "$NV/nvdisasm -c build-cuda/inspect.cubin | c++filt" | awk '/^[ \t]+\.global/ {on = /rms_norm_kernel<__nv_bfloat16/} on' | grep -E 'LDG|STG|SHFL|STS|LDS|BAR|EXIT' | sed '/^ *\/\*[0-9a-f]*\*\/ *EXIT ;$/q'
        /*0130*/                   LDG.E.U16.CONSTANT.SYS R2, [R2] ;
        /*01a0*/                   SHFL.DOWN PT, R3, R4, 0x10, 0x1f ;
        /*01f0*/                   SHFL.DOWN PT, R2, R3, 0x8, 0x1f ;
        /*0210*/                   SHFL.DOWN PT, R5, R2, 0x4, 0x1f ;
        /*0230*/                   SHFL.DOWN PT, R6, R5, 0x2, 0x1f ;
        /*0250*/                   SHFL.DOWN PT, R7, R6, 0x1, 0x1f ;
        /*0270*/              @!P1 STS [R8.X4], R7 ;
        /*0280*/                   BAR.SYNC 0x0 ;
        /*02e0*/              @!P2 LDS.U R4, [R9.X4] ;
        /*0300*/                   SHFL.DOWN PT, R3, R4, 0x10, 0x1f ;
        /*0320*/                   SHFL.DOWN PT, R2, R3, 0x8, 0x1f ;
        /*0340*/                   SHFL.DOWN PT, R5, R2, 0x4, 0x1f ;
        /*0360*/                   SHFL.DOWN PT, R6, R5, 0x2, 0x1f ;
        /*0380*/                   SHFL.DOWN PT, R7, R6, 0x1, 0x1f ;
        /*03a0*/              @!P1 STS [0x80], R7 ;
        /*03c0*/                   BAR.SYNC 0x0 ;
        /*03d0*/               @P0 EXIT ;
        /*03e0*/                   LDS.U R2, [0x80] ;
        /*06a0*/                   LDG.E.U16.CONSTANT.SYS R7, [R4.64+UR8] ;
        /*06b0*/                   LDG.E.U16.CONSTANT.SYS R2, [R2] ;
        /*07e0*/                   STG.E.U16.SYS [R4.64+UR8], R9 ;
        /*0800*/                   EXIT ;
~~~

This is the kernel as the T4 runs it:

- `LDG.E.U16` is a 2-byte load from global memory. (`CONSTANT` says that nobody writes there while the kernel runs. That's your `const` and `__restrict__`.) The first is the sum loop's: one bfloat16 per thread per pass. The loop's branch instructions aren't shown.
- Five `SHFL.DOWN`, with offsets `0x10`, `0x8`, `0x4`, `0x2`, `0x1`: `warp_sum`, unrolled.
- `@!P1 STS`: a store to shared memory, done only by threads where predicate `P1` is false, lane 0. That's `partial[warp] = v`. `BAR.SYNC` is the `__syncthreads()`.
- Warp 0 loads the partial sums with `LDS.U` and shuffles again. `STS [0x80]` writes `total` at byte 128 of shared memory, right after the 32 floats of `partial`. Then the second barrier.
- `@P0 EXIT`: a thread with no values left to write, past the end of a short row, leaves here. The rest load `total` with `LDS.U R2, [0x80]`.
- In the output loop, two `LDG.E.U16`, a value of `x` and one of `w`, and `STG.E.U16` stores the result.

### Step 4. The operator, on CUDA

Both kernels need the same argument checks. Move them into a header, so the two can't drift apart. Create `csrc/rms_norm_checks.h`. It adds one check the CPU kernel didn't need, that `x` and `w` are on the same device:

<!-- file: csrc/rms_norm_checks.h -->
~~~cpp
// The argument checks every lab::rms_norm kernel makes, CPU and CUDA alike.
#pragma once

#include <ATen/core/Tensor.h>
#include <c10/util/Exception.h>

inline void check_rms_norm_args(const at::Tensor& x, const at::Tensor& w, double eps) {
    TORCH_CHECK(x.dim() >= 1, "rms_norm: x must have at least one dimension");
    const int64_t n = x.size(-1);
    TORCH_CHECK(n > 0, "rms_norm: x's last dimension is empty");
    TORCH_CHECK(w.dim() == 1 && w.size(0) == n, "rms_norm: w must have shape [",
                n, "], got ", w.sizes());
    TORCH_CHECK(w.scalar_type() == x.scalar_type(), "rms_norm: x is ",
                x.scalar_type(), " but w is ", w.scalar_type());
    TORCH_CHECK(w.device() == x.device(), "rms_norm: x is on ", x.device(),
                " but w is on ", w.device());
    TORCH_CHECK(eps >= 0.0, "rms_norm: eps must not be negative, got ", eps);
}
~~~

In `csrc/rms_norm_op.cpp`, include it:

<!-- edit: csrc/rms_norm_op.cpp -->
~~~cpp
#include <cmath>

namespace {
~~~
~~~cpp
#include <cmath>

#include "rms_norm_checks.h"

namespace {
~~~

and call it in place of the checks:

<!-- edit: csrc/rms_norm_op.cpp -->
~~~cpp
    TORCH_CHECK(x.dim() >= 1, "rms_norm: x must have at least one dimension");
    const int64_t n = x.size(-1);
    TORCH_CHECK(n > 0, "rms_norm: x's last dimension is empty");
    TORCH_CHECK(w.dim() == 1 && w.size(0) == n, "rms_norm: w must have shape [",
                n, "], got ", w.sizes());
    TORCH_CHECK(w.scalar_type() == x.scalar_type(), "rms_norm: x is ",
                x.scalar_type(), " but w is ", w.scalar_type());
    TORCH_CHECK(eps >= 0.0, "rms_norm: eps must not be negative, got ", eps);
~~~
~~~cpp
    check_rms_norm_args(x, w, eps);
    const int64_t n = x.size(-1);
~~~

Create `csrc/rms_norm_cuda.cu`, the CUDA kernel's half of the operator:

<!-- file: csrc/rms_norm_cuda.cu -->
~~~cpp
// The CUDA kernel for lab::rms_norm, filed under the CUDA dispatch key. The
// schema is in rms_norm_op.cpp; Python calls the same operator either way.
#include <ATen/Dispatch.h>
#include <ATen/OpMathType.h>
#include <ATen/cuda/CUDAContext.h>
#include <ATen/ops/empty_like.h>
#include <c10/cuda/CUDAException.h>
#include <c10/cuda/CUDAGuard.h>
#include <torch/library.h>

#include <algorithm>
#include <limits>

#include "rms_norm.cuh"
#include "rms_norm_checks.h"

namespace {

at::Tensor rms_norm_cuda(const at::Tensor& x, const at::Tensor& w, double eps) {
    check_rms_norm_args(x, w, eps);
    const int64_t n = x.size(-1);
    TORCH_CHECK(n <= std::numeric_limits<int>::max(), "rms_norm: rows too long");

    // Run on x's GPU, whichever is current.
    const c10::cuda::CUDAGuard guard(x.device());
    const at::Tensor xc = x.contiguous();
    const at::Tensor wc = w.contiguous();
    at::Tensor y = at::empty_like(xc);
    const int64_t rows = xc.numel() / n;
    if (rows == 0) {
        return y;  // a launch with zero blocks is an error, not a no-op
    }

    // One block per row, with enough threads for one pass over the row, in
    // whole warps, at most 1024.
    const int threads = static_cast<int>(std::min<int64_t>(1024, (n + kWarp - 1) / kWarp * kWarp));
    const cudaStream_t stream = at::cuda::getCurrentCUDAStream();

    AT_DISPATCH_FLOATING_TYPES_AND2(
        at::kHalf, at::kBFloat16, x.scalar_type(), "rms_norm_cuda", [&] {
            using acc_t = at::opmath_type<scalar_t>;
            rms_norm_kernel<scalar_t, acc_t><<<rows, threads, 0, stream>>>(
                xc.const_data_ptr<scalar_t>(), wc.const_data_ptr<scalar_t>(),
                y.mutable_data_ptr<scalar_t>(), static_cast<int>(n),
                static_cast<acc_t>(eps));
            // The launch itself can fail, for example with a bad block size.
            C10_CUDA_KERNEL_LAUNCH_CHECK();
        });
    return y;
}

}  // namespace

TORCH_LIBRARY_IMPL(lab, CUDA, m) {
    m.impl("rms_norm", &rms_norm_cuda);
}
~~~

- `<<<rows, threads, 0, stream>>>` is a kernel launch: `rows` blocks of `threads` threads, 0 bytes of extra shared memory, on PyTorch's current CUDA stream. A launch only queues the kernel. The CPU carries on at once. Lesson 10 is about what that means for errors.
- `threads` rounds the row length up to whole warps, at most 1024, because `block_sum` needs full warps.
- `rows == 0` returns early. A launch with zero blocks is an invalid configuration, an error, not a launch that does nothing. Lesson 08's gate checks zero rows on the CPU. The CUDA kernel would have failed it.
- `CUDAGuard` makes `x`'s GPU the current one while the function runs, on a machine with more than one.

In `py/lab_ops.py`, build the `.cu` file too when PyTorch is built for CUDA. The CPU-only PyTorch in `.venv` has no CUDA headers or libraries to build it with, so there nothing changes:

<!-- edit: py/lab_ops.py -->
~~~python
load(
    name="lab_ops",
    sources=[str(ROOT / "csrc/rms_norm_op.cpp")],
    extra_cflags=["-O2", "-g"],
    build_directory=str(BUILD),
    is_python_module=False,
)
~~~
~~~python
SOURCES = [ROOT / "csrc/rms_norm_op.cpp"]
LDFLAGS = []
# A PyTorch built for CUDA also gets the CUDA kernel. The CPU-only PyTorch has
# no CUDA headers or libraries to build it with.
if torch.version.cuda:
    from torch.utils.cpp_extension import CUDA_HOME

    SOURCES.append(ROOT / "csrc/rms_norm_cuda.cu")
    # The linker looks for libcudart.so. NVIDIA's wheels ship only
    # libcudart.so.13, the name programs load at run time, so give the linker
    # the name it wants, in a directory of our own.
    cudart = Path(CUDA_HOME) / "lib" / f"libcudart.so.{torch.version.cuda.split('.')[0]}"
    if cudart.exists() and not (cudart.parent / "libcudart.so").exists():
        link_dir = BUILD / "link"
        link_dir.mkdir(exist_ok=True)
        if not (link_dir / "libcudart.so").is_symlink():
            (link_dir / "libcudart.so").symlink_to(cudart)
        LDFLAGS.append(f"-L{link_dir}")

load(
    name="lab_ops",
    sources=[str(s) for s in SOURCES],
    extra_cflags=["-O2", "-g"],
    extra_cuda_cflags=["-O3", "-lineinfo"],
    extra_ldflags=LDFLAGS,
    build_directory=str(BUILD),
    is_python_module=False,
)
~~~

`-lineinfo` keeps the source line of each instruction, without slowing the kernel down, for lesson 10's sanitizer and lesson 11's profiler.

The link step needs one more thing. `-lcudart` makes the linker look for a file named `libcudart.so`. A CUDA toolkit installed from NVIDIA's packages has that name, as a link to the real library. The pip wheels lesson 13 installs ship only `libcudart.so.13`, the name a program asks for when it loads (its *soname*: run `readelf -d` on the built `lab_ops.so` and it lists `libcudart.so.13` as `NEEDED`). So `lab_ops.py` makes `build-ext/link/libcudart.so`, a symbolic link to the real file, and points the linker there with `-L`. Without it, the build ends with `cannot find -lcudart`.

`CUDA_HOME` tells PyTorch where `nvcc` and the CUDA headers are. Lesson 13 sets it to the wheels' directory. It also sets `TORCH_CUDA_ARCH_LIST` to the GPU's architecture, `7.5` for the T4, so the kernel is compiled for that one and no other.

`py/check_rms.py` needs to run on the GPU too, and to check any operator by name. In `py/check_rms.py`, add arguments:

<!-- edit: py/check_rms.py -->
~~~python
import sys

import torch
from lab_ops import rms_norm
from rms_ref import rms_norm_ref
~~~
~~~python
import argparse
import sys

import lab_ops  # noqa: F401  (loads the operators)
import torch
from rms_ref import rms_norm_ref

parser = argparse.ArgumentParser()
parser.add_argument("--device", default="cpu")
parser.add_argument("--op", default="rms_norm", help="an operator in torch.ops.lab")
args = parser.parse_args()
op = getattr(torch.ops.lab, args.op)
~~~

Make the tensors on that device. Moving a tensor with `.to(device)` would pack it and lose the layouts:

<!-- edit: py/check_rms.py -->
~~~python
    x = torch.randn(shape).to(dtype)
~~~
~~~python
    x = torch.randn(shape, device=args.device).to(dtype)
~~~

<!-- edit: py/check_rms.py -->
~~~python
    yield "every other", torch.randn(*shape[:-1], 2 * shape[-1]).to(dtype)[..., ::2]
~~~
~~~python
    yield "every other", torch.randn(*shape[:-1], 2 * shape[-1], device=args.device).to(dtype)[..., ::2]
~~~

<!-- edit: py/check_rms.py -->
~~~python
        w = torch.randn(shape[-1]).to(dtype)
~~~
~~~python
        w = torch.randn(shape[-1], device=args.device).to(dtype)
~~~

Then call the chosen operator, and say which one ran:

<!-- edit: py/check_rms.py -->
~~~python
            y, ref = rms_norm(x, w, EPS), rms_norm_ref(x, w, EPS)
~~~
~~~python
            y, ref = op(x, w, EPS), rms_norm_ref(x, w, EPS)
~~~

<!-- edit: py/check_rms.py -->
~~~python
    print(f"{str(dtype)[6:]:8} {cases} cases, largest error {worst:.2f} ulp")
~~~
~~~python
    print(f"{args.op} on {args.device}: {str(dtype)[6:]:8} {cases} cases, largest error {worst:.2f} ulp")
~~~

On your machine, nothing has changed for the CPU. Check it, and run the gate, which now has a header to copy along with your source:

<!-- run: .venv/bin/python py/check_rms.py && bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda/gate/run.sh" "$PWD" -->

~~~bash
./tools/lab .venv/bin/python py/check_rms.py
./tools/lab bash "$blueprint/3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda/gate/run.sh" "$PWD"
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_rms.py
rms_norm on cpu: float32  12 cases, largest error 1.98 ulp
rms_norm on cpu: float16  12 cases, largest error 0.84 ulp
rms_norm on cpu: bfloat16 12 cases, largest error 0.00 ulp
$ ./tools/lab bash "$blueprint/3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda/gate/run.sh" "$PWD"
values: 144 cases across 3 dtypes, 6 shapes, 4 layouts, 2 eps
edges: no aliasing, all-zero rows, zero rows, same result on 1 and 4 threads
errors: 6 bad calls raise RuntimeError
negative control: caught a kernel that ignores strides (60 failures)
~~~

### Step 5. On the T4: check it

The rest of this lesson runs on the T4. Lesson 13 sets up the session: it copies the lab over, and creates `.venv-gpu` from two files. Create them now. `requirements-gpu.txt` is the same PyTorch, built for CUDA 13.4:

<!-- file: requirements-gpu.txt -->
~~~text
# The GPU lessons' PyTorch: the same release as requirements.txt, built for
# CUDA 13.4. Its CUDA libraries come with it as nvidia-* packages.
--index-url https://download.pytorch.org/whl/cu134
torch==2.15.0+cu134
numpy==2.5.4
~~~

`requirements-cuda-build.txt` comes from PyPI, and the PyTorch packages from PyTorch's own index, so lesson 13 installs them with two commands, one index each. A package name looked up on two indexes at once is how dependency-confusion attacks work.

Write down what the GPU is. Create `py/gpu_info.py`:

<!-- file: py/gpu_info.py -->
~~~python
"""What this GPU is, in the numbers that matter for a kernel."""
import torch

p = torch.cuda.get_device_properties(0)
print(f"{p.name}, compute capability {p.major}.{p.minor}")
print(f"  {p.multi_processor_count} SMs, {p.max_threads_per_multi_processor} threads per SM, "
      f"warps of {p.warp_size}")
print(f"  {p.total_memory / 2**30:.1f} GiB of device memory, {p.L2_cache_size / 2**20:.0f} MiB of L2 cache")
print(f"  {p.shared_memory_per_block / 1024:.0f} KiB of shared memory per block by default, "
      f"{p.shared_memory_per_multiprocessor / 1024:.0f} KiB per SM")
~~~

On the T4, in the lab directory:

~~~bash
.venv-gpu/bin/python py/gpu_info.py
~~~

~~~text
$ .venv-gpu/bin/python py/gpu_info.py
Tesla T4, compute capability 7.5
  40 SMs, 1024 threads per SM, warps of 32
  14.6 GiB of device memory, 4 MiB of L2 cache
  48 KiB of shared memory per block by default, 64 KiB per SM
~~~

Then build the extension with its CUDA kernel, and run lesson 08's check on the GPU. The first import compiles both files:

~~~bash
.venv-gpu/bin/python py/check_rms.py --device cuda
~~~

~~~text
$ .venv-gpu/bin/python py/check_rms.py --device cuda
rms_norm on cuda: float32  12 cases, largest error 1.86 ulp
rms_norm on cuda: float16  12 cases, largest error 0.94 ulp
rms_norm on cuda: bfloat16 12 cases, largest error 0.68 ulp
~~~

The bar is the same as on the CPU: `torch.testing.assert_close` against the float64 reference, across three dtypes, four shapes and three layouts. The errors can differ from the CPU's in the last ulp, since the GPU adds in a different order.

### Step 6. On the T4: how fast

Create `py/bench_cuda.py`. It times one large call, 8192 rows of 4096 bfloat16 values, about the activations of a long prompt in a model with 4096-wide layers. It compares yours with PyTorch's own `F.rms_norm`. Timing uses CUDA events, which the GPU records when it reaches them in its queue, so it doesn't matter when Python looks. It isn't the kernel's time alone, though. The GPU has nothing else to do, so it reaches the first event at once, and then waits for the launch behind it. Lesson 11's tools show how much that adds:

<!-- file: py/bench_cuda.py -->
~~~python
"""Time RMSNorm on the GPU three ways, and turn each time into bytes per second.

RMSNorm reads each input value once and writes each output value once, so the
least memory traffic it can need is about 2 * x's size (the weight is small).
Bytes divided by time gives a rate to put beside the GPU's memory bandwidth.
"""
import statistics

import lab_ops  # noqa: F401  (loads the operators)
import torch
import torch.nn.functional as F

ROWS, N, DTYPE, EPS = 8192, 4096, torch.bfloat16, 1e-5

x = torch.randn(ROWS, N, device="cuda", dtype=DTYPE)
w = torch.randn(N, device="cuda", dtype=DTYPE)
size = x.element_size()
moved = (2 * ROWS * N + N) * size

candidates = {
    "torch F.rms_norm": lambda: F.rms_norm(x, (N,), w, EPS),
    "lab block per row": lambda: torch.ops.lab.rms_norm(x, w, EPS),
    "lab thread per row": lambda: torch.ops.lab.rms_norm_thread_per_row(x, w, EPS),
}

print(f"{torch.cuda.get_device_name()}: x is {ROWS} x {N} {str(DTYPE)[6:]}, "
      f"at least {moved / 1e6:.0f} MB moved per call")
for name, call in candidates.items():
    for _ in range(3):  # warm up: the first calls pay for one-off setup
        call()
    times = []
    for _ in range(20):
        start = torch.cuda.Event(enable_timing=True)
        end = torch.cuda.Event(enable_timing=True)
        start.record()
        call()
        end.record()
        end.synchronize()  # wait for the GPU, not just for the launch
        times.append(start.elapsed_time(end) / 1e3)  # milliseconds to seconds
    t = statistics.median(times)
    print(f"  {name:20} {t * 1e3:7.3f} ms  {moved / t / 1e9:6.1f} GB/s")
~~~

~~~bash
.venv-gpu/bin/python py/bench_cuda.py
~~~

~~~text
$ .venv-gpu/bin/python py/bench_cuda.py
Tesla T4: x is 8192 x 4096 bfloat16, at least 134 MB moved per call
  torch F.rms_norm       0.791 ms   169.8 GB/s
  lab block per row      1.470 ms    91.3 GB/s
  lab thread per row     9.708 ms    13.8 GB/s
  lab triton             0.691 ms   194.2 GB/s
~~~

(The last row is lesson 12's kernel. The session runs your code as it is after lesson 12.)

Compare each rate with the T4's 320 GB/s. The rate counts the least traffic RMSNorm needs, x read once and y written once. We'd predicted that this kernel would get past half of the peak, 160 GB/s. It didn't: 91. PyTorch's own got 170. Your kernel reads each row twice, once to sum it and once to scale it. The second read can come from cache, since the block read the same 8 KB moments before. But does it? And if it does, what else costs the time? A benchmark can't say. Lesson 11 takes this number apart.

## Break it

**One thread per row.** The CPU kernel gives each thread a row. Do the same on the GPU, and keep it beside the first one, as a second operator. Add to the end of `csrc/rms_norm.cuh`:

<!-- append: csrc/rms_norm.cuh -->
~~~cpp
// One thread per row: thread r of the grid does all of row r on its own. On
// each pass, the 32 threads of a warp read from 32 different rows, n values
// apart: an uncoalesced read.
template <typename scalar_t, typename acc_t>
__global__ void rms_norm_thread_per_row_kernel(const scalar_t* __restrict__ x,
                                               const scalar_t* __restrict__ w,
                                               scalar_t* __restrict__ y, int n,
                                               long long rows, acc_t eps) {
    const long long r = static_cast<long long>(blockIdx.x) * blockDim.x + threadIdx.x;
    if (r >= rows) {
        return;  // the last block is partial
    }
    const scalar_t* xr = x + r * n;
    scalar_t* yr = y + r * n;

    acc_t sum = 0;
    for (int i = 0; i < n; ++i) {
        const acc_t v = static_cast<acc_t>(xr[i]);
        sum += v * v;
    }
    const acc_t scale = acc_t(1) / sqrt(sum / n + eps);

    for (int i = 0; i < n; ++i) {
        yr[i] = static_cast<scalar_t>(static_cast<acc_t>(xr[i]) * scale *
                                      static_cast<acc_t>(w[i]));
    }
}
~~~

Add its bfloat16 instantiation to the end of `csrc/inspect.cu`:

<!-- append: csrc/inspect.cu -->
~~~cpp
template __global__ void rms_norm_thread_per_row_kernel<__nv_bfloat16, float>(
    const __nv_bfloat16*, const __nv_bfloat16*, __nv_bfloat16*, int, long long, float);
~~~

In `csrc/rms_norm_cuda.cu`, add its host function, its schema and its registration:

<!-- edit: csrc/rms_norm_cuda.cu -->
~~~cpp
}  // namespace

TORCH_LIBRARY_IMPL(lab, CUDA, m) {
    m.impl("rms_norm", &rms_norm_cuda);
}
~~~
~~~cpp
// The same operator, one thread per row, to compare against.
at::Tensor rms_norm_thread_per_row_cuda(const at::Tensor& x, const at::Tensor& w,
                                        double eps) {
    check_rms_norm_args(x, w, eps);
    const int64_t n = x.size(-1);
    TORCH_CHECK(n <= std::numeric_limits<int>::max(), "rms_norm: rows too long");

    const c10::cuda::CUDAGuard guard(x.device());
    const at::Tensor xc = x.contiguous();
    const at::Tensor wc = w.contiguous();
    at::Tensor y = at::empty_like(xc);
    const int64_t rows = xc.numel() / n;
    if (rows == 0) {
        return y;
    }

    const int threads = 256;
    const int64_t blocks = (rows + threads - 1) / threads;
    const cudaStream_t stream = at::cuda::getCurrentCUDAStream();

    AT_DISPATCH_FLOATING_TYPES_AND2(
        at::kHalf, at::kBFloat16, x.scalar_type(), "rms_norm_thread_per_row_cuda", [&] {
            using acc_t = at::opmath_type<scalar_t>;
            rms_norm_thread_per_row_kernel<scalar_t, acc_t><<<blocks, threads, 0, stream>>>(
                xc.const_data_ptr<scalar_t>(), wc.const_data_ptr<scalar_t>(),
                y.mutable_data_ptr<scalar_t>(), static_cast<int>(n), rows,
                static_cast<acc_t>(eps));
            C10_CUDA_KERNEL_LAUNCH_CHECK();
        });
    return y;
}

}  // namespace

// A second schema in the lab namespace. TORCH_LIBRARY may appear only once
// per namespace; FRAGMENT adds to it from another file.
TORCH_LIBRARY_FRAGMENT(lab, m) {
    m.def("rms_norm_thread_per_row(Tensor x, Tensor w, float eps) -> Tensor");
}

TORCH_LIBRARY_IMPL(lab, CUDA, m) {
    m.impl("rms_norm", &rms_norm_cuda);
    m.impl("rms_norm_thread_per_row", &rms_norm_thread_per_row_cuda);
}
~~~

vLLM registers its operators the same way, with `STABLE_TORCH_LIBRARY_FRAGMENT`, in lesson 08's `torch_bindings.cpp`.

It's the same arithmetic, so it computes the same answer. The difference is in how its loads look to memory. Without a GPU, compile it and count. Create `py/sectors.py`. It works out which 32-byte sectors one warp's load touches, for each kernel:

<!-- file: py/sectors.py -->
~~~python
"""Count the 32-byte sectors of memory that one warp's load touches.

A GPU's memory system moves data in 32-byte sectors. When a warp's 32 threads
each load one value, the hardware gathers the addresses and fetches every
sector that any of them falls in, whole.
"""

SECTOR = 32
WARP = 32
N = 4096  # values per row


def sectors(addresses):
    return len({a // SECTOR for a in addresses})


for dtype, size in (("float32", 4), ("bfloat16", 2)):
    # Block per row: thread t of the warp reads value t of the row.
    block = [t * size for t in range(WARP)]
    # Thread per row: thread t reads value 0 of row t, N values further on.
    thread = [t * N * size for t in range(WARP)]
    used = WARP * size
    print(f"{dtype}: one warp loads {used} bytes")
    for name, addresses in (("block per row", block), ("thread per row", thread)):
        s = sectors(addresses)
        print(f"  {name:15} {s:2} sectors, {s * SECTOR:4} bytes fetched, {used / (s * SECTOR):5.1%} of them used")
~~~

<!-- run: python3 py/sectors.py && .cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin/nvcc -arch=sm_75 -O3 -Xptxas -v -cubin -o build-cuda/inspect.cubin csrc/inspect.cu -->

~~~bash
./tools/lab python3 py/sectors.py
./tools/lab $NV/nvcc -arch=sm_75 -O3 -Xptxas -v -cubin -o build-cuda/inspect.cubin csrc/inspect.cu 2>&1 | ./tools/lab c++filt | grep -A3 'entry.*thread_per_row' | grep -E 'entry|Used'
~~~

~~~text
$ NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
$ ./tools/lab python3 py/sectors.py
float32: one warp loads 128 bytes
  block per row    4 sectors,  128 bytes fetched, 100.0% of them used
  thread per row  32 sectors, 1024 bytes fetched, 12.5% of them used
bfloat16: one warp loads 64 bytes
  block per row    2 sectors,   64 bytes fetched, 100.0% of them used
  thread per row  32 sectors, 1024 bytes fetched,  6.2% of them used
$ ./tools/lab $NV/nvcc -arch=sm_75 -O3 -Xptxas -v -cubin -o build-cuda/inspect.cubin csrc/inspect.cu 2>&1 | ./tools/lab c++filt | grep -A3 'entry.*thread_per_row' | grep -E 'entry|Used'
ptxas info    : Compiling entry function 'void rms_norm_thread_per_row_kernel<__nv_bfloat16, float>(__nv_bfloat16 const*, __nv_bfloat16 const*, __nv_bfloat16*, int, long long, float)' for 'sm_75'
ptxas info    : Used 27 registers, used 0 barriers, 396 bytes cmem[0]
~~~

- One block per row: a warp's 32 loads are 32 neighbouring values, in 2 sectors for bfloat16. Every byte fetched is used.
- One thread per row: the 32 loads are 8 KB apart, one per sector. The warp fetches 1024 bytes to use 64 of them. The other 30 bytes in each sector are the row's next values, which the thread needs on its next passes. They're only still there if they stay in cache until then, with every other thread's sectors competing for the same cache.
- `ptxas` reports 27 registers and no barriers. The threads don't need each other here. The registers hold the results of several loads at once, because the compiler unrolled the row loop.

On the T4, check that it gives the right answer, then time it:

~~~bash
.venv-gpu/bin/python py/check_rms.py --device cuda --op rms_norm_thread_per_row
.venv-gpu/bin/python py/bench_cuda.py
~~~

~~~text
$ .venv-gpu/bin/python py/check_rms.py --device cuda --op rms_norm_thread_per_row
rms_norm_thread_per_row on cuda: float32  12 cases, largest error 8.37 ulp
rms_norm_thread_per_row on cuda: float16  12 cases, largest error 0.99 ulp
rms_norm_thread_per_row on cuda: bfloat16 12 cases, largest error 1.00 ulp
$ .venv-gpu/bin/python py/bench_cuda.py
Tesla T4: x is 8192 x 4096 bfloat16, at least 134 MB moved per call
  torch F.rms_norm       0.790 ms   170.0 GB/s
  lab block per row      1.470 ms    91.3 GB/s
  lab thread per row    11.175 ms    12.0 GB/s
  lab triton             0.690 ms   194.4 GB/s
~~~

It passes, and it's more than seven times slower than one block per row. Its error on float32 is larger, 8.37 ulp against 1.86: one thread adds up a whole row, one value after the other, where the block adds in a tree. (We ran the benchmark several times, in three sessions. This kernel took between 5 and 12 ms, and the others moved by up to a fifth. So believe the large differences, and not the small ones.)

A correct kernel can still be slow: a value check can't tell them apart, and only the clock can. Keep both kernels. Lesson 11's profiler shows where the thread-per-row kernel's time goes.

## Check it

`csrc/inspect.cu` compiles for `sm_75`, the block kernel uses 1 barrier and 132 bytes of shared memory, and its machine code has ten `SHFL.DOWN`. `py/check_rms.py` and the gate still pass on the CPU. On the T4, in lesson 13: `py/check_rms.py --device cuda` passes for both operators, and `py/bench_cuda.py` records a rate for each.

**Explain it:** What are a grid, a block, a warp and an SM? Why is RMSNorm limited by memory, not arithmetic? What is a 32-byte sector, and what makes a warp's load coalesced? How does `warp_sum` add 32 values in five steps without memory? Why does `block_sum` need two barriers, and why must every thread reach them? What do `LDG`, `SHFL.DOWN`, `STS`, `BAR.SYNC` and `LDS` do? Why is a launch with zero blocks handled before the launch? Why does the thread-per-row kernel fetch 1024 bytes to use 64? Why can't a value check catch a slow kernel?

**Read.** NVIDIA's *CUDA Programming Guide*: the [programming model](https://docs.nvidia.com/cuda/cuda-programming-guide/01-introduction/programming-model.html), and in the [language extensions](https://docs.nvidia.com/cuda/cuda-programming-guide/05-appendices/cpp-language-extensions.html) the parts on shared memory and warp shuffle functions. NVIDIA's [*CUDA C++ Best Practices Guide*](https://docs.nvidia.com/cuda/cuda-c-best-practices-guide/), on coalesced access to global memory. The [*CUDA Binary Utilities*](https://docs.nvidia.com/cuda/cuda-binary-utilities/) guide, for `nvdisasm` and the instruction set. NVIDIA's [T4 page](https://www.nvidia.com/en-us/data-center/tesla-t4/), for its bandwidth.
