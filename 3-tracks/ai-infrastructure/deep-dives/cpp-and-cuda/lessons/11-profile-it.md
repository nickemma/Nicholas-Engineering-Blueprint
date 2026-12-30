# 11 Profile it

## The problem

Lesson 09's benchmark gave one number per kernel: a time, and a rate in GB/s. A number says how fast, not why. Why is one kernel slower than another? Is the GPU busy the whole time, or waiting for Python? How many bytes actually crossed to memory, and how many sectors did each load cost? Guessing at those is how people spend a week optimising the wrong thing.

NVIDIA's two profilers answer them at two scales. Nsight Systems records the whole program on one timeline. Nsight Compute stops on a single kernel launch and reads the GPU's hardware counters. In this lesson you'll write down what you expect, before you measure, then profile your two kernels and PyTorch's on the T4, and check every prediction.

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

Create `py/predict.py`. It works out the benchmark's traffic, its arithmetic intensity, the best time at the T4's datasheet peaks, and sectors per load request for each of your kernels:

<!-- file: py/predict.py -->
~~~python
"""Predict what the profiler should see for lesson 09's benchmark, before running it.

The T4's peaks are from NVIDIA's product page. Everything else is arithmetic.
"""
ROWS, N, SIZE = 8192, 4096, 2  # the benchmark's x: bfloat16
PEAK_FLOPS = 8.1e12  # float32 operations per second
PEAK_BANDWIDTH = 320e9  # bytes per second, to and from device memory
WARP, SECTOR = 32, 32

values = ROWS * N
flops = 4 * values  # per value: square, add, and two multiplies
read = (values + N) * SIZE  # x once, and the weight
written = values * SIZE
moved = read + written

print(f"bytes: {read / 1e6:.1f} MB read, {written / 1e6:.1f} MB written, {flops / 1e6:.0f} M operations")
print(f"intensity: {flops / moved:.2f} operations per byte; "
      f"the T4's ridge point is {PEAK_FLOPS / PEAK_BANDWIDTH:.0f}")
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
intensity: 1.00 operations per byte; the T4's ridge point is 25
time at peak bandwidth 0.419 ms, at peak arithmetic 0.0166 ms
sectors per load request: block per row 2.00, thread per row 21.67
~~~

- One operation per byte, against a ridge point of 25: RMSNorm is 25 times below it. Arithmetic would take about 17 microseconds. Memory needs at least 419.
- Sectors per request for the thread-per-row kernel isn't 32. Its two loads of `x` cost 32 sectors each, but every thread of a warp loads the same `w[i]` at once, and that's one sector, sent to all 32.
- Each kernel reads `x` twice. If the second read finds the row still in cache, device memory sees each byte of `x` once, and the reads come to 67.1 MB. If it doesn't, they come to twice that, 134 MB. We predicted the first for one block per row, because a block reads its 8 KB twice within microseconds, and the second for one thread per row. There the T4 works on all 8,192 rows at once, 67 MB, and its L2 cache holds 4 MiB.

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

### Step 3. On the T4: the timeline

The profilers come from NVIDIA's apt repository, not PyPI. Lesson 13 installs them, Nsight Systems 2026.3.2 and Nsight Compute 2026.3.1, the versions that come with CUDA 13.4. The recordings go in `prof/`. They're large binary files, so keep them out of Git. Add to the end of `.gitignore`:

<!-- append: .gitignore -->
~~~text
/prof/
~~~

Record the whole run with Nsight Systems, tracing CUDA calls and NVTX ranges, then print two summaries of the recording. (`--force-export` makes `nsys stats` read the new recording, and not the database that it left there last time. `cut` only shortens the lines.)

~~~bash
mkdir -p prof
nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/rms .venv-gpu/bin/python py/profile_rms.py | tail -1
nsys stats --force-export=true --report nvtx_sum --report cuda_gpu_kern_sum prof/rms.nsys-rep | cut -c1-165
~~~

~~~text
$ nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/rms .venv-gpu/bin/python py/profile_rms.py | tail -1
	/content/cxx-lab/prof/rms.nsys-rep
$ nsys stats --force-export=true --report nvtx_sum --report cuda_gpu_kern_sum prof/rms.nsys-rep | cut -c1-165
Generating SQLite file prof/rms.sqlite from prof/rms.nsys-rep
Processing [prof/rms.sqlite] with [/opt/nvidia/nsight-systems/2026.3.2/target-linux-x64/reports/nvtx_sum.py]...

 ** NVTX Range Summary (nvtx_sum):

 Time (%)  Total Time (ns)  Instances    Avg (ns)      Med (ns)     Min (ns)    Max (ns)   StdDev (ns)   Style        Range
 --------  ---------------  ---------  ------------  ------------  ----------  ----------  -----------  -------  ---------------
     81.5       65,979,715          1  65,979,715.0  65,979,715.0  65,979,715  65,979,715          0.0  PushPop  :thread_per_row
      9.4        7,609,430          1   7,609,430.0   7,609,430.0   7,609,430   7,609,430          0.0  PushPop  :block_per_row
      5.0        4,052,782          1   4,052,782.0   4,052,782.0   4,052,782   4,052,782          0.0  PushPop  :torch
      4.1        3,328,845          1   3,328,845.0   3,328,845.0   3,328,845   3,328,845          0.0  PushPop  :triton

Processing [prof/rms.sqlite] with [/opt/nvidia/nsight-systems/2026.3.2/target-linux-x64/reports/cuda_gpu_kern_sum.py]...

 ** CUDA GPU Kernel Summary (cuda_gpu_kern_sum):

 Time (%)  Total Time (ns)  Instances    Avg (ns)      Med (ns)     Min (ns)    Max (ns)   StdDev (ns)                                                  Name
 --------  ---------------  ---------  ------------  ------------  ----------  ----------  -----------  -------------------------------------------------------------
     81.3       76,010,278          6  12,668,379.7  13,175,583.0  10,219,981  13,179,998  1,200,084.4  void rms_norm_thread_per_row_kernel<c10::BFloat16, float>(con
      9.3        8,713,941          6   1,452,323.5   1,492,568.5   1,250,842   1,493,561     98,707.2  void rms_norm_kernel<c10::BFloat16, float>(const T1 *, const
      4.9        4,589,289          6     764,881.5     755,548.5     753,052     813,916     24,046.0  void at::native::<unnamed>::vectorized_layer_norm_kernel<c10:
      3.6        3,346,960          6     557,826.7     557,997.5     556,798     558,525        712.4  rms_norm_kernel
      0.9          806,140          2     403,070.0     403,070.0       4,576     801,564    563,555.6  void at::native::<unnamed>::distribution_elementwise_grid_str
~~~

- `cuda_gpu_kern_sum` lists every kernel that ran: how many times, and its total, average and spread of times. Your two are there by name. PyTorch's `F.rms_norm` runs `vectorized_layer_norm_kernel`: RMSNorm and LayerNorm share one. The last `rms_norm_kernel`, with no types behind it, is lesson 12's.
- `nvtx_sum` gives each range's time on the CPU. Each range ran one kernel five times. `block_per_row` took 7.6 ms, and the five kernels in it 7.5. So the GPU was busy for 98% of that time, and hardly ever waited for Python.
- Triton's kernel takes 0.56 ms here, and lesson 09's benchmark said 0.69. The rest is the gap between the first event and the launch. The shorter a kernel, the more it matters.
- `block_per_row` ran six times: once to warm up, in 1.25 ms, and five times in its range, in 1.49 each. The same work, and a fifth slower. Keep that in mind.
- Copy `prof/rms.nsys-rep` to your laptop and open it in the Nsight Systems GUI. On the timeline, the CUDA API row shows each launch as a short call on the CPU, and the GPU row shows the kernel running after it. That's lesson 10's queue, drawn.

### Step 4. On the T4: one kernel, counted

Profile the first launch inside each of your kernels' ranges with Nsight Compute. `--nvtx-include "block_per_row/"` keeps only launches inside the push-pop range of that name. Ask for the speed-of-light section and the four counters from step 1. The `grep` keeps the lines you need:

~~~bash
M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
K='Device 0|__bytes|__t_|Frequency|Cycles  |DRAM Throughput|Compute|Duration|ERR'
for r in block_per_row thread_per_row; do
  ncu --nvtx --nvtx-include "$r/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py | grep -E "$K"
done
~~~

~~~text
$ M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
$ K='Device 0|__bytes|__t_|Frequency|Cycles  |DRAM Throughput|Compute|Duration|ERR'
$ for r in block_per_row thread_per_row; do ncu --nvtx --nvtx-include "$r/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py | grep -E "$K"; done
  void rms_norm_kernel<BFloat16, float>(const T1 *, const T1 *, T1 *, int, T2) (8192, 1, 1)x(1024, 1, 1), Context 1, Stream 7, Device 0, CC 7.5
    dram__bytes_read.sum                                  Mbyte        77.44
    dram__bytes_write.sum                                 Mbyte        76.03
    l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum                3,145,728
    l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum       sector    6,291,456
    DRAM Frequency                  Ghz         4.96
    SM Frequency                    Ghz         1.58
    Elapsed Cycles                cycle    1,185,006
    DRAM Throughput                   %        64.45
    Duration                         us       749.92
    SM Active Cycles              cycle 1,142,089.73
    Compute (SM) Throughput           %        28.17
    OPT   Memory is more heavily utilized than Compute: Look at the Memory Workload Analysis section to identify the
  void rms_norm_thread_per_row_kernel<BFloat16, float>(const T1 *, const T1 *, T1 *, int, long long, T2) (32, 1, 1)x(256, 1, 1), Context 1, Stream 7, Device 0, CC 7.5
    dram__bytes_read.sum                                  Mbyte       446.39
    dram__bytes_write.sum                                 Mbyte       113.32
    l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum                3,145,728
    l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum       sector   67,800,658
    DRAM Frequency                  Ghz         4.99
    SM Frequency                    Ghz         1.58
    Elapsed Cycles                cycle    7,687,523
    DRAM Throughput                   %        36.12
    Duration                         ms         4.85
    SM Active Cycles              cycle 5,525,191.30
    Compute (SM) Throughput           %         2.90
~~~

Check each prediction:

- **Sectors per request.** 6,291,456 / 3,145,728 is 2.00, exactly as predicted. For one thread per row it's 21.55, where we said 21.67.
- **Bytes from memory, one block per row.** 77.4 MB read, near 67.1 and far from 134. So the second read of each row does come from cache. Reading `x` twice in the code doesn't mean reading it twice from memory.
- **Bytes from memory, one thread per row.** We said 134 MB, and it read **446**. We were wrong by a factor of three. Every sector was fetched between six and seven times. We'd thought about the second pass over a row, and not about the first: a thread uses 2 bytes of a sector, and by the time it wants the next 2, the sector is often gone. Why? The 8,192 sectors in use at any moment are only 256 KB, and that would fit in the cache. Our guess is that rows exactly 8 KB apart compete for the same few places in it. We haven't tested that.
- **Bandwidth.** One block per row moved 153 MB in 0.75 ms: 205 GB/s, 64% of the peak. One thread per row moved 560 MB, nearly four times as much for the same result, in 4.85 ms.

If Nsight Compute stops with `ERR_NVGPUCTRPERM`, the driver only lets administrators read the counters. Lesson 13 covers what to do.

### Step 5. Two times for one kernel

Nsight Compute says that the block-per-row kernel takes 0.75 ms. Lesson 09's benchmark says 1.47, and the timeline says the same. It's the same kernel on the same data. Before you read on: what could make a GPU take twice as long?

<details>
<summary>Hint</summary>

Nsight Compute shows an `SM Frequency`. Compare it with `nvidia-smi --query-gpu=clocks.sm --format=csv` when nothing is running.

</details>

A GPU has no fixed speed. When it has nothing to do, it lowers its clock to save power, and when work comes, it takes a while to raise it again. Create `py/clocks.py`. First it keeps each kernel running and reads the clocks. Then it lets the GPU rest and does it again from the first launch:

<!-- file: py/clocks.py -->
~~~python
"""Keep each kernel running, and read the GPU's clocks while it does.

A kernel limited by the SMs takes a fixed number of SM cycles, so its time
follows the SM clock. One limited by memory takes a fixed time.
"""
import subprocess
import time
from datetime import datetime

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
SMI = ["nvidia-smi", "--id=0", "--format=csv,noheader,nounits"]


def run_for(call, seconds):
    """Launch call in batches for this long. Returns milliseconds per launch."""
    launches, start = 0, time.perf_counter()
    while time.perf_counter() - start < seconds:
        for _ in range(20):
            call()
        torch.cuda.synchronize()
        launches += 20
    return (time.perf_counter() - start) * 1e3 / launches


for name, call in candidates.items():
    run_for(call, 2)  # let the clocks settle under this load
    query = [*SMI, "--query-gpu=clocks.sm,clocks.mem,power.draw"]
    smi = subprocess.Popen(query, stdout=subprocess.PIPE, text=True)  # reads them during the next run
    ms = run_for(call, 2)
    sm, mem, watts = (float(v) for v in smi.communicate()[0].split(","))
    print(f"{name:15} {ms:7.3f} ms a launch, SM clock {sm:5.0f} MHz, memory clock {mem:5.0f} MHz, "
          f"{watts:3.0f} W, {ms * sm / 1e3:5.2f} million SM cycles")

# The same again for one kernel, but from the first launch after a rest.
time.sleep(5)
smi = subprocess.Popen([*SMI, "--query-gpu=timestamp,clocks.sm", "--loop-ms=100"], stdout=subprocess.PIPE, text=True)
time.sleep(0.5)
begin = time.time()
batches = []  # (seconds since the first launch, milliseconds a launch)
while time.time() - begin < 3:
    ms = run_for(candidates["block_per_row"], 0.001)  # one batch
    batches.append((time.time() - begin, ms))
smi.terminate()
print("block_per_row, after 5 s of rest:")
clocks = []
for line in smi.communicate()[0].splitlines():
    if line.count(",") == 1:  # the last line may be cut off
        stamp, clock = line.split(", ")
        clocks.append((datetime.strptime(stamp, "%Y/%m/%d %H:%M:%S.%f").timestamp() - begin, float(clock)))
for at in (0.1, 0.25, 0.5, 1.0, 2.0, 2.9):
    ms = min(batches, key=lambda b: abs(b[0] - at))[1]
    sm = min(clocks, key=lambda c: abs(c[0] - at))[1]
    print(f"  {at:4.2f} s: {ms:6.3f} ms a launch, SM clock {sm:5.0f} MHz, {ms * sm / 1e3:5.2f} million SM cycles")
~~~

<!-- run: python3 -m py_compile py/clocks.py -->

~~~bash
.venv-gpu/bin/python py/clocks.py
~~~

~~~text
$ .venv-gpu/bin/python py/clocks.py
torch             0.758 ms a launch, SM clock  1335 MHz, memory clock  5000 MHz,  69 W,  1.01 million SM cycles
block_per_row     0.859 ms a launch, SM clock  1305 MHz, memory clock  5000 MHz,  68 W,  1.12 million SM cycles
thread_per_row    5.506 ms a launch, SM clock  1410 MHz, memory clock  5000 MHz,  69 W,  7.76 million SM cycles
triton            0.573 ms a launch, SM clock  1365 MHz, memory clock  5000 MHz,  69 W,  0.78 million SM cycles
block_per_row, after 5 s of rest:
  0.10 s:  1.441 ms a launch, SM clock   585 MHz,  0.84 million SM cycles
  0.25 s:  0.910 ms a launch, SM clock  1155 MHz,  1.05 million SM cycles
  0.50 s:  0.869 ms a launch, SM clock  1260 MHz,  1.09 million SM cycles
  1.00 s:  0.869 ms a launch, SM clock  1245 MHz,  1.08 million SM cycles
  2.00 s:  0.863 ms a launch, SM clock  1260 MHz,  1.09 million SM cycles
  2.90 s:  0.877 ms a launch, SM clock  1245 MHz,  1.09 million SM cycles
~~~

There it is. After a rest the SMs run at 585 MHz, and the kernel takes 1.44 ms. Half a second later they run at 1,260, and it takes 0.87. The benchmark's 23 launches are over in 35 ms, long before that. It didn't record the clock, but its 1.47 ms fits a GPU that has only just been woken up. Nsight Compute holds the clock at 1,580 while it measures.

- **Even under load it stays below 1,580.** Look at the watts: 69, and this card may draw 70. It lowers its clock to stay under that limit.
- **PyTorch's kernel hardly cares.** 0.76 ms here and 0.79 in the benchmark. It waits for memory, and the memory clock stays at 5,000. Yours waits for the SMs as well. One thread per row waits for almost nothing else: 7.76 million cycles at 1,410 MHz, and 7.69 at Nsight Compute's 1,580. So its time follows the clock all the way, and that's why lesson 09's benchmark gave it anything from 5 to 12 ms.
- **We'd predicted the same number of cycles at any clock,** and that was wrong: 0.84 million at 585 MHz, 1.09 at 1,260. Part of the time belongs to the memory, which doesn't slow down. Take a fixed part *a* and *c* cycles, so the time is *a* + *c* / clock. The two lines give *a* = 0.37 ms and *c* = 0.62 million. At 1,580 MHz that makes 0.77 ms, and Nsight Compute measured 0.75. A model with two numbers explains all three measurements.

So which number is right? All of them. But if somebody shows you a GPU benchmark, ask how long it ran, and at which clock.

### Step 6. Test an explanation

The block-per-row kernel reads memory perfectly, and still gets only 64% of the peak. Why? We had an explanation. A T4's SM holds 1,024 threads (`gpu_info.py` printed that), and a block has 1,024. So each SM works on one block, and while that block waits at a barrier or for its last load, there's no other block to go on with. With 256 threads a block, four would fit.

It sounds good. That's not the same as being right, and testing it takes one number. In `csrc/rms_norm_cuda.cu`:

<!-- edit: csrc/rms_norm_cuda.cu -->
~~~cpp
    // whole warps, at most 1024.
    const int threads = static_cast<int>(std::min<int64_t>(1024, (n + kWarp - 1) / kWarp * kWarp));
~~~
~~~cpp
    // whole warps, at most 256.
    const int threads = static_cast<int>(std::min<int64_t>(256, (n + kWarp - 1) / kWarp * kWarp));
~~~

~~~bash
.venv-gpu/bin/python py/check_rms.py --device cuda
.venv-gpu/bin/python py/bench_cuda.py
ncu --nvtx --nvtx-include "block_per_row/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py | grep -E "$K"
~~~

~~~text
$ .venv-gpu/bin/python py/check_rms.py --device cuda
rms_norm on cuda: float32  12 cases, largest error 1.86 ulp
rms_norm on cuda: float16  12 cases, largest error 0.94 ulp
rms_norm on cuda: bfloat16 12 cases, largest error 0.68 ulp
$ .venv-gpu/bin/python py/bench_cuda.py
Tesla T4: x is 8192 x 4096 bfloat16, at least 134 MB moved per call
  torch F.rms_norm       0.778 ms   172.5 GB/s
  lab block per row      1.254 ms   107.1 GB/s
  lab thread per row    11.170 ms    12.0 GB/s
  lab triton             0.687 ms   195.3 GB/s
$ M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
$ K='Device 0|__bytes|__t_|Frequency|Cycles  |DRAM Throughput|Compute|Duration|ERR'
$ ncu --nvtx --nvtx-include "block_per_row/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py | grep -E "$K"
  void rms_norm_kernel<BFloat16, float>(const T1 *, const T1 *, T1 *, int, T2) (8192, 1, 1)x(256, 1, 1), Context 1, Stream 7, Device 0, CC 7.5
    dram__bytes_read.sum                                  Mbyte        83.92
    dram__bytes_write.sum                                 Mbyte        78.56
    l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum                3,145,728
    l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum       sector    6,302,832
    DRAM Frequency                  Ghz         4.97
    SM Frequency                    Ghz         1.58
    Elapsed Cycles                cycle    1,153,989
    DRAM Throughput                   %        70.01
    Duration                         us       729.54
    SM Active Cycles              cycle 1,139,609.35
    Compute (SM) Throughput           %        23.55
    OPT   Memory is more heavily utilized than Compute: Look at the Memory Workload Analysis section to identify the
~~~

1.15 million cycles instead of 1.19: 3% fewer. Whatever an SM loses by waiting for its one block, it isn't much, and it isn't the reason. (The benchmark seems to disagree: 1.25 ms against 1.47 is 15% faster. Don't fall for it. In our other sessions the unchanged kernel took 1.23 to 1.52 ms in the same benchmark, and 1.25 was among its times again and again. This is why you count cycles at a fixed clock.)

What's left? The kernel makes 3.1 million load requests to get its bytes, 2 sectors at a time, and reads `x` a second time, even if only from cache. Lesson 12's kernel does neither, and you'll see what that's worth. Put the 1024 back, so that the next lessons start from the same kernel as ours:

<!-- edit: csrc/rms_norm_cuda.cu -->
~~~cpp
    // whole warps, at most 256.
    const int threads = static_cast<int>(std::min<int64_t>(256, (n + kWarp - 1) / kWarp * kWarp));
~~~
~~~cpp
    // whole warps, at most 1024.
    const int threads = static_cast<int>(std::min<int64_t>(1024, (n + kWarp - 1) / kWarp * kWarp));
~~~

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
nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/cold .venv-gpu/bin/python py/profile_rms.py | tail -1
nsys stats --force-export=true --report cuda_gpu_kern_sum --report cuda_api_sum prof/cold.nsys-rep | cut -c1-165
~~~

~~~text
$ nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/cold .venv-gpu/bin/python py/profile_rms.py | tail -1
	/content/cxx-lab/prof/cold.nsys-rep
$ nsys stats --force-export=true --report cuda_gpu_kern_sum --report cuda_api_sum prof/cold.nsys-rep | cut -c1-165
Generating SQLite file prof/cold.sqlite from prof/cold.nsys-rep
Processing [prof/cold.sqlite] with [/opt/nvidia/nsight-systems/2026.3.2/target-linux-x64/reports/cuda_gpu_kern_sum.py]...

 ** CUDA GPU Kernel Summary (cuda_gpu_kern_sum):

 Time (%)  Total Time (ns)  Instances    Avg (ns)      Med (ns)     Min (ns)    Max (ns)   StdDev (ns)                                                  Name
 --------  ---------------  ---------  ------------  ------------  ----------  ----------  -----------  -------------------------------------------------------------
     78.3       54,268,511          5  10,853,702.2  10,022,448.0  10,015,985  13,201,633  1,381,268.8  void rms_norm_thread_per_row_kernel<c10::BFloat16, float>(con
     10.8        7,451,805          5   1,490,361.0   1,489,977.0   1,489,561   1,491,673        862.8  void rms_norm_kernel<c10::BFloat16, float>(const T1 *, const
      5.5        3,792,814          5     758,562.8     759,005.0     755,613     760,156      1,815.6  void at::native::<unnamed>::vectorized_layer_norm_kernel<c10:
      4.0        2,753,715          5     550,743.0     550,365.0     549,821     552,509      1,078.3  rms_norm_kernel
      1.5        1,032,635          2     516,317.5     516,317.5       5,280   1,027,355    722,716.2  void at::native::<unnamed>::distribution_elementwise_grid_str

Processing [prof/cold.sqlite] with [/opt/nvidia/nsight-systems/2026.3.2/target-linux-x64/reports/cuda_api_sum.py]...

 ** CUDA API Summary (cuda_api_sum):

 Time (%)  Total Time (ns)  Num Calls    Avg (ns)     Med (ns)    Min (ns)    Max (ns)   StdDev (ns)                 Name
 --------  ---------------  ---------  ------------  -----------  ---------  ----------  ------------  --------------------------------
     82.6       66,359,646          4  16,589,911.5  5,283,980.0  1,623,768  54,167,918  25,161,963.7  cudaDeviceSynchronize
      8.5        6,793,175         17     399,598.5     10,980.0      6,153   5,215,235   1,261,848.3  cudaLaunchKernel
      7.8        6,225,787          3   2,075,262.3    921,307.0    222,065   5,082,415   2,627,634.0  cuLibraryLoadData
      0.6          499,016          3     166,338.7    125,001.0    116,181     257,834      79,359.9  cudaMalloc
      0.3          221,696          1     221,696.0    221,696.0    221,696     221,696           0.0  cuModuleLoadData
      0.2          126,780          5      25,356.0     20,051.0     14,986      42,296      11,914.9  cuLaunchKernelEx
      0.0           34,497         35         985.6        613.0        382      11,415       1,828.5  cudaGetDriverEntryPointByVersion
      0.0           16,894          3       5,631.3      2,391.0      1,841      12,662       6,094.9  cudaStreamIsCapturing
      0.0            9,942         17         584.8        409.0        212       1,924         530.7  cuKernelGetName
      0.0            9,435          4       2,358.8      1,768.5        586       5,312       2,047.4  cuLibraryGetKernel
      0.0            9,265          1       9,265.0      9,265.0      9,265       9,265           0.0  cuModuleGetLoadingMode
      0.0            6,718          1       6,718.0      6,718.0      6,718       6,718           0.0  cuLogsRegisterCallback
      0.0            5,422          1       5,422.0      5,422.0      5,422       5,422           0.0  cuLogsUnregisterCallback
      0.0            5,420          4       1,355.0        949.0        399       3,123       1,274.8  cudaStreamGetCaptureInfo
      0.0            1,910          2         955.0        955.0        710       1,200         346.5  cudaGetDeviceProperties
~~~

The first call of each kernel now falls inside its range. CUDA loads a kernel's code onto the GPU the first time it's launched, not when the program starts, so the first launch does extra work on the CPU. In `cuda_api_sum`, `cudaLaunchKernel`'s median is 11 microseconds, and its maximum 5.2 *milli*seconds, almost 500 times as long. We expected to see the first launch in the kernels' own times as well. We don't: `block_per_row` takes between 1.490 and 1.492 ms, the first one included. Once the code is on the GPU, it runs like any other time. (`thread_per_row`'s slowest launch is 13.2 ms and its fastest 10.0. That isn't the cold start. It took 13.2 in the warm recording too.) So the damage depends on where you start counting. Anything that starts before the launch gets those 5 ms on top of a kernel of 1.5. Put the warm-up back:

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

Without a GPU: `py/predict.py` gives 0.419 ms at peak bandwidth and 2.00 and 21.67 sectors per request. On the T4, in lesson 13: the timeline lists all the kernels, Nsight Compute's counters for both of yours are recorded, `py/clocks.py` shows the clock rise after a rest, and each prediction is marked as confirmed or not, and why.

**Explain it:** What does Nsight Systems show that Nsight Compute doesn't, and the other way round? Why is Nsight Compute so much slower than the kernel? What is an NVTX range for? What is arithmetic intensity, and what does RMSNorm's tell you before you measure anything? Why is the thread-per-row kernel's sectors per request 21.67 and not 32? How do you tell from the counters whether the second read of `x` came from cache? Why does Nsight Compute say 0.75 ms where the benchmark says 1.47? Why does PyTorch's kernel hardly notice the clock, when yours does? What did 256 threads a block show about our explanation? Why does a cold first call distort a measurement?

**Read.** NVIDIA's [*Nsight Systems User Guide*](https://docs.nvidia.com/nsight-systems/UserGuide/), on `nsys profile` and `nsys stats`. NVIDIA's [*Nsight Compute Profiling Guide*](https://docs.nvidia.com/nsight-compute/ProfilingGuide/), on the speed-of-light section, metrics and clock control. Samuel Williams, Andrew Waterman and David Patterson, [*Roofline: An Insightful Visual Performance Model for Multicore Architectures*](https://doi.org/10.1145/1498765.1498785) (2009).
