# 02 Fuse operations yourself

## The problem

Look at the end of the block: `g * sigmoid(g) * u`, on tables of 4,096 × 1,536 numbers. PyTorch runs three kernels for it. The first writes a table that only the second reads. The second writes one that only the third reads. The GPU computes a handful of cheap operations for each number, and carries it to memory and back in between.

You'll count those bytes, then write one kernel for all three operations. After that you'll write the program that writes such kernels.

## The mental model

- **A map** works on each element by itself: `add`, `mul`, `sigmoid`. Element 7 of the result needs only element 7 of the inputs.
- **Two maps in a row can share a loop.** Compute the first for element 7, keep it in a register, use it for the second, and go on to element 8. That's **fusion**. The table in between never exists.
- **Smaller inputs fit in too.** A row of weights is read again for every row, and a column of scales for every column.
- **`mean` and `matmul` aren't maps.** They need a whole row before their first result is ready. For us, they end the loop.
- **What you save is traffic**, not arithmetic. A fused kernel does the same additions and multiplications.

## The pattern

Find neighbours whose loops look the same, join them, and write only what somebody else still needs. Predict the gain from the bytes that are no longer moved.

## Build it

### Step 1. One by hand

Create `py/gated.py`, with one kernel in place of three:

<!-- file: py/gated.py -->
~~~python
"""g * sigmoid(g) * u in one kernel, written by hand."""
import torch
import triton
import triton.language as tl


@triton.jit
def gated_kernel(g_ptr, u_ptr, out_ptr, n, BLOCK: tl.constexpr):
    at = tl.program_id(0) * BLOCK + tl.arange(0, BLOCK)
    inside = at < n
    g = tl.load(g_ptr + at, mask=inside, other=0.0)
    u = tl.load(u_ptr + at, mask=inside, other=0.0)
    tl.store(out_ptr + at, g * tl.sigmoid(g) * u, mask=inside)


def gated(g, u, block=1024):
    out = torch.empty_like(g)
    gated_kernel[(-(-g.numel() // block),)](g, u, out, g.numel(), BLOCK=block)
    return out


if __name__ == "__main__":
    torch.manual_seed(1)
    g, u = torch.randn(64, 96), torch.randn(64, 96)
    print("largest difference:", (gated(g, u) - g * torch.sigmoid(g) * u).abs().max().item())
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/gated.py -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/gated.py
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/gated.py
largest difference: 3.5762786865234375e-07
~~~

Now the bytes. Call the size of one table 1. One by one, `sigmoid` reads 1 and writes 1, and each `mul` reads 2 and writes 1. That's 8 in total. The fused kernel reads 2 and writes 1, so 3. If memory is the limit, it should take 3/8 of the time.

### Step 2. A program that writes kernels

You could do the same for every other place in every other model. The kernel would look the same each time, except for its middle. So create `py/fuse.py`, which writes them:

<!-- file: py/fuse.py -->
~~~python
"""Put maps that follow each other into one kernel, and write that kernel in Triton."""
import hashlib
import importlib.util
import os
from pathlib import Path

import torch

os.environ.setdefault("TRITON_INTERPRET", "0" if torch.cuda.is_available() else "1")
from graph import MAPS, OTHERS, Node  # noqa: E402

TRITON = {"add": "{} + {}", "sub": "{} - {}", "mul": "{} * {}",
          "rsqrt": "tl.rsqrt({})", "exp": "tl.exp({})", "sigmoid": "tl.sigmoid({})"}


def sources(group):
    """The nodes that a group reads and doesn't compute itself."""
    return list(dict.fromkeys(x for n in group for x in n.inputs if isinstance(x, Node) and x not in group))


def results(graph, group):
    """The nodes of a group that somebody outside it needs."""
    return [group[-1]]


def fuse(graph):
    """Groups of nodes, in an order in which they can run. One group is one kernel."""
    group_of = {n: [n] for n in graph.nodes if n.op != "input"}
    for n in graph.nodes:
        for x in n.inputs:
            if n.op not in MAPS or not isinstance(x, Node) or x.op not in MAPS or group_of[x] is group_of[n]:
                continue
            joined = [m for m in graph.nodes if m in group_of[x] or m in group_of[n]]
            group_of.update(dict.fromkeys(joined, joined))
    todo, done, order = list({id(g): g for g in group_of.values()}.values()), set(), []
    while todo:
        ready = next(g for g in todo if all(x.op == "input" or x in done for x in sources(g)))
        todo.remove(ready)
        done.update(ready)
        order.append(ready)
    return order


def write(graph, group):
    """The Triton source of one group of maps."""
    shape = group[-1].shape
    ins, outs = sources(group), results(graph, group)
    where = {(1, 1): "AT * 0", (shape[0], 1): "AT // COLS", (1, shape[1]): "AT % COLS", shape: "AT"}
    lines = ["import triton", "import triton.language as tl", "", "", "@triton.jit",
             f"def kernel({', '.join(f'{n.name}_ptr' for n in ins + outs)}, ROWS, COLS, BLOCK: tl.constexpr):",
             "    AT = tl.program_id(0) * BLOCK + tl.arange(0, BLOCK)",
             "    INSIDE = AT < ROWS * COLS"]
    lines += [f"    {n.name} = tl.load({n.name}_ptr + {where[n.shape]}, mask=INSIDE, other=0.0).to(tl.float32)" for n in ins]
    for n in group:
        value = TRITON[n.op].format(*(x.name if isinstance(x, Node) else repr(float(x)) for x in n.inputs))
        lines.append(f"    {n.name} = {value}")
    lines += [f"    tl.store({n.name}_ptr + AT, {n.name}.to(tl.{str(n.dtype)[6:]}), mask=INSIDE)" for n in outs]
    return "\n".join(lines) + "\n"


def load(source):
    """Triton reads a kernel's source from its file, so give it one."""
    path = Path("build/kernels") / f"{hashlib.sha256(source.encode()).hexdigest()[:12]}.py"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(source)
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.kernel


class Fused:
    """A graph as kernels. Call it with tensors."""

    def __init__(self, graph):
        self.graph, self.steps = graph, []
        for group in fuse(graph):
            kernel = load(write(graph, group)) if group[0].op in MAPS else None
            self.steps.append((kernel, group, sources(group), results(graph, group)))

    def __call__(self, *tensors, block=1024):
        values = dict(zip((n for n in self.graph.nodes if n.op == "input"), tensors))
        for kernel, group, ins, outs in self.steps:
            if kernel is None:
                values[group[0]] = OTHERS[group[0].op](*(values.get(x, x) for x in group[0].inputs))
                continue
            rows, cols = group[-1].shape
            for n in outs:
                values[n] = torch.empty(n.shape, dtype=n.dtype, device=tensors[0].device)
            grid = (-(-rows * cols // block),)
            kernel[grid](*(values[n].contiguous() for n in ins), *(values[n] for n in outs), rows, cols, BLOCK=block)
        return tuple(values[n] for n in self.graph.outputs)
~~~

- **`fuse`** starts with every operation in a group of its own. If a map reads the result of another map, their groups become one. Then it puts the groups in an order in which every input is ready.
- **`write`** produces the text of a kernel. `where` is the broadcasting: element `AT` of the result belongs to row `AT // COLS` and column `AT % COLS`. The names of the graph's nodes become variables, and the kernel's own are in capitals, so they can't clash.
- **`load`** saves the text under a name made from its content. Two groups with the same text share a file, and two that differ in one number don't.
- **`results`** is too simple. It'll do for this lesson.

### Step 3. The block, in kernels

Create `py/traffic.py`. It prints the groups, and adds up the bytes that the maps move:

<!-- file: py/traffic.py -->
~~~python
"""The kernels of the block, and the bytes that its maps move, before and after fusion."""
import math

import torch
from fuse import fuse, results, sources, write
from graph import MAPS, record
from model import block


def traffic(graph, groups):
    """Bytes read and written by the kernels that consist of maps."""
    moved = [n for g in groups if g[0].op in MAPS for n in sources(g) + results(graph, g)]
    return sum(math.prod(n.shape) * n.dtype.itemsize for n in moved)


def on_paper(rows, d, hidden):
    """The block's inputs, without any memory."""
    shapes = (rows, d), (1, d), (d, hidden), (d, hidden), (hidden, d)
    return [torch.empty(s, device="meta") for s in shapes]


if __name__ == "__main__":
    graph = record(block, *on_paper(4096, 512, 1536))
    groups = fuse(graph)
    for g in groups:
        print(f"{' + '.join(n.op for n in g):26} reads {', '.join(n.name for n in sources(g))}")
    apart = [[n] for n in graph.nodes if n.op != "input"]
    for name, way in (("one by one", apart), ("fused", groups)):
        print(f"{name:10} {len(way):3} kernels, maps move {traffic(graph, way) / 2 ** 20:6.1f} MiB")
    print()
    print(write(graph, groups[2]))
~~~

<!-- run: .venv/bin/python py/traffic.py -->

~~~bash
./tools/lab .venv/bin/python py/traffic.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/traffic.py
mul                        reads x
mean                       reads mul_5
add + rsqrt + mul + mul    reads mean_6, x, w
matmul                     reads mul_10, gate
matmul                     reads mul_10, up
sigmoid + mul + mul        reads matmul_11, matmul_14
matmul                     reads mul_15, down
add                        reads x, matmul_16
one by one  13 kernels, maps move  264.1 MiB
fused        8 kernels, maps move  128.0 MiB

import triton
import triton.language as tl


@triton.jit
def kernel(mean_6_ptr, x_ptr, w_ptr, mul_10_ptr, ROWS, COLS, BLOCK: tl.constexpr):
    AT = tl.program_id(0) * BLOCK + tl.arange(0, BLOCK)
    INSIDE = AT < ROWS * COLS
    mean_6 = tl.load(mean_6_ptr + AT // COLS, mask=INSIDE, other=0.0).to(tl.float32)
    x = tl.load(x_ptr + AT, mask=INSIDE, other=0.0).to(tl.float32)
    w = tl.load(w_ptr + AT % COLS, mask=INSIDE, other=0.0).to(tl.float32)
    add_7 = mean_6 + 1e-06
    rsqrt_8 = tl.rsqrt(add_7)
    mul_9 = x * rsqrt_8
    mul_10 = mul_9 * w
    tl.store(mul_10_ptr + AT, mul_10.to(tl.float32), mask=INSIDE)
~~~

Read the kernel at the bottom next to `block`. It's the kind of kernel you'd have written: a column of means, a row of weights, four operations, one result. The two small ones, `add` and `rsqrt`, now run for every element and not once per row. That's more arithmetic than before. It's still a good trade, because it's cheap and saves a trip.

### Step 4. Does it compute the block?

Create `py/check_block.py`:

<!-- file: py/check_block.py -->
~~~python
"""The fused block against PyTorch's operations."""
import sys

import torch
from fuse import Fused
from graph import record
from model import block, tensors

apart = []
for rows, d, hidden in ((64, 32, 96), (1, 8, 24), (33, 16, 48)):
    x = tensors(rows, d, hidden)
    apart.append((Fused(record(block, *x))(*x)[0] - block(*x)).abs().max())
worst = torch.stack(apart).max().item()  # Python's max would lose a NaN
print(f"three sizes, largest difference {worst:.1e}")
sys.exit(not worst < 1e-5)
~~~

<!-- run: .venv/bin/python py/check_block.py -->

~~~bash
./tools/lab .venv/bin/python py/check_block.py
ls build/kernels
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_block.py
three sizes, largest difference 9.5e-07
$ ls build/kernels
0df7a1fed3ff.py
62fb2ef41c75.py
6b3006e61efd.py
__pycache__
d61438d6a211.py
e71225c16d7e.py
~~~

The block has four groups of maps, and yet there are five files for three sizes. With a single row, the mean is one number and not a column, so that kernel reads it another way. Apart from that, the sizes are arguments, and the text stays the same.

The generated files are ordinary Python. Open one when something's wrong.

## Break it

**Mix up rows and columns.** A row of weights should go with the column number:

<!-- edit: py/fuse.py -->
~~~python
(1, shape[1]): "AT % COLS"
~~~
~~~python
(1, shape[1]): "AT // COLS"
~~~

<!-- run: ! .venv/bin/python py/check_block.py -->

~~~bash
./tools/lab .venv/bin/python py/check_block.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_block.py
/home/ada/graph-lab/.venv/lib/python3.12/site-packages/triton/runtime/interpreter.py:725: RuntimeWarning: overflow encountered in exp
  return TensorHandle(op(arg.data), arg.dtype.scalar)
/home/ada/graph-lab/.venv/lib/python3.12/site-packages/triton/runtime/interpreter.py:599: RuntimeWarning: overflow encountered in multiply
  output = op(lhs.data, rhs.data)
three sizes, largest difference 1.7e+01
exit 1
~~~

The kernel reads the wrong weight for nearly every element, and with 64 rows and 32 columns it even reads past the end of the 32 weights. In the interpreter you get a wrong number and no crash. Whatever lies behind the weights in memory decides which one, so yours differs, and it may be `nan`. That's why the check uses `torch.stack(apart).max()`: in Python, `max(0.0, nan)` is `0.0`, and the most broken kernel of all would pass. Now you know why `check_block.py` uses sizes where rows and columns differ.

<!-- edit: py/fuse.py -->
~~~python
(1, shape[1]): "AT // COLS"
~~~
~~~python
(1, shape[1]): "AT % COLS"
~~~

<!-- run: .venv/bin/python py/check_block.py -->

## Check it

The block runs as 8 kernels and not 13, and its maps move a little less than half the bytes. The results agree to within 1e-5.

**Explain it:** Why can two maps share a loop, and a map and a matrix product can't? Where does the intermediate result live in a fused kernel? What did fusion add to the arithmetic of the norm, and why is that fine? How does one kernel handle a row of weights and a full table together? How would you predict the time saved on a T4? What does the name of a generated file depend on?

**Read.** Horace He, [*Making deep learning go brrrr from first principles*](https://horace.io/brrr_intro.html), the section on bandwidth. Which of the block's 13 operations would he call memory-bound?

Next: three sizes of one model isn't much of a test for a compiler. Lesson 03 gives yours programs that nobody would write by hand.
