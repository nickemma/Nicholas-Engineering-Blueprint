# Review lab: a cache for kernels

> Module: What a compiler sees · Time: ~5 h · Builds on: lessons 01 to 04 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

Your fuser writes, saves and loads a kernel for every group, every time you build a `Fused`. If a program does that at every call, it spends its time on writing kernels. `torch.compile` keeps the finished ones and checks guards. Yours keeps nothing.

A teammate has opened a pull request that adds a cache, and a pass that simplifies the graph before it's fused. That's what real compilers do too, in the same order. The check passes, and the module's gate does as well.

Your job is to decide whether it can merge. You have Triton's interpreter, and for every function you have PyTorch's own answer. Code like this is easy to believe, because each line is a rule that you've known since school.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its check passes.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate on it. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first, if you haven't yet. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#9 Simplify graphs, and keep their kernels**
>
> Adds `call(function, *tensors)`, which records the function, simplifies the graph and runs it through `Fused`. Kernels are kept, so a graph that was seen before costs only the recording.
>
> - Two graphs share kernels if they have the same operations on the same inputs with the same shapes. Names don't count.
> - `x * 1` and `x + 0` disappear, and `x * 0` becomes 0.
> - Work that's done twice is done once. `a + b` and `b + a` count as the same.
> - A shortcut is only taken if it keeps the shape.
>
> **Testing:** `py/check_cache.py` compares three functions with PyTorch, for two numbers of rows, each once with new kernels and once from the cache. All 18 calls agree, and exactly 6 graphs are built. The module's gate passes.

The diff, against the lab that lessons 00–06 leave you with:

<!-- file: pr-9.patch -->
~~~diff
diff --git a/py/cache.py b/py/cache.py
new file mode 100644
--- /dev/null
+++ b/py/cache.py
@@ -0,0 +1,21 @@
+"""Call a function through fused kernels, and write each kernel only once."""
+from fuse import Fused
+from graph import Node, record
+from simplify import simplify
+
+KNOWN = {}
+
+
+def signature(graph):
+    """What two graphs must have in common to share their kernels."""
+    number = {n: i for i, n in enumerate(graph.nodes)}
+    lines = [(n.op, n.shape, *(number[x] for x in n.inputs if isinstance(x, Node))) for n in graph.nodes]
+    return tuple(lines), tuple(number[n] for n in graph.outputs)
+
+
+def call(function, *tensors):
+    graph = simplify(record(function, *tensors))
+    key = signature(graph)
+    if key not in KNOWN:
+        KNOWN[key] = Fused(graph)
+    return KNOWN[key](*tensors)
diff --git a/py/check_cache.py b/py/check_cache.py
new file mode 100644
--- /dev/null
+++ b/py/check_cache.py
@@ -0,0 +1,28 @@
+"""Functions through the cache against the functions themselves, and how much was reused."""
+import sys
+
+import torch
+from cache import KNOWN, call
+from model import block, tensors
+
+
+def norm(x, w):
+    return x * torch.rsqrt((x * x).mean(-1, keepdim=True) + 1e-6) * w
+
+
+def padded(x, w):
+    return x * 1 + w * 0 + x * x + x * x
+
+
+torch.manual_seed(1)
+failed = 0
+for rows in (4, 9, 4):
+    x, w = torch.randn(rows, 6), torch.randn(1, 6)
+    for name, function, inputs in (("norm", norm, (x, w)), ("padded", padded, (x, w)), ("block", block, tensors(rows))):
+        want = function(*inputs)
+        for _ in range(2):  # the second one comes from the cache
+            error = (call(function, *inputs)[0] - want).abs().max().item()
+            failed += not error < 1e-5
+        print(f"{name:7} {rows} rows: error {error:.1e}, {len(KNOWN)} graphs known")
+print(f"{failed} of 18 calls failed")
+sys.exit(bool(failed) or len(KNOWN) != 6)
diff --git a/py/simplify.py b/py/simplify.py
new file mode 100644
--- /dev/null
+++ b/py/simplify.py
@@ -0,0 +1,34 @@
+"""Make a graph smaller before it's fused: drop what changes nothing, and work out nothing twice."""
+from graph import Graph, Node
+
+
+def shortcut(n, a, b):
+    """A node or number that's worth the same as n, or None."""
+    if n.op == "mul" and 0 in (a, b):
+        return 0.0  # whatever it's multiplied by
+    if n.op == "mul" and 1 in (a, b):
+        return b if a == 1 else a
+    if n.op == "add" and 0 in (a, b):
+        return b if a == 0 else a
+    return None
+
+
+def simplify(graph):
+    small, ours, known = Graph(), {}, {}
+    for n in graph.nodes:
+        if n.op == "input":
+            ours[n] = small.add("input", name=n.name, shape=n.shape, dtype=n.dtype)
+            continue
+        inputs = [ours.get(x, x) for x in n.inputs]
+        instead = shortcut(n, *inputs) if len(inputs) == 2 else None
+        # A result has to stay a tensor, and nothing may change its shape.
+        if instead is not None and (n not in graph.outputs if instead == 0 else instead.shape == n.shape):
+            ours[n] = instead
+            continue
+        # a + b and b + a are the same work, so the order doesn't count.
+        key = n.op, frozenset(str(id(x)) if isinstance(x, Node) else x for x in inputs)
+        if key not in known:
+            known[key] = small.add(n.op, *inputs)
+        ours[n] = known[key]
+    small.outputs = tuple(ours[n] for n in graph.outputs)
+    return small
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. Commit what you have first:

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 03 finished" -->

~~~bash
git add -A && git commit -m "Part 03 finished"
~~~

Save the diff above as `pr-9.patch` at the top of your lab (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-9 && git apply pr-9.patch && rm pr-9.patch -->

~~~bash
git switch -c pr-9
git apply --check pr-9.patch && git apply pr-9.patch && rm pr-9.patch
git status --short
~~~

~~~text
Switched to a new branch 'pr-9'
?? py/cache.py
?? py/check_cache.py
?? py/simplify.py
~~~

Run the check that the author ran:

<!-- run: .venv/bin/python py/check_cache.py -->

~~~bash
./tools/lab .venv/bin/python py/check_cache.py
~~~

~~~text
norm    4 rows: error 0.0e+00, 1 graphs known
padded  4 rows: error 0.0e+00, 2 graphs known
block   4 rows: error 2.4e-07, 3 graphs known
norm    9 rows: error 0.0e+00, 4 graphs known
padded  9 rows: error 0.0e+00, 5 graphs known
block   9 rows: error 2.4e-07, 6 graphs known
norm    4 rows: error 0.0e+00, 6 graphs known
padded  4 rows: error 0.0e+00, 6 graphs known
block   4 rows: error 2.4e-07, 6 graphs known
0 of 18 calls failed
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Simplify graphs, and keep their kernels (PR #9)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. Ask:

- **The key of the cache:** open one of the files in `build/kernels`. What in that text could differ between two graphs, and is it in `signature`? What does a guard of `torch.compile` look at?
- **Each rule in `shortcut`:** is it true for every number that a float can be? Lesson 03 had a number that's not like the others.
- **Equal work:** for which operations does the order of the inputs not matter?
- **The check:** which numbers, types and values does it try? If a rule were wrong, which line of the output would change?
- **What goes in and what comes out:** what does `call` hand back if everything was simplified away?
- **Each claim in the description:** is it true, and does the testing section show it?

Then **run it**, on functions of your own. One line with `call` and one without is enough for each question.

Write what you find in `REVIEW.md` at the top of your lab, in the format from [How to review a change](../../../review-labs/README.md#write-each-finding-so-it-can-be-checked). The gate checks that it has at least three findings, and that each has a severity, a `file:line` from the diff, and a reproduction in a code block. It can't check that you're right. Step 5 is for that.

Write the review **before** you change any code. You'll come back to it in step 5, so commit it as written:

~~~bash
git add REVIEW.md && git commit -m "Review of PR #9"
~~~

## Step 3: Run the gate on the pull request as written

The gate calls functions of its own through the cache, and gives the pull request's check some broken caches to catch. At the end it runs the module's own gate, because a fix mustn't break what you built.

The program that checks `REVIEW.md` is written in Go, and the lab's container has no Go. Build it once, outside the container:

~~~bash
CGO_ENABLED=0 go build -C "$blueprint/review-labs/check-review" -o "$PWD/build/check-review" .
~~~

Then run the gate. It takes one to two minutes:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/03-what-a-compiler-sees/gate/review-lab.sh" "$PWD"
~~~

On the pull request as written, the review lab's own checks print:

~~~text
PASS  REVIEW.md: 7 findings (5 blocking, 2 nit), each with a location and a reproduction
FAIL  a graph with another number gets its own kernels
      x * 3.151 - 1: got -1.341, not -1.463
      x * 4.651 - 1: got -1.341, not -1.683
FAIL  a graph in another type gets its own kernels
      x * x + 0.5 in float16: the result is torch.float32 and not torch.float16
FAIL  a - b and b - a are different
      exp(x - w) * (w - x): got -0.3354, not 0.3354
      (x - 1) * (1 - x): got 1.315, not -1.315
FAIL  zero times infinity is still NaN
      x * 0 + w, where x has nan: got 1.347, not nan
      x * 0 + w, where x has inf: got 0.2827, not nan
      x * 0 + w, where x has -inf: got -2.083, not nan
PASS  the same block is built once, and equal work is done once
PASS  check_cache passes your cache
PASS  check_cache passes a cache that's right
FAIL  check_cache notices four broken caches
      it passes these:
      a cache that ignores Python numbers
      a cache that ignores the tensors' type
      a cache for which anything times 0 is 0
      a cache that confuses a - b with b - a
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/03-what-a-compiler-sees/gate/review-lab.sh" "$PWD" > review-gate.out 2>&1; status=$?; { test $status = 1 && test "$(grep -c '^FAIL  ' review-gate.out)" = 6 && grep -q '^FAIL  REVIEW.md' review-gate.out && grep -q '^FAIL  a graph with another number' review-gate.out && grep -q '^FAIL  a graph in another type' review-gate.out && grep -q '^FAIL  a - b and b - a' review-gate.out && grep -q '^FAIL  zero times infinity' review-gate.out && grep -q '^FAIL  check_cache notices' review-gate.out && grep -q '^graph gate: pass' review-gate.out; } || { cat review-gate.out; exit 1; }; rm review-gate.out -->

After those come the module's gate, which passes on this code, and then `review lab failed`. The pull request only adds files, so it breaks nothing that the module's gate looks at.

[The gate's page](gate/review-lab.md) says what each check does. Put the gate's failures next to your review. For each failure, did you have a finding, with a reproduction? For each of your findings, does the gate measure it? A finding the gate doesn't measure isn't wrong. The gate checks a few measurable things, and a review covers more.

## Step 4: Fix it

What fixed means here:

- **Two graphs share kernels only if their text would be the same.** Numbers and types belong in the key, and so does the place of a number.
- **A rule holds for every float**, `inf` and `NaN` included, or it goes.
- **Only add and multiply may swap their inputs.**
- **The point of the pull request survives.** The same block with other weights builds nothing new, and equal work is still done once.
- **The check would have caught it.** `check_cache` passes your cache and one that's right by other means. It fails one that ignores numbers, one that ignores types, one that turns anything times 0 into 0, and one that confuses `a - b` with `b - a`.

Keep the names of the files, of `call` and its arguments, and of `KNOWN`. The rest is yours to change.

Then run the gate again. A pass looks like:

~~~text
PASS  REVIEW.md: 7 findings (5 blocking, 2 nit), each with a location and a reproduction
PASS  a graph with another number gets its own kernels
PASS  a graph in another type gets its own kernels
PASS  a - b and b - a are different
PASS  zero times infinity is still NaN
PASS  the same block is built once, and equal work is done once
PASS  check_cache passes your cache
PASS  check_cache passes a cache that's right
PASS  check_cache notices four broken caches
~~~

That's followed by the module's gate, which must pass too, and then `review lab passed`.

`git diff main` now shows the pull request with your fixes. Commit them on the branch. Your `REVIEW.md` stays as you wrote it in step 2.

### If it goes wrong

| Symptom | Likely cause | What to check |
|---|---|---|
| `x - 1` and `1 - x` still share kernels | The numbers are in the key, but not where they stand | For each input: is it a node or a number, in order? |
| `x + 1` and `x + 1.0` now build two sets | They do if you use `repr`. That's harmless, but not needed | What `write` makes of a number |
| Equal work is no longer merged | The key holds nodes of the old graph and not of the new one | `inputs` after `ours.get` |
| `check_cache passes a cache that's right` fails | Your check looks into the cache, for example at its kernels | It may only use `call` and the length of `KNOWN` |
| `REVIEW.md has the right shape` says there's no `build/check-review` | The checker isn't built, or `build/` was emptied | The `go build` line in step 3 |

## Step 5: Compare with a worked review

Compare only after your own `REVIEW.md` is committed. Note what you missed and what you found that this review doesn't have. Both are normal: two good reviewers rarely write the same list.

<details>
<summary>A worked review</summary>

In a `REVIEW.md`, each finding's heading starts with `##`. They're smaller here to fit inside this page.

**Review of #9: Simplify graphs, and keep their kernels**

Request changes: five blocking findings and two nits. A cache is the right idea, and so is simplifying before fusing. But the key leaves out two things that the kernels depend on, and two of the rules aren't true for every input. All four give wrong numbers without an error. The check can't see any of them.

I also tried to break the claim that names don't count, and that shortcuts keep the shape. Both are right.

Every reproduction below runs from the top of the lab with the pull request applied, after these lines:

```bash
try() { { echo 'import torch; from cache import call, KNOWN; x = torch.tensor([[1.0, 2.0]])'; cat; } > py/try.py; ./tools/lab .venv/bin/python -W ignore py/try.py; }
```

#### 1. [blocking] py/cache.py:12 The key ignores Python numbers

`if isinstance(x, Node)` drops the numbers from a graph's line. But `write` puts them into the kernel's text. So the second graph that differs only in a number gets the first one's kernels.

Reproduce: double a tensor, then triple it.

```bash
try <<< 'print(call(lambda x: x * 2, x)[0], call(lambda x: x * 3, x)[0])'
```

```text
tensor([[2., 4.]]) tensor([[2., 4.]])
```

A learning rate, a temperature and an epsilon are all numbers like this. Fix: put every input into the line, marked as a node or as a number.

#### 2. [blocking] py/cache.py:12 The key ignores the type

The type of the output is written into the kernel, and `Fused` allocates the result in it. The key has only the shape.

Reproduce: the same function in float32, and then in float16.

```bash
try <<< 'print([call(lambda x: x * 2, t)[0].dtype for t in (x, x.half())])'
```

```text
[torch.float32, torch.float32]
```

The other way round, float32 results get rounded to halves, and nobody is told. Fix: `n.dtype` belongs in the line, next to the shape.

#### 3. [blocking] py/simplify.py:29 a - b and b - a are merged

A `frozenset` has no order. That's right for `add` and `mul`, as the comment says. But the key is built this way for every operation, and `sub` and `matmul` care.

Reproduce: multiply the two differences.

```bash
try <<< 'f = lambda x: (x - 5) * (5 - x); print(call(f, x)[0], f(x))'
```

```text
tensor([[16.,  9.]]) tensor([[-16.,  -9.]])
```

Fix: sort the inputs for `add` and `mul` only, and keep their order otherwise.

#### 4. [blocking] py/simplify.py:8 x * 0 isn't always 0

For infinity and `NaN`, `x * 0` is `NaN`. That sounds academic, but it's how broken values make themselves known. With this rule, the compiled model prints healthy numbers while something upstream is broken.

Reproduce: an infinity, times 0.

```bash
try <<< 'x[0, 0] = float("inf"); f = lambda x: x * 0 + 1; print(call(f, x)[0], f(x))'
```

```text
Traceback (most recent call last):
  File "/home/ada/graph-lab/py/try.py", line 2, in <module>
    x[0, 0] = float("inf"); f = lambda x: x * 0 + 1; print(call(f, x)[0], f(x))
                                                           ^^^^^^^^^^
  File "/home/ada/graph-lab/py/cache.py", line 17, in call
    graph = simplify(record(function, *tensors))
            ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  File "/home/ada/graph-lab/py/simplify.py", line 25, in simplify
    if instead is not None and (n not in graph.outputs if instead == 0 else instead.shape == n.shape):
                                                                            ^^^^^^^^^^^^^
AttributeError: 'int' object has no attribute 'shape'
```

Fix: drop the rule. Compilers have it too, but behind a switch: GCC takes this shortcut only with `-ffinite-math-only` and `-fno-signed-zeros`, both parts of `-ffast-math`. If we want it, it should be a choice as well.

#### 5. [blocking] py/check_cache.py:21 The check never comes near the new rules

It calls three functions, always with the same numbers, in one type, with ordinary values. None of them subtracts. So it would pass a cache without any key for numbers, types or order. "18 of 18 calls agree" is true, and says nothing about findings 1 to 4. The `padded` function even uses `w * 0`, but only where the answer happens to be right.

Reproduce: which operations and types does the check use?

```bash
try <<< 'import check_cache as c' > /dev/null
try <<'PY' | tail -1
import contextlib, io
with contextlib.redirect_stdout(io.StringIO()):
    try: import check_cache
    except SystemExit: pass
print(sorted({n.op for f in KNOWN.values() for n in f.graph.nodes}), {n.dtype for f in KNOWN.values() for n in f.graph.nodes})
PY
```

```text
['add', 'input', 'matmul', 'mean', 'mul', 'rsqrt', 'sigmoid'] {torch.float32}
```

Fix: one case for each rule and for each part of the key. Two graphs that differ in only that part, called one after the other.

#### 6. [nit] py/simplify.py:25 A result can be the input itself

If a function comes down to `x * 1`, then `call` returns `x`, the caller's own tensor. PyTorch would return a new one. If the caller changes the result in place, their input changes with it.

Reproduce: zero the result, and look at the input.

```bash
try <<< 'y = call(lambda x: x * 1, x)[0]; y.zero_(); print(x)'
```

```text
tensor([[0., 0.]])
```

I'd call it blocking as soon as anybody uses this with in-place code. For now a line in the docstring would do, or a copy if a result is also an input.

#### 7. [nit] py/cache.py:6 The cache never forgets

Every new shape stays in `KNOWN` for as long as the process lives. A server that sees every prompt length will collect thousands of entries.

Reproduce: a hundred lengths.

```bash
try <<< 'for n in range(1, 101): call(lambda x: x + 1, torch.ones(n, 2))
print(len(KNOWN), "graphs kept")'
```

```text
100 graphs kept
```

The kernels' text doesn't depend on the size, so only the bookkeeping grows, and slowly. A limit, or a key without sizes, can come in another pull request.

</details>

## What you practised

- Asking of a cache: what does the stored thing depend on, and is all of it in the key?
- Checking a rule from algebra against the numbers that floats really have.
- Reading a check for what it would *not* notice.
- Telling a finding that gives wrong results from one that can wait.

Next: back to [the module](README.md) and its [gate](gate/README.md), or on to the [exercises](exercises.md).
