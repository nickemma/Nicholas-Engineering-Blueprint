# 10 Streams, late errors and the sanitizer

## The problem

When a CUDA kernel goes wrong, Python's traceback usually blames the wrong line. The kernel ran after the call that launched it had already returned, so the error turns up at whatever line next waited for the GPU. Some errors also break the process's GPU state for good: every CUDA call after them fails, including ones that have nothing to do with the bug. And some bugs, like a missing barrier, fail no check at all, because they only go wrong when the timing between threads goes wrong.

This lesson plants two real bugs in your kernel and finds each with the tool made for it. First you'll read how PyTorch reports CUDA errors, and install NVIDIA's sanitizer, without a GPU. The hunts themselves run on the T4.

## The mental model

- A **stream** is a queue of GPU work. A launch, a copy or an event goes on the end of a stream, and the GPU runs each stream's work in order. Work on different streams can overlap. PyTorch keeps a current stream for each GPU, and lesson 09's launcher uses it, so your kernel runs in order with the PyTorch operations around it.
- A **launch returns once the work is queued**. The CPU only learns what happened when it waits: `torch.cuda.synchronize()`, an event's `synchronize()`, or any call that needs a result on the CPU, like `.item()`, `.cpu()` or `print`.
- **Launch errors**, like too many threads per block or zero blocks, are known at the launch. `cudaGetLastError()` returns them, and `C10_CUDA_KERNEL_LAUNCH_CHECK()` turns them into an exception on the launch's own line.
- **Execution errors**, like an illegal memory access, happen while the kernel runs, after its launch has returned. The next call that waits reports them, on a different line. They're **sticky**: the process's CUDA context is broken, and every later CUDA call fails. Only a new process gets a working GPU back.
- `CUDA_LAUNCH_BLOCKING=1` makes every launch wait for its kernel to finish, so an execution error is reported at its own launch. It's slow, and only for debugging.
- **compute-sanitizer** runs a program with every kernel instrumented. `memcheck` reports out-of-bounds and misaligned accesses, with the file and line if the kernel was built with `-lineinfo`. `racecheck` reports shared-memory accesses by two threads with no barrier between them. Kernels run tens of times slower under it.
- PyTorch's **caching allocator** asks CUDA for large blocks of memory and hands out tensors from inside them. A read past the end of a tensor that stays inside its block isn't out of bounds as far as CUDA can tell. `PYTORCH_NO_CUDA_MEMORY_CACHING=1` gives each tensor its own allocation, so the sanitizer sees each tensor's edges.

## The pattern

When a CUDA error blames an innocent line, run it again with `CUDA_LAUNCH_BLOCKING=1` to find the kernel, then under `compute-sanitizer --tool memcheck` to find the line. Run `racecheck` on every kernel that uses shared memory, even one whose values check out.

## Build it

### Step 1. How PyTorch reports a CUDA error

Lesson 09's launcher ends with `C10_CUDA_KERNEL_LAUNCH_CHECK()`. Read what it is, and what PyTorch adds to the message for each kind of error. The macro is in your wheel's headers. The `.cpp` files come from the commit your wheel was built from:

~~~bash
I=.venv/lib/python3.12/site-packages/torch/include
grep -n -B3 'define C10_CUDA_KERNEL_LAUNCH_CHECK' $I/c10/cuda/CUDAException.h
V=$(./tools/lab .venv/bin/python -c "import torch; print(torch.version.git_version)")
for f in CUDAException.cpp CUDAMiscFunctions.cpp; do curl -sfL -o third_party/pytorch/$f https://raw.githubusercontent.com/pytorch/pytorch/$V/c10/cuda/$f; done
sed -n '135,147p;157,160p' third_party/pytorch/CUDAException.cpp
sed -n '33,37p;92,103p' third_party/pytorch/CUDAMiscFunctions.cpp
~~~

~~~text
$ I=.venv/lib/python3.12/site-packages/torch/include
$ grep -n -B3 'define C10_CUDA_KERNEL_LAUNCH_CHECK' $I/c10/cuda/CUDAException.h
83-// This should be used directly after every kernel launch to ensure
84-// the launch happened correctly and provide an early, close-to-source
85-// diagnostic if it didn't.
86:#define C10_CUDA_KERNEL_LAUNCH_CHECK() C10_CUDA_CHECK(cudaGetLastError())
$ V=$(./tools/lab .venv/bin/python -c "import torch; print(torch.version.git_version)")
$ for f in CUDAException.cpp CUDAMiscFunctions.cpp; do curl -sfL -o third_party/pytorch/$f https://raw.githubusercontent.com/pytorch/pytorch/$V/c10/cuda/$f; done
$ sed -n '135,147p;157,160p' third_party/pytorch/CUDAException.cpp
  if (C10_LIKELY(cuda_error == cudaSuccess && !cuda_kernel_failure)) {
    return;
  }

  [[maybe_unused]] auto error_unused = cudaGetLastError();

  std::string check_message;
#ifndef STRIP_ERROR_MESSAGES
  check_message.append("CUDA error: ");
  const char* error_string = cudaGetErrorString(cuda_error);
  check_message.append(error_string);
  check_message.append(c10::cuda::get_cuda_error_help(cuda_error));
  check_message.append(c10::cuda::get_cuda_async_error_suffix(cuda_error));
  throw c10::AcceleratorError(
      {.function = function_name, .file = filename, .line = line_number},
      err,
      std::move(check_message));
$ sed -n '33,37p;92,103p' third_party/pytorch/CUDAMiscFunctions.cpp
const char* get_cuda_blocking_message() noexcept {
  static const char* default_message =
      "\nCUDA kernel errors might be asynchronously reported at some"
      " other API call, so the stacktrace below might be incorrect."
      "\nFor debugging consider passing CUDA_LAUNCH_BLOCKING=1";
const char* get_cuda_async_error_suffix(cudaError_t error) noexcept {
  switch (error) {
    case cudaErrorLaunchFailure:
    case cudaErrorIllegalAddress:
    case cudaErrorAssert:
#ifndef USE_ROCM
    case cudaErrorIllegalInstruction:
    case cudaErrorMisalignedAddress:
#endif
    {
      return get_cuda_blocking_message();
    }
~~~

- The launch check is `cudaGetLastError()`: has any CUDA call on this thread failed since the last time anyone asked? Right after a launch, that catches launch errors. It can't catch an error in a kernel that hasn't run yet.
- An error becomes a `c10::AcceleratorError` that carries the file, function and line of the check. Python sees it as `torch.AcceleratorError`, a kind of `RuntimeError`.
- For the errors that happen while a kernel runs, illegal address, launch failure, a device-side assert, PyTorch adds the warning: *CUDA kernel errors might be asynchronously reported at some other API call, so the stacktrace below might be incorrect.* It leaves the warning off when `CUDA_LAUNCH_BLOCKING` is set, because then the stack trace is right.

### Step 2. The sanitizer, without a GPU

NVIDIA publishes `compute-sanitizer` on PyPI too. Add it to the end of `requirements-cuda-build.txt`:

<!-- append: requirements-cuda-build.txt -->
~~~text
# compute-sanitizer checks a running kernel's memory accesses and barriers.
nvidia-cuda-sanitizer-api==13.4.92
~~~

<!-- run: uv pip install -q --python .cuda-tools -r requirements-cuda-build.txt && .cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin/compute-sanitizer --version -->

~~~bash
./tools/lab .cuda-tools/bin/pip install -q -r requirements-cuda-build.txt
./tools/lab $NV/compute-sanitizer --version
~~~

~~~text
$ NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
$ ./tools/lab $NV/compute-sanitizer --version
NVIDIA (R) Compute Sanitizer
Copyright (c) 2020-2026 NVIDIA Corporation
Version 2026.3.0.0 (build 38855100) (public-release)
~~~

`$NV` is the `bin` directory from lesson 09. With no GPU, the sanitizer can't run anything, but it's installed, and the T4's environment gets the same version from the same file.

### Step 3. On the T4: a launch only queues

Create `py/async_launch.py`. It times the call to your operator, then the wait for the GPU to finish it:

<!-- file: py/async_launch.py -->
~~~python
"""A launch only queues work. Time the call, then time the wait for the GPU."""
import time

import lab_ops  # noqa: F401  (loads the operators)
import torch

x = torch.randn(32768, 4096, device="cuda", dtype=torch.bfloat16)
w = torch.ones(4096, device="cuda", dtype=torch.bfloat16)
torch.ops.lab.rms_norm(x, w, 1e-5)  # warm up: the first call pays for setup
torch.cuda.synchronize()

for _ in range(3):
    start = time.perf_counter()
    y = torch.ops.lab.rms_norm(x, w, 1e-5)
    returned = time.perf_counter()
    torch.cuda.synchronize()  # wait until the stream has run everything queued
    finished = time.perf_counter()
    print(f"the call returned after {(returned - start) * 1e6:6.0f} us, "
          f"the GPU finished after {(finished - start) * 1e6:6.0f} us")
~~~

~~~bash
.venv-gpu/bin/python py/async_launch.py
~~~

~~~text
$ .venv-gpu/bin/python py/async_launch.py
the call returned after     69 us, the GPU finished after   5811 us
the call returned after    320 us, the GPU finished after   6050 us
the call returned after     99 us, the GPU finished after   5836 us
~~~

The call returns when the kernel is queued, after 0.07 to 0.3 ms. The kernel finishes nearly 6 ms later. Between the two, Python is free to carry on, and queue more work. That's what keeps a GPU busy, and it's also why an error in the kernel can't be raised by the call that launched it.

### Step 4. A kernel that reads out of bounds

Plant a bug that's easy to write in C or C++: an offset counted in bytes, used as a count of elements. In `csrc/rms_norm.cuh`:

<!-- edit: csrc/rms_norm.cuh -->
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;
~~~
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n * sizeof(scalar_t);
~~~

Pointer arithmetic on a `scalar_t*` already counts in elements, so every row but the first starts `sizeof(scalar_t)` times too far in. For float32, the last rows are read from nearly four times the tensor's size past its start. It compiles without a warning:

<!-- run: .cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin/nvcc -arch=sm_75 -O3 -cubin -o build-cuda/inspect.cubin csrc/inspect.cu -->

~~~bash
./tools/lab $NV/nvcc -arch=sm_75 -O3 -cubin -o build-cuda/inspect.cubin csrc/inspect.cu && echo compiled
~~~

On the T4, find it three ways. Lesson 13 sets `CUDA_HOME` there to the CUDA inside `.venv-gpu`, which is where `compute-sanitizer` is. First, create `py/late_error.py`. It runs the operator on a 512 MiB float32 tensor, queues a sum of the result, and asks for the sum. If one of those lines raises, it says which. Then it tries to make a new tensor:

<!-- file: py/late_error.py -->
~~~python
"""Run lab::rms_norm, carry on, and see where an error in its kernel shows up."""
import argparse
import traceback

import lab_ops  # noqa: F401  (loads the operators)
import torch

parser = argparse.ArgumentParser()
parser.add_argument("--rows", type=int, default=32768)
args = parser.parse_args()

x = torch.randn(args.rows, 4096, device="cuda")
w = torch.ones(4096, device="cuda")
torch.cuda.synchronize()  # x and w are ready: any error from here on is the kernel's
print(f"x is {x.nbytes / 2**20:.0f} MiB")


def blame(err):
    """The line of this file that raised, and the error's first line."""
    line = traceback.extract_tb(err.__traceback__)[0]
    return f"line {line.lineno}, `{line.line}`, raised: {str(err).splitlines()[0]}"


try:
    y = torch.ops.lab.rms_norm(x, w, 1e-5)
    print("1. rms_norm returned")
    total = y.sum()
    print("2. the sum is queued")
    value = total.item()  # waits for the GPU
    print("3. total:", value)
except torch.AcceleratorError as err:
    print(blame(err))
try:
    fresh = torch.ones(1, device="cuda").item()
    print("4. a new tensor:", fresh)
except torch.AcceleratorError as err:
    print("4. a new tensor:", blame(err))
~~~

~~~bash
.venv-gpu/bin/python py/late_error.py
~~~

~~~text
$ .venv-gpu/bin/python py/late_error.py
x is 512 MiB
1. rms_norm returned
line 27, `total = y.sum()`, raised: CUDA error: an illegal memory access was encountered
4. a new tensor: line 34, `fresh = torch.ones(1, device="cuda").item()`, raised: CUDA error: an illegal memory access was encountered
~~~

`rms_norm` returned as if nothing had happened, and `y.sum()` got the blame. A sum of a tensor that exists does nothing wrong. It was just the next line that talked to CUDA after the kernel had failed.

We'd expected the error one line later, at `.item()`, the first line that *waits*. But a launch also reports an error that the driver already knows about, and by then it knew: getting memory for the sum and launching it took longer than the kernel needed to hit a bad address. So you can't say in advance which line it'll be. Only that it's an innocent one.

Step 4 asks for a fresh tensor, with no bug involved, and fails as well. That's the error being sticky.

Now make every launch wait:

~~~bash
CUDA_LAUNCH_BLOCKING=1 .venv-gpu/bin/python py/late_error.py
~~~

~~~text
$ CUDA_LAUNCH_BLOCKING=1 .venv-gpu/bin/python py/late_error.py
x is 512 MiB
line 25, `y = torch.ops.lab.rms_norm(x, w, 1e-5)`, raised: CUDA error: an illegal memory access was encountered
4. a new tensor: line 34, `fresh = torch.ones(1, device="cuda").item()`, raised: CUDA error: an illegal memory access was encountered
~~~

With blocking launches, the launch doesn't return until the kernel has finished, so the launch check at the end of `rms_norm_cuda` sees the error, and Python blames the line that called `rms_norm`, the real culprit. Now you know which kernel. To find which line of it, run it under the sanitizer. A small tensor keeps it quick, and turning off the caching allocator lets it see where `x` ends:

~~~bash
PYTORCH_NO_CUDA_MEMORY_CACHING=1 $CUDA_HOME/bin/compute-sanitizer --tool memcheck .venv-gpu/bin/python py/late_error.py --rows 64 2>&1 | head -6
~~~

~~~text
$ PYTORCH_NO_CUDA_MEMORY_CACHING=1 $CUDA_HOME/bin/compute-sanitizer --tool memcheck .venv-gpu/bin/python py/late_error.py --rows 64 2>&1 | head -6
========= COMPUTE-SANITIZER
========= Invalid __global__ read of size 4 bytes
=========     at void rms_norm_kernel<float, float>(const T1 *, const T1 *, T1 *, int, T2)+0x150 in rms_norm.cuh:59
=========     by thread (64,0,0) in block (53,0,0)
=========     Access to 0x7c9f90f50100 is out of bounds
=========     and is 1,109,504 bytes after the nearest allocation at 0x7c9f90e41300 of size 1 bytes
~~~

For each bad access, `memcheck` reports the kernel, the instruction's source line in `rms_norm.cuh` (that's what `-lineinfo` in lesson 09's flags was for), the thread and block that made it, and how far the address was from the nearest allocation. Line 59 is the load in the sum loop, `xr[i]`. The mistake is five lines above it, where `xr` is worked out. The sanitizer shows you where it went wrong, and from there it's a short way to why. Lesson 08's check would also fail this kernel, on its values. But on a big tensor in production, the first thing you'd see is an error blamed on an innocent line.

Put the offset back:

<!-- edit: csrc/rms_norm.cuh -->
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n * sizeof(scalar_t);
~~~
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;
~~~

## Break it

**A missing barrier.** In `block_sum`, the second `__syncthreads()` makes every thread wait for lane 0 of warp 0 to write `total`. Take it out of `csrc/rms_norm.cuh`:

<!-- edit: csrc/rms_norm.cuh -->
~~~cpp
    __syncthreads();  // the total is in shared memory
    return total;
~~~
~~~cpp
    return total;
~~~

The compiler can't tell you anything is wrong, but the machine code shows the difference. Count the barriers in the bfloat16 kernel, as in lesson 09:

<!-- run: .cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin/nvcc -arch=sm_75 -O3 -cubin -o build-cuda/inspect.cubin csrc/inspect.cu && .cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin/nvdisasm -c build-cuda/inspect.cubin | c++filt | awk '/^[ \t]+\.global/ {on = /rms_norm_kernel<__nv_bfloat16/} on' | grep -E 'LDG|STG|SHFL|STS|LDS|BAR|EXIT' | sed '/^ *\/\*[0-9a-f]*\*\/ *EXIT ;$/q' | grep -c 'BAR.SYNC' | grep -qx 1 -->

~~~bash
./tools/lab $NV/nvcc -arch=sm_75 -O3 -cubin -o build-cuda/inspect.cubin csrc/inspect.cu
./tools/lab sh -c "$NV/nvdisasm -c build-cuda/inspect.cubin | c++filt" | awk '/^[ \t]+\.global/ {on = /rms_norm_kernel<__nv_bfloat16/} on' | grep -E 'LDG|STG|SHFL|STS|LDS|BAR|EXIT' | sed '/^ *\/\*[0-9a-f]*\*\/ *EXIT ;$/q'
~~~

~~~text
$ NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
$ ./tools/lab $NV/nvcc -arch=sm_75 -O3 -cubin -o build-cuda/inspect.cubin csrc/inspect.cu
$ ./tools/lab sh -c "$NV/nvdisasm -c build-cuda/inspect.cubin | c++filt" | awk '/^[ \t]+\.global/ {on = /rms_norm_kernel<__nv_bfloat16/} on' | grep -E 'LDG|STG|SHFL|STS|LDS|BAR|EXIT' | sed '/^ *\/\*[0-9a-f]*\*\/ *EXIT ;$/q'
        /*0130*/                   LDG.E.U16.CONSTANT.SYS R2, [R2] ;
        /*01a0*/                   SHFL.DOWN PT, R3, R4, 0x10, 0x1f ;
        /*0210*/                   SHFL.DOWN PT, R2, R3, 0x8, 0x1f ;
        /*0230*/                   SHFL.DOWN PT, R5, R2, 0x4, 0x1f ;
        /*0250*/                   SHFL.DOWN PT, R6, R5, 0x2, 0x1f ;
        /*0270*/                   SHFL.DOWN PT, R7, R6, 0x1, 0x1f ;
        /*0290*/              @!P1 STS [R8.X4], R7 ;
        /*02a0*/                   BAR.SYNC 0x0 ;
        /*0300*/              @!P2 LDS.U R4, [R9.X4] ;
        /*0320*/                   SHFL.DOWN PT, R3, R4, 0x10, 0x1f ;
        /*0340*/                   SHFL.DOWN PT, R2, R3, 0x8, 0x1f ;
        /*0360*/                   SHFL.DOWN PT, R5, R2, 0x4, 0x1f ;
        /*0380*/                   SHFL.DOWN PT, R6, R5, 0x2, 0x1f ;
        /*03a0*/                   SHFL.DOWN PT, R7, R6, 0x1, 0x1f ;
        /*03c0*/              @!P1 STS [0x80], R7 ;
        /*03e0*/               @P0 EXIT ;
        /*03f0*/                   LDS.U R9, [0x80] ;
        /*0720*/                   LDG.E.U16.CONSTANT.SYS R7, [R4.64+UR8] ;
        /*0730*/                   LDG.E.U16.CONSTANT.SYS R2, [R2] ;
        /*0860*/                   STG.E.U16.SYS [R4.64+UR8], R9 ;
        /*0880*/                   EXIT ;
~~~

One `BAR.SYNC` where there were two. Between `STS [0x80]`, lane 0 writing `total`, and `LDS [0x80]`, every thread reading it, nothing makes the other warps wait. A warp that gets to its `LDS` first reads whatever was in shared memory before.

On the T4, run lesson 08's check, then the same check under `racecheck`. The `grep` keeps the sanitizer's own lines, and `sed` the first few and the last:

~~~bash
.venv-gpu/bin/python py/check_rms.py --device cuda
$CUDA_HOME/bin/compute-sanitizer --tool racecheck .venv-gpu/bin/python py/check_rms.py --device cuda 2>&1 | grep '^=====' | sed -n '1,8p;$p'
~~~

~~~text
$ .venv-gpu/bin/python py/check_rms.py --device cuda
FAIL float32  (4, 64)      row-major    Mismatched elements: 128 / 256 (50.0%)
FAIL float32  (4, 64)      column-major Mismatched elements: 32 / 256 (12.5%)
FAIL float32  (4, 64)      every other  Mismatched elements: 128 / 256 (50.0%)
FAIL float32  (2, 5, 4096) row-major    Mismatched elements: 39680 / 40960 (96.9%)
FAIL float32  (2, 5, 4096) column-major Mismatched elements: 7936 / 40960 (19.4%)
FAIL float32  (2, 5, 4096) every other  Mismatched elements: 39081 / 40960 (95.4%)
rms_norm on cuda: float32  12 cases, largest error 1.38 ulp
FAIL float16  (4, 64)      row-major    Mismatched elements: 128 / 256 (50.0%)
FAIL float16  (4, 64)      column-major Mismatched elements: 32 / 256 (12.5%)
FAIL float16  (4, 64)      every other  Mismatched elements: 128 / 256 (50.0%)
FAIL float16  (2, 5, 4096) row-major    Mismatched elements: 39489 / 40960 (96.4%)
FAIL float16  (2, 5, 4096) column-major Mismatched elements: 7936 / 40960 (19.4%)
FAIL float16  (2, 5, 4096) every other  Mismatched elements: 39174 / 40960 (95.6%)
rms_norm on cuda: float16  12 cases, largest error 0.00 ulp
FAIL bfloat16 (4, 64)      row-major    Mismatched elements: 128 / 256 (50.0%)
FAIL bfloat16 (4, 64)      column-major Mismatched elements: 32 / 256 (12.5%)
FAIL bfloat16 (4, 64)      every other  Mismatched elements: 96 / 256 (37.5%)
FAIL bfloat16 (2, 5, 4096) row-major    Mismatched elements: 19404 / 40960 (47.4%)
FAIL bfloat16 (2, 5, 4096) column-major Mismatched elements: 7936 / 40960 (19.4%)
FAIL bfloat16 (2, 5, 4096) every other  Mismatched elements: 27098 / 40960 (66.2%)
rms_norm on cuda: bfloat16 12 cases, largest error 0.00 ulp
$ $CUDA_HOME/bin/compute-sanitizer --tool racecheck .venv-gpu/bin/python py/check_rms.py --device cuda 2>&1 | grep '^=====' | sed -n '1,8p;$p'
========= COMPUTE-SANITIZER
========= Warning: Race reported between Write access at T1 block_sum<float>(T1)+0x3b0 in rms_norm.cuh:40
=========     and Read access at T1 block_sum<float>(T1)+0x3e0 in rms_norm.cuh:43 [12 hazards]
=========
========= Warning: Race reported between Write access at T1 block_sum<float>(T1)+0x3b0 in rms_norm.cuh:40
=========     and Read access at T1 block_sum<float>(T1)+0x3e0 in rms_norm.cuh:43 [12 hazards]
=========
========= Warning: Race reported between Write access at T1 block_sum<float>(T1)+0x3b0 in rms_norm.cuh:40
========= RACECHECK SUMMARY: 27 hazards displayed (18 errors, 9 warnings)
~~~

On this T4 the values are wrong as well. Rows of 1 and of 7 pass: one warp holds the whole row, and warp 0 only waits for itself. In a row of 64, exactly half the values are wrong in most cases. That's warp 1, which read `total` before warp 0 had written it. But how many are wrong depends on timing, and it differs from one case to the next, and from run to run. On another GPU, or under load, a race like this can pass every test. And the check only says *that* values are wrong.

`racecheck` does: the write in line 40 and the read in line 43, with nothing between them. And it doesn't depend on timing. It tracks shared-memory accesses, and reports a write and a read of the same address by different threads, with no barrier between them, as a hazard.

Put the barrier back, and check that `racecheck` is now clean:

<!-- edit: csrc/rms_norm.cuh -->
~~~cpp
    return total;
~~~
~~~cpp
    __syncthreads();  // the total is in shared memory
    return total;
~~~

<!-- run: .cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin/nvcc -arch=sm_75 -O3 -cubin -o build-cuda/inspect.cubin csrc/inspect.cu -->

~~~bash
$CUDA_HOME/bin/compute-sanitizer --tool racecheck .venv-gpu/bin/python py/check_rms.py --device cuda 2>&1 | tail -5
~~~

~~~text
$ $CUDA_HOME/bin/compute-sanitizer --tool racecheck .venv-gpu/bin/python py/check_rms.py --device cuda 2>&1 | tail -5
========= COMPUTE-SANITIZER
rms_norm on cuda: float32  12 cases, largest error 1.86 ulp
rms_norm on cuda: float16  12 cases, largest error 0.94 ulp
rms_norm on cuda: bfloat16 12 cases, largest error 0.68 ulp
========= RACECHECK SUMMARY: 0 hazards displayed (0 errors, 0 warnings)
~~~

## Check it

Without a GPU: the sanitizer is installed, both planted bugs compile, and the bfloat16 kernel has two `BAR.SYNC` with the barrier and one without. On the T4, in lesson 13: with the byte offset, `py/late_error.py` blames a line after `rms_norm`, and step 4 fails as well, `CUDA_LAUNCH_BLOCKING=1` moves the error to the `rms_norm` line, `memcheck` names the line in `rms_norm.cuh`, and `racecheck` reports a hazard without the barrier and none with it.

**Explain it:** What is a stream, and why does your launcher use PyTorch's current one? Why does a launch return before its kernel runs? Which errors does `C10_CUDA_KERNEL_LAUNCH_CHECK()` catch, and which can't it? Why does an illegal memory access show up at `y.sum()` or `.item()`, and never at `rms_norm`? What does sticky mean, and how do you recover? What does `CUDA_LAUNCH_BLOCKING=1` change, and why not leave it on? Why does `memcheck` need `PYTORCH_NO_CUDA_MEMORY_CACHING=1` to see an overrun of a small tensor? What does `-lineinfo` give the sanitizer? Why can a missing barrier pass every value check, and how does `racecheck` find it anyway?

**Read.** NVIDIA's [*Compute Sanitizer*](https://docs.nvidia.com/compute-sanitizer/ComputeSanitizer/) documentation, on `memcheck` and `racecheck`. The *CUDA C++ Programming Guide*'s section on [asynchronous concurrent execution](https://docs.nvidia.com/cuda/cuda-c-programming-guide/#asynchronous-concurrent-execution), for streams and events. PyTorch's [*CUDA semantics*](https://docs.pytorch.org/docs/stable/notes/cuda.html) note, on asynchronous execution, streams and the caching allocator.
