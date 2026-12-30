# 07 Attention that reads pages, on the T4

## The problem

Your engine keeps keys and values in pages, and your attention wants them in one piece. So in every layer of every step, `Many` copies them together, fills short requests up to the longest, and copies each key head once for every query head that shares it. All of that is thrown away a moment later.

Part 02's kernel read keys and values in tiles, one after the other. It never needed them in one piece. So give it the page table, and let each tile be a page.

## The mental model

- **The kernel looks up the page itself.** For each page of its request: load the page's number, load its 16 keys and values, go on with the running softmax.
- **Every request has its own length.** A program works for one new token, and stops after the page that has this token. Nobody is filled up.
- **Shared heads are only an index.** With 8 query heads for each key head, query heads 0 to 7 read key head 0. No copy.
- **How many requests are almost free?** With *R* requests in a step, every weight is read once and used for *R* multiplications and *R* additions. In float16 that's *R* operations per byte. A T4 can do about 27 operations in the time it reads a byte: 6,400 GFLOP/s over 240 GB/s, from Part 01. So up to about 27 requests, reading the weights is the limit, and one more request costs next to nothing.

## The pattern

Bring the work to the data. Check the kernel against the copy that you trust, on pages in random order. Then predict, for a real model's size, and measure in one session.

## Build it

### Step 1. What does copying cost?

Create `py/copying.py`:

<!-- file: py/copying.py -->
~~~python
"""How much of a step goes into copying keys and values out of their pages?"""
import statistics
import time

import torch
from batch import Many
from model import stories
from pages import Pool, Table

torch.set_grad_enabled(False)
model = stories()
print("requests  tokens each   a step   of it copying   copied")
for requests, length in ((32, 64), (32, 256), (32, 1024)):
    pool = Pool(model, requests * (length // 16 + 1))
    tables = [Table(pool) for _ in range(requests)]
    for table in tables:
        table.grow(length)
    step, copy = [], []
    for _ in range(30):
        begin = time.perf_counter()
        attend = Many(tables, [1] * requests)
        model(torch.zeros(requests, dtype=torch.long), torch.full((requests,), length - 1), attend)
        step.append(time.perf_counter() - begin)
        begin = time.perf_counter()
        for layer in range(model.layers):
            for x in (pool.k, pool.v):
                x[layer][attend.keys].repeat_interleave(model.heads // model.kv_heads, -2)
        copy.append(time.perf_counter() - begin)
    a, b = statistics.median(step) * 1e3, statistics.median(copy) * 1e3
    size = 2 * model.layers * requests * length * model.heads * model.d * 4 / 1e6
    print(f"{requests:8} {length:12} {a:5.1f} ms {b / a:14.0%} {size:6.1f} MB")
~~~

<!-- run: .venv/bin/python py/copying.py -->

~~~bash
./tools/lab .venv/bin/python py/copying.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/copying.py
requests  tokens each   a step   of it copying   copied
      32           64   6.3 ms            19%    5.2 MB
      32          256  14.2 ms            23%   21.0 MB
      32         1024  55.2 ms            24%   83.9 MB
~~~

A fifth to a quarter of each step goes into copies. For 1,024 tokens each, that's 84 MB written to memory, so that 32 requests can write one token each. Filling up doesn't show here, because all requests are equally long. In real life it comes on top.

### Step 2. The kernel

Create `py/paged.py`:

<!-- file: py/paged.py -->
~~~python
"""Attention that reads keys and values where they are, page by page."""
import os

import torch
import triton
import triton.language as tl

WARPS = int(os.environ.get("WARPS", 2))


@triton.jit
def paged_kernel(q_ptr, k_ptr, v_ptr, out_ptr, tables_ptr, row_ptr, position_ptr, widest, scale,
                 HEADS: tl.constexpr, KV_HEADS: tl.constexpr, SIZE: tl.constexpr, D: tl.constexpr):
    # One program works for one new token and one head of queries.
    token, head = tl.program_id(0), tl.program_id(1)
    position = tl.load(position_ptr + token)
    table = tables_ptr + tl.load(row_ptr + token) * widest
    dims, inside = tl.arange(0, D), tl.arange(0, SIZE)
    q = tl.load(q_ptr + (token * HEADS + head) * D + dims).to(tl.float32)
    top = tl.full([1], float("-inf"), tl.float32)
    total = tl.zeros([1], tl.float32)
    acc = tl.zeros([D], tl.float32)
    for i in range(0, position // SIZE + 1):
        slots = tl.load(table + i) * SIZE + inside
        at = (slots[:, None] * KV_HEADS + head // (HEADS // KV_HEADS)) * D + dims[None, :]
        k = tl.load(k_ptr + at).to(tl.float32)
        v = tl.load(v_ptr + at).to(tl.float32)
        score = tl.sum(k * q[None, :], axis=1) * scale
        score = tl.where(i * SIZE + inside <= position, score, float("-inf"))
        new_top = tl.maximum(top, tl.max(score, axis=0))
        shrink = tl.exp(top - new_top)
        p = tl.exp(score - new_top)
        total = total * shrink + tl.sum(p, axis=0)
        acc = acc * shrink + tl.sum(p[:, None] * v, axis=0)
        top = new_top
    tl.store(out_ptr + (token * HEADS + head) * D + dims, (acc / total).to(out_ptr.dtype.element_ty))


class InPlace:
    """Does what Many does, without copying a key."""

    def __init__(self, tables, news):
        self.pool = tables[0].pool
        widest = max(len(t.pages) for t in tables)
        numbers = torch.tensor([t.pages + [0] * (widest - len(t.pages)) for t in tables], dtype=torch.int32)
        row = torch.repeat_interleave(torch.arange(len(tables), dtype=torch.int32), torch.tensor(news))
        position = torch.cat([torch.arange(t.length - n, t.length, dtype=torch.int32) for t, n in zip(tables, news)])
        written = torch.cat([t.slots()[-n:] for t, n in zip(tables, news)])
        self.numbers, self.row, self.position, self.written = (
            x.to(self.pool.k.device) for x in (numbers, row, position, written))

    def __call__(self, layer, q, k, v):
        all_k, all_v = self.pool.k[layer], self.pool.v[layer]
        all_k[self.written], all_v[self.written] = k, v
        q, out = q.contiguous(), torch.empty_like(q)
        tokens, heads, d = q.shape
        paged_kernel[(tokens, heads)](q, all_k, all_v, out, self.numbers, self.row, self.position, self.numbers.shape[1],
                                      d ** -0.5, HEADS=heads, KV_HEADS=k.shape[1], SIZE=self.pool.size, D=d, num_warps=WARPS, enable_fp_fusion=True)
        return out
~~~

- **`paged_kernel`** is Part 02's kernel with a table in front, for one row of queries and not 64. The lines from `slots` to `at` turn a page number into places in memory.
- **`InPlace`** takes the same arguments as `Many` and can stand in for it everywhere. It sends the page numbers to the GPU once per step, not once per layer.
- **The mask is one comparison.** A place past the query's own token doesn't count, whether it's a later token or an empty place in the last page.

### Step 3. Check it on the CPU

Create `py/check_paged.py`:

<!-- file: py/check_paged.py -->
~~~python
"""The kernel that reads pages, against attention on a copy."""
import json
import random
import sys

import torch
from batch import Many
from engine import Engine, Request
from model import stories
from paged import InPlace
from pages import Pool, Table

torch.set_grad_enabled(False)
dev = "cuda" if torch.cuda.is_available() else "cpu"
failed = 0


class Shape:
    """Just enough of a model for a pool."""
    layers, device = 1, dev

    def __init__(self, kv_heads, d, dtype):
        self.kv_heads, self.d, self.dtype = kv_heads, d, dtype


def check(name, ok, about):
    global failed
    failed += not ok
    print("ok  " if ok else "FAIL", name, about, flush=True)


for heads, kv_heads, d, dtype in ((4, 2, 8, torch.float32), (2, 2, 16, torch.float32), (4, 1, 8, torch.float16)):
    rng = random.Random(heads * d)
    pool = Pool(Shape(kv_heads, d, dtype), 12)
    rng.shuffle(pool.free)  # pages in no order at all
    pool.k.normal_(), pool.v.normal_()
    tables, news = [Table(pool) for _ in range(4)], [1, 3, 1, 2]
    for table, length in zip(tables, (1, 20, 48, 33)):
        table.grow(length)
    q = torch.randn(sum(news), heads, d, dtype=dtype, device=dev)
    k, v = (torch.randn(sum(news), kv_heads, d, dtype=dtype, device=dev) for _ in range(2))
    a, b = (way(tables, news)(0, q, k, v).float() for way in (Many, InPlace))
    error, limit = float((a - b).abs().max()), 1e-5 if dtype == torch.float32 else 5e-3
    check(f"{heads} heads on {kv_heads}, d = {d}, {str(dtype)[6:]}:", error < limit, f"off by {error:.1e}")

model, texts = stories(dev), json.load(open("build/stories.json"))
said = []
for way in (Many, InPlace):
    requests = [Request(texts[i][:n], 4) for i, n in enumerate((3, 9, 17))]
    engine = Engine(model, Pool(model, 6), attention=way)
    for request in requests:
        engine.add(request)
    engine.run()
    said.append([r.out for r in requests])
check("the engine:", said[0] == said[1], f"{sum(a != b for a, b in zip(*said))} of 3 answers differ")
sys.exit(failed > 0)
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_paged.py -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_paged.py
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_paged.py
ok   4 heads on 2, d = 8, float32: off by 3.6e-07
ok   2 heads on 2, d = 16, float32: off by 1.8e-07
ok   4 heads on 1, d = 8, float16: off by 4.9e-04
ok   the engine: 0 of 3 answers differ
~~~

The first three lines compare the kernel alone, with pages in random order and requests of 1 to 48 tokens. The last one runs the whole engine with 6 pages. The interpreter needs about 10 ms for each program, so the texts are short.

Now compile it for the T4. Create `py/inspect_paged.py`, a small sister of Part 02's `inspect_flash.py`:

<!-- file: py/inspect_paged.py -->
~~~python
"""Compile the paged kernel for the T4, without one, and say what a program needs."""
import re
import subprocess
from pathlib import Path

import triton
from paged import paged_kernel
from triton.backends.compiler import GPUTarget
from triton.compiler import ASTSource, compile

TOOLS = Path(triton.__file__).parent / "backends/nvidia/bin"
tensors = {name: "*fp16" for name in ("q_ptr", "k_ptr", "v_ptr", "out_ptr")}
numbers = {name: "*i32" for name in ("tables_ptr", "row_ptr", "position_ptr")}
constants = {"HEADS": 32, "KV_HEADS": 4, "SIZE": 16, "D": 64}
signature = tensors | numbers | {"widest": "i32", "scale": "fp32"} | dict.fromkeys(constants, "constexpr")
attrs = {(i,): [["tt.divisibility", 16]] for i in range(7)}  # the pointers, as in a real launch
print("warps  shared  registers  spilled")
for warps in (1, 2, 4):
    source = ASTSource(fn=paged_kernel, signature=signature, constexprs=constants, attrs=attrs)
    kernel = compile(source, target=GPUTarget("cuda", 75, 32), options={"num_warps": warps, "enable_fp_fusion": True})
    cubin = Path(f"build/paged-{warps}.cubin")
    cubin.write_bytes(kernel.asm["cubin"])
    usage = subprocess.run([TOOLS / "cuobjdump", "-res-usage", cubin], capture_output=True, text=True, check=True).stdout
    registers, spilled = re.search(r"REG:(\d+) STACK:(\d+)", usage).groups()
    print(f"{warps:5} {kernel.metadata.shared:7} {registers:>10} {spilled:>8}")
~~~

<!-- run: .venv/bin/python py/inspect_paged.py -->

~~~bash
./tools/lab .venv/bin/python py/inspect_paged.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/inspect_paged.py
warps  shared  registers  spilled
    1     256         73        0
    2     256         57        0
    4     512         58        0
~~~

It compiles, nothing is spilled, and a program needs so little that many fit on an SM. Which number of warps is best, the session will say. Ours starts with 2.

### Step 4. A model of a real size

`stories260K` fits into the T4's cache, so it says nothing about a real engine. For timing, the weights don't matter, only their number. So make a model up, with the shape of TinyLlama and random weights. Create `py/bench.py`:

<!-- file: py/bench.py -->
~~~python
"""The engine with a model of a real size. Its weights are random: it writes nonsense, at a real speed.

usage: bench.py --step      one step of 1 to 32 requests that are writing: a copy against in place
       bench.py --serve     64 requests: one at a time, 8, and 32
       bench.py --memory    what the weights, a token and a page need
"""
import random
import statistics
import sys
import time

import torch
from batch import Many
from engine import Engine, Request
from model import Model
from paged import InPlace
from pages import Pool, Table

torch.set_grad_enabled(False)
gpu = torch.cuda.is_available()
dev = "cuda" if gpu else "cpu"
# The T4 gets the shape of TinyLlama, 1.1 billion weights. The rehearsal gets a toy.
SHAPE = (2048, 22, 32, 4, 5632, 32000) if gpu else (32, 1, 4, 2, 64, 100)


def made_up(dim, layers, heads, kv_heads, inner, vocabulary, longest=4096):
    settings = {"llama.embedding_length": dim, "llama.block_count": layers, "llama.context_length": longest,
                "llama.attention.head_count": heads, "llama.attention.head_count_kv": kv_heads,
                "llama.attention.layer_norm_rms_epsilon": 1e-5}
    small = dim // heads * kv_heads
    shapes = {"token_embd": (vocabulary, dim), "output": (vocabulary, dim)}
    for i in range(layers):
        shapes |= {f"blk.{i}.attn_q": (dim, dim), f"blk.{i}.attn_k": (small, dim), f"blk.{i}.attn_v": (small, dim),
                   f"blk.{i}.attn_output": (dim, dim), f"blk.{i}.ffn_gate": (inner, dim), f"blk.{i}.ffn_up": (inner, dim),
                   f"blk.{i}.ffn_down": (dim, inner)}
    kind = {"dtype": torch.float16, "device": dev}
    weights = {name + ".weight": torch.randn(shape, **kind) * dim ** -0.5 for name, shape in shapes.items()}
    for name in ["output_norm"] + [f"blk.{i}.{part}_norm" for i in range(layers) for part in ("attn", "ffn")]:
        weights[name + ".weight"] = torch.ones(dim, **kind)
    return Model(settings, weights)


def wait():
    if gpu:
        torch.cuda.synchronize()


def ms(call, runs=20 if gpu else 2):
    call()
    took = []
    for _ in range(runs):
        wait()
        begin = time.perf_counter()
        call()
        wait()
        took.append((time.perf_counter() - begin) * 1e3)
    return statistics.median(took)


def step(model):
    print("requests  tokens each     copy   in place   tokens/s   extra memory: copy   in place")
    for requests, length in ((1, 512), (8, 512), (32, 512), (32, 2048)) if gpu else ((1, 16), (2, 40)):
        pool = Pool(model, requests * -(-length // 16))
        random.Random(1).shuffle(pool.free)
        pool.k.normal_(), pool.v.normal_()
        tables = [Table(pool) for _ in range(requests)]
        for table in tables:
            table.grow(length)
        tokens = torch.zeros(requests, dtype=torch.long, device=dev)
        positions = torch.full((requests,), length - 1, device=dev)
        took, extra = [], []
        for way in (Many, InPlace):
            attend = way(tables, [1] * requests)
            took.append(ms(lambda: model(tokens, positions, attend)))
            if gpu:
                torch.cuda.reset_peak_memory_stats()
                before = torch.cuda.memory_allocated()
                model(tokens, positions, attend)
                extra.append((torch.cuda.max_memory_allocated() - before) / 1e6)
            else:
                extra.append(0)
        print(f"{requests:8} {length:12} {took[0]:5.1f} ms {took[1]:7.1f} ms {requests / min(took) * 1e3:10.0f}"
              f" {extra[0]:17.1f} MB {extra[1]:7.1f} MB", flush=True)
        del pool, tables, attend
        torch.cuda.empty_cache()


def serve(model):
    rng = random.Random(5)
    asked = [(rng.choice((32, 128, 512)), rng.choice((16, 64, 200))) for _ in range(64)] if gpu else [(20, 2), (5, 3)]
    print("at once  way        steps  tokens/s  first token: median   last   between two: median   longest")
    for most in (1, 8, 32) if gpu else (1, 2):
        for way in (Many, InPlace):
            if most == 1 and way is Many:
                continue
            engine = Engine(model, Pool(model, 1500 if gpu else 8), budget=512, most=most, attention=way)
            load = [Request([rng.randrange(SHAPE[-1]) for _ in range(p)], c) for p, c in asked]
            begin = time.perf_counter()
            for request in load:
                engine.add(request)
            engine.run()
            seconds = time.perf_counter() - begin
            first = [r.times[0] - begin for r in load]
            gaps = [b - a for r in load for a, b in zip(r.times, r.times[1:])]
            print(f"{most:7}  {'copy' if way is Many else 'in place':8} {engine.steps:7} {sum(len(r.out) for r in load) / seconds:9.0f}"
                  f" {statistics.median(first):18.2f} s {max(first):6.2f} s {statistics.median(gaps) * 1e3:17.0f} ms {max(gaps) * 1e3:6.0f} ms",
                  flush=True)
            del engine


def memory(model):
    weights = sum(w.numel() * w.element_size() for w in model.w.values())
    token = 2 * model.layers * model.kv_heads * model.d * 2
    print(f"weights {weights / 1e9:.2f} GB, a token {token / 1024:.1f} KiB, a page of 16 tokens {token * 16 / 1024:.0f} KiB")
    if gpu:
        free, everything = torch.cuda.mem_get_info()
        print(f"{free / 1e9:.1f} of {everything / 1e9:.1f} GB are free: room for {int(free / token):,} tokens")


if __name__ == "__main__":
    {"--step": step, "--serve": serve, "--memory": memory}[sys.argv[1]](made_up(*SHAPE))
~~~

Here are our predictions, for float16 on the T4. One token needs 2 × 22 layers × 4 heads × 64 × 2 bytes = 22 KiB.

| | How we got it | Prediction |
|---|---|---:|
| One request, one step | 2.1 GB of weights at 240 GB/s, and some 400 launches | 9 to 14 ms, so 70 to 110 tokens/s |
| 32 requests, in place | 66 GFLOP at 6.4 TFLOP/s | 11 to 20 ms, so 1,600 to 2,900 tokens/s |
| 32 requests with 512 tokens, copying | 0.37 GB collected, then 3 GB written and read for the shared heads | 28 ms more than in place |
| The same with 2,048 tokens | Four times as much to copy | Over 100 ms more |

The second row against the first is what batching is worth: 32 times the tokens for not even twice the time. The third row surprised us. Collecting the pages is cheap. Copying each key head for 8 query heads is what costs.

### Step 5. The session

Copy the setup from Part 02:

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

Create `tools/gpu-session.sh`. The function `step` is the one you know:

<!-- file: tools/gpu-session.sh -->
~~~sh
#!/bin/bash
# Every T4 step of this module, in one go. Each step's commands and output go to
# results/<step>.txt. A step that fails doesn't stop the rest: the script lists the
# failures at the end.
#
#   tools/gpu-session.sh --rehearse   without a GPU: the same commands with a toy model,
#                                    in Triton's interpreter, with output in rehearsal/.
#                                    Every step needs a prediction in gpu/REPORT.md
#   tools/gpu-session.sh              on the GPU, after tools/gpu-setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/nvidia/nsight-compute/2026.3.1:$PATH"
if [ "${1:-}" = --rehearse ]; then
    rehearse=yes results=rehearsal
    export PY=.venv/bin/python TRITON_INTERPRET=1
else
    rehearse="" results=results
    export PY=.venv-gpu/bin/python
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
step 07-check <<'EOF'
$PY py/check_paged.py
EOF
step 07-memory <<'EOF'
$PY py/bench.py --memory
EOF
step 07-step <<'EOF'
$PY py/bench.py --step
EOF
step 07-warps gpu <<'EOF'
WARPS=1 $PY py/bench.py --step
WARPS=4 $PY py/bench.py --step
EOF
step 07-serve <<'EOF'
$PY py/bench.py --serve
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

A made-up model with the shape of TinyLlama, float16.

| Lesson | Prediction | Step | Measured | Confirmed? Why? |
|---|---|---|---|---|
| 07 | The kernel agrees with the copy on the GPU's own arithmetic, and the engine writes the same | `07-check` | | |
| 07 | Weights 2.20 GB, a token 22 KiB, and room for over 500,000 tokens | `07-memory` | | |
| 07 | One request: 9 to 14 ms a step | `07-step` | | |
| 07 | 32 requests with 512 tokens, in place: 11 to 20 ms | `07-step` | | |
| 07 | Copying takes about 28 ms more there, and over 100 ms more with 2,048 tokens | `07-step` | | |
| 07 | Extra memory with 2,048 tokens: over 500 MB for the copy, under 20 MB in place | `07-step` | | |
| 07 | 2 warps are within 20% of the best | `07-warps` | | |
| 07 | 64 requests: at most 32 at once writes over 8 times as many tokens a second as one at a time | `07-serve` | | |
| 07 | The median first token comes over 8 times sooner, too | `07-serve` | | |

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
ok   07-check     exit 0, 13 s
ok   07-memory    exit 0, 2 s
ok   07-step      exit 0, 2 s
--   07-warps needs the GPU
ok   07-serve     exit 0, 3 s
done in 20 s
~~~

The archive for Colab has to include two files that Git ignores, the model and the stories:

~~~bash
tar -czf build/engine-lab.tar.gz --exclude=__pycache__ py tools gpu requirements-gpu.txt models build/stories.json
~~~

On Colab it's the same two cells as in [Part 02's session](../../02-attention-without-the-big-matrix/lessons/07-one-session-on-the-t4.md), with `engine-lab` in place of `attention-lab`. If Colab has no GPU for you, go on with the gate, and try again another day.

**Measured on Colab's T4, 2026-12-27.** The kernel agrees with the copy, and the memory is what we'd worked out: 2.20 GB of weights, 22 KiB for a token, and room for 582,740 tokens. The time for one step:

| | Prediction | Copying | In place |
|---|---:|---:|---:|
| One request | 9 to 14 ms | 31.9 ms | **21.5 ms** |
| 32 requests, 512 tokens | 11 to 20 ms in place | 65.5 ms | **24.4 ms** |
| 32 requests, 2,048 tokens | Over 100 ms more for the copy | 229.8 ms | **65.4 ms** |
| Extra memory in the last row | Over 500 MB, and under 20 MB | 605 MB | 11.5 MB |

The copy costs what we'd feared. **But one request takes 21.5 ms, about twice what we'd said, and 32 requests take hardly longer.** If the time went into reading weights or into arithmetic, that would make no sense. Something costs about 20 ms however much work there is. The capstone's lesson 04 finds out what.

With 2 warps, the kernel is within 10% of the best at 512 tokens. At 2,048 tokens it isn't: one warp takes 45.2 ms, and two take 65.4. So for long requests, `WARPS=1` is better.

And the reason for all this work, 64 requests:

| At once | Way | Tokens/s | First token, median | Between two, median |
|---:|---|---:|---:|---:|
| 1 | In place | 36 | 72.0 s | 25 ms |
| 8 | In place | 223 | 8.9 s | 28 ms |
| 32 | Copying | 277 | 2.1 s | 77 ms |
| 32 | In place | 513 | 1.4 s | 35 ms |

On the same GPU, that's 14 times as many tokens a second, and the median first token comes 51 times sooner.

## Break it

**One page too few.** The number of pages up to a token looks like a simple division:

<!-- edit: py/paged.py -->
~~~python
    for i in range(0, position // SIZE + 1):
~~~
~~~python
    for i in range(0, (position + SIZE - 1) // SIZE):
~~~

<!-- run: ! TRITON_INTERPRET=1 .venv/bin/python py/check_paged.py -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_paged.py 2>&1 | grep -E '^(ok|FAIL)'
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_paged.py 2>&1 | grep -E '^(ok|FAIL)'
FAIL 4 heads on 2, d = 8, float32: off by nan
FAIL 2 heads on 2, d = 16, float32: off by nan
FAIL 4 heads on 1, d = 8, float16: off by nan
FAIL the engine: 3 of 3 answers differ
~~~

For position 20, both formulas say 2 pages. They only differ where a token is the first in its page. A token at position 0 then gets no page at all, so the kernel divides 0 by 0, and one request in the first check has just one token. That's the `nan`, and it's hard to miss.

At position 16 or 32, the token would get every page but its own. It wouldn't see itself, and nothing would say so. The answer would still look like an answer. The request with 33 tokens is in the check for this case. If you choose lengths for a test, take the ones around the edges of a page: 1, 16, 17.

<!-- edit: py/paged.py -->
~~~python
    for i in range(0, (position + SIZE - 1) // SIZE):
~~~
~~~python
    for i in range(0, position // SIZE + 1):
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_paged.py -->

## Check it

The kernel agrees with the copy, and the engine writes the same with either of them. The rehearsal passes, and every step has a prediction.

Then run the module's gate:

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/05-inside-an-inference-engine/gate/run.sh" "$PWD" -->

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/05-inside-an-inference-engine/gate/run.sh" "$PWD"
~~~

[The gate's page](../gate/README.md) says what it checks. After it comes the [review lab](../review-lab.md), which is required too.

**Explain it:** What does the kernel load before it can load a key? Why is nobody filled up any more? Why are 27 requests almost as fast as one on a T4? Which of the two copies costs more, and why? Why can random weights tell you the speed, and not the quality?

**Read.** vLLM's documentation of [paged attention](https://docs.vllm.ai/en/stable/design/paged_attention.html), or its source under `csrc` if you like C++. Find where a page's number becomes an address.

Next: you have all parts of an engine. In the capstone they become a server that people can talk to.
