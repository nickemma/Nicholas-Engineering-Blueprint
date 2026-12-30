# 01 Record a model as a graph

## The problem

To put two operations into one kernel, a compiler has to see both before it runs the first. Python doesn't work like that. By the time it reaches the second line, the first one has already happened.

In this lesson you'll run a model on tensors that don't exist, and write down what it does to them. You get a list of operations that you can print, run and later rewrite. You'll also find out what gets lost on the way.

## The mental model

- **A graph is a list of operations.** Each one names its inputs: earlier results, or plain numbers. No loops, no `if`, no Python.
- **You don't have to read the model's source to get it.** Python lets a class decide what `a * b` does. So call the model with stand-ins whose `*` doesn't multiply, but adds a line to the list. This is called **tracing**.
- **A stand-in knows its shape and type, but has no values.** That's enough for most model code.
- **Whatever isn't done to a stand-in happens once, while recording.** A loop leaves its operations behind, repeated. A `print` leaves nothing. An `if` on a shape leaves the branch that this shape took.

## The pattern

Call the function once on stand-ins that record. Make every question that a stand-in can't answer an **error**. A wrong guess would look like a working graph.

## Build it

### Step 1. The model

Create `py/model.py`. It's half a layer of a language model: a norm that you know from the first module, and the gated feed-forward layer that most of today's models use. Two matrices widen the row. One product, passed through `g * sigmoid(g)`, decides how much of the other gets through. A third matrix brings it back:

<!-- file: py/model.py -->
~~~python
"""One block of a language model: RMSNorm, then a gated feed-forward layer."""
import torch


def block(x, w, gate, up, down):
    normal = x * torch.rsqrt((x * x).mean(-1, keepdim=True) + 1e-6) * w
    g = normal @ gate
    return x + (g * torch.sigmoid(g) * (normal @ up)) @ down


def tensors(rows=64, d=32, hidden=96, dtype=torch.float32, device="cpu", seed=1):
    """An input and the weights for block()."""
    make = torch.Generator().manual_seed(seed)
    shapes = (rows, d), (1, d), (d, hidden), (d, hidden), (hidden, d)
    sizes = 1, 1, 0.2, 0.2, 0.1
    return [(torch.randn(shape, generator=make) * size).to(device, dtype) for shape, size in zip(shapes, sizes)]
~~~

Count before you go on: how many operations does `block` have? A `*` is one, and so is a `+`.

### Step 2. The stand-ins

Create `py/graph.py`:

<!-- file: py/graph.py -->
~~~python
"""Record what a function does to its tensors as a graph, and run the graph."""
from dataclasses import dataclass

import torch

# A map works on each element by itself, and gives a number. The others don't.
MAPS = {
    "add": torch.add, "sub": torch.sub, "mul": torch.mul,
    "rsqrt": torch.rsqrt, "exp": torch.exp, "sigmoid": torch.sigmoid,
}
OTHERS = {"mean": lambda a: a.mean(-1, keepdim=True), "matmul": torch.matmul, "gt": torch.gt}
NAMES = {f: name for name, f in MAPS.items()} | {torch.matmul: "matmul"}


@dataclass(eq=False)
class Node:
    """One operation, and a stand-in for its result while a function is recorded."""
    graph: "Graph"
    name: str
    op: str
    inputs: tuple  # nodes and Python numbers
    shape: tuple
    dtype: torch.dtype

    def __add__(self, other): return self.graph.add("add", self, other)
    def __radd__(self, other): return self.graph.add("add", other, self)
    def __sub__(self, other): return self.graph.add("sub", self, other)
    def __rsub__(self, other): return self.graph.add("sub", other, self)
    def __mul__(self, other): return self.graph.add("mul", self, other)
    def __rmul__(self, other): return self.graph.add("mul", other, self)
    def __matmul__(self, other): return self.graph.add("matmul", self, other)
    def __gt__(self, other): return self.graph.add("gt", self, other)

    def mean(self, dim, keepdim):
        assert dim == -1 and keepdim, "only the mean of each row, kept as a column"
        return self.graph.add("mean", self)

    def __bool__(self):
        raise TypeError(f"{self.name} has no value while recording, so the code can't branch on it")

    @classmethod
    def __torch_function__(cls, func, types, args=(), kwargs=None):
        """torch.exp(node) and its like arrive here."""
        if func not in NAMES or kwargs:
            raise TypeError(f"the graph has no operation for {func}")
        graph = next(a.graph for a in args if isinstance(a, Node))
        return graph.add(NAMES[func], *args)


class Graph:
    def __init__(self):
        self.nodes, self.outputs = [], ()

    def add(self, op, *inputs, name=None, shape=None, dtype=None):
        if op != "input":
            for x in inputs:
                if not isinstance(x, (Node, int, float)):
                    raise TypeError(f"pass every tensor as an argument: {op} got a {type(x).__name__}")
            # Let PyTorch work out the shape and type, on tensors without data.
            empty = [torch.empty(x.shape, dtype=x.dtype, device="meta") if isinstance(x, Node) else x for x in inputs]
            result = (MAPS | OTHERS)[op](*empty)
            shape, dtype = tuple(result.shape), result.dtype
        node = Node(self, name or f"{op}_{len(self.nodes)}", op, inputs, shape, dtype)
        self.nodes.append(node)
        return node

    def __str__(self):
        def show(x): return x.name if isinstance(x, Node) else repr(x)
        lines = [f"{n.name:10} = {n.op}({', '.join(map(show, n.inputs))})".ljust(44) + f"{list(n.shape)}" for n in self.nodes]
        return "\n".join(lines + ["return " + ", ".join(n.name for n in self.outputs)])


def record(function, *tensors):
    """Run the function once on stand-ins. What it does to them is the graph."""
    graph = Graph()
    names = function.__code__.co_varnames
    stand_ins = [graph.add("input", name=n, shape=tuple(t.shape), dtype=t.dtype) for n, t in zip(names, tensors)]
    result = function(*stand_ins)
    graph.outputs = result if isinstance(result, tuple) else (result,)
    return graph


def run(graph, *tensors):
    """One operation after the other, as PyTorch would without a compiler."""
    values = dict(zip((n for n in graph.nodes if n.op == "input"), tensors))
    for n in graph.nodes:
        if n.op != "input":
            values[n] = (MAPS | OTHERS)[n.op](*(values.get(x, x) for x in n.inputs))
    return tuple(values[n] for n in graph.outputs)
~~~

- **`Node`** is both things at once: a line of the graph, and the stand-in for that line's result. It has no data.
- **`__mul__` and its neighbours** are what Python calls for `a * b`. `__rmul__` is for `2 * node`, where the node is on the right.
- **`__torch_function__`** is PyTorch's own door for this. If any argument of `torch.sigmoid` has that method, PyTorch calls it and doesn't touch the argument itself.
- **The meta device** holds tensors with a shape and a type but no memory. `add` runs the operation on them, so PyTorch works out the result's shape for you, and complains about shapes that don't fit.
- **`run`** is an interpreter for the graph. It proves that nothing was lost.

### Step 3. Look at it

Create `py/show.py`:

<!-- file: py/show.py -->
~~~python
"""Record the block, print the graph, and check that it does the same."""
from graph import record, run
from model import block, tensors

x = tensors()
graph = record(block, *x)
print(graph)
print("largest difference:", (run(graph, *x)[0] - block(*x)).abs().max().item())
~~~

<!-- run: .venv/bin/python py/show.py -->

~~~bash
./tools/lab .venv/bin/python py/show.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/show.py
x          = input()                        [64, 32]
w          = input()                        [1, 32]
gate       = input()                        [32, 96]
up         = input()                        [32, 96]
down       = input()                        [96, 32]
mul_5      = mul(x, x)                      [64, 32]
mean_6     = mean(mul_5)                    [64, 1]
add_7      = add(mean_6, 1e-06)             [64, 1]
rsqrt_8    = rsqrt(add_7)                   [64, 1]
mul_9      = mul(x, rsqrt_8)                [64, 32]
mul_10     = mul(mul_9, w)                  [64, 32]
matmul_11  = matmul(mul_10, gate)           [64, 96]
sigmoid_12 = sigmoid(matmul_11)             [64, 96]
mul_13     = mul(matmul_11, sigmoid_12)     [64, 96]
matmul_14  = matmul(mul_10, up)             [64, 96]
mul_15     = mul(mul_13, matmul_14)         [64, 96]
matmul_16  = matmul(mul_15, down)           [64, 32]
add_17     = add(x, matmul_16)              [64, 32]
return add_17
largest difference: 0.0
~~~

Thirteen operations, in the order in which Python got to them. `normal` is gone. It was a name in your program, and here it's just `mul_10`, which two products read. The difference is exactly 0, because `run` makes the same PyTorch calls in the same order.

### Step 4. What tracing doesn't see

Create `py/lost.py`. Each function does something that isn't an operation on a tensor:

<!-- file: py/lost.py -->
~~~python
"""Four functions, and what's left of them in the graph."""
import torch
from graph import record


def loop(x):
    for _ in range(3):
        x = x * 2
    return x


def by_shape(x):
    if x.shape[0] > 100:
        return x * 0.5
    return x


def counted(x):
    counted.calls += 1
    return x + counted.calls


def by_value(x):
    if x.mean(-1, keepdim=True) > 0:
        return x * 2
    return x * 3


counted.calls = 0
for function in (loop, by_shape, counted, by_value):
    print(f"-- {function.__name__}")
    try:
        print(record(function, torch.ones(1, 4)))
    except TypeError as problem:
        print("TypeError:", problem)
~~~

<!-- run: .venv/bin/python py/lost.py -->

~~~bash
./tools/lab .venv/bin/python py/lost.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/lost.py
-- loop
x          = input()                        [1, 4]
mul_1      = mul(x, 2)                      [1, 4]
mul_2      = mul(mul_1, 2)                  [1, 4]
mul_3      = mul(mul_2, 2)                  [1, 4]
return mul_3
-- by_shape
x          = input()                        [1, 4]
return x
-- counted
x          = input()                        [1, 4]
add_1      = add(x, 1)                      [1, 4]
return add_1
-- by_value
TypeError: gt_2 has no value while recording, so the code can't branch on it
~~~

- **`loop`** became three operations. The graph works for three rounds and no others.
- **`by_shape`** returns its input. For a tensor with 200 rows, the same graph would be wrong, and nothing in it says so.
- **`counted`** adds 1 forever, although the function adds more with every call.
- **`by_value`** may compare, because `>` is an operation too. But the `if` asks which way it went. A stand-in doesn't know, so there's an error.

So a graph is only right for calls that would have taken the same path. A real compiler has to remember what its graph took for granted, and check it at every call. In lesson 04 you'll see `torch.compile` do that.

## Break it

**Guess where you should refuse.** Every Python object counts as true unless its class says otherwise. So remove the refusal:

<!-- edit: py/graph.py -->
~~~python
        raise TypeError(f"{self.name} has no value while recording, so the code can't branch on it")
~~~
~~~python
        return True
~~~

Create `py/guess.py`:

<!-- file: py/guess.py -->
~~~python
"""A branch on a value: the graph against the function, on two inputs."""
import torch
from graph import record, run
from lost import by_value

graph = record(by_value, torch.ones(1, 4))
for x in (torch.ones(1, 4), -torch.ones(1, 4)):
    print(f"function {by_value(x).tolist()}, graph {run(graph, x)[0].tolist()}")
~~~

<!-- run: .venv/bin/python py/guess.py -->

~~~bash
./tools/lab .venv/bin/python py/guess.py | tail -2
~~~

~~~text
$ ./tools/lab .venv/bin/python py/guess.py | tail -2
function [[2.0, 2.0, 2.0, 2.0]], graph [[2.0, 2.0, 2.0, 2.0]]
function [[-3.0, -3.0, -3.0, -3.0]], graph [[-2.0, -2.0, -2.0, -2.0]]
~~~

The first input agrees, and it's the one that you'd test with. The second is wrong without a word. This isn't far-fetched. `torch.jit.trace`, PyTorch's older tracer, kept the branch that the example took, and only printed a warning.

Put the refusal back:

<!-- edit: py/graph.py -->
~~~python
        return True
~~~
~~~python
        raise TypeError(f"{self.name} has no value while recording, so the code can't branch on it")
~~~

<!-- run: ! .venv/bin/python py/guess.py -->

## Check it

`show.py` prints 13 operations and a difference of 0. `lost.py` ends with a `TypeError` for the branch on a value.

**Explain it:** How can you get a graph from a Python function without reading its source? What does a stand-in know, and what doesn't it? Why does a loop disappear? When is a recorded graph wrong for a new input? Why is an error better than a guess here? What's the meta device good for?

**Read.** James Reed and others, [*torch.fx: practical program capture and transformation for deep learning in Python*](https://arxiv.org/abs/2112.08429) (2021), sections 3 and 4. `torch.fx` records the way you just did. What does it leave out on purpose?

Next: 13 operations are 13 trips through memory. Lesson 02 counts the bytes, and puts neighbours into one kernel.
