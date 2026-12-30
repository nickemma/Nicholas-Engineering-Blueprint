# 13 Fit the GPU runs into one session

## The problem

Lessons 09 to 12 left eighteen steps that need a GPU. You have one for free: Google Colab gives you a notebook on a machine with an NVIDIA T4. But it's only lent. Colab takes the machine back when you've been away too long or had it long enough, and everything on it is gone. How long is long enough? Colab doesn't promise anything. And four of the steps need a changed line in the code, most of them a planted bug. Making those edits by hand on somebody else's machine, against the clock, is how a session ends with results nobody can trust: was the barrier back in when `racecheck` came up clean?

This lesson turns the eighteen steps into one script, checks everything about it that can be checked without a GPU, and then runs it on the T4 in one sitting. You come away with a `results/` directory, one file per step, and a report that sets each prediction from lessons 09 to 12 beside what the GPU measured.

## The mental model

- **A borrowed machine forgets.** It starts empty, and it ends without asking you. So everything it needs goes in with one upload, and everything you want to keep comes out with one download.
- **What ran is what you committed.** The upload is made by `git archive`, which packs the committed files and nothing else: no build directories, no half-finished edits. The packages are pinned, so Colab installs the versions you tested against.
- **A planted bug is a patch.** A patch file names the lines it changes and the lines around them. `git apply` puts it in, and `git apply -R` takes it out. If the file around those lines isn't what the patch expects, `git apply` refuses, so a dry run on your laptop finds a patch that won't apply before you've started.
- **Some steps must pass, and some are meant to fail.** A step that runs a planted bug may exit with an error, and that's its result. Any other step that fails is listed at the end. It doesn't stop the rest, because the next step's result is worth having anyway, and you may not get this machine again.
- **The counters may be locked.** NVIDIA's driver can let only administrators read the GPU's performance counters. On Colab you're root, and the notebook has the capability that counts, `CAP_SYS_ADMIN`.

## The pattern

Script every step that needs the borrowed machine. Check the script without it. Upload, set up, run, download, and only then write the report.

## Build it

### Step 1. The changes as patches

Each patch is one of the edits from lessons 10 and 11, written against your code as it is at the end of lesson 12. Create `gpu/patches/10-late.patch`, the byte offset used as an element count:

<!-- file: gpu/patches/10-late.patch -->
~~~diff
--- a/csrc/rms_norm.cuh
+++ b/csrc/rms_norm.cuh
@@ -51,7 +51,7 @@
 __global__ void rms_norm_kernel(const scalar_t* __restrict__ x,
                                 const scalar_t* __restrict__ w,
                                 scalar_t* __restrict__ y, int n, acc_t eps) {
-    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;
+    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n * sizeof(scalar_t);
     scalar_t* yr = y + static_cast<long long>(blockIdx.x) * n;

     acc_t sum = 0;
~~~

`gpu/patches/10-race.patch`, the missing second barrier:

<!-- file: gpu/patches/10-race.patch -->
~~~diff
--- a/csrc/rms_norm.cuh
+++ b/csrc/rms_norm.cuh
@@ -41,5 +41,4 @@
         }
     }
-    __syncthreads();  // the total is in shared memory
     return total;
 }
~~~

`gpu/patches/11-blocks.patch`, 256 threads a block. This one isn't a bug, it's an experiment:

<!-- file: gpu/patches/11-blocks.patch -->
~~~diff
--- a/csrc/rms_norm_cuda.cu
+++ b/csrc/rms_norm_cuda.cu
@@ -32,8 +32,8 @@ at::Tensor rms_norm_cuda(const at::Tensor& x, const at::Tensor& w, double eps) {
     }
 
     // One block per row, with enough threads for one pass over the row, in
-    // whole warps, at most 1024.
-    const int threads = static_cast<int>(std::min<int64_t>(1024, (n + kWarp - 1) / kWarp * kWarp));
+    // whole warps, at most 256.
+    const int threads = static_cast<int>(std::min<int64_t>(256, (n + kWarp - 1) / kWarp * kWarp));
     const cudaStream_t stream = at::cuda::getCurrentCUDAStream();
 
     AT_DISPATCH_FLOATING_TYPES_AND2(
~~~

`gpu/patches/11-cold.patch`, the profile without its warm-up:

<!-- file: gpu/patches/11-cold.patch -->
~~~diff
--- a/py/profile_rms.py
+++ b/py/profile_rms.py
@@ -15,10 +15,6 @@
     "triton": lambda: torch.ops.lab.rms_norm_triton(x, w, EPS),
 }

-for call in candidates.values():  # warm up: the first launch of each kernel pays for setup
-    call()
-torch.cuda.synchronize()
-
 for name, call in candidates.items():
     with torch.cuda.nvtx.range(name):  # a named range on the profiler's timeline
         for _ in range(5):
~~~

The hunk header, `-51,7 +51,7` between its two pairs of at signs, says where the change starts in the old and the new file, and how many lines it covers. The lines that start with a space are context: they must match your file exactly, or the patch doesn't apply. Lesson 09's thread-per-row kernel needs no patch. It's still in your code, as a second operator.

You can make a patch like these yourself. Make the edit, then run `git diff > gpu/patches/name.patch` and `git checkout` the file.

### Step 2. Setting up the machine

Create `tools/gpu-env.sh`. Every GPU step needs these variables, and lessons 09 to 11 said lesson 13 would set them:

<!-- file: tools/gpu-env.sh -->
~~~sh
# Source this on the GPU machine, in the lab directory, before any GPU step:
#   . tools/gpu-env.sh
# CUDA_HOME is the CUDA inside .venv-gpu: nvcc, the headers, and
# compute-sanitizer, all from NVIDIA's wheels.
export CUDA_HOME="$PWD/.venv-gpu/lib/python3.12/site-packages/nvidia/cu13"
# Compile CUDA code for the GPU in this machine only: 7.5 on Colab's T4.
TORCH_CUDA_ARCH_LIST=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | head -1)
export TORCH_CUDA_ARCH_LIST
# ninja from .venv-gpu, and the two profilers from NVIDIA's packages.
export PATH="$PWD/.venv-gpu/bin:/opt/nvidia/nsight-systems/2026.3.2/bin:/opt/nvidia/nsight-compute/2026.3.1:$PATH"
~~~

Create `tools/gpu-setup.sh`. It runs once on the GPU's machine:

<!-- file: tools/gpu-setup.sh -->
~~~bash
#!/bin/bash
# Set up an Ubuntu 24.04 machine with an NVIDIA GPU for lesson 13: a Colab
# notebook with a T4, or a VM of your own. Run it in the lab directory, as
# root or a user who can sudo. Each part checks whether it's already done, so
# it's safe to run again.
set -euo pipefail

echo "== the GPU and its driver"
nvidia-smi --query-gpu=name,driver_version,compute_cap --format=csv,noheader
driver=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -1)
if [ "${driver%%.*}" -lt 580 ]; then
    echo "driver $driver is older than 580, the oldest that runs CUDA 13" >&2
    exit 1
fi

echo "== the GPU's counters"
# The driver may let only administrators read the performance counters. A
# process with the CAP_SYS_ADMIN capability (bit 21) counts as one, and Colab's
# has it. Without it, Nsight Compute stops with ERR_NVGPUCTRPERM.
caps=$(awk '/^CapEff/ {print $2}' /proc/self/status)
if ! grep -q 'RmProfilingAdminOnly: 1' /proc/driver/nvidia/params; then
    echo "readable by any user"
elif (( 16#$caps >> 21 & 1 )); then
    echo "admin-only, and this process counts as an administrator"
else
    echo "admin-only: the ncu steps will fail. Lesson 13 says how to change that on your own VM." >&2
fi

echo "== compilers, Python headers and the profilers"
# g++ builds the extension; Triton builds a small C launcher, which includes
# Python.h. The profilers come from NVIDIA's apt repository, pinned to the
# builds that go with CUDA 13.4.
if ! [ -x /opt/nvidia/nsight-compute/2026.3.1/ncu ]; then
    curl -fsSLO https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb
    sudo dpkg -i cuda-keyring_1.1-1_all.deb
    rm cuda-keyring_1.1-1_all.deb
    sudo apt-get update -q
    sudo apt-get install -y -q --no-install-recommends build-essential python3-dev \
        nsight-systems-2026.3.2=2026.3.2.476-263238834031v0 \
        nsight-compute-2026.3.1=2026.3.1.2-1
fi

echo "== uv"
export PATH="$HOME/.local/bin:$PATH"
if ! command -v uv >/dev/null; then
    tmp=$(mktemp -d)
    (
        cd "$tmp"
        curl -fsSLO https://github.com/astral-sh/uv/releases/download/0.12.7/uv-x86_64-unknown-linux-gnu.tar.gz
        curl -fsSLO https://github.com/astral-sh/uv/releases/download/0.12.7/uv-x86_64-unknown-linux-gnu.tar.gz.sha256
        sha256sum -c uv-x86_64-unknown-linux-gnu.tar.gz.sha256
        tar -xzf uv-x86_64-unknown-linux-gnu.tar.gz
        mkdir -p ~/.local/bin
        mv uv-x86_64-unknown-linux-gnu/uv uv-x86_64-unknown-linux-gnu/uvx ~/.local/bin/
    )
    rm -r "$tmp"
fi
uv --version

echo "== .venv-gpu"
# Two installs, one index each: PyTorch's packages from PyTorch's index, the
# CUDA compiler and tools from PyPI. NVIDIA's big wheels can be slow to start.
export UV_HTTP_TIMEOUT=600
uv venv -q --allow-existing --python 3.12 .venv-gpu
uv pip install -q --python .venv-gpu -r requirements-gpu.txt
uv pip install -q --python .venv-gpu -r requirements-cuda-build.txt
uv pip check --python .venv-gpu

. tools/gpu-env.sh
echo "== ready"
.venv-gpu/bin/python -c "import torch, triton; print('torch', torch.__version__, 'CUDA', torch.version.cuda, 'triton', triton.__version__, 'GPU', torch.cuda.get_device_name())"
"$CUDA_HOME/bin/nvcc" --version | tail -1
nsys --version
ncu --version | tail -1
~~~

- **The driver.** CUDA 13 needs driver 580 or newer. You can't change it on Colab, so if it's older, you want to know in the first second, not in the middle of a build.
- **The counters.** `/proc/driver/nvidia/params` shows the driver's settings. With `RmProfilingAdminOnly` at 1, only an administrator may read the counters. The driver doesn't ask for your name. It asks whether your process has the capability `CAP_SYS_ADMIN`, bit 21 of the mask in `/proc/self/status`. ([Containers from the kernel up](../../../../cloud-and-network/05-containers-from-the-kernel-up/lessons/08-take-its-powers-away.md) takes such a mask apart.)
- **The packages.** The profilers are pinned to exact builds: NVIDIA's repository has two builds of Nsight Systems 2026.3.2. `build-essential` gives g++ for the extension and gcc for Triton's launcher, which includes `Python.h` from `python3-dev`.
- **uv** is installed as in Foundations 04, from a pinned release with its checksum checked. Colab already has one, and then the script uses that.
- **`.venv-gpu`** gets two installs, one index each, as lesson 09 explained. `uv pip check` then confirms every installed package's requirements are met. Colab has a PyTorch of its own, and this one stays apart from it.

### Step 3. The session

Create `tools/gpu-session.sh`:

<!-- file: tools/gpu-session.sh -->
~~~bash
#!/bin/bash
# Every GPU step of lessons 09 to 12, in lesson order, in one go. Each step's
# commands and output go to results/<step>.txt, the step's name in its
# lesson. Some steps need a changed line, most of them a planted bug: the
# script applies its patch from gpu/patches/, runs them, and takes it out again. A step that fails
# doesn't stop the rest: the script lists the failures at the end.
#
#   tools/gpu-session.sh --dry-run   without a GPU: every patch applies and
#                                   comes out again, leaving the code as it was
#   tools/gpu-session.sh             on the GPU, after tools/gpu-setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PATCHES=gpu/patches
CHANGES="10-late 10-race 11-blocks 11-cold"

sources() { cat csrc/* py/*.py | sha256sum; }

if [ "${1:-}" = --dry-run ]; then
    before=$(sources)
    for change in $CHANGES; do
        git apply "$PATCHES/$change.patch"
        git apply -R "$PATCHES/$change.patch"
        echo "ok  $change applies and comes out"
    done
    [ "$(sources)" = "$before" ] || { echo "the code changed" >&2; exit 1; }
    bash -n tools/gpu-setup.sh
    echo "ok  the code is as it was; tools/gpu-setup.sh parses"
    exit 0
fi

. tools/gpu-env.sh
mkdir -p results prof
failed=""

# If the script stops with a change planted, take it out first.
planted=""
plant() { git apply "$PATCHES/$1.patch"; planted=$1; echo "--  planted $1"; }
unplant() { git apply -R "$PATCHES/$planted.patch"; echo "--  removed $planted"; planted=""; }
trap '[ -z "$planted" ] || unplant' EXIT

# step NAME MUST: run the commands on stdin, one a line, in one shell, and
# save each command and its output to results/NAME.txt. MUST is "ok" if the
# step has to succeed, or "any" for a step that runs a planted bug.
step() {
    local name=$1 must=$2 out=results/$1.txt script start rc=0
    script=$(mktemp)
    {
        echo 'rc=0'
        while IFS= read -r line; do
            [ -n "$line" ] || continue
            printf 'echo %q\n' "\$ $line"
            printf '%s || rc=$?\n' "$line"
        done
        echo 'exit $rc'
    } > "$script"
    start=$SECONDS
    bash -o pipefail "$script" > "$out" 2>&1 < /dev/null || rc=$?
    rm "$script"
    if grep -q ERR_NVGPUCTRPERM "$out"; then
        echo "    the counters are admin-only: see tools/gpu-setup.sh's output" >&2
        rc=1
    fi
    printf '%-4s %-20s exit %d, %d s\n' "$([ $rc = 0 ] && echo ok || echo '!!')" "$name" $rc $((SECONDS - start))
    if [ "$must" = ok ] && [ $rc != 0 ]; then
        failed="$failed $name"
    fi
}

# Lesson 09: the first step builds the extension, CPU and CUDA kernels.
step 00-env ok <<'EOF'
nvidia-smi
.venv-gpu/bin/python -c "import torch, triton; print('torch', torch.__version__, 'CUDA', torch.version.cuda, 'triton', triton.__version__)"
nsys --version
ncu --version | tail -1
EOF
step 09-gpu-info ok <<'EOF'
.venv-gpu/bin/python py/gpu_info.py
EOF
step 09-check-cuda ok <<'EOF'
.venv-gpu/bin/python py/check_rms.py --device cuda
EOF
step 09-bench ok <<'EOF'
.venv-gpu/bin/python py/bench_cuda.py
EOF
step 09-break-cuda ok <<'EOF'
.venv-gpu/bin/python py/check_rms.py --device cuda --op rms_norm_thread_per_row
.venv-gpu/bin/python py/bench_cuda.py
EOF

# Lesson 10.
step 10-async ok <<'EOF'
.venv-gpu/bin/python py/async_launch.py
EOF
plant 10-late
step 10-late any <<'EOF'
.venv-gpu/bin/python py/late_error.py
EOF
step 10-blocking any <<'EOF'
CUDA_LAUNCH_BLOCKING=1 .venv-gpu/bin/python py/late_error.py
EOF
step 10-memcheck any <<'EOF'
PYTORCH_NO_CUDA_MEMORY_CACHING=1 $CUDA_HOME/bin/compute-sanitizer --tool memcheck .venv-gpu/bin/python py/late_error.py --rows 64 2>&1 | head -6
EOF
unplant
plant 10-race
step 10-racecheck any <<'EOF'
.venv-gpu/bin/python py/check_rms.py --device cuda
$CUDA_HOME/bin/compute-sanitizer --tool racecheck .venv-gpu/bin/python py/check_rms.py --device cuda 2>&1 | grep '^=====' | sed -n '1,8p;$p'
EOF
unplant
step 10-racecheck-fixed ok <<'EOF'
$CUDA_HOME/bin/compute-sanitizer --tool racecheck .venv-gpu/bin/python py/check_rms.py --device cuda 2>&1 | tail -5
EOF

# Lesson 11.
step 11-nsys ok <<'EOF'
nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/rms .venv-gpu/bin/python py/profile_rms.py | tail -1
nsys stats --force-export=true --report nvtx_sum --report cuda_gpu_kern_sum prof/rms.nsys-rep | cut -c1-165
EOF
step 11-ncu ok <<'EOF'
M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
K='Device 0|__bytes|__t_|Frequency|Cycles  |DRAM Throughput|Compute|Duration|ERR'
for r in block_per_row thread_per_row; do ncu --nvtx --nvtx-include "$r/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py | grep -E "$K"; done
EOF
step 11-clocks ok <<'EOF'
.venv-gpu/bin/python py/clocks.py
EOF
plant 11-blocks
step 11-blocks ok <<'EOF'
.venv-gpu/bin/python py/check_rms.py --device cuda
.venv-gpu/bin/python py/bench_cuda.py
M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
K='Device 0|__bytes|__t_|Frequency|Cycles  |DRAM Throughput|Compute|Duration|ERR'
ncu --nvtx --nvtx-include "block_per_row/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py | grep -E "$K"
EOF
unplant
plant 11-cold
step 11-cold ok <<'EOF'
nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/cold .venv-gpu/bin/python py/profile_rms.py | tail -1
nsys stats --force-export=true --report cuda_gpu_kern_sum --report cuda_api_sum prof/cold.nsys-rep | cut -c1-165
EOF
unplant

# Lesson 12.
step 12-check-cuda ok <<'EOF'
.venv-gpu/bin/python py/check_rms.py --device cuda --op rms_norm_triton
EOF
step 12-bench ok <<'EOF'
.venv-gpu/bin/python py/bench_cuda.py
.venv-gpu/bin/python py/bench_cuda.py --n 4100
EOF
step 12-ncu ok <<'EOF'
M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
K='Device 0|__bytes|__t_|Frequency|Cycles  |DRAM Throughput|Compute|Duration|ERR'
ncu --nvtx --nvtx-include "triton/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py | grep -E "$K"
EOF

[ -f results/REPORT.md ] || cp gpu/REPORT.md results/REPORT.md
echo "done in $((SECONDS / 60)) min. Now download results/ and prof/."
if [ -n "$failed" ]; then
    echo "failed, though they shouldn't:$failed. Read results/<step>.txt." >&2
    exit 1
fi
~~~

- Every step is written exactly as its lesson shows it, and named after the step's place in its lesson, so `results/10-memcheck.txt` is the output lesson 10's `memcheck` step asks for. They all run on your code as it is at the end of lesson 12, so lesson 09's benchmark has lesson 12's Triton row in it too, and lesson 11's timeline has a `triton` range.
- `step` writes the commands into a small script that echoes each one before it runs it, the same `$ command` lines your captures have had all along. It runs the script with `pipefail`, so a failure in the middle of a pipe counts. Standard input is `/dev/null`, so no program can sit waiting for a keypress.
- `plant` and `unplant` apply and remove a patch. The `trap` on `EXIT` runs whenever the script ends, however it ends, so a script that's interrupted with a bug planted still leaves your code as it was.
- One message counts as a failure even with exit status 0: Nsight Compute's `ERR_NVGPUCTRPERM`, so a step without counters can't pass.

Make the scripts executable, and run the dry run. It doesn't need a GPU:

<!-- run: chmod +x tools/gpu-*.sh && bash tools/gpu-session.sh --dry-run -->

~~~bash
chmod +x tools/gpu-*.sh
./tools/gpu-session.sh --dry-run
~~~

~~~text
$ ./tools/gpu-session.sh --dry-run
ok  10-late applies and comes out
ok  10-race applies and comes out
ok  11-blocks applies and comes out
ok  11-cold applies and comes out
ok  the code is as it was; tools/gpu-setup.sh parses
~~~

### Step 4. The report

Create `gpu/REPORT.md`. The session copies it into `results/` at the end, for you to fill in:

<!-- file: gpu/REPORT.md -->
~~~markdown
# GPU session report

Fill this in on your laptop, from the files in `results/`. Write each measured value as it appears in the file, and name the file. "Confirmed" needs the number. "Not confirmed" needs a reason, or the next thing you'd check.

## The session

| | |
|---|---|
| Date | |
| Where it ran | |
| GPU and driver (`00-env`) | |
| PyTorch, CUDA, Triton (`00-env`) | |
| Nsight Systems, Nsight Compute (`00-env`) | |
| Session script run time | |

## Predictions

| Lesson | Prediction | Measured, and where | Confirmed? Why |
|---|---|---|---|
| 09 | `check_rms.py --device cuda` passes all 36 cases for `rms_norm` | `09-check-cuda` | |
| 09 | It passes for `rms_norm_thread_per_row` too | `09-break-cuda` | |
| 09 | The block-per-row kernel takes at least 0.419 ms: it can't beat the T4's 320 GB/s | `09-bench` | |
| 09 | It gets past half of that rate, 160 GB/s | `09-bench` | |
| 09 | Thread per row is far slower, though its values are right | `09-break-cuda` | |
| 10 | The call returns before the kernel finishes | `10-async` | |
| 10 | With the byte offset, `rms_norm` returns, a later line gets the blame, and step 4 fails too: the error is sticky | `10-late` | |
| 10 | `CUDA_LAUNCH_BLOCKING=1` moves the error to the `rms_norm` line | `10-blocking` | |
| 10 | `memcheck` names the line in `rms_norm.cuh` | `10-memcheck` | |
| 10 | `racecheck` reports a hazard without the second barrier | `10-racecheck` | |
| 10 | `racecheck` reports none with it | `10-racecheck-fixed` | |
| 11 | The timeline lists every kernel; each range is close to five times its kernel | `11-nsys` | |
| 11 | Sectors per load request: 2.00 for block per row, 21.67 for thread per row | `11-ncu` | |
| 11 | Block per row reads near 67.1 MB from device memory: the second read of a row hits cache | `11-ncu` | |
| 11 | Thread per row reads near 134 MB: the T4 works on all 8,192 rows at once, 67.1 MB, and its L2 cache holds 4 MiB, so a row has left the cache before its second read | `11-ncu` | |
| 11 | Bytes read and written over the kernel's duration, against 320 GB/s | `11-ncu` | |
| 11 | Block per row takes as many SM cycles in `py/clocks.py` as under Nsight Compute, whatever the clock | `11-clocks`, `11-ncu` | |
| 11 | After a rest, block per row's first launches are slower, because the SM clock is still low; its cycles stay the same | `11-clocks` | |
| 11 | With 256 threads a block instead of 1024, block per row needs fewer SM cycles: four blocks fit on an SM, not one | `11-blocks` | |
| 11 | Without the warm-up, the first launch's API time and kernel time stand out from the median | `11-cold` | |
| 12 | `rms_norm_triton` passes all 36 cases; float32's largest error can differ from the interpreter's 1.99 ulp | `12-check-cuda` | |
| 12 | At n = 4096, Triton is at least as fast as block per row | `12-bench` | |
| 12 | At n = 4100, Triton loses more than the CUDA kernels | `12-bench` | |
| 12 | Triton: 16.00 sectors per request, 4,194,304 load sectors, 262,144 requests | `12-ncu` | |
| 12 | Triton's device memory reads are near 67.1 MB | `12-ncu` | |

## What surprised you

One paragraph: the prediction that failed by the most, what the counters or the timeline say caused it, and what you'd change in the kernel or in the prediction.
~~~

Every prediction in it comes from a lesson. Writing them down before the session is the point: a prediction written after the measurement isn't one. Ours are the ones we made before our session, and some of them turned out to be wrong. We've left them as they were.

### Step 5. Open the notebook

You need a Google account, and no payment details. Commit everything, run the dry run again on the commit you'll send, and pack it:

~~~bash
git archive --format=tar.gz -o cxx-lab.tar.gz HEAD
~~~

1. Go to [colab.research.google.com](https://colab.research.google.com) and make a new notebook.
2. In the menu, choose **Runtime**, then **Change runtime type**, then **T4 GPU**, and save. Without this you get a machine with no GPU.
3. Put this in the first cell, and run it with the ▶ beside it. A button appears, and you choose `cxx-lab.tar.gz`:

~~~python
from google.colab import files
files.upload()
!mkdir -p cxx-lab && tar -xzf cxx-lab.tar.gz -C cxx-lab
%cd cxx-lab
!nvidia-smi
~~~

A line that starts with `!` is a shell command. `nvidia-smi` must show a Tesla T4.

**If Colab says "You cannot currently connect to a GPU due to usage limits"**, nothing is wrong with your code. We got it ourselves, the day after several GPU sessions. The free GPUs have a limit for each account, and Colab doesn't publish it or say when it resets.

- Choose **Close**, not **Connect without GPU**: these runs need the T4. Try again the next day. It may take longer.
- Close your other Colab tabs, and end old sessions under **Runtime**, then **Manage sessions**. Only choose a GPU when you're about to use it.
- Don't switch to a second Google account. Colab's [rules](https://research.google.com/colaboratory/faq.html) forbid using several accounts to get around its limits.
- Go on without it. Everything up to the dry run works on your own machine, and so does the module's gate. The numbers in lessons 09 to 12 are ours, so you can read on and measure yours later.

### Step 6. Set up, and run

In a second cell. It downloads about 5 GB, and takes about five minutes:

~~~python
!./tools/gpu-setup.sh
~~~

~~~text
== the GPU and its driver
Tesla T4, 580.82.07, 7.5
== the GPU's counters
admin-only, and this process counts as an administrator
== compilers, Python headers and the profilers
[apt's output]
== uv
uv 0.13.17 (x86_64-unknown-linux-gnu)
== .venv-gpu
Using Python 3.12.3 environment at: .venv-gpu
Checked 38 packages in 2ms
All installed packages are compatible
== ready
torch 2.15.0+cu134 CUDA 13.4 triton 3.9.0 GPU Tesla T4
Build cuda_13.4.r13.4/compiler.38855100_0
NVIDIA Nsight Systems version 2026.3.2.476-263238834031v0
Version 2026.3.1.0 (build 38829034) (public-release)
~~~

In a third:

~~~python
!./tools/gpu-session.sh
~~~

~~~text
ok   00-env               exit 0, 3 s
ok   09-gpu-info          exit 0, 4 s
ok   09-check-cuda        exit 0, 50 s
ok   09-bench             exit 0, 9 s
ok   09-break-cuda        exit 0, 13 s
ok   10-async             exit 0, 2 s
--  planted 10-late
ok   10-late              exit 0, 35 s
ok   10-blocking          exit 0, 3 s
!!   10-memcheck          exit 141, 4 s
--  removed 10-late
--  planted 10-race
!!   10-racecheck         exit 1, 52 s
--  removed 10-race
ok   10-racecheck-fixed   exit 0, 45 s
ok   11-nsys              exit 0, 10 s
ok   11-ncu               exit 0, 34 s
ok   11-clocks            exit 0, 29 s
--  planted 11-blocks
ok   11-blocks            exit 0, 58 s
--  removed 11-blocks
--  planted 11-cold
ok   11-cold              exit 0, 47 s
--  removed 11-cold
ok   12-check-cuda        exit 0, 9 s
ok   12-bench             exit 0, 14 s
ok   12-ncu               exit 0, 15 s
done in 7 min. Now download results/ and prof/.
~~~

Each line is one step: `ok`, or `!!` with its exit status, and how long it took. Keep the tab open until it's done. A `!!` is expected for some steps that run a planted bug: `10-racecheck`, because the check fails, and `10-memcheck`, because `head` closes the pipe while the sanitizer is still writing (141 is 128 + 13, and signal 13 is `SIGPIPE`). If any other step fails, the last line names it.

### Step 7. Take the results home

In a fourth cell:

~~~python
!tar -czf results.tar.gz results prof
files.download('results.tar.gz')
~~~

Unpack the file in your lab directory, and check that `results/` has all nineteen files, `00-env.txt` and the eighteen steps, plus `REPORT.md`, *before* you close the notebook. Then choose **Runtime**, **Disconnect and delete runtime**. Somebody else is waiting for that GPU.

`prof/` holds the two Nsight Systems recordings. `.gitignore` already keeps them out of Git. Open them in the Nsight Systems GUI on your laptop, as lesson 11 described. Commit `results/`.

### Step 8. Write the report

Fill in `results/REPORT.md` from the files. Then go back through lessons 09 to 12. Your own output for each step on the T4 is now in `results/`, under the step's name. Put it beside ours. Where the two differ, ask which of the reasons in lesson 11 explains it.

**On a machine of your own.** The scripts don't know about Colab. They run on any Ubuntu 24.04 with an NVIDIA GPU and driver 580 or newer, for example a VM that you rent. We haven't tried that. Two things would be different. Your numbers, because it's another GPU: `py/predict.py` has the T4's peaks in it. And the counters: an ordinary user can't read them. As root, put `options nvidia NVreg_RestrictProfilingToAdminUsers=0` in a file in `/etc/modprobe.d/` and reboot, as [NVIDIA describes](https://developer.nvidia.com/nvidia-development-tools-solutions-err_nvgpuctrperm-permission-issue-performance-counters), or run the session as root. And a rented VM bills until you *delete* it, not until you stop using it.

## Break it

**Change a line a patch depends on.** Add a comment to the line in `csrc/rms_norm.cuh` that `10-late.patch` changes:

<!-- edit: csrc/rms_norm.cuh -->
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;
~~~
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;  // this block's row
~~~

<!-- run: ! bash tools/gpu-session.sh --dry-run -->

~~~bash
./tools/gpu-session.sh --dry-run
~~~

~~~text
$ ./tools/gpu-session.sh --dry-run
error: patch failed: csrc/rms_norm.cuh:51
error: csrc/rms_norm.cuh: patch does not apply
~~~

The code still compiles, and every check still passes. Only the patch broke, because the line it removes isn't in the file any more. Without the dry run you'd find this on the T4, in the middle of the session, after the setup. Take the comment out:

<!-- edit: csrc/rms_norm.cuh -->
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;  // this block's row
~~~
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;
~~~

<!-- run: bash tools/gpu-session.sh --dry-run -->

## Check it

Without a GPU: the dry run applies and removes all four patches, and leaves the code as it was. With the comment added, it fails before you've uploaded anything. After the session: `results/` has nineteen step files, and `REPORT.md` has every row filled in, confirmed or not, with a reason.

**Explain it:** Why does everything go in with one upload and come out with one download? Why is the upload made by `git archive` and not from a copy of your directory? What does a patch's context do, and why does it make the dry run worth having? Why does the session script take a planted bug out in a `trap`, not only after its step? Which steps may fail, and why does the session go on when another one does? What does `ERR_NVGPUCTRPERM` mean, and why doesn't it happen on Colab? What does exit status 141 mean? Why write the predictions down before the session?

**Read.** Git's [`git apply`](https://git-scm.com/docs/git-apply) and [`git archive`](https://git-scm.com/docs/git-archive) documentation. Colab's [FAQ](https://research.google.com/colaboratory/faq.html), on what it gives you and for how long. NVIDIA's [*ERR_NVGPUCTRPERM*](https://developer.nvidia.com/nvidia-development-tools-solutions-err_nvgpuctrperm-permission-issue-performance-counters) page, on the counter permission.
