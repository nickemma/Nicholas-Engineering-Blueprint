# 03 Check that a fused graph means the same

## The problem

Your fuser works on one model, in three sizes. A compiler gets programs that its author never thought of. If it's wrong for one of them, it won't crash there. It hands somebody a model that's a little worse, and they'll look for the reason in their data.

In this lesson you'll write programs at random, thousands if you like, and compare. They'll find two mistakes that were in `fuse.py` all along. Then you'll run into a harder question: what does "the same" mean for numbers with 16 bits?

## The mental model

- **A compiler has a perfect reference**: the program itself, run slowly. You never need to know the right answer, only whether two ways agree.
- **Random programs find shapes of graphs**, not of tensors. A value that two others read. A mean between two maps. Things that `block` happens not to do.
- **A group is one step.** It has to have all its inputs before it starts, and nobody gets a result until it ends. So a group must never need something that needs the group. That would be a circle.
- **Rounding depends on where you store.** A half that's written to memory loses digits. A value that stays in a register doesn't have to.

## The pattern

Generate, compare, and make each failure repeatable by its seed. Then shrink it until you see the reason. Never widen the tolerance to make a failure go away before you know what it is.

## Build it

### Step 1. Programs from a seed

Create `py/fuzz.py`:

<!-- file: py/fuzz.py -->
~~~python
"""Random programs: the fused graph against the function itself.

usage: fuzz.py [HOW MANY] [FIRST SEED]
"""
import random
import sys

import torch
from fuse import Fused
from graph import MAPS, record

dev = "cuda" if torch.cuda.is_available() else "cpu"


def program(seed):
    """A function of four tensors that does something different for every seed."""
    def random_function(x, y, w, s):
        rng = random.Random(seed)
        known = [x, y, w, s]
        for _ in range(rng.randint(3, 10)):
            a, b = rng.choice(known), rng.choice(known)
            known.append(rng.choice([
                lambda: a + b, lambda: a - b, lambda: a * b, lambda: a * 0.5 + 1.5,
                lambda: torch.sigmoid(a), lambda: torch.rsqrt(a * a + 1.0),
                lambda: a.mean(-1, keepdim=True), lambda: a - a.mean(-1, keepdim=True),
            ])())
        return known[-1], rng.choice(known[4:])
    return random_function


def tensors(seed, rows=5, cols=7):
    """Two tables, a row and a column."""
    make = torch.Generator().manual_seed(seed)
    return [torch.randn(shape, generator=make).to(dev) for shape in ((rows, cols), (rows, cols), (1, cols), (rows, 1))]


def difference(seed):
    """The largest difference in any result, relative to the result's largest value."""
    function, x = program(seed), tensors(seed)
    fused = Fused(record(function, *x))
    pairs = zip(fused(*x, block=16), function(*x))
    return torch.stack([(a - b).abs().max() / b.abs().max().clamp(min=1e-3) for a, b in pairs]).max().item(), fused


if __name__ == "__main__":
    count = int(sys.argv[1]) if len(sys.argv) > 1 else 200
    first = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    worst, maps, kernels, failed = 0.0, 0, 0, []
    for seed in range(first, first + count):
        try:
            error, fused = difference(seed)
        except Exception as problem:
            failed.append((seed, repr(problem)[:70]))
            continue
        worst = max(worst, error)
        if not error < 1e-5:
            failed.append((seed, f"difference {error:.1e}"))
        maps += sum(len(group) for _, group, *_ in fused.steps if group[0].op in MAPS)
        kernels += sum(group[0].op in MAPS for _, group, *_ in fused.steps)
    print(f"{count - len(failed)} of {count} programs agree, largest difference {worst:.1e}; {maps} maps in {kernels} kernels")
    for seed, problem in failed[:6]:
        print(f"  seed {seed}: {problem}")
    sys.exit(bool(failed))
~~~

- `program(seed)` picks from everything it has made so far. So values get used twice, or never.
- It returns the last value and one from the middle, because a real graph can have several results.
- The function runs on tensors and on stand-ins alike. That's what recording is good for.

<!-- run: ! .venv/bin/python py/fuzz.py -->

~~~bash
./tools/lab .venv/bin/python py/fuzz.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/fuzz.py
97 of 200 programs agree, largest difference 1.0e-07; 699 maps in 329 kernels
  seed 0: StopIteration()
  seed 7: KeyError(Node(graph=<graph.Graph object at 0x7b666dfb8590>, name='add_
  seed 8: StopIteration()
  seed 9: StopIteration()
  seed 12: KeyError(Node(graph=<graph.Graph object at 0x7b666e5b1160>, name='rsqr
  seed 13: KeyError(Node(graph=<graph.Graph object at 0x7b667be9f170>, name='mul_
exit 1
~~~

Hardly a third survives.

### Step 2. A value that two others need

A `KeyError` means that some kernel wanted a value that nobody had stored. Take the smallest program that can do it:

~~~python
def twice(x):
    y = x * 2
    return y + 1, y
~~~

The two maps go into one group, and `results` says that only the last value leaves it. Then `y` never gets written. Your `block` has no such value *inside* a group, so it couldn't show this.

So find out what's used outside. That brings a new condition with it. All results of a kernel are written by the same loop, so they need the same shape. If one doesn't have it, don't join:

<!-- edit: py/fuse.py -->
~~~python
    return [group[-1]]
~~~
~~~python
    used = {x for n in graph.nodes if n not in group for x in n.inputs} | set(graph.outputs)
    return [n for n in group if n in used]
~~~

<!-- edit: py/fuse.py -->
~~~python
            group_of.update(dict.fromkeys(joined, joined))
~~~
~~~python
            if all(m.shape == n.shape for m in results(graph, joined)):
                group_of.update(dict.fromkeys(joined, joined))
~~~

<!-- run: ! .venv/bin/python py/fuzz.py -->

~~~bash
./tools/lab .venv/bin/python py/fuzz.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/fuzz.py
154 of 200 programs agree, largest difference 2.0e-07; 1203 maps in 523 kernels
  seed 0: StopIteration()
  seed 8: StopIteration()
  seed 9: StopIteration()
  seed 25: StopIteration()
  seed 27: StopIteration()
  seed 33: StopIteration()
exit 1
~~~

### Step 3. A circle

What's left is `StopIteration`. It comes from `fuse`, where no remaining group was ready to run. Again, the smallest case:

~~~python
def centred(x):
    y = x * 2
    return y - y.mean(-1, keepdim=True)
~~~

The subtraction reads `y`, so the two maps get joined. But it also reads the mean, and the mean needs `y`. The kernel would have to wait for a result that needs the kernel:

~~~text
         ┌──────────── one group ────────────┐
   x ──▶ │ mul ───────────────────────▶ sub  │ ──▶
         │  │                            ▲   │
         └──┼────────────────────────────┼───┘
            └────────▶ mean ─────────────┘
~~~

This isn't an exotic program. Subtracting a mean is what every LayerNorm does. The rule: from the inputs of the new group, walk back through everything they need. If you come to the group itself, don't join. Add it to `py/fuse.py`, before `fuse`:

<!-- edit: py/fuse.py -->
~~~python
def fuse(graph):
~~~
~~~python
def in_a_circle(group, group_of):
    """Would this group need a result that needs the group itself?"""
    todo, seen = sources(group), set()
    while todo:
        n = todo.pop()
        if n in group:
            return True
        if n not in seen and n.op != "input":
            seen.add(n)
            todo += [x for m in group_of[n] for x in m.inputs if isinstance(x, Node)]
    return False


def fuse(graph):
~~~

<!-- edit: py/fuse.py -->
~~~python
            if all(m.shape == n.shape for m in results(graph, joined)):
~~~
~~~python
            same_shape = all(m.shape == n.shape for m in results(graph, joined))
            if same_shape and not in_a_circle(joined, group_of):
~~~

The walk goes from group to group and not from node to node. Another group is one step as well, so if you need one of its results, you wait for all of its inputs.

<!-- run: .venv/bin/python py/fuzz.py -->

~~~bash
./tools/lab .venv/bin/python py/fuzz.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/fuzz.py
200 of 200 programs agree, largest difference 2.2e-07; 1657 maps in 737 kernels
~~~

All 200 agree, and there are fewer than half as many kernels as maps. Run a thousand more with `py/fuzz.py 1000 200` while you make tea.

### Step 4. The same, in 16 bits

So far everything was float32, where your kernels and PyTorch round alike. Create `py/halves.py`:

<!-- file: py/halves.py -->
~~~python
"""Halves: one by one against fused, both against the answer in double."""
import torch
from fuse import Fused
from graph import record, run
from model import block, tensors

dev = "cuda" if torch.cuda.is_available() else "cpu"


def compare(name, function, x):
    graph = record(function, *x)
    want = function(*(t.double() for t in x))
    for way, result in (("one by one", run(graph, *x)[0]), ("fused", Fused(graph)(*x)[0])):
        print(f"{name:12} {way:10}  largest error {(result.double() - want).abs().max().item():.4f}")


def loud(x):
    return x * x * 0.001


compare("the block", block, tensors(512, 64, 192, dtype=torch.float16, device=dev))
compare("x * x / 1000", loud, [torch.tensor([[300.0, 200.0, 1.0]], dtype=torch.float16, device=dev)])
~~~

<!-- run: .venv/bin/python py/halves.py -->

~~~bash
./tools/lab .venv/bin/python py/halves.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/halves.py
the block    one by one  largest error 0.0222
the block    fused       largest error 0.0123
x * x / 1000 one by one  largest error inf
x * x / 1000 fused       largest error 0.0000
~~~

The fused version is *better*. In the block, it's off by about half as much. In the second function, 300 × 300 is 90,000, and the largest half is 65,504. One by one, that's infinity, and a thousandth of infinity is no help. In the fused kernel the product stays in a register with 32 bits, and only the final 90 becomes a half.

That comes from one decision in `write`: `.to(tl.float32)` behind every load, and a conversion back before every store. It isn't ours. PyTorch's compiler does the same, and says so in `torch/_inductor/codegen/triton.py`: "upcast [b]float16 to float32".

So "the same" can't mean "the same bits", at least not in halves. A useful rule: compared with the exact answer, the fused graph must not be worse than the original. But know what follows from it. A model can be fine when it's compiled, and print `inf` when somebody turns the compiler off to debug it.

## Break it

**Easy inputs.** Let every element use the first weight of a row. And give the random programs tensors full of ones:

<!-- edit: py/fuse.py -->
~~~python
(1, shape[1]): "AT % COLS"
~~~
~~~python
(1, shape[1]): "AT * 0"
~~~

<!-- edit: py/fuzz.py -->
~~~python
    return [torch.randn(shape, generator=make).to(dev) for shape
~~~
~~~python
    return [torch.ones(shape) for shape
~~~

<!-- run: .venv/bin/python py/fuzz.py -->

~~~bash
./tools/lab .venv/bin/python py/fuzz.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/fuzz.py
200 of 200 programs agree, largest difference 0.0e+00; 1657 maps in 737 kernels
~~~

Two hundred different programs, all green, and every kernel that reads a row reads the wrong element. If all elements are equal, no program can tell. Random programs need random data. Bring it back, and leave the bug in:

<!-- edit: py/fuzz.py -->
~~~python
    return [torch.ones(shape) for shape
~~~
~~~python
    return [torch.randn(shape, generator=make).to(dev) for shape
~~~

<!-- run: ! .venv/bin/python py/fuzz.py -->

~~~bash
./tools/lab .venv/bin/python py/fuzz.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/fuzz.py
138 of 200 programs agree, largest difference 3.3e+00; 1657 maps in 737 kernels
  seed 0: difference 4.1e-01
  seed 5: difference 1.8e+00
  seed 10: difference 1.9e+00
  seed 16: difference 4.4e-01
  seed 20: difference 1.9e-01
  seed 26: difference 1.3e+00
exit 1
~~~

Now repair the kernel:

<!-- edit: py/fuse.py -->
~~~python
(1, shape[1]): "AT * 0"
~~~
~~~python
(1, shape[1]): "AT % COLS"
~~~

<!-- run: .venv/bin/python py/fuzz.py && .venv/bin/python py/check_block.py -->

## Check it

`fuzz.py` reports 200 of 200. `check_block.py` still passes, and the block still has 8 kernels.

**Explain it:** Why does a compiler not need a table of right answers? Draw the circle in `centred`. Why does the walk go through whole groups? Why must all results of one kernel have the same shape? Why can a fused kernel be more accurate in halves? What would you tell somebody whose model gives `inf` only without the compiler? What can random programs with constant inputs not find?

**Read.** Xuejun Yang and others, [*Finding and understanding bugs in C compilers*](https://users.cs.utah.edu/~regehr/papers/pldi11-preprint.pdf) (2011), sections 1 and 2. Csmith does this to GCC and Clang. What does it have to avoid in its random programs, that yours don't have to worry about?

Next: you know what a compiler does with a graph. Lesson 04 looks at how `torch.compile` gets its graph out of real Python code, and how often it has to do it again.
