# 04 Graph breaks, guards and recompiles

## The problem

Your recorder refuses code that branches on a value. `torch.compile` doesn't. It accepts nearly every Python function and gives you one that returns the same results. So what does it do with the parts that don't fit in a graph? It leaves them to Python, and it doesn't tell you. If your model comes out in thirty pieces, or gets compiled again at every call, you only notice that it's slow.

In this lesson you'll plug your own fuser into `torch.compile`, count how often it's called, and learn to predict the number from the code.

## The mental model

- **TorchDynamo** is the part that gets the graph. It works on Python's bytecode, one function call at a time, and doesn't need stand-ins with special methods.
- **A graph break** is where it meets something that can't go into a graph. It ends the graph there, lets Python do that one thing, and starts a new graph after it. Nothing can be fused across a break. If the break is inside a loop, it can't start again in the middle, so it leaves the whole function to Python.
- **A guard** is something that the graph took for granted: the type of `x`, its number of columns, the value of a Python number. Guards are checked before every call.
- **A recompile** happens when a guard fails. The new version is kept next to the old one, and both have their own guards.
- **After 8 recompiled versions of one function it gives up**, and runs the function without compiling.
- **The backend** is the part that gets the graph and returns something to call. The default one is called Inductor. It can be anything, such as yours.

## The pattern

Count graphs, don't guess. One graph on the first call and at most one more when sizes change is healthy. If the count follows the number of calls, some Python value is a guard and shouldn't be.

## Build it

### Step 1. Your fuser as a backend

`torch.compile` hands a backend its graph as a `torch.fx` module, and some example inputs. Create `py/backend.py`, which translates that into your own graph:

<!-- file: py/backend.py -->
~~~python
"""torch.compile with your own fuser behind it, and a count of what it was given."""
import operator

import torch
from fuse import Fused
from graph import NAMES, Graph

OPERATORS = NAMES | {operator.add: "add", operator.sub: "sub", operator.mul: "mul", operator.matmul: "matmul"}


def translate(traced, examples):
    """Our graph, from the one that torch.compile hands to its backend."""
    graph, ours, examples = Graph(), {}, iter(examples)
    for n in traced.graph.nodes:
        inputs = [ours.get(a, a) if isinstance(a, torch.fx.Node) else a for a in n.args]
        if n.op == "placeholder":
            t = next(examples)
            if not isinstance(t, torch.Tensor) or not all(type(size) is int for size in t.shape):
                raise NotImplementedError("a size that may change")
            ours[n] = graph.add("input", name=n.name, shape=tuple(t.shape), dtype=t.dtype)
        elif n.op == "output":
            graph.outputs = tuple(ours[a] for a in n.args[0])
        elif n.op == "call_method" and n.target == "mean":
            ours[n] = inputs[0].mean(*inputs[1:], **n.kwargs)
        elif n.op == "call_function" and n.target in OPERATORS and not n.kwargs:
            ours[n] = graph.add(OPERATORS[n.target], *inputs)
        else:
            raise NotImplementedError(f"{n.op} {n.target}")
    return graph


class Backend:
    """Give one to torch.compile. It fuses what it can, and counts the graphs it gets."""

    def __init__(self, fuse=True):
        self.fuse, self.graphs, self.operations, self.kernels, self.refused = fuse, 0, 0, 0, []

    def __call__(self, traced, examples):
        self.graphs += 1
        self.operations += sum(n.op.startswith("call") for n in traced.graph.nodes)
        if self.fuse:
            try:
                fused = Fused(translate(traced, examples))
                self.kernels += len(fused.steps)
                return fused
            except NotImplementedError as problem:
                self.refused.append(str(problem))
        return traced  # as it came: one PyTorch call for each operation
~~~

Create `py/use_backend.py`:

<!-- file: py/use_backend.py -->
~~~python
"""The block through torch.compile, with our backend, for three numbers of rows."""
import torch
from backend import Backend
from model import block, tensors

backend = Backend()
compiled = torch.compile(block, backend=backend)
for rows in (64, 65, 66):
    x = tensors(rows)
    error = (compiled(*x) - block(*x)).abs().max().item()
    print(f"{rows} rows: difference {error:.1e}, graphs so far {backend.graphs}, "
          f"kernels {backend.kernels}, refused {backend.refused}")
~~~

<!-- run: .venv/bin/python py/use_backend.py -->

~~~bash
./tools/lab .venv/bin/python py/use_backend.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/use_backend.py
64 rows: difference 9.5e-07, graphs so far 1, kernels 8, refused []
65 rows: difference 0.0e+00, graphs so far 2, kernels 8, refused ['a size that may change']
66 rows: difference 0.0e+00, graphs so far 2, kernels 8, refused ['a size that may change']
~~~

With 64 rows, your 8 kernels ran inside `torch.compile`. With 65, the guard on the row count failed. For the second version, PyTorch no longer takes the size as a fixed number. It puts a symbol in its place, so that version fits 66 rows as well. Your fuser wants numbers, so it refused, and the graph ran unfused. That's a decent way for a backend to fail: slower, but right.

### Step 2. Predict the count

Create `py/count.py`. Its backend fuses nothing and only counts:

<!-- file: py/count.py -->
~~~python
"""How often does torch.compile stop, and how often does it start again?

Each case calls one function several times. The numbers are the graphs made so far.
"""
import torch
from backend import Backend


def scaled(x, k):
    return x * k


def branch(x):
    if x.sum() > 0:
        return x * 2
    return x * 3


def where(x):
    return torch.where(x.sum() > 0, x * 2, x * 3)


def chatty(x):
    y = x * 2
    print(end="")
    return y + 1


def item(x):
    return x * x.max().item()


def repeated(x, k):
    for _ in range(k):
        x = x * 2
    return x


def total(xs):
    result = xs[0]
    for x in xs[1:]:
        result = result + x
    return result


def graphs(function, calls, **options):
    """The number of graphs after each call."""
    torch.compiler.reset()  # versions belong to the function's code, so forget the last count's
    backend = Backend(fuse=False)
    compiled, made = torch.compile(function, backend=backend, **options), []
    for arguments in calls:
        compiled(*arguments)
        made.append(backend.graphs)
    return made


if __name__ == "__main__":
    x = torch.ones(8, 4)
    half = x.to(torch.float16)
    cases = {
        "the same call": (scaled, [(x, 2)] * 6),
        "branch on a value": (branch, [(x,), (x,), (-x,), (x,), (-x,), (x,)]),
        "torch.where": (where, [(x,), (x,), (-x,), (x,), (-x,), (x,)]),
        "print": (chatty, [(x,)] * 6),
        "item()": (item, [(x,)] * 6),
        "more rows": (scaled, [(torch.ones(n, 4), 2) for n in range(3, 9)]),
        "one row": (scaled, [(torch.ones(n, 4), 2) for n in (3, 4, 5, 1, 6, 1)]),
        "two types": (scaled, [(x, 2), (half, 2)] * 3),
        "another number": (scaled, [(x, k) for k in range(2, 8)]),
        "loop count": (repeated, [(x, k) for k in range(1, 13)]),
        "longer list": (total, [([x] * k,) for k in range(2, 14)]),
    }
    for name, (function, calls) in cases.items():
        print(f"{name:18}", *(f"{n:2}" for n in graphs(function, calls)))
~~~

Cover the output below, read the cases, and write down six numbers for each of the first nine. Then run it:

<!-- run: .venv/bin/python py/count.py -->

~~~bash
./tools/lab .venv/bin/python py/count.py 2> build/count.log
~~~

~~~text
$ ./tools/lab .venv/bin/python py/count.py 2> build/count.log
the same call       1  1  1  1  1  1
branch on a value   2  2  3  3  3  3
torch.where         1  1  1  1  1  1
print               2  2  2  2  2  2
item()              2  2  2  2  2  2
more rows           1  2  2  2  2  2
one row             1  2  2  3  3  3
two types           1  2  2  2  2  2
another number      1  2  2  2  2  2
loop count          1  2  3  4  5  6  7  8  8  8  8  8
longer list         1  2  3  4  5  6  7  8  8  8  8  8
~~~

- **A branch on a value** makes a graph for the question, `x.sum() > 0`, and one for the branch that was taken. The other branch gets its graph when it's needed for the first time.
- **`torch.where`** computes both sides and picks. That's an operation, so there's one graph.
- **`print` and `item()`** each cut the function in two. The count doesn't grow after that, so a counter of recompiles alone would miss it.
- **More rows** costs one recompile, and then the size is a symbol. **One row** is an exception: sizes 0 and 1 always get their own version, because they broadcast differently.
- **Another number** works the same way: the second value turns `k` into a symbol.
- **A loop count or the length of a list** can't be a symbol, since the graph itself changes. Each one is a new version. After the eighth graph it stops counting. From then on, new lengths run without a compiler, and the log has one warning line about it.

### Step 3. Ask for the reason

PyTorch tells you which guard failed if you ask:

~~~bash
./tools/lab env TORCH_LOGS=recompiles .venv/bin/python py/use_backend.py 2>&1 | grep -o ' - 0/.*'
~~~

~~~text
$ ./tools/lab env TORCH_LOGS=recompiles .venv/bin/python py/use_backend.py 2>&1 | grep -o ' - 0/.*'
 - 0/0: tensor 'x' size mismatch at index 0. expected 64, actual 65
~~~

`0/0` is the first function's first version. This line should be your first step whenever a compiled program is slow for longer than it should be.

### Step 4. Clean up a real step

Here's a function the way they're often written. Create `py/slow_step.py`:

<!-- file: py/slow_step.py -->
~~~python
"""A few blocks in a row, with a limit on the values. The way it's often written."""
from model import block


def step(x, weights, limit=2.0):
    for number, w in enumerate(weights):
        x = block(x, *w)
        if x.abs().max() > limit:
            x = x * (limit / x.abs().max().item())
        print(f"block {number}: {len(x)} rows")
    return x
~~~

Create `py/step.py`, your version of it. It must do the same to the tensors:

<!-- file: py/step.py -->
~~~python
"""The same step, as one graph."""
import torch
from model import block


def step(x, weights, limit=2.0):
    for w in weights:
        x = block(x, *w)
        top = x.abs().max()
        x = torch.where(top > limit, x * (limit / top), x)
    return x
~~~

And `py/check_step.py`, which counts and compares:

<!-- file: py/check_step.py -->
~~~python
"""Both steps, compiled, for ten numbers of rows. Ours has to be one graph with everything in it."""
import contextlib
import io
import sys

import slow_step
import step
import torch
from backend import Backend
from model import tensors

weights = [tensors(seed=seed)[1:] for seed in range(4)]
calls = [(tensors(rows)[0], weights) for rows in range(4, 14)]


def count(name, function, **options):
    torch.compiler.reset()
    backend = Backend(fuse=False)
    compiled, made, first = torch.compile(function, backend=backend, **options), [], 0
    for arguments in calls:
        with contextlib.redirect_stdout(io.StringIO()):
            compiled(*arguments)
        made.append(backend.graphs)
        first = first or backend.operations
    print(f"{name}: graphs", *made, f"with {first} operations in the first call")
    return made


count("slow step", slow_step.step)
made = count("our step ", step.step, fullgraph=True)
with contextlib.redirect_stdout(io.StringIO()):
    worst = torch.stack([(step.step(*c) - slow_step.step(*c)).abs().max() for c in calls]).max().item()
print(f"largest difference: {worst:.1e}")
sys.exit(not (made[0] == 1 and made[-1] <= 2 and worst < 1e-6))
~~~

`fullgraph=True` turns every graph break into an error. Use it in your own code wherever you mean "this is one graph".

What do you expect for the slow step, with four blocks, and an `if`, an `item()` and a `print` in each?

<!-- run: .venv/bin/python py/check_step.py -->

~~~bash
./tools/lab .venv/bin/python py/check_step.py 2> build/step.log
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_step.py 2> build/step.log
slow step: graphs 1 2 2 2 2 2 2 2 2 2 with 13 operations in the first call
our step : graphs 1 2 2 2 2 2 2 2 2 2 with 76 operations in the first call
largest difference: 0.0e+00
~~~

We expected a pile of graphs. Instead, the slow step's count looks *exactly* like ours. The number of operations gives it away: 13 is one `block`. The step has four of them, and the limits as well.

The log says why. Ask for graph breaks and look at the explanation:

~~~bash
./tools/lab env TORCH_LOGS=graph_breaks .venv/bin/python py/check_step.py 2>&1 | grep -o 'Explanation: torch.compile detected.*' | head -1 | fold -s -w 100
~~~

~~~text
$ ./tools/lab env TORCH_LOGS=graph_breaks .venv/bin/python py/check_step.py 2>&1 | grep -o 'Explanation: torch.compile detected.*' | head -1 | fold -s -w 100
Explanation: torch.compile detected a graph break in a for/while loop. Skipping the frame and 
falling back to eager, as graph breaks in loops are not supported.
~~~

The `if` sits in a loop, so PyTorch gave up on the whole of `step` and let Python run it. It still compiled the functions that `step` calls, one by one. So `block` got its graph, and it's used four times. Everything outside `block` runs as before, and nothing joins one block to the next.

So count what's *in* the graphs too, or use `fullgraph=True`. The number of graphs alone can look perfect for code that's hardly compiled.

## Break it

**One harmless `if`.** Write the limit the readable way again:

<!-- edit: py/step.py -->
~~~python
        x = torch.where(top > limit, x * (limit / top), x)
~~~
~~~python
        if top > limit:
            x = x * (limit / top)
~~~

<!-- run: ! .venv/bin/python py/check_step.py -->

~~~bash
./tools/lab .venv/bin/python py/check_step.py 2>&1 | grep -E 'graphs|Unsupported|Explanation|torch.where|step.py", line .* in step'
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_step.py 2>&1 | grep -E 'graphs|Unsupported|Explanation|torch.where|step.py", line .* in step'
slow step: graphs 1 2 2 2 2 2 2 2 2 2 with 13 operations in the first call
torch._dynamo.exc.Unsupported: Data-dependent branching
  Explanation: Detected data-dependent branching (e.g. `if my_tensor.sum() > 0:`). Dynamo does not support tracing dynamic control flow.
        # File "/home/ada/graph-lab/py/step.py", line 10, in step, code: if top > limit:
  Hint: For the common pattern `if tensor_cond: x = transform(x)` (e.g. clamping inf/nan values), consider making the code branchless by always applying the transform. Operations like torch.clamp, torch.nan_to_num, and torch.where are typically no-ops on well-behaved inputs and compile without graph breaks.
   File "/home/ada/graph-lab/py/step.py", line 10, in step
~~~

The results would have been the same, and without `fullgraph=True` nobody would have complained. With it, you get the line, the reason and a hint.

Not everything that breaks a graph is an error here. Under `fullgraph=True`, PyTorch records `item()` as one more operation, whose result is a number that isn't known yet. We found that out when our first idea for this section, an `item()`, passed the check.

<!-- edit: py/step.py -->
~~~python
        if top > limit:
            x = x * (limit / top)
~~~
~~~python
        x = torch.where(top > limit, x * (limit / top), x)
~~~

<!-- run: .venv/bin/python py/check_step.py -->

## Check it

`count.py` matches our table in every number. `check_step.py` counts 1 graph on the first call and 2 after ten, and our first graph has 76 operations.

**Explain it:** What's the difference between a graph break and a recompile? Which of the two shows up in the count only once? What happens to a break inside a loop, and why does the count of graphs hide it? Why does the second row count make the last recompile for rows? Why are one row and two rows different programs? Why can't a loop count become a symbol? What does `fullgraph=True` protect you from? What happens after the eighth version, and how would you notice?

**Read.** Jason Ansel and others, [*PyTorch 2: faster machine learning through dynamic Python bytecode transformation and graph compilation*](https://docs.pytorch.org/assets/pytorch2-2.pdf) (2024), sections 3 and 4. How do guards for symbolic sizes come about?

Next: you can get one graph, and keep it. Lesson 05 asks whether that made anything faster.
