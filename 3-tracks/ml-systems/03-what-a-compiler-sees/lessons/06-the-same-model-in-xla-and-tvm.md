# 06 The same model in XLA and TVM

## The problem

You've written a small compiler and looked inside PyTorch's. In job descriptions you'll meet two more names: XLA, which compiles JAX and runs on Google's TPUs, and TVM, which brings models to phones, browsers and chips that nobody has heard of. Do you have to start again from zero?

You'll give your block to both, and ask them the questions you've learned to ask: where does the graph come from, what was fused, and what's promised for the next input? You won't build anything on top of them. This is a lesson in recognising things.

## The mental model

- **Every compiler of this kind has the same parts:** something that gets a graph, passes that change it, something that writes kernels, and a rule for when the result may be used again.
- **Getting the graph is where they differ most.** PyTorch reads your bytecode and gives up in single places. JAX runs your function once on stand-ins, like your `record`, and wants all of it. TVM takes a finished graph from somebody else.
- **The rule for using it again is the contract with you.** PyTorch checks its guards at every call. JAX looks at shapes and types only, and *you* promise that the function depends on nothing else. TVM checks what the graph says, and never compiles behind your back.

## The pattern

Meet a new compiler with a program that you know by heart. Ask it for its graph, its kernels and its limits. Then change an input's size, a value and something outside, and watch who notices.

## Build it

### Step 1. Install both

They fit into the same environment. Create `requirements-compare.txt`:

<!-- file: requirements-compare.txt -->
~~~text
# For lesson 06 only. The last line keeps PyTorch's own numpy.
jax==0.12.2
jaxlib==0.12.2
apache-tvm==0.27.0.post1
numpy==2.5.4
~~~

<!-- run: uv pip install -q --python .venv -r requirements-compare.txt -->

~~~bash
./tools/lab .venv/bin/pip install -q -r requirements-compare.txt
~~~

It's about 230 MB to download.

### Step 2. JAX, and XLA behind it

Create `py/in_jax.py`:

<!-- file: py/in_jax.py -->
~~~python
"""The block in JAX, and the kernels that XLA makes of it."""
import re

import jax
import jax.numpy as jnp
import numpy as np
from model import block, tensors


def jax_block(x, w, gate, up, down):
    normal = x * jax.lax.rsqrt((x * x).mean(-1, keepdims=True) + 1e-6) * w
    g = normal @ gate
    return x + (g * jax.nn.sigmoid(g) * (normal @ up)) @ down


def arrays(rows=64, seed=1):
    return [jnp.asarray(t.numpy()) for t in tensors(rows, seed=seed)]


def kernels(text):
    """What's inside each fusion of XLA's final program, in the order in which they run."""
    inside, name = {}, None
    for line in text.splitlines():
        if head := re.match(r"(ENTRY )?%(\S+) \(.*\{$", line):
            name = "entry" if head[1] else head[2]
            inside[name] = []
        elif found := re.match(r"\s+(?:ROOT )?%\S+ = \S+ ([\w-]+)\(", line):
            called = re.search(r"calls=%([\w.]+)", line)
            inside[name].append(called[1] if called else found[1])
    skip = {"parameter", "constant", "broadcast", "bitcast"}
    return [[op for op in inside[kernel] if op not in skip] for kernel in inside["entry"] if kernel in inside]


if __name__ == "__main__":
    x = arrays()
    traced = jax.make_jaxpr(jax_block)(*x)
    print(f"traced: {len(traced.eqns)} operations, and this is how they begin:")
    print("\n".join(str(traced).splitlines()[:7]))
    compiled = jax.jit(jax_block).lower(*x).compile()
    print("\nXLA's kernels:")
    print(*(" + ".join(k) for k in kernels(compiled.as_text())), sep="\n")
    print(f"\noff by {np.abs(np.asarray(compiled(*x)) - block(*tensors()).numpy()).max():.1e} from PyTorch")
~~~

`kernels` reads XLA's final program as text. Each `fusion` in the main part calls a small computation, and the function lists what's in it. You did this job in `traffic.py`, with your own graph.

Before you run it, write down what you expect. Your fuser made 8 kernels of this block.

<!-- run: .venv/bin/python py/in_jax.py | tee build/jax.txt && test "$(sed -n "/kernels:/,/^$/p" build/jax.txt | grep -vc 'kernels:\|^$')" = 7 -->

~~~bash
./tools/lab .venv/bin/python py/in_jax.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/in_jax.py
traced: 15 operations, and this is how they begin:
{ lambda ; a:f32[64,32] b:f32[1,32] c:f32[32,96] d:f32[32,96] e:f32[96,32]. let
    f:f32[64,32] = mul a a
    g:f32[64] = reduce_sum[axes=(1,) out_sharding=None] f
    h:f32[64,1] = broadcast_in_dim[broadcast_dimensions=(0,)] g
    i:f32[64,1] = div h 32.0:f32[]
    j:f32[64,1] = add i 9.999999974752427e-07:f32[]
    k:f32[64,1] = rsqrt j

XLA's kernels:
multiply + reduce + multiply + add + rsqrt
multiply + multiply
dot
dot
negate + exponential + add + divide + multiply + multiply
dot
add

off by 2.4e-06 from PyTorch
~~~

The first part looks like your graph from lesson 01. The mean is taken apart: a sum, and a division by 32.

XLA makes 7 kernels. Look at the first one. It squares, sums up each row, goes on with the sum and takes the root, all in one loop. Your fuser stopped at the mean on both sides, because its result has another shape. XLA lets a loop over the rows have a loop over the columns inside it.

It has also changed the arithmetic. The division by 32 is now a multiplication by 0.03125, which gives the same bits. The sigmoid has become `1 / (1 + exp(-x))`, which gives nearly the same. That's lesson 03's question again, and the last line is a first answer to it.

### Step 3. TVM

TVM has no language of its own for models that people would use. It reads graphs from others, here from `torch.export`. Create `py/in_tvm.py`:

<!-- file: py/in_tvm.py -->
~~~python
"""The block in TVM, and the kernels that TVM makes of it."""
import numpy as np
import torch
import tvm
from model import block, tensors
from tvm import relax
from tvm.relax.frontend.torch import from_exported_program


class Block(torch.nn.Module):
    def forward(self, x, w, gate, up, down):
        return block(x, w, gate, up, down)


def exported(any_rows):
    """PyTorch records the graph, for 64 rows or for any number of them, and TVM reads it."""
    rows = {0: torch.export.Dim("rows")} if any_rows else None
    program = torch.export.export(Block(), tuple(tensors()), dynamic_shapes=(rows, None, None, None, None))
    return from_exported_program(program, unwrap_unit_return_tuple=True)


def kernels(module):
    steps = [relax.transform.DecomposeOpsForInference(), relax.transform.LegalizeOps(), relax.transform.FoldConstant(),
             relax.transform.AnnotateTIROpPattern(), relax.transform.FuseOps(), relax.transform.FuseTIR()]
    module = tvm.ir.transform.Sequential(steps)(module)
    calls = [b.value for part in module["main"].body.blocks for b in part.bindings]
    return [call.args[0].name_hint for call in calls if isinstance(call, relax.Call)]


def build(module):
    program = relax.build(relax.pipeline.default_build_pipeline()(module), tvm.target.Target("llvm"))
    run = relax.VirtualMachine(program, tvm.cpu())["main"]
    return lambda *x: run(*(tvm.runtime.tensor(np.ascontiguousarray(t.numpy())) for t in x)).numpy()


if __name__ == "__main__":
    module = exported(any_rows=False)
    print("TVM's kernels:")
    print(*kernels(module), sep="\n")
    print(f"\noff by {np.abs(build(module)(*tensors()) - block(*tensors()).numpy()).max():.1e} from PyTorch")
~~~

- **`steps`** are the passes that lead to the fused program, one by one. In PyTorch and XLA they're hidden behind one call. Here you put them together yourself.
- **`unwrap_unit_return_tuple`** makes the program return a tensor, and not a tuple with one tensor in it. Without it, this version of TVM crashes for programs that take any number of rows.

<!-- run: .venv/bin/python py/in_tvm.py | tee build/tvm.txt && test "$(sed -n "/kernels:/,/^$/p" build/tvm.txt | grep -vc 'kernels:\|^$')" = 5 -->

~~~bash
./tools/lab .venv/bin/python py/in_tvm.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/in_tvm.py
TVM's kernels:
multiply
fused_mean_add_tir_rsqrt_multiply1_multiply2
matmul
fused_matmul_tir_sigmoid_multiply3_multiply3
fused_matmul1_add1

off by 1.9e-06 from PyTorch
~~~

The names tell what's inside. Five kernels only, and it did something that neither you nor XLA did: the sigmoid and the two products are in the same kernel as the matrix product before them. When a number of the product is ready, it's still in a register, so why write it to memory first?

But the first `multiply` is alone, although the mean could have taken it in. Each compiler has its own list of what may be joined with what. None of them has the "right" number of kernels.

### Step 4. Another size

Create `py/sizes.py`:

<!-- file: py/sizes.py -->
~~~python
"""One block, four numbers of rows: how often does each of them compile?"""
import re
import time

import jax
import torch
from in_jax import arrays, jax_block
from in_tvm import build, exported
from model import block, tensors

ROWS = (64, 65, 200, 1000)
torch.compile(lambda x: x + 1)(torch.zeros(2))  # loading the compiler itself doesn't count


def first_calls(name, call, given):
    row = f"{name:22}"
    for rows in ROWS:
        x = given(rows)
        begin = time.perf_counter()
        call(*x)
        row += f" {(time.perf_counter() - begin) * 1e3:8.1f} ms"
    print(row, flush=True)


print(f"{'first call with':22}", *(f"{rows:6} rows" for rows in ROWS))
versions = []


def counting(graph, inputs):
    versions.append(graph)
    return torch._inductor.compile(graph, inputs)


torch.compiler.reset()
first_calls("torch.compile", torch.compile(block, backend=counting), tensors)
jitted = jax.jit(jax_block)
first_calls("jax.jit", lambda *x: jitted(*x).block_until_ready(), arrays)
begin = time.perf_counter()
any_rows = build(exported(any_rows=True))
built = time.perf_counter() - begin
first_calls("TVM, for any rows", any_rows, tensors)
print(f"versions: torch.compile {len(versions)}, jax.jit {jitted._cache_size()}, TVM 1, built before in {built * 1e3:.0f} ms")
try:
    build(exported(any_rows=False))(*tensors(65))
except Exception as error:
    print("TVM, built for 64 rows, gets 65:", re.search(r"Check failed: .*?\)", str(error))[0])
~~~

You know from lesson 04 what `torch.compile` does. What will the other two do with 65, 200 and 1,000 rows?

<!-- run: .venv/bin/python py/sizes.py | tee build/sizes.txt && grep -q "jax.jit 4, TVM 1" build/sizes.txt && grep -q "gets 65: Check failed" build/sizes.txt -->

~~~bash
./tools/lab .venv/bin/python py/sizes.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/sizes.py
first call with            64 rows     65 rows    200 rows   1000 rows
torch.compile            1326.0 ms   1477.4 ms      0.5 ms      0.7 ms
jax.jit                    73.1 ms     66.1 ms     51.1 ms     53.9 ms
TVM, for any rows           0.8 ms      0.5 ms      1.1 ms      5.0 ms
versions: torch.compile 2, jax.jit 4, TVM 1, built before in 1009 ms
TVM, built for 64 rows, gets 65: Check failed: input_shape[i] == reg (65 vs. 64)
~~~

Three contracts, in milliseconds:

- **`torch.compile`** makes one version for 64 rows. At 65 it learns that the size changes, and makes one for any size. That's over a second each, but only twice.
- **`jax.jit`** compiles again for every new size, without end. Each one takes a twentieth of the time, but a server that sees a thousand lengths pays a thousand times. That's why JAX programs fill inputs up to a few fixed sizes.
- **TVM** compiled once, before the first call, and never again. What you ask for in `exported` is what you get. The program for 64 rows doesn't adapt, and it doesn't compile a second one. It refuses.

Look at the last column, too. With 1,000 rows, TVM's program needs seven times as long as PyTorch's, although it has the fewest kernels. It wrote its own loops for the matrix products, and PyTorch calls a library that people have tuned for decades. Count kernels to understand a compiler. Take a clock to choose one.

### Step 5. A branch on a value

Create `py/branch.py`:

<!-- file: py/branch.py -->
~~~python
"""Code that branches on a value."""
import jax
import jax.numpy as jnp
import torch


def careful(x):
    if x.sum() > 0:
        return x
    return -x


print("torch.compile:", torch.compile(careful)(-torch.ones(2)).tolist())
try:
    jax.jit(careful)(-jnp.ones(2))
except jax.errors.TracerBoolConversionError as error:
    print("jax.jit:", str(error).splitlines()[0])
both = jax.jit(lambda x: jax.lax.cond(x.sum() > 0, lambda y: y, lambda y: -y, x))
print("jax.lax.cond:", both(-jnp.ones(2)).tolist())
~~~

<!-- run: .venv/bin/python py/branch.py | grep -c "1.0, 1.0" | grep -qx 2 -->

~~~bash
./tools/lab .venv/bin/python py/branch.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/branch.py
torch.compile: [1.0, 1.0]
jax.jit: Attempted boolean conversion of traced array with shape bool[].
jax.lax.cond: [1.0, 1.0]
~~~

PyTorch breaks the graph, as you saw in lesson 04, and gives the right answer without a word about the cost. JAX refuses, exactly as your `record` does, and for the same reason: a stand-in has no value. If you want a branch, you write one that can be part of the graph, and then both sides are compiled.

It's a matter of taste, and of what you're building. PyTorch always runs and may be slow in secret. JAX says no, and what does run is one whole graph.

### Step 6. Side by side

| | Yours | `torch.compile` | JAX and XLA | TVM |
|---|---|---|---|---|
| Gets the graph from | Running the function on stand-ins | Your bytecode | Running the function on stand-ins | Somebody else's file or program |
| A branch on a value | Error | Graph break | Error | Can't be in the graph it gets |
| Kernels for the block | 8 | 5 | 7 | 5 |
| Another number of rows | Record again | A second version, then one for all | A new version for each | One for all, or an error: you choose |
| A number from outside changes | It isn't noticed | A guard notices | See below | It isn't noticed: the graph is finished |

## Break it

**Change something outside.** A function uses a number that it doesn't get as an argument. Create `py/outside.py`:

<!-- file: py/outside.py -->
~~~python
"""A function that uses a number from outside. The number changes."""
import jax
import jax.numpy as jnp
import torch

scale = 2.0


def times(x):
    print("  (the Python code runs)")
    return x * scale


for name, compiled, ones in (("torch.compile", torch.compile(times), torch.ones(2)), ("jax.jit", jax.jit(times), jnp.ones(2))):
    print(name)
    for scale in (2.0, 2.0, 5.0):
        print(f"  scale = {scale}: {[float(n) for n in compiled(ones)]}")
~~~

<!-- run: .venv/bin/python py/outside.py | tail -1 | grep -q "scale = 5.0: .2.0, 2.0." -->

~~~bash
./tools/lab .venv/bin/python py/outside.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/outside.py
torch.compile
  (the Python code runs)
  scale = 2.0: [2.0, 2.0]
  (the Python code runs)
  scale = 2.0: [2.0, 2.0]
  (the Python code runs)
  scale = 5.0: [5.0, 5.0]
jax.jit
  (the Python code runs)
  scale = 2.0: [2.0, 2.0]
  scale = 2.0: [2.0, 2.0]
  scale = 5.0: [2.0, 2.0]
~~~

The last line is wrong. `scale` is 5, and JAX multiplies by 2. The Python code ran once, `scale` was 2 at that moment, and the number was baked into the program. After that, only shapes and types are checked. JAX's documentation says so plainly: compile pure functions only. Nobody checks whether you did.

A learning rate, a temperature or a flag that switches something off: change it in a running program, and nothing happens. No error, no recompile, and a log that shows the new value.

`torch.compile` has a guard on `scale`. Here it doesn't even need it, because the `print` breaks the graph and the whole function runs in Python each time. Take the `print` out, and you'll see the guard at work.

The repair for JAX is to pass `scale` as an argument. Then it's an input, and not a part of the program:

<!-- edit: py/outside.py -->
~~~python
def times(x):
    print("  (the Python code runs)")
    return x * scale
~~~
~~~python
def times(x, scale):
    print("  (the Python code runs)")
    return x * scale
~~~

<!-- edit: py/outside.py -->
~~~python
        print(f"  scale = {scale}: {[float(n) for n in compiled(ones)]}")
~~~
~~~python
        print(f"  scale = {scale}: {[float(n) for n in compiled(ones, scale)]}")
~~~

<!-- run: .venv/bin/python py/outside.py | tail -1 | grep -q "scale = 5.0: .5.0, 5.0." -->

~~~bash
./tools/lab .venv/bin/python py/outside.py | tail -4
~~~

~~~text
$ ./tools/lab .venv/bin/python py/outside.py | tail -4
  (the Python code runs)
  scale = 2.0: [2.0, 2.0]
  scale = 2.0: [2.0, 2.0]
  scale = 5.0: [5.0, 5.0]
~~~

## Check it

XLA makes 7 kernels of your block and TVM 5, and both agree with PyTorch to a few millionths. You've seen what each of them does with a new size, a branch and a number from outside.

Then run the module's gate. It doesn't need this lesson's packages:

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/03-what-a-compiler-sees/gate/run.sh" "$PWD" -->

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/03-what-a-compiler-sees/gate/run.sh" "$PWD"
~~~

[The gate's page](../gate/README.md) says what it checks. After it comes the [review lab](../review-lab.md), which is required too.

**Explain it:** Which four parts does every such compiler have? Why does JAX refuse a branch on a value? What did XLA join that your fuser couldn't, and what did TVM? What does JAX assume about your function, and what happens if it isn't true? Which of the three would you choose for a server whose inputs have all lengths, and what would you do about the lengths?

**Read.** JAX's [*Sharp bits*](https://docs.jax.dev/en/latest/notebooks/Common_Gotchas_in_JAX.html), the parts on pure functions and on control flow. For each of them, say what `torch.compile` would do.

Next: [Training on many machines](../../04-training-on-many-machines/README.md). One graph on one machine is under control. Now the machines have to agree with each other.
