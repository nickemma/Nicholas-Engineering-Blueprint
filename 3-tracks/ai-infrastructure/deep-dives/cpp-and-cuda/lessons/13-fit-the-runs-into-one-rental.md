# 13 Fit the runs into one rental

## The problem

Lessons 09 to 12 left sixteen steps that need the L4. A rented GPU bills from the moment it's created to the moment it's deleted, whether it's computing, installing packages, or waiting while you fix a typo. Three of the steps also need a planted bug in place, and making those edits by hand on a remote machine, under a running meter, is how a session ends with results nobody can trust: was the barrier back in when `racecheck` came up clean?

This lesson turns the sixteen steps into one script, checks everything about it that can be checked without a GPU, and then runs it on the L4 in one sitting. You come away with a `results/` directory, one file per step, and a report that sets each prediction from lessons 09 to 12 beside what the GPU measured.

## The mental model

- **The meter runs from create to delete.** Setup, idle time and the minutes after the last step all count. A stopped VM can still bill for its disk, so the session ends with a delete, not a stop.
- **What ran is what you committed.** The VM gets your code from `git archive`, which packs the committed files and nothing else: no build directories, no half-finished edits. The packages are pinned, so the VM installs the versions you tested against.
- **A planted bug is a patch.** A patch file names the lines it changes and the lines around them. `git apply` puts it in, and `git apply -R` takes it out. If the file around those lines isn't what the patch expects, `git apply` refuses, so a dry run on your laptop finds a patch that won't apply before you've paid for anything.
- **Some steps must pass, and some are meant to fail.** A step that runs a planted bug may exit with an error, and that's its result. Any other step that fails stops the script, with the planted bug taken out first.
- **The counters may be locked.** NVIDIA's driver can let only administrators read the GPU's performance counters. On a VM where you're root, one module option, read when the driver loads, unlocks them.

## The pattern

Script every paid step. Check the script without the GPU. Set up, run, copy the results off, delete the VM, and only then write the report.

## Build it

### Step 1. The planted bugs as patches

Each patch is one of the Break it edits from lessons 10 and 11, written against your code as it is at the end of lesson 12. Create `l4/patches/10-late.patch`, the byte offset used as an element count:

<!-- file: l4/patches/10-late.patch -->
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

`l4/patches/10-race.patch`, the missing second barrier:

<!-- file: l4/patches/10-race.patch -->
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

`l4/patches/11-cold.patch`, the benchmark without its warm-up:

<!-- file: l4/patches/11-cold.patch -->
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

You can make a patch like these yourself. Make the edit, then run `git diff > l4/patches/name.patch` and `git checkout` the file.

### Step 2. Setting up the VM

Create `tools/l4-env.sh`. Every GPU step needs these variables, and lessons 09 to 11 said lesson 13 would set them:

<!-- file: tools/l4-env.sh -->
~~~sh
# Source this on the L4, in the lab directory, before any GPU step:
#   . tools/l4-env.sh
# CUDA_HOME is the CUDA inside .venv-gpu: nvcc, the headers, and
# compute-sanitizer, all from NVIDIA's wheels.
export CUDA_HOME="$PWD/.venv-gpu/lib/python3.12/site-packages/nvidia/cu13"
# Compile CUDA code for the L4 only: compute capability 8.9.
export TORCH_CUDA_ARCH_LIST=8.9
# ninja from .venv-gpu, and the two profilers from NVIDIA's packages.
export PATH="$PWD/.venv-gpu/bin:/opt/nvidia/nsight-systems/2026.3.2/bin:/opt/nvidia/nsight-compute/2026.3.1:$PATH"
~~~

Create `tools/l4-setup.sh`. It runs once on the VM:

<!-- file: tools/l4-setup.sh -->
~~~bash
#!/bin/bash
# Set up a fresh Ubuntu 24.04 VM with an NVIDIA L4 for lesson 13. Run it in
# the lab directory, as a user who can sudo. Each part checks whether it's
# already done, so it's safe to run again.
set -euo pipefail

echo "== the GPU and its driver"
nvidia-smi --query-gpu=name,driver_version,compute_cap --format=csv,noheader
driver=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -1)
if [ "${driver%%.*}" -lt 580 ]; then
    echo "driver $driver is older than 580, the oldest that runs CUDA 13" >&2
    exit 1
fi

echo "== the GPU's counters"
# By default the driver may let only administrators read the performance
# counters, and Nsight Compute then stops with ERR_NVGPUCTRPERM. The setting
# is a kernel module option, read when the driver loads, so it needs a reboot.
if grep -q 'RmProfilingAdminOnly: 1' /proc/driver/nvidia/params; then
    echo 'options nvidia NVreg_RestrictProfilingToAdminUsers=0' |
        sudo tee /etc/modprobe.d/nvidia-profiling.conf
    sudo update-initramfs -u -k all
    echo "Counters were admin-only. Reboot (sudo reboot), then run this script again." >&2
    exit 2
fi
echo "readable by any user"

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

. tools/l4-env.sh
echo "== ready"
.venv-gpu/bin/python -c "import torch, triton; print('torch', torch.__version__, 'CUDA', torch.version.cuda, 'triton', triton.__version__, 'GPU', torch.cuda.get_device_name())"
"$CUDA_HOME/bin/nvcc" --version | tail -1
nsys --version
ncu --version | tail -1
~~~

- **The driver.** CUDA 13 needs driver 580 or newer. A VM with an older one fails here, in the first second, not later, in the middle of a build.
- **The counters.** `/proc/driver/nvidia/params` shows the driver's settings. If `RmProfilingAdminOnly` is 1, Nsight Compute would stop with `ERR_NVGPUCTRPERM`, so the script sets the option that turns it off, rebuilds the initial ramdisk that loads the driver at boot, and asks you to reboot. It's NVIDIA's documented fix. On a machine you don't administer, you'd have to ask for it instead.
- **The packages.** The profilers are pinned to exact builds: NVIDIA's repository has two builds of Nsight Systems 2026.3.2. `build-essential` gives g++ for the extension and gcc for Triton's launcher, which includes `Python.h` from `python3-dev`.
- **uv** is installed as in Foundations 04, from a pinned release with its checksum checked.
- **`.venv-gpu`** gets two installs, one index each, as lesson 09 explained. `uv pip check` then confirms every installed package's requirements are met.

### Step 3. The session

Create `tools/l4-session.sh`:

<!-- file: tools/l4-session.sh -->
~~~bash
#!/bin/bash
# Every GPU step of lessons 09 to 12, in lesson order, in one go. Each step's
# commands and output go to results/<step>.txt, the step's name in its
# lesson. Three steps need a planted bug: the script applies its patch from
# l4/patches/, runs them, and takes the patch out again.
#
#   tools/l4-session.sh --dry-run   before you rent: every patch applies and
#                                   comes out again, leaving the code as it was
#   tools/l4-session.sh             on the L4, after tools/l4-setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PATCHES=l4/patches
BUGS="10-late 10-race 11-cold"

sources() { cat csrc/* py/*.py | sha256sum; }

if [ "${1:-}" = --dry-run ]; then
    before=$(sources)
    for bug in $BUGS; do
        git apply "$PATCHES/$bug.patch"
        git apply -R "$PATCHES/$bug.patch"
        echo "ok  $bug applies and comes out"
    done
    [ "$(sources)" = "$before" ] || { echo "the code changed" >&2; exit 1; }
    bash -n tools/l4-setup.sh
    echo "ok  the code is as it was; tools/l4-setup.sh parses"
    exit 0
fi

. tools/l4-env.sh
mkdir -p results prof

# If a step fails with a bug planted, take the bug out before stopping.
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
        echo "the counters are admin-only: run tools/l4-setup.sh, which says how to fix it" >&2
        rc=1
    fi
    printf '%-4s %-20s exit %d, %d s\n' "$([ $rc = 0 ] && echo ok || echo '!!')" "$name" $rc $((SECONDS - start))
    if [ "$must" = ok ] && [ $rc != 0 ]; then
        echo "$name failed: read $out" >&2
        exit 1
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
PYTORCH_NO_CUDA_MEMORY_CACHING=1 $CUDA_HOME/bin/compute-sanitizer --tool memcheck .venv-gpu/bin/python py/late_error.py --rows 64 2>&1 | head -20
EOF
unplant
plant 10-race
step 10-racecheck any <<'EOF'
.venv-gpu/bin/python py/check_rms.py --device cuda
$CUDA_HOME/bin/compute-sanitizer --tool racecheck .venv-gpu/bin/python py/check_rms.py --device cuda 2>&1 | tail -20
EOF
unplant
step 10-racecheck-fixed ok <<'EOF'
$CUDA_HOME/bin/compute-sanitizer --tool racecheck .venv-gpu/bin/python py/check_rms.py --device cuda 2>&1 | tail -5
EOF

# Lesson 11.
step 11-nsys ok <<'EOF'
nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/rms .venv-gpu/bin/python py/profile_rms.py
nsys stats --report nvtx_sum --report cuda_gpu_kern_sum prof/rms.nsys-rep
EOF
step 11-ncu ok <<'EOF'
M=dram__bytes_read.sum,dram__bytes_write.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
for r in block_per_row thread_per_row; do ncu --nvtx --nvtx-include "$r/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py; done
EOF
plant 11-cold
step 11-cold ok <<'EOF'
nsys profile --trace=cuda,nvtx --force-overwrite=true -o prof/cold .venv-gpu/bin/python py/profile_rms.py
nsys stats --report cuda_gpu_kern_sum --report cuda_api_sum prof/cold.nsys-rep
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
ncu --nvtx --nvtx-include "triton/" --launch-count 1 --section SpeedOfLight --metrics $M .venv-gpu/bin/python py/profile_rms.py
EOF

[ -f results/REPORT.md ] || cp l4/REPORT.md results/REPORT.md
echo "done in $((SECONDS / 60)) min. Copy results/ and prof/ off the VM, then stop and delete it."
~~~

- Every step is written exactly as its lesson shows it, and named after the step's place in its lesson, so `results/10-memcheck.txt` is the output lesson 10's `memcheck` step asks for. They all run on your code as it is at the end of lesson 12, so lesson 09's benchmark has lesson 12's Triton row in it too, and lesson 11's timeline has a `triton` range.
- `step` writes the commands into a small script that echoes each one before it runs it, the same `$ command` lines your captures have had all along. It runs the script with `pipefail`, so a failure in the middle of a pipe counts. Standard input is `/dev/null`, so no program can sit waiting for a keypress.
- `plant` and `unplant` apply and remove a patch. The `trap` on `EXIT` runs whenever the script ends, however it ends, so a step that stops the script with a bug planted still leaves your code as it was.
- One message counts as a failure even with exit status 0: Nsight Compute's `ERR_NVGPUCTRPERM`, so a step without counters can't pass.

Make the scripts executable, and run the dry run. It doesn't need a GPU:

<!-- run: bash tools/l4-session.sh --dry-run -->

~~~bash
chmod +x tools/l4-*.sh
./tools/l4-session.sh --dry-run
~~~

~~~text
$ ./tools/l4-session.sh --dry-run
ok  10-late applies and comes out
ok  10-race applies and comes out
ok  11-cold applies and comes out
ok  the code is as it was; tools/l4-setup.sh parses
~~~

### Step 4. The report

Create `l4/REPORT.md`. The session copies it into `results/` at the end, for you to fill in:

<!-- file: l4/REPORT.md -->
~~~markdown
# L4 session report

Fill this in on your laptop, from the files in `results/`. Write each measured value as it appears in the file, and name the file. "Confirmed" needs the number. "Not confirmed" needs a reason, or the next thing you'd check.

## The session

| | |
|---|---|
| Date | |
| Provider, machine type and region | |
| GPU and driver (`00-env`) | |
| PyTorch, CUDA, Triton (`00-env`) | |
| Nsight Systems, Nsight Compute (`00-env`) | |
| Hourly rate | |
| Billed time, start to delete | |
| Cost | |
| Session script run time | |
| VM stopped and deleted at | |

## Predictions

| Lesson | Prediction | Measured, and where | Confirmed? Why |
|---|---|---|---|
| 09 | `check_rms.py --device cuda` passes all 36 cases for `rms_norm` | `09-check-cuda` | |
| 09 | It passes for `rms_norm_thread_per_row` too | `09-break-cuda` | |
| 09 | The block-per-row kernel gets close to the L4's 300 GB/s | `09-bench` | |
| 09 | Thread per row is far slower, though its values are right | `09-break-cuda` | |
| 10 | The call returns before the kernel finishes | `10-async` | |
| 10 | With the byte offset, step 3 fails, and so does step 4: the error is sticky | `10-late` | |
| 10 | `CUDA_LAUNCH_BLOCKING=1` moves the error to the `rms_norm` line | `10-blocking` | |
| 10 | `memcheck` names the line in `rms_norm.cuh` | `10-memcheck` | |
| 10 | `racecheck` reports a hazard without the second barrier | `10-racecheck` | |
| 10 | `racecheck` reports none with it | `10-racecheck-fixed` | |
| 11 | The timeline lists every kernel; each range is close to five times its kernel | `11-nsys` | |
| 11 | Sectors per load request: 2.00 for block per row, 21.67 for thread per row | `11-ncu` | |
| 11 | Device memory reads near 67.1 MB if the second read of each row hits cache, near 134 MB if not | `11-ncu` | |
| 11 | Bytes read and written over the kernel's duration, against 300 GB/s | `11-ncu` | |
| 11 | Without the warm-up, the first launch's API time and kernel time stand out from the median | `11-cold` | |
| 12 | `rms_norm_triton` passes all 36 cases; float32's largest error can differ from the interpreter's 1.99 ulp | `12-check-cuda` | |
| 12 | At n = 4096, Triton is at least as fast as block per row | `12-bench` | |
| 12 | At n = 4100, Triton loses more than the CUDA kernels | `12-bench` | |
| 12 | Triton: 16.00 sectors per request, 4,194,304 load sectors, 262,144 requests | `12-ncu` | |
| 12 | Triton's device memory reads are near 67.1 MB | `12-ncu` | |

## What surprised you

One paragraph: the prediction that failed by the most, what the counters or the timeline say caused it, and what you'd change in the kernel or in the prediction.
~~~

Every prediction in it comes from a lesson. Writing them down before the session is the point: a prediction written after the measurement isn't one.

### Step 5. Before you rent

Commit everything, and run the dry run again on the commit you'll send. The session's run time is mostly downloads and the sanitizers. Plan for about an hour:

| Part | About |
|---|---|
| Create the VM and wait for SSH | 5 minutes |
| `tools/l4-setup.sh`: about 5 GB of packages, and maybe one reboot | 15 minutes |
| `tools/l4-session.sh`: the first step builds the extension; `racecheck` runs `check_rms.py` many times slower than normal | 20 to 30 minutes |
| Copy the results off, and delete the VM | 5 minutes |

Look up the hourly rate before you start, and write it in the report. Set a budget alert with the provider if it offers one.

The VM: Ubuntu 24.04, one NVIDIA L4, and an NVIDIA driver, 580 or newer. On Google Cloud, that's a `g2-standard-4` machine. Use the provider's own way of installing the driver, and give the VM about 50 GB of disk. Add its address to `~/.ssh/config` as the host `l4`.

### Step 6. On the L4

Send the committed code, and log in:

~~~bash
git archive --format=tar HEAD | ssh l4 'mkdir -p cxx-lab && tar -x -C cxx-lab'
ssh l4
~~~

On the VM, start `tmux`, so a dropped SSH connection doesn't stop the session. If your connection drops, `ssh l4` and `tmux attach` take you back to it. Then set up:

~~~bash
tmux new -s l4
cd cxx-lab
./tools/l4-setup.sh
~~~

> **Not measured yet.** This step needs the L4. Lesson 13 runs it, and its output goes here.

If it stopped to ask for a reboot, run `sudo reboot`, log in again, and run it once more. Then run the session:

~~~bash
./tools/l4-session.sh
~~~

> **Not measured yet.** This step needs the L4. Lesson 13 runs it, and its output goes here.

Each line is one step: `ok`, or `!!` with its exit status, and how long it took. A `!!` is expected for the steps that run a planted bug. On any other step, the script stops and names the file to read.

### Step 7. Copy the results off, and delete the VM

On your laptop:

~~~bash
scp -r l4:cxx-lab/results l4:cxx-lab/prof .
ls results
~~~

Check that `results/` has all seventeen files, `00-env.txt` and the sixteen steps, plus `REPORT.md`, before you delete anything. Then delete the VM with the provider's console or command line, and check that the provider's list of instances and disks no longer shows it. Write the billed time, start to delete, in the report.

`prof/` holds the two Nsight Systems recordings. `.gitignore` already keeps them out of Git. Open them in the Nsight Systems GUI on your laptop, as lesson 11 described. Commit `results/`.

### Step 8. Write the report

Fill in `results/REPORT.md` from the files. Then go back through lessons 09 to 12: each "Not measured yet" in your notes now has its output in `results/`, under the same name. Reread what each lesson said after it, against what the GPU actually did.

## Break it

**Change a line a patch depends on.** Add a comment to the line in `csrc/rms_norm.cuh` that `10-late.patch` changes:

<!-- edit: csrc/rms_norm.cuh -->
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;
~~~
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;  // this block's row
~~~

<!-- run: ! bash tools/l4-session.sh --dry-run -->

~~~bash
./tools/l4-session.sh --dry-run
~~~

~~~text
$ ./tools/l4-session.sh --dry-run
error: patch failed: csrc/rms_norm.cuh:51
error: csrc/rms_norm.cuh: patch does not apply
~~~

The code still compiles, and every check still passes. Only the patch broke, because the line it removes isn't in the file any more. Without the dry run you'd find this on the L4, in the middle of the session, after the setup had already been paid for. Take the comment out:

<!-- edit: csrc/rms_norm.cuh -->
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;  // this block's row
~~~
~~~cpp
    const scalar_t* xr = x + static_cast<long long>(blockIdx.x) * n;
~~~

<!-- run: bash tools/l4-session.sh --dry-run -->

## Check it

Without a GPU: the dry run applies and removes all three patches, and leaves the code as it was. With the comment added, it fails before anything is rented. After the session: `results/` has seventeen step files, `REPORT.md` has every row filled in, confirmed or not with a reason, and the billed time and cost, and the VM is deleted.

**Explain it:** What does a rented GPU bill for, besides computing? Why does the VM get the code from `git archive` and not from a copy of your directory? What does a patch's context do, and why does it make the dry run worth having? Why does the session script take a planted bug out in a `trap`, not only after its step? Which steps may fail, and why doesn't that stop the session? What does `ERR_NVGPUCTRPERM` mean, and why does fixing it need a reboot? Why write the predictions down before the session?

**Read.** Git's [`git apply`](https://git-scm.com/docs/git-apply) and [`git archive`](https://git-scm.com/docs/git-archive) documentation. NVIDIA's [*ERR_NVGPUCTRPERM*](https://developer.nvidia.com/nvidia-development-tools-solutions-err_nvgpuctrperm-permission-issue-performance-counters) page, on the counter permission. Google Cloud's [*GPU machine types*](https://cloud.google.com/compute/docs/gpus), on the G2 machines and their L4.
