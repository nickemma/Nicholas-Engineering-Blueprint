# 11 Profile it

## The problem

Lesson 09's benchmark gave one number per kernel: a time, and a rate in GB/s. A number says how fast, not why. Why is one kernel slower than another? Is the GPU busy the whole time, or waiting for Python? How many bytes actually crossed to memory, and how many sectors did each load cost? Guessing at those is how people spend a week optimising the wrong thing.

NVIDIA's two profilers answer them at two scales. Nsight Systems records the whole program on one timeline. Nsight Compute stops on a single kernel launch and reads the GPU's hardware counters. In this lesson you'll write down what you expect, before you measure, then profile your two kernels and PyTorch's on the L4, and check every prediction.

## The mental model

- **Nsight Systems** (`nsys`) records a timeline of the whole process: CPU threads, CUDA API calls, kernel launches, the kernels themselves, and copies. It costs little, so it shows the program as it normally runs. It answers: where does the time go, and when is the GPU idle?
- **Nsight Compute** (`ncu`) profiles one kernel launch at a time. It runs the same launch again and again, reading a different set of hardware counters each time, so it's far slower than the kernel itself. It answers: why is this kernel as fast as it is?
- **NVTX ranges** are names you put on stretches of your own code. They show up on the Nsight Systems timeline, and Nsight Compute can use them to pick which launches to profile.
- **Speed of light** is Nsight Compute's first section. It gives the busiest memory unit's and the SMs' throughput, each as a percentage of its peak. For a memory-bound kernel, the memory figure is the one that matters.
- **Counters** count events in the hardware. `dram__bytes_read.sum` counts bytes read from device memory. `l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum` counts global load requests, one per warp load instruction, and `l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum` counts the sectors they asked for. Dividing one by the other gives sectors per request: lesson 09's sector count, measured.
- **Arithmetic intensity** is operations per byte moved to and from memory. Below the GPU's **ridge point**, its peak operations per second divided by its peak bandwidth, a kernel is limited by memory.

## The pattern

Predict, then measure. Work out the bytes a kernel has to move and the best time that allows, and the sectors each load should cost. Then profile: the timeline first, to find where the time goes, then the counters for the one kernel that matters. Where the measurement disagrees with the prediction, that's where you learn something.

## Build it

### Step 1. Predict

Create `py/predict.py`. It works out the benchmark's traffic, its arithmetic intensity, the best time at the L4's datasheet peaks, and sectors per load request for each of your kernels:

<!-- file: py/predict.py -->
~~~python
"""Predict what the profiler should see for lesson 09's benchmark, before running it.

The L4's peaks are from NVIDIA's datasheet. Everything else is arithmetic.
"""
ROWS, N, SIZE = 8192, 4096, 2  # the benchmark's x: bfloat16
PEAK_FLOPS = 30.3e12  # float32 operations per second
PEAK_BANDWIDTH = 300e9  # bytes per second, to and from device memory
WARP, SECTOR = 32, 32

values = ROWS * N
flops = 4 * values  # per value: square, add, and two multiplies
read = (values + N) * SIZE  # x once, and the weight
written = values * SIZE
moved = read + written

print(f"bytes: {read / 1e6:.1f} MB read, {written / 1e6:.1f} MB written, {flops / 1e6:.0f} M operations")
print(f"intensity: {flops / moved:.2f} operations per byte; "
      f"the L4's ridge point is {PEAK_FLOPS / PEAK_BANDWIDTH:.0f}")
print(f"time at peak bandwidth {moved / PEAK_BANDWIDTH * 1e3:.3f} ms, "
      f"at peak arithmetic {flops / PEAK_FLOPS * 1e3:.4f} ms")

# Sectors per load request. A request is one warp's load instruction. Each
# kernel loads x twice (to sum it, then to scale it) and w once per value.
sectors_x_block = WARP * SIZE // SECTOR  # 32 neighbouring values
sectors_w_block = WARP * SIZE // SECTOR  # 32 neighbouring weights
sectors_x_thread = WARP  # 32 rows, 8 KB apart: one sector each
sectors_w_thread = 1  # all 32 threads read the same w[i]
block = (2 * sectors_x_block + sectors_w_block) / 3
thread = (2 * sectors_x_thread + sectors_w_thread) / 3
print(f"sectors per load request: block per row {block:.2f}, thread per row {thread:.2f}")
~~~

<!-- run: python3 py/predict.py | grep -q 'thread per row 21.67' -->

~~~bash
./tools/lab python3 py/predict.py
~~~

~~~text
$ ./tools/lab python3 py/predict.py
bytes: 67.1 MB read, 67.1 MB written, 134 M operations
intensity: 1.00 operations per byte; the L4's ridge point is 101
time at peak bandwidth 0.447 ms, at peak arithmetic 0.0044 ms
sectors per load request: block per row 2.00, thread per row 21.67
~~~

- One operation per byte, against a ridge point of 101: RMSNorm is a hundred times below it. Arithmetic would take about 4 microseconds. Memory needs at least 447.
- Sectors per request for the thread-per-row kernel isn't 32. Its two loads of `x` cost 32 sectors each, but every thread of a warp loads the same `w[i]` at once, and that's one sector, sent to all 32.
- Each kernel reads `x` twice. If the second read finds the row still in cache, device memory sees each byte of `x` once, and the reads come to 67.1 MB. If it doesn't, they come to twice that.

### Step 2. Mark the code

Create `py/profile_rms.py`. It warms up each kernel, then runs each five times inside an NVTX range named after it:

<!-- file: py/profile_rms.py -->
~~~python
"""Run each RMSNorm a few times inside named NVTX ranges, for the profilers."""
import lab_ops  # noqa: F401  (loads the operators)
import torch
import torch.nn.functional as F

ROWS, N, EPS = 8192, 4096, 1e-5
x = torch.randn(ROWS, N, device="cuda", dtype=torch.bfloat16)
w = torch.randn(N, device="cuda", dtype=torch.bfloat16)

candidates = {
    "torch": lambda: F.rms_norm(x, (N,), w, EPS),
    "block_per_row": lambda: torch.ops.lab.rms_norm(x, w, EPS),
    "thread_per_row": lambda: torch.ops.lab.rms_norm_thread_per_row(x, w, EPS),
}

for call in candidates.values():  # warm up: the first launch of each kernel pays for setup
    call()
torch.cuda.synchronize()

for name, call in candidates.items():
    with torch.cuda.nvtx.range(name):  # a named range on the profiler's timeline
        for _ in range(5):
            call()
        torch.cuda.synchronize()
~~~

<!-- run: python3 -m py_compile py/profile_rms.py -->

`torch.cuda.nvtx.range` pushes a named range when the `with` block starts and pops it when the block ends. The `synchronize()` inside the range keeps each kernel's GPU time inside its own range.

### Step 3. On the L4: the timeline

The profilers come from NVIDIA's apt repository, not PyPI. Lesson 13 installs them, Nsight Systems 2026.3.2 and Nsight Compute 2026.3.1, the versions that come with CUDA 13.4. The recordings go in `prof/`. They're large binary files, so keep them out of Git. Add to the end of `.gitignore`:

<!-- append: .gitignore -->
~~~text
/prof/
~~~

Record the whole run with Nsight Systems, tracing CUDA calls and NVTX ranges, then print two summaries of the recording:

~~~bash
mkdir -p prof
nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/rms .venv-gpu/bin/python py/profile_rms.py
nsys stats --report nvtx_sum --report cuda_gpu_kern_sum prof/rms.nsys-rep
~~~

> **Not measured yet.** This step needs the L4. Lesson 13 runs it, and its output goes here.

- `cuda_gpu_kern_sum` lists every kernel that ran: how many times, and its total, average and spread of times. Find your two kernels by name, and the one PyTorch used for `F.rms_norm`.
- `nvtx_sum` gives each range's time on the CPU. Each range ran one kernel five times. A range much longer than five times its kernel is time the GPU spent waiting for Python.
- Copy `prof/rms.nsys-rep` to your laptop and open it in the Nsight Systems GUI. On the timeline, the CUDA API row shows each launch as a short call on the CPU, and the GPU row shows the kernel running after it. That's lesson 10's queue, drawn.

### Step 4. On the L4: one kernel, counted

Profile the first launch inside each of your kernels' ranges with Nsight Compute. `--nvtx-include "block_per_row/"` keeps only launches inside the push-pop range of that name. Ask for the speed-of-light section and the four counters from step 1:

~~~bash
M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
for r in block_per_row thread_per_row; do
  ncu --nvtx --nvtx-include "$r/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py
done
~~~

> **Not measured yet.** This step needs the L4. Lesson 13 runs it, and its output goes here.

Check each prediction:

- **Sectors per request.** Divide `l1tex__t_sectors…` by `l1tex__t_requests…` for each kernel, and compare with 2.00 and 21.67 from step 1.
- **Bytes from memory.** Compare `dram__bytes_read.sum` with 67.1 MB. Near it means the second read of each row came from cache. Near twice that means it didn't.
- **Bandwidth.** Divide the bytes read and written by the kernel's duration in the speed-of-light section, and compare with 300 GB/s. Nsight Compute locks the GPU's clocks to their base rate while it measures, so that runs are comparable. Its durations can be longer than lesson 09's benchmark measured.

If Nsight Compute stops with `ERR_NVGPUCTRPERM`, the driver only lets administrators read the counters. Lesson 13 covers what to do.

## Break it

**Skip the warm-up.** In `py/profile_rms.py`, take out the warm-up loop:

<!-- edit: py/profile_rms.py -->
~~~python
for call in candidates.values():  # warm up: the first launch of each kernel pays for setup
    call()
torch.cuda.synchronize()

~~~
~~~python
~~~

Record it again, and look at the spread of each kernel's times:

~~~bash
nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/cold .venv-gpu/bin/python py/profile_rms.py
nsys stats --report cuda_gpu_kern_sum --report cuda_api_sum prof/cold.nsys-rep
~~~

> **Not measured yet.** This step needs the L4. Lesson 13 runs it, and its output goes here.

The first call of each kernel now falls inside its range. CUDA loads a kernel's code onto the GPU the first time it's launched, not when the program starts, so the first launch does extra work on the CPU. In `cuda_api_sum`, compare `cudaLaunchKernel`'s maximum time with its median, and in `cuda_gpu_kern_sum`, each kernel's maximum with its median. A benchmark that times the first call measures that setup, not the kernel. Put the warm-up back:

<!-- edit: py/profile_rms.py -->
~~~python
for name, call in candidates.items():
~~~
~~~python
for call in candidates.values():  # warm up: the first launch of each kernel pays for setup
    call()
torch.cuda.synchronize()

for name, call in candidates.items():
~~~

## Check it

Without a GPU: `py/predict.py` gives 0.447 ms at peak bandwidth and 2.00 and 21.67 sectors per request. On the L4, in lesson 13: the timeline lists all three kernels, and Nsight Compute's counters for both of yours are recorded, with each prediction marked as confirmed or not, and why.

**Explain it:** What does Nsight Systems show that Nsight Compute doesn't, and the other way round? Why is Nsight Compute so much slower than the kernel? What is an NVTX range for? What is arithmetic intensity, and what does RMSNorm's tell you before you measure anything? Why is the thread-per-row kernel's sectors per request 21.67 and not 32? How do you tell from the counters whether the second read of `x` came from cache? Why can Nsight Compute's durations differ from a benchmark's? Why does a cold first call distort a measurement?

**Read.** NVIDIA's [*Nsight Systems User Guide*](https://docs.nvidia.com/nsight-systems/UserGuide/), on `nsys profile` and `nsys stats`. NVIDIA's [*Nsight Compute Profiling Guide*](https://docs.nvidia.com/nsight-compute/ProfilingGuide/), on the speed-of-light section, metrics and clock control. Samuel Williams, Andrew Waterman and David Patterson, [*Roofline: An Insightful Visual Performance Model for Multicore Architectures*](https://doi.org/10.1145/1498765.1498785) (2009).
