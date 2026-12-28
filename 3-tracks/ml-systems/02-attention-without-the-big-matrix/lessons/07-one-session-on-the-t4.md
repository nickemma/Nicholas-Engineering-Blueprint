# 07 One session on the T4

## The problem

In the first module, your dry run made sure that every program compiles and that every step has a prediction. This module's programs are in Python. Python finds a misspelt name only when it gets to that line, and that may be twenty minutes into a session that you waited three days for.

So this time you hold a real rehearsal: every step runs on your own machine first, on small prompts, in the interpreter. And because a rehearsal only helps if it can fail, you'll also check that it does.

## The mental model

- **Compiling, running and measuring are three different checks.** Python has no first one to speak of, so do the second one at home.
- **A step's result is its exit code.** In `a | b`, the shell reports only how `b` went, unless you tell it otherwise. A check that ends in `| tail` can fail for years without anyone noticing.
- **Rehearse the same commands**, not similar ones. Only the sizes may differ.
- **Predictions first**, as before.

## The pattern

Put the steps in one script with a rehearsal mode. Change as little as possible between the two modes. Then break something on purpose, and see whether the rehearsal says so.

## Build it

### Step 1. What the T4 machine needs

Create `requirements-gpu.txt`:

<!-- file: requirements-gpu.txt -->
~~~text
# On the T4: the same PyTorch, built for CUDA 13.4. It brings its CUDA libraries.
--index-url https://download.pytorch.org/whl/cu134
torch==2.15.0+cu134
numpy==2.5.4
triton==3.9.0
~~~

Create `tools/gpu-setup.sh`. It's the first module's, with other packages:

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
# Triton builds a small launcher in C, so it needs gcc.
if ! [ -x /opt/nvidia/nsight-compute/2026.3.1/ncu ]; then
    keyring=$(mktemp --suffix=.deb)
    curl -fsSL -o "$keyring" https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb
    sudo dpkg -i "$keyring"
    sudo apt-get update -q
    sudo apt-get install -y -q --no-install-recommends build-essential nsight-compute-2026.3.1=2026.3.1.2-1
fi

echo "== .venv-gpu"
export UV_HTTP_TIMEOUT=600  # PyTorch's big wheels can be slow to start
command -v uv > /dev/null || pip install -q uv==0.12.7
uv venv -q --allow-existing --python 3.12 .venv-gpu
uv pip install -q --python .venv-gpu -r requirements-gpu.txt
uv pip check --python .venv-gpu
echo "== ready"
~~~

`.venv-gpu` isn't in your `.gitignore` yet:

<!-- append: .gitignore -->
~~~text
/.venv-gpu/
/results/
/rehearsal/
~~~

### Step 2. The session

Create `tools/gpu-session.sh`:

<!-- file: tools/gpu-session.sh -->
~~~sh
#!/bin/bash
# Every T4 step of this module, in one go. Each step's commands and output go to
# results/<step>.txt. A step that fails doesn't stop the rest: the script lists the
# failures at the end.
#
#   tools/gpu-session.sh --rehearse   without a GPU: the same commands on small prompts,
#                                    in Triton's interpreter, with output in rehearsal/.
#                                    Every step needs a prediction in gpu/REPORT.md
#   tools/gpu-session.sh              on the GPU, after tools/gpu-setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/nvidia/nsight-compute/2026.3.1:$PATH"
if [ "${1:-}" = --rehearse ]; then
    rehearse=yes results=rehearsal
    export PY=.venv/bin/python TRITON_INTERPRET=1 SIZES=64,128 LONG=64
else
    rehearse="" results=results
    export PY=.venv-gpu/bin/python SIZES=512,2048,4096,8192,16384,32768 LONG=32768
fi
mkdir -p $results
failed=""

# step NAME [gpu]: run the commands on stdin, one a line, in one shell, and save each
# command and its output. A step marked gpu can't be rehearsed.
step() {
    local name=$1 out=$results/$1.txt script="rc=0"$'\n' line start=$SECONDS rc=0
    while IFS= read -r line; do
        script+="echo $(printf %q "\$ $line")"$'\n'"$line || rc=\$?"$'\n'
    done
    script+='exit $rc'
    if [ -n "$rehearse" ] && ! grep -qF "\`$name\`" gpu/REPORT.md; then
        echo "     no prediction uses $name" >&2
        rc=1
    elif [ -n "$rehearse" ] && [ "${2:-}" = gpu ]; then
        bash -n <<< "$script" && echo "--   $name needs the GPU" && return
        rc=1
    else
        bash -o pipefail -c "$script" > "$out" 2>&1 < /dev/null || rc=$?
    fi
    printf '%-4s %-12s exit %d, %d s\n' "$([ $rc = 0 ] && echo ok || echo '!!')" "$name" $rc $((SECONDS - start))
    [ $rc = 0 ] || failed="$failed $name"
}

step 00-env gpu <<'EOF'
nvidia-smi
$PY -c "import torch, triton; print(torch.__version__, triton.__version__)"
EOF
step 05-check <<'EOF'
$PY py/check_flash.py | grep -E 'FAIL|failed|future'
EOF
step 05-errors <<'EOF'
$PY py/errors.py
EOF
step 03-tiles <<'EOF'
$PY py/bench.py --tiles $LONG
EOF
step 04-causal <<'EOF'
$PY py/bench.py --causal ${LONG/32768/512,4096}
EOF
step 06-backends <<'EOF'
$PY py/backends.py
EOF
step 06-bench <<'EOF'
$PY py/bench.py --sizes $SIZES
EOF
step 06-counters gpu <<'EOF'
ncu -k attention_kernel --section SpeedOfLight --metrics dram__bytes_read.sum $PY py/bench.py --once 4096 | grep -E 'Device 0|dram__|SM Frequency|Duration|DRAM Throughput|Compute \(SM\)|ERR'
ncu -k attention_kernel --section SpeedOfLight --metrics dram__bytes_read.sum $PY py/bench.py --once 32768 | grep -E 'Device 0|dram__|SM Frequency|Duration|DRAM Throughput|Compute \(SM\)|ERR'
EOF

[ -n "$rehearse" ] || [ -f results/REPORT.md ] || cp gpu/REPORT.md results/REPORT.md
if [ -n "$failed" ]; then
    echo "failed:$failed" >&2
    exit 1
fi
echo "done in $SECONDS s"
~~~

- **The check runs first.** If the kernel is wrong on the real GPU, the timings don't matter.
- **`SIZES` and `LONG`** are the only difference between the rehearsal's commands and the session's.
- **`bash -o pipefail`** makes a pipe fail if any part of it fails. The first step with a pipe is `05-check`.

### Step 3. The report comes first

Create `gpu/REPORT.md`. These are *our* predictions, from lessons 01 to 06. Put yours in their place:

<!-- file: gpu/REPORT.md -->
~~~markdown
# T4 session report

Fill this in from the files in `results/`. Copy each measured value as it's written there. "Confirmed" needs the number. "Not confirmed" needs a reason, or the next thing you'd check.

| | |
|---|---|
| Date, and where it ran | |
| GPU, driver, PyTorch, Triton (`00-env`) | |
| Time for the whole session | |

## Predictions

8 heads of 64, causal. Float16 unless it says otherwise.

| Lesson | Prediction | Step | Measured | Confirmed? Why? |
|---|---|---|---|---|
| 01 | Whole matrix: 16,384 tokens fit, 32,768 don't | `06-bench` | | |
| 01 | Whole matrix: 2.1 GiB of extra memory at 8,192 tokens | `06-bench` | | |
| 03 | Float32 at 32,768 tokens: tiles of 64 with 8 warps are the fastest | `03-tiles` | | |
| 03 | Float16 at 32,768 tokens: tiles of 32 with 8 warps are the fastest | `03-tiles` | | |
| 03 | Float16, tiles of 64: 8 warps clearly beat 4 | `03-tiles` | | |
| 04 | Float32, causal against full: 0.51 at 4,096 tokens, 0.56 to 1 at 512 | `04-causal` | | |
| 05 | 0 of 42 checks fail on the GPU's own arithmetic | `05-check` | | |
| 05 | The errors are within a factor of 2 of the interpreter's | `05-errors` | | |
| 06 | Flash refuses, efficient and math run | `06-backends` | | |
| 06 | Ours: 9 to 17 ms at 4,096 tokens, 0.6 to 1.1 s at 32,768 | `06-bench` | | |
| 06 | Ours: 32 MiB of extra memory at 32,768 tokens | `06-bench` | | |
| 06 | Whole matrix: 18 ms at 4,096 tokens | `06-bench` | | |
| 06 | PyTorch's kernel is within a factor of 2 of ours | `06-bench` | | |
| 06 | Ours reads about 13 MB from memory at 4,096 tokens, not 540 | `06-counters` | | |

## What surprised you

The prediction that was furthest off, what you think caused it, and what you'd measure to find out.
~~~

Rehearse, and commit:

<!-- run: chmod +x tools/gpu-setup.sh tools/gpu-session.sh && bash -n tools/gpu-setup.sh && ./tools/gpu-session.sh --rehearse -->

~~~bash
chmod +x tools/gpu-setup.sh tools/gpu-session.sh
./tools/lab ./tools/gpu-session.sh --rehearse
~~~

~~~text
$ chmod +x tools/gpu-setup.sh tools/gpu-session.sh
$ ./tools/lab ./tools/gpu-session.sh --rehearse
--   00-env needs the GPU
ok   05-check     exit 0, 16 s
ok   05-errors    exit 0, 8 s
ok   03-tiles     exit 0, 12 s
ok   04-causal    exit 0, 3 s
ok   06-backends  exit 0, 2 s
ok   06-bench     exit 0, 4 s
--   06-counters needs the GPU
done in 45 s
~~~

Look into `rehearsal/` too. The timings in there mean nothing, but every column should be filled.

### Step 4. On Colab

It works as in the first module. Commit, and pack what you committed:

~~~bash
git add -A && git commit -qm "Predictions, before the session"
git archive --format=tar.gz -o build/attention-lab.tar.gz HEAD
~~~

Open a new notebook on [Colab](https://colab.research.google.com), choose **Runtime**, **Change runtime type**, **T4 GPU**, and run these two cells:

~~~python
from google.colab import files
files.upload()
!mkdir -p attention-lab && tar -xzf attention-lab.tar.gz -C attention-lab
%cd attention-lab
!./tools/gpu-setup.sh
~~~

~~~python
!./tools/gpu-session.sh
!tar -czf results.tar.gz results
files.download('results.tar.gz')
~~~

If Colab has no GPU for you, close the notebook and try again another day. No other lesson waits for it.

**Measured on Colab's T4, 2026-12-27.** The session took under four minutes, setup not included. Of the 14 predictions, 10 held. The numbers are in the tables of lessons 01 to 06. Wrong were the best setting for halves, our kernel's speed, PyTorch's lead, and this one:

~~~text
FAIL float32, 2 heads, T 200, D 48, size 60, causal: ours 4.2e-06, PyTorch in float 7.6e-07
1 of 42 failed on cuda
~~~

Is the kernel wrong, or was PyTorch lucky with this input? One input can't say. So we ran 200 random inputs of the same shape and size:

| 200 inputs | Ours | PyTorch |
|---|---:|---:|
| Median error | 1.1e-04 | 9.9e-05 |
| Largest error | 1.4e-03 | 1.5e-03 |
| More than 4 times the other's | 3 times | 3 times |

The two are equally good, and each is lucky now and then. So the kernel is fine, and the limit from lesson 05 is too strict for a single input. We've left it as it is: if `05-check` fails for you by a little, do what we did before you touch the limit. Raising it until the test is green would also have hidden a real mistake.

### Step 5. Read the results

Fill in `results/REPORT.md`. Then look at three things:

1. **The growth.** Divide each time by the one for half the prompt. Near 4, you're looking at *T*². If yours grows more slowly at first, the arithmetic wasn't the limit there.
2. **The tiles.** If 32 beats 64 in float32, even at 32,768 tokens, the traffic isn't what limits your kernel. What's left? The registers and warps in lesson 03's table.
3. **The counters.** If the kernel reads far more than 13 MB at 4,096 tokens, the SMs weren't working on the same head at the same time, and the L2 cache couldn't help.

## Break it

**A rehearsal that can't fail.** Leave out `pipefail`, and break the kernel's mask as in lesson 04:

<!-- edit: tools/gpu-session.sh -->
~~~sh
        bash -o pipefail -c "$script" > "$out" 2>&1 < /dev/null || rc=$?
~~~
~~~sh
        bash -c "$script" > "$out" 2>&1 < /dev/null || rc=$?
~~~

<!-- edit: py/flash.py -->
~~~python
            allowed = allowed & (keys[None, :] <= rows[:, None])
~~~
~~~python
            allowed = allowed & (keys[None, :] < end)
~~~

<!-- run: ./tools/gpu-session.sh --rehearse && grep -q '^FAIL' rehearsal/05-check.txt -->

~~~bash
./tools/lab ./tools/gpu-session.sh --rehearse
tail -3 rehearsal/05-check.txt
~~~

~~~text
$ ./tools/lab ./tools/gpu-session.sh --rehearse
--   00-env needs the GPU
ok   05-check     exit 0, 6 s
ok   05-errors    exit 0, 4 s
ok   03-tiles     exit 0, 7 s
ok   04-causal    exit 0, 2 s
ok   06-backends  exit 0, 2 s
ok   06-bench     exit 0, 4 s
--   06-counters needs the GPU
done in 25 s
$ tail -3 rehearsal/05-check.txt
FAIL another future, tiles of 64: 72 of 200 earlier results changed
FAIL another future, tiles of 32: 8 of 200 earlier results changed
18 of 42 failed on cpu
~~~

All green, with a kernel that sees the future. The check did its job and exited with 1. But `grep` found lines to print, was happy, and came last in the pipe. The file says it clearly, and who reads the file of a step that says `ok`?

Put `pipefail` back, and leave the kernel broken:

<!-- edit: tools/gpu-session.sh -->
~~~sh
        bash -c "$script" > "$out" 2>&1 < /dev/null || rc=$?
~~~
~~~sh
        bash -o pipefail -c "$script" > "$out" 2>&1 < /dev/null || rc=$?
~~~

<!-- run: ! ./tools/gpu-session.sh --rehearse -->

~~~bash
./tools/lab ./tools/gpu-session.sh --rehearse
~~~

~~~text
$ ./tools/lab ./tools/gpu-session.sh --rehearse
--   00-env needs the GPU
!!   05-check     exit 1, 5 s
ok   05-errors    exit 0, 4 s
ok   03-tiles     exit 0, 6 s
ok   04-causal    exit 0, 3 s
ok   06-backends  exit 0, 2 s
ok   06-bench     exit 0, 4 s
--   06-counters needs the GPU
failed: 05-check
exit 1
~~~

Now repair the kernel:

<!-- edit: py/flash.py -->
~~~python
            allowed = allowed & (keys[None, :] < end)
~~~
~~~python
            allowed = allowed & (keys[None, :] <= rows[:, None])
~~~

<!-- run: ./tools/gpu-session.sh --rehearse -->

## Check it

The rehearsal runs six steps and finds a prediction for all eight. With a broken kernel, it fails. After the session, `results/` has eight files and `REPORT.md`, and every row has a number and a verdict.

Then run the module's gate. It needs no GPU, so run it before the session.

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/02-attention-without-the-big-matrix/gate/run.sh" "$PWD" -->

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/02-attention-without-the-big-matrix/gate/run.sh" "$PWD"
~~~

[The gate's page](../gate/README.md) says what it checks. After it comes the [review lab](../review-lab.md), which is required too.

**Explain it:** What can a rehearsal find that a compiler can't, and what can't it find? What does `pipefail` change? Why does the check come before the benchmarks? Why must the rehearsal use the same commands as the session? What does a growth of 4 for twice the prompt tell you?

**Read.** The Bash manual on [pipelines](https://www.gnu.org/software/bash/manual/html_node/Pipelines.html): which exit status a pipeline has, and what `pipefail` does to it.
