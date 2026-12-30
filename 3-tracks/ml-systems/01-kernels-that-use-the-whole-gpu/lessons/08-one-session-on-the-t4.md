# 08 One session on the T4

## The problem

You have about twenty predictions and no T4. Google Colab lends you one for free, when it has one, for as long as it likes. In the deep dive you turned that into one script and one sitting, and here you do it again, with less help.

One thing is new. This time you've planted no bugs for the T4 to find, and the risk is quieter: you come home with a page of numbers, and explain them *afterwards*. Any number can be explained afterwards. So this session's dry run also fails if a step has no prediction.

## The mental model

- **An explanation made after the measurement is a story.** A prediction written before can be wrong, and that's how you learn which part of your picture of the machine is wrong.
- **A wrong prediction is a result.** Keep it, with the reason. The useful question is which assumption failed: the clock, the bandwidth, the units, or the overlap?
- **One upload, one script, one download.** A step that fails doesn't stop the others, because you may not get this machine again today.
- **You may not get one at all.** Then the module is still finished, except for the last column.

## The pattern

Commit the predictions. Check everything that can be checked at home. Run it all in one go. Then fill in the report row by row, before you change any code.

## Build it

### Step 1. Launch each kernel once

The profiler and the sanitizer slow every launch down, and `sustained` launches many times. Give `csrc/matmul.cu` a mode that launches each kernel once:

<!-- edit: csrc/matmul.cu -->
~~~cpp
int main() {
  const std::pair<const char*, Launch> kernels[] = {
~~~
~~~cpp
int main(int argc, char** argv) {
  const std::pair<const char*, Launch> kernels[] = {
~~~

<!-- edit: csrc/matmul.cu -->
~~~cpp
  for (const auto& [name, launch] : kernels)
    for (const int n : {1, 31, 32, 100, 513}) {
~~~
~~~cpp
  if (argc > 1) {  // N: each kernel once at that size, for the profiler and the sanitizer
    const int n = std::atoi(argv[1]);
    for (const auto& [name, launch] : kernels)
      std::printf("%-9s n %4d: largest error %.1e\n", name, n, largest_error(launch, n, std::min(n, 64)));
    return 0;
  }
  for (const auto& [name, launch] : kernels)
    for (const int n : {1, 31, 32, 100, 513}) {
~~~

It compares only the first 64 rows of the result, because the slow double reference would eat up your time on the T4. `against_cublas` has such a mode already.

### Step 2. What the T4 machine needs

Create `requirements-gpu.txt`. There's no PyTorch in it, so it's a smaller download than the deep dive's:

<!-- file: requirements-gpu.txt -->
~~~text
# On the T4: the compiler, NVIDIA's matmul library from the same CUDA 13.4,
# and the checker for memory errors and races.
-r requirements-cuda-build.txt
nvidia-cublas==13.8.0.4
nvidia-cuda-nvrtc==13.4.92
nvidia-cuda-sanitizer-api==13.4.92
~~~

Create `tools/gpu-setup.sh`:

<!-- file: tools/gpu-setup.sh -->
~~~sh
#!/bin/bash
# Set up an Ubuntu 24.04 machine with an NVIDIA GPU for the session: a Colab
# notebook with a T4, or a VM of your own. Run it in the lab directory. Each
# part checks whether it's already done, so it's safe to run again.
set -euo pipefail

echo "== the GPU and its driver"
nvidia-smi --query-gpu=name,driver_version,compute_cap --format=csv,noheader
driver=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -1)
if [ "${driver%%.*}" -lt 580 ]; then
    echo "driver $driver is older than 580, the oldest that runs CUDA 13" >&2
    exit 1
fi

echo "== compiler and profiler"
if ! [ -x /opt/nvidia/nsight-compute/2026.3.1/ncu ]; then
    keyring=$(mktemp --suffix=.deb)
    curl -fsSL -o "$keyring" https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb
    sudo dpkg -i "$keyring"
    sudo apt-get update -q
    sudo apt-get install -y -q --no-install-recommends build-essential nsight-compute-2026.3.1=2026.3.1.2-1
fi

echo "== .venv-gpu"
export UV_HTTP_TIMEOUT=600  # NVIDIA's big wheels can be slow to start
command -v uv > /dev/null || pip install -q uv==0.12.7
uv venv -q --allow-existing --python 3.12 .venv-gpu
uv pip install -q --python .venv-gpu -r requirements-gpu.txt
uv pip check --python .venv-gpu
echo "== ready"
~~~

### Step 3. The session

Create `tools/gpu-session.sh`. It compiles all six programs, then runs ten steps:

<!-- file: tools/gpu-session.sh -->
~~~sh
#!/bin/bash
# Every T4 step of this module, in lesson order, in one go. Each step's
# commands and output go to results/<step>.txt. A step that fails doesn't stop
# the rest: the script lists the failures at the end.
#
#   tools/gpu-session.sh --dry-run   without a GPU: every program compiles, and
#                                   every step has a prediction in gpu/REPORT.md
#   tools/gpu-session.sh             on the GPU, after tools/gpu-setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
dry=""
[ "${1:-}" != --dry-run ] || dry=yes

tools=.venv-gpu
[ -z "$dry" ] || tools=.cuda-tools
CUDA=$PWD/$tools/lib/python3.12/site-packages/nvidia/cu13
export PATH="$CUDA/bin:/opt/nvidia/nsight-compute/2026.3.1:$PATH"
export LD_LIBRARY_PATH="$CUDA/lib:${LD_LIBRARY_PATH:-}"
mkdir -p build/t4 results
failed=""

# Compile every program at once, for the T4.
names=() jobs=()
for source in roofline matmul occupancy matmul_half softmax against_cublas; do
    nvcc -arch=sm_75 -O3 -std=c++20 -o "build/t4/$source" "csrc/$source.cu" &
    names+=("$source") jobs+=($!)
done
for i in "${!jobs[@]}"; do
    wait "${jobs[$i]}" || { echo "csrc/${names[$i]}.cu doesn't compile" >&2; exit 1; }
done
echo "ok   ${#jobs[@]} programs compile"

# step NAME: run the commands on stdin, one a line, in one shell, and save each
# command and its output to results/NAME.txt.
step() {
    local name=$1 out=results/$1.txt script="" line start rc=0
    while IFS= read -r line; do
        script+="echo $(printf %q "\$ $line")"$'\n'"$line || rc=\$?"$'\n'
    done
    script="rc=0"$'\n'"$script"'exit $rc'
    if [ -n "$dry" ]; then
        bash -n <<< "$script" || rc=1
        grep -qF "\`$name\`" gpu/REPORT.md || { echo "     no prediction uses $name" >&2; rc=1; }
        printf '%-4s %s\n' "$([ $rc = 0 ] && echo ok || echo '!!')" "$name"
    else
        start=$SECONDS
        bash -o pipefail -c "$script" > "$out" 2>&1 < /dev/null || rc=$?
        printf '%-4s %-14s exit %d, %d s\n' "$([ $rc = 0 ] && echo ok || echo '!!')" "$name" $rc $((SECONDS - start))
    fi
    [ $rc = 0 ] || failed="$failed $name"
}

step 00-env <<'EOF'
nvidia-smi
nvcc --version | tail -1
ncu --version | tail -1
EOF
step 01-roofline <<'EOF'
build/t4/roofline > results/roofline.csv
python3 py/roofline.py results/roofline.csv
EOF
step 02-matmul <<'EOF'
build/t4/matmul
EOF
step 02-counters <<'EOF'
M=dram__bytes_read.sum,l1tex__t_requests_pipe_lsu_mem_global_op_ld.sum,l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum
K='Device 0|dram__|l1tex__|SM Frequency|Duration|DRAM Throughput|Compute \(SM\)|ERR'
ncu --section SpeedOfLight --metrics $M build/t4/matmul 2000 | grep -E "$K"
ncu --section SpeedOfLight --metrics $M build/t4/matmul 2048 | grep -E "$K"
EOF
step 03-sanitizer <<'EOF'
compute-sanitizer --tool racecheck build/t4/matmul 130 | tail -4
compute-sanitizer --tool memcheck build/t4/matmul 130 | tail -4
EOF
step 04-occupancy <<'EOF'
build/t4/occupancy
EOF
step 05-half <<'EOF'
build/t4/matmul_half
EOF
step 06-softmax <<'EOF'
build/t4/softmax
EOF
step 07-cublas <<'EOF'
build/t4/against_cublas
EOF
step 07-counters <<'EOF'
K='Device 0|SM Frequency|Duration|DRAM Throughput|Compute \(SM\)|ERR'
ncu --section SpeedOfLight build/t4/against_cublas 2048 | grep -E "$K"
EOF

[ -n "$dry" ] || [ -f results/REPORT.md ] || cp gpu/REPORT.md results/REPORT.md
if [ -n "$failed" ]; then
    echo "failed:$failed" >&2
    exit 1
fi
echo "done in $SECONDS s"
~~~

- **`step`** reads its commands from the lines below it, writes each one and its output to `results/`, and remembers the name if something fails.
- **`dry`** changes two things. It compiles with the compiler you have here. And instead of running a step, it checks the step's syntax, and that `gpu/REPORT.md` mentions it.

### Step 4. The report comes first

Create `gpu/REPORT.md`. These are *our* predictions, from the tables in lessons 01 to 07. Put yours in their place:

<!-- file: gpu/REPORT.md -->
~~~markdown
# T4 session report

Fill this in from the files in `results/`. Copy each measured value as it's written there. "Confirmed" needs the number. "Not confirmed" needs a reason, or the next thing you'd check.

| | |
|---|---|
| Date, and where it ran | |
| GPU, driver, CUDA, Nsight Compute (`00-env`) | |
| Time for the whole session | |

## Predictions

| Lesson | Prediction | Step | Measured | Confirmed? Why? |
|---|---|---|---|---|
| 01 | Bandwidth at `K` = 1: about 240 GB/s | `01-roofline` | | |
| 01 | Peak: 5 to 6.4 TFLOP/s | `01-roofline` | | |
| 01 | Ridge point: between `K` = 64 and `K` = 128 | `01-roofline` | | |
| 01 | The SM clock is lower at `K` = 512 than at `K` = 1 | `01-roofline` | | |
| 02 | Naive: 116 to 768 GFLOP/s, we'd say 300. Under 10% of the peak | `02-matmul` | | |
| 02 | Naive: *n* = 2,048 is slower than 2,000 | `02-matmul`, `02-counters` | | |
| 02 | Naive: 2.50 sectors per load request | `02-counters` | | |
| 03 | Tiles of 16: 800 to 960 GFLOP/s | `02-matmul` | | |
| 03 | Tiles of 32: 800 if the units count bytes, 1,280 if they count loads | `02-matmul` | | |
| 03 | Tiled: 2,000 and 2,048 are equally fast | `02-matmul` | | |
| 03 | No race and no bad access in any kernel | `03-sanitizer` | | |
| 04 | 8 warps keep the arithmetic busy, not 16 | `04-occupancy` | | |
| 04 | 64, 4 is the fastest setting, at about 2,000 GFLOP/s | `02-matmul` | | |
| 04 | 32, 8 is slower than 32, 4, and 64, 8 slower than 64, 4 | `02-matmul` | | |
| 05 | Float sums: about 2,800 GFLOP/s, error at most 4.9e-04 | `05-half` | | |
| 05 | Half sums: about 4,000 GFLOP/s, error a few percent at 2,048 | `05-half` | | |
| 06 | Naive softmax: right for scores to 5, infinite error for scores to 100 | `06-softmax` | | |
| 06 | Safe softmax: right for both, 1.1 ms at the very least, at most 20% slower than naive | `06-softmax` | | |
| 07 | Loading ahead beats 64, 4, and stays under 3,200 GFLOP/s | `07-cublas` | | |
| 07 | cuBLAS in float: about 5,000 GFLOP/s, so we reach half of it | `07-cublas` | | |
| 07 | cuBLAS uses the SMs more, and global memory less, than our kernels | `07-counters` | | |

## What surprised you

The prediction that was furthest off, what the counters say caused it, and what you'd change: the kernel, or the prediction.
~~~

Do the dry run, and commit:

<!-- run: chmod +x tools/gpu-setup.sh tools/gpu-session.sh && bash -n tools/gpu-setup.sh && ./tools/gpu-session.sh --dry-run -->

~~~bash
chmod +x tools/gpu-setup.sh tools/gpu-session.sh
./tools/lab ./tools/gpu-session.sh --dry-run
git add -A && git commit -qm "Predictions, before the session"
~~~

~~~text
$ chmod +x tools/gpu-setup.sh tools/gpu-session.sh
$ ./tools/lab ./tools/gpu-session.sh --dry-run
ok   6 programs compile
ok   00-env
ok   01-roofline
ok   02-matmul
ok   02-counters
ok   03-sanitizer
ok   04-occupancy
ok   05-half
ok   06-softmax
ok   07-cublas
ok   07-counters
done in 16 s
~~~

### Step 5. On Colab

Pack exactly what you committed:

~~~bash
git archive --format=tar.gz -o build/kernel-lab.tar.gz HEAD
~~~

Open a new notebook on [Colab](https://colab.research.google.com). Choose **Runtime**, then **Change runtime type**, then **T4 GPU**. Run this in the first cell, and choose `build/kernel-lab.tar.gz` when it asks:

~~~python
from google.colab import files
files.upload()
!mkdir -p kernel-lab && tar -xzf kernel-lab.tar.gz -C kernel-lab
%cd kernel-lab
!./tools/gpu-setup.sh
~~~

And this in the second:

~~~python
!./tools/gpu-session.sh
!tar -czf results.tar.gz results
files.download('results.tar.gz')
~~~

Unpack `results.tar.gz` in your lab directory, look through `results/`, and only then choose **Runtime**, **Disconnect and delete runtime**.

**If Colab says "You cannot currently connect to a GPU due to usage limits"**, close the message and try again another day. It happened to us with this very module. Close your other Colab notebooks, and don't use a second account to get around the limit: Colab's [rules](https://research.google.com/colaboratory/faq.html) forbid that. No other lesson waits for it.

**Measured on Colab's T4, 2026-12-27.** The session took about four minutes, setup not included. Of the 21 predictions, 12 held, 3 held in part, and 6 were wrong: the peak, the slow 2,048, tiles of 16, the cost of the safe softmax, loading ahead, and cuBLAS in float. The numbers are in the tables of lessons 01 to 07.

Most of the wrong speeds have one cause. We'd counted on one clock, 1,250 MHz, and it was anywhere between 630 and 1,590. A T4 has 70 W, and every kernel spends them differently. So write the clock down beside each speed, and compare operations per cycle when you want to know which kernel is better built.

### Step 6. Read the results

Fill in `results/REPORT.md`, one row at a time. Then give your models the measured numbers, and see whether they get better:

1. In `py/limits.py` and `py/budget.py`, replace `GLOBAL` with the bandwidth from `01-roofline.txt`, and `CLOCK` with the clock beside your matmul's time.
2. In `02-matmul.txt`, compare tiles of 32 with the two candidates from lesson 03, 800 and 1,280. If it's the second, the units count loads and not bytes, and `UNITS` in both models is wrong.
3. Run both again. If the 64, 4 kernel now falls between the two lines of the budget, the model has earned some trust. If it doesn't, something is missing, and finding it is worth more than another "confirmed". With our numbers, 245 GB/s and 1,080 MHz, the budget says 1,621 and 2,765 GFLOP/s, and we measured 2,142.

## Break it

**Measure something you never predicted.** Say you got curious and added a step. Renaming one has the same effect:

<!-- edit: tools/gpu-session.sh -->
~~~sh
step 04-occupancy <<'EOF'
~~~
~~~sh
step 04-warps <<'EOF'
~~~

<!-- run: ! ./tools/gpu-session.sh --dry-run -->

~~~bash
./tools/lab ./tools/gpu-session.sh --dry-run
~~~

~~~text
$ ./tools/lab ./tools/gpu-session.sh --dry-run
ok   6 programs compile
ok   00-env
ok   01-roofline
ok   02-matmul
ok   02-counters
ok   03-sanitizer
     no prediction uses 04-warps
!!   04-warps
ok   05-half
ok   06-softmax
ok   07-cublas
ok   07-counters
failed: 04-warps
exit 1
~~~

It only looks for a name in a file. It can't tell whether your prediction is any good. But it makes you stop before the session, which is the last moment when "what do I expect?" has an honest answer. Put the name back:

<!-- edit: tools/gpu-session.sh -->
~~~sh
step 04-warps <<'EOF'
~~~
~~~sh
step 04-occupancy <<'EOF'
~~~

<!-- run: ./tools/gpu-session.sh --dry-run -->

## Check it

Without a GPU: the dry run compiles six programs and finds a prediction for all ten steps, and it fails for a step that has none. After the session: `results/` has ten step files, `roofline.csv` and `REPORT.md`, and every row of the report has a number and a verdict.

Then run the module's gate. It needs no GPU, so run it before the session: a kernel that's wrong isn't worth timing.

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/01-kernels-that-use-the-whole-gpu/gate/run.sh" "$PWD" -->

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/01-kernels-that-use-the-whole-gpu/gate/run.sh" "$PWD"
~~~

It takes about a minute and ends with `kernel gate: pass`. [The gate's page](../gate/README.md) says what it checks. After it comes the [review lab](../review-lab.md), which is required too.

**Explain it:** Why does the dry run insist on a prediction for every step? Why do the profiler and the sanitizer need a mode of their own? What would you conclude if tiles of 32 reach 1,280 GFLOP/s? Which of your predictions are you least sure of, and which assumption is behind it? What still counts as finished if you never get a T4?

**Read.** Torsten Hoefler and Roberto Belli, [*Scientific benchmarking of parallel computing systems*](https://doi.org/10.1145/2807591.2807644) (2015): twelve rules for measurements that other people can trust. Hold your report against them.
