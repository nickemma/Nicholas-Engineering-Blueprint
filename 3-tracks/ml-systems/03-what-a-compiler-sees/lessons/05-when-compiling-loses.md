# 05 When compiling loses

## The problem

`torch.compile(model)` is one line, and often makes a model faster. It also makes the first call take ten seconds, and for some models it changes nothing else. Before you add it to a server or a training run, you'd like to know which of the two you'll get.

You'll predict it for six small programs from what you know about bytes and arithmetic. Then you'll measure on your CPU, and prepare the T4 session.

## The mental model

- **Fusion saves traffic.** Big tensors and cheap maps gain the most. A matrix product is one well-tuned library call, compiled or not, so it gains nothing.
- **Small tensors gain little**, on a CPU. They fit in the cache, so the trips are short.
- **Compiling is paid once, and saved in small parts.** If it costs `C` seconds and saves `s` in every call, it pays off after `C / s` calls. For a server that runs for weeks, that's nothing. For a test that calls the model twice, it's a loss.
- **Every new version costs again.** Lesson 04's counts are numbers of seconds here.
- **A break in the middle of a chain** puts back the traffic that fusion took out.

## The pattern

Work out the number of calls after which it pays, and compare it with the number of calls you'll make. Time a program only after it has stopped compiling, and report the compile time next to it, never hidden inside.

## Build it

### Step 1. The benchmark

Create `py/bench.py`:

<!-- file: py/bench.py -->
~~~python
"""PyTorch one by one, torch.compile, and our own kernels.

usage: bench.py [--small]          eager against compiled, and when compiling pays
       bench.py --fused [N ...]    the gated product on N x N numbers: one by one against fused
       bench.py --once WAY N       one run for the profiler, WAY is eager or ours
"""
import os
import statistics
import sys
import time

import torch
from fuse import Fused
from graph import record
from model import block, tensors

ENOUGH = float(os.environ.get("ENOUGH", 500))  # ms of runs for one median
gpu = torch.cuda.is_available()
dev = "cuda" if gpu else "cpu"


def gated(g, u):
    return g * torch.sigmoid(g) * u


def chain(x, y):
    for _ in range(4):
        x = torch.sigmoid(x) * y + x
    return x


def cut(x, y):
    """The same chain, with a break after every round."""
    for _ in range(2):
        x = torch.sigmoid(x) * y + x
    print(end="")
    for _ in range(2):
        x = torch.sigmoid(x) * y + x
    return x


def product(a, b):
    return a @ b


def wait():
    if gpu:
        torch.cuda.synchronize()


def once(call):
    wait()
    start = time.perf_counter()
    call()
    wait()
    return (time.perf_counter() - start) * 1e3


def ms(call):
    """The median of at least 5 runs and about ENOUGH ms, after one to warm up."""
    call()
    times = []
    while len(times) < 5 or sum(times) < ENOUGH:
        times.append(once(call))
    return statistics.median(times)


def pays(small):
    big = 200 if small else 2000
    square = [torch.randn(big, big, device=dev) for _ in range(2)]
    little = [torch.randn(1, 1000, device=dev) for _ in range(2)]
    shape = (16, 64, 192) if small else (1024, 512, 1536)
    cases = {
        "long chain, big": (chain, square),
        "the same, cut": (cut, square),
        "long chain, small": (chain, little),
        "one product": (product, square),
        "block, big": (block, tensors(*shape, device=dev)),
        "block, small": (block, tensors(16, 64, 192, device=dev)),
    }
    print(f"{dev:18} {'eager':>11} {'compiled':>11} {'first call':>11}   pays after")
    torch.compile(lambda x: x + 1)(little[0])  # loading the compiler itself isn't part of any case
    for name, (function, x) in cases.items():
        torch.compiler.reset()
        eager = ms(lambda: function(*x))
        compiled = torch.compile(function)
        first = once(lambda: compiled(*x))
        after = ms(lambda: compiled(*x))
        calls = f"{first / (eager - after):.0f} calls" if after < 0.95 * eager else "never"
        print(f"{name:18} {eager:8.3f} ms {after:8.3f} ms {first / 1e3:9.2f} s   {calls}", flush=True)


def fused(sizes):
    for n in sizes:
        for dtype in (torch.float32, torch.float16):
            x = [torch.randn(n, n, device=dev, dtype=dtype) for _ in range(2)]
            ours = Fused(record(gated, *x))
            compiled = torch.compile(gated)
            for name, way in (("one by one", gated), ("ours", ours), ("Inductor", compiled)):
                print(f"{n:6} x {n:<6} {str(dtype)[6:]}  {name:10} {ms(lambda: way(*x)):8.3f} ms", flush=True)


if __name__ == "__main__":
    mode, rest = (sys.argv[1] if len(sys.argv) > 1 else ""), sys.argv[2:]
    if mode == "--fused":
        fused([int(n) for n in rest] or ([1024, 4096] if gpu else [256]))
    elif mode == "--once":
        x = [torch.randn(int(rest[1]), int(rest[1]), device=dev) for _ in range(2)]
        {"eager": gated, "ours": Fused(record(gated, *x))}[rest[0]](*x)
        wait()
    else:
        pays(mode == "--small")
~~~

- **`pays`** compiles something tiny first. The first use loads the compiler, which takes seconds and would be charged to the first case.
- **`torch.compiler.reset()`** throws away the versions in memory. But PyTorch also keeps finished C++ libraries in a directory, `/tmp/torchinductor_...`, so a second run may compile much faster. The lab's container starts with an empty `/tmp`, so every run here is a first one.
- **"never"** means that the compiled version isn't at least 5% faster. Below that, you're looking at noise.

### Step 2. Predict, then run

Fill in a table before you run it: which of the six gain a lot, a little or nothing? The chain has 12 maps on 4 million numbers, so 16 MB per tensor. One by one, they read 20 tensors and write 12. Fused, they read 2 and write 1. So in traffic alone it's 32 against 3.

<!-- run: .venv/bin/python py/bench.py --small -->

~~~bash
./tools/lab .venv/bin/python py/bench.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/bench.py
cpu                      eager    compiled  first call   pays after
long chain, big      65.817 ms    5.170 ms      1.33 s   22 calls
the same, cut        64.690 ms   13.874 ms      1.19 s   23 calls
long chain, small     0.020 ms    0.020 ms      1.15 s   never
one product          58.990 ms   59.547 ms      0.17 s   never
block, big           28.023 ms   21.686 ms      1.28 s   203 calls
block, small          0.057 ms    0.067 ms      1.25 s   never
~~~

Go through it with your predictions:

- **The big chain** runs in about a tenth of the time, and pays off after two dozen calls. That's in line with 32 tensors against 3. But traffic isn't all of it. We also ran the chain one by one into two tables that we'd allocated before, and it went down from 69 to 34 ms. So about half of the loss was fresh memory, which the system has to find and clear for every result. The compiled version avoids both.
- **The cut** makes the compiled chain almost three times as slow as the whole one. Some of the tables in between are back.
- **The small chain** has 4 kB per tensor. It never leaves the cache.
- **The product** gains nothing, as predicted. Both make the same library call.
- **The big block** gains a little, because the products take most of the time. Compiling pays after some hundred calls.
- **The small block** is a matter of luck. In this run it was slower. In another one it saved 8 microseconds in a call, a gain of 10%, which pays after 200,000 calls. For a unit test, compiling would be absurd.

Your timings will differ, and so will ours tomorrow. The order shouldn't.

### Step 3. Look at what it made

On a CPU, Inductor writes C++. Print the two kernels that it made for the block:

~~~bash
./tools/lab env TORCH_LOGS=output_code .venv/bin/python -c '
import sys; sys.path.insert(0, "py")
import torch; from model import block, tensors
torch.compile(block)(*tensors())' > build/block.txt 2>&1
grep -oE 'cpp_fused_[a-z_]+_[0-9]+ = |extern_kernels\.[a-z]+\(' build/block.txt
~~~

~~~text
$ ./tools/lab env TORCH_LOGS=output_code .venv/bin/python -c '
import sys; sys.path.insert(0, "py")
import torch; from model import block, tensors
torch.compile(block)(*tensors())' > build/block.txt 2>&1
$ grep -oE 'cpp_fused_[a-z_]+_[0-9]+ = |extern_kernels\.[a-z]+\(' build/block.txt
cpp_fused_add_mean_mul_rsqrt_0 = 
cpp_fused_mul_sigmoid_1 = 
extern_kernels.mm(
extern_kernels.mm(
extern_kernels.addmm(
~~~

Yours has 8 kernels, Inductor's has 5. Open `build/block.txt` and find `cpp_fused_add_mean_mul_rsqrt_0`:

- It has one loop over the rows. Inside it, a first loop squares a row and adds it up. A second one goes over the same row and scales it. So it fused *through* the mean: the row is still in the cache when it's needed again.
- The last sum, `x + ... @ down`, isn't a kernel of its own. The library has a call for "multiply, then add", and Inductor used it.

### Step 4. The T4

On the GPU, memory is the limit for maps of this kind. As in the first module, we count on 240 GB/s from the T4. The gated product on 4,096 × 4,096 floats has 67 MB for each tensor:

| | Moves | Float32 | Float16 |
|---|---|---:|---:|
| One by one | 8 tensors, 537 MB | 2.2 ms | 1.1 ms |
| Fused | 3 tensors, 201 MB | 0.84 ms | 0.42 ms |

Our kernel and Inductor's should be equally fast, because both move the same bytes. The block in 1,024 rows won't gain much. Its three matrix products are 4.8 GFLOP, and the T4 needs well over a millisecond for that, while all its maps together move 66 MiB one by one, which takes 0.3 ms.

You know the session's scripts from the last module. Copy the setup, and give it its packages:

~~~bash
cp ~/attention-lab/requirements-gpu.txt .
cp ~/attention-lab/tools/gpu-setup.sh tools/
~~~

<!-- run: mkdir -p tools && printf '#!/bin/bash\n' > tools/gpu-setup.sh -->

<!-- append: .gitignore -->
~~~text
/.venv-gpu/
/results/
/rehearsal/
~~~

Create `tools/gpu-session.sh`. The function `step` is the one from last time:

<!-- file: tools/gpu-session.sh -->
~~~sh
#!/bin/bash
# Every T4 step of this module, in one go. Each step's commands and output go to
# results/<step>.txt. A step that fails doesn't stop the rest: the script lists the
# failures at the end.
#
#   tools/gpu-session.sh --rehearse   without a GPU: the same commands on small tensors,
#                                    with output in rehearsal/. Every step needs a
#                                    prediction in gpu/REPORT.md
#   tools/gpu-session.sh              on the GPU, after tools/gpu-setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/nvidia/nsight-compute/2026.3.1:$PATH"
export TRITON_DEFAULT_FP_FUSION=1  # what Triton 3.9 does anyway, but without a warning in every file
if [ "${1:-}" = --rehearse ]; then
    rehearse=yes results=rehearsal
    export PY=.venv/bin/python SIZES=64 SMALL=--small ENOUGH=20
else
    rehearse="" results=results
    export PY=.venv-gpu/bin/python SIZES="256 1024 4096" SMALL=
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
step 03-fuzz <<'EOF'
$PY py/fuzz.py 40
EOF
step 03-halves <<'EOF'
$PY py/halves.py
EOF
step 05-fused <<'EOF'
$PY py/bench.py --fused $SIZES
EOF
step 05-pays <<'EOF'
$PY py/bench.py $SMALL
EOF
step 05-counters gpu <<'EOF'
ncu --metrics dram__bytes_read.sum,dram__bytes_write.sum,gpu__time_duration.sum $PY py/bench.py --once eager 4096 | grep -E '^  [a-z].*Device 0|dram__|gpu__time|ERR'
ncu --metrics dram__bytes_read.sum,dram__bytes_write.sum,gpu__time_duration.sum $PY py/bench.py --once ours 4096 | grep -E '^  [a-z].*Device 0|dram__|gpu__time|ERR'
EOF

[ -n "$rehearse" ] || [ -f results/REPORT.md ] || cp gpu/REPORT.md results/REPORT.md
if [ -n "$failed" ]; then
    echo "failed:$failed" >&2
    exit 1
fi
echo "done in $SECONDS s"
~~~

Create `gpu/REPORT.md`, with your predictions in place of ours:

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

| Lesson | Prediction | Step | Measured | Confirmed? Why? |
|---|---|---|---|---|
| 03 | 40 of 40 random programs agree on the GPU's own arithmetic | `03-fuzz` | | |
| 03 | The block in halves: the fused error is about half the other one | `03-halves` | | |
| 05 | Gated product, 4,096 x 4,096, float32: 2.2 ms one by one, 0.84 ms fused | `05-fused` | | |
| 05 | The same in float16: 1.1 ms and 0.42 ms | `05-fused` | | |
| 05 | Our kernel and Inductor's are within 10% of each other | `05-fused` | | |
| 05 | At 256 x 256, launching costs more than the traffic, so fused is about 3 times as fast: 1 launch against 3 | `05-fused` | | |
| 05 | The big chain gains the most, one product nothing, the big block less than 20% | `05-pays` | | |
| 05 | One by one moves 537 MB, ours 201 MB | `05-counters` | | |

## What surprised you

The prediction that was furthest off, what you think caused it, and what you'd measure to find out.
~~~

Rehearse, and commit:

<!-- run: chmod +x tools/gpu-session.sh && ./tools/gpu-session.sh --rehearse -->

~~~bash
chmod +x tools/gpu-session.sh
./tools/lab ./tools/gpu-session.sh --rehearse
~~~

~~~text
$ chmod +x tools/gpu-session.sh
$ ./tools/lab ./tools/gpu-session.sh --rehearse
--   00-env needs the GPU
ok   03-fuzz      exit 0, 4 s
ok   03-halves    exit 0, 3 s
ok   05-fused     exit 0, 17 s
ok   05-pays      exit 0, 11 s
--   05-counters needs the GPU
done in 35 s
~~~

On Colab it's the same two cells as in [the last module's session](../../02-attention-without-the-big-matrix/lessons/07-one-session-on-the-t4.md), with `graph-lab` in place of `attention-lab`. If Colab has no GPU for you, go on with lesson 06.

**Measured on Colab's T4, 2026-12-27.** All 40 random programs agree on the GPU. In halves, the block is off by 0.0123 when it's fused, and by 0.0222 one by one. The speeds:

| Gated product | One by one | Ours | Inductor |
|---|---:|---:|---:|
| 4,096 × 4,096, float32 | 2.28 ms | 0.90 ms | 0.97 ms |
| 4,096 × 4,096, float16 | 1.13 ms | 0.46 ms | 0.57 ms |
| 1,024 × 1,024, float32 | 0.163 ms | 0.114 ms | 0.124 ms |
| 256 × 256, float32 | 0.037 ms | 0.056 ms | 0.140 ms |

For big tensors, counting bytes was enough: we'd said 2.2 and 0.84 ms. The counters show 606 MB one by one and 228 MB fused, both 13% more than the tensors hold. We haven't looked into the rest.

**The last row is wrong.** We'd said that one launch beats three. But PyTorch's three launches come from C++, and take 37 µs together. Ours goes through Python and Triton, and takes 56 µs for one. We'd counted launches, and should have asked what one costs.

| `05-pays` | Eager | Compiled | First call | Pays after |
|---|---:|---:|---:|---:|
| Long chain, big | 2.22 ms | 0.26 ms | 1.0 s | 518 calls |
| The same, cut | 2.23 ms | 0.44 ms | 0.6 s | 329 calls |
| Long chain, small | 0.15 ms | 0.09 ms | 0.7 s | 11,407 calls |
| One product | 4.15 ms | 4.07 ms | 0.2 s | Never |
| Block, big | 1.44 ms | 1.30 ms | 0.7 s | 5,220 calls |
| Block, small | 0.21 ms | 0.22 ms | 0.8 s | Never |

The big chain is almost nine times as fast, the product gains nothing, and the block gains 10%.

## Break it

**Hide the compile time.** Benchmarks of compilers go wrong in one of two ways: the compile time is in the average without being mentioned, or it's left out without being mentioned. Try the first. Create `py/hidden.py`:

<!-- file: py/hidden.py -->
~~~python
"""One compiled function, and three honest-looking averages."""
import torch
from bench import chain, once

x = [torch.randn(1000, 1000) for _ in range(2)]
torch.compile(lambda x: x + 1)(x[0])
eager = min(once(lambda: chain(*x)) for _ in range(20))
compiled = torch.compile(chain)
times = [once(lambda: compiled(*x)) for _ in range(1000)]
for calls in (10, 100, 1000):
    average = sum(times[:calls]) / calls
    print(f"average of {calls:4} calls: {average:7.2f} ms, eager {eager:.2f} ms, 'speedup' {eager / average:.2f}")
print(f"without the first call: {sum(times[1:]) / 999:.2f} ms")
~~~

<!-- run: .venv/bin/python py/hidden.py -->

~~~bash
./tools/lab .venv/bin/python py/hidden.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/hidden.py
average of   10 calls:  127.85 ms, eager 12.82 ms, 'speedup' 0.10
average of  100 calls:   13.96 ms, eager 12.82 ms, 'speedup' 0.92
average of 1000 calls:    2.63 ms, eager 12.82 ms, 'speedup' 4.88
without the first call: 1.36 ms
~~~

The same program is a disaster, a small loss or a clear win, depending on a number that a report often doesn't mention. So give both: the time for a call, and the seconds before the first one. Then your reader can divide.

## Check it

`bench.py` gives you a gain for the big chain and none for the product. The rehearsal runs four steps and finds a prediction for all six.

**Explain it:** Why does a matrix product gain nothing from the compiler? Why does a small chain gain so little? After how many calls does compiling pay, and what does that mean for a test, a notebook and a server? What did the cut cost, and why? How can Inductor fuse through a mean when your fuser can't? Which two numbers belong in every benchmark of a compiler?

**Read.** PyTorch's [*torch.compile: how to profile and troubleshoot*](https://docs.pytorch.org/docs/2.15/user_guide/torch_compiler/torch.compiler_troubleshooting.html). What does it suggest for long compile times?

Next: `torch.compile` isn't the only one. Lesson 06 gives the same block to two other compilers, and compares what they made of it.
