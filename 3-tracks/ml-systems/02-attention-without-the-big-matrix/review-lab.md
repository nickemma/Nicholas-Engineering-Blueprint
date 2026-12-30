# Review lab: a window for long prompts

> Module: Attention without the big matrix · Time: ~5 h · Builds on: lessons 02 to 06 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

Your kernel no longer runs out of memory, but its time still grows with the square of the prompt. Some models avoid that. In part of their layers, a token looks back at most a few hundred or a few thousand tokens. That's a **sliding window**, and with it the time grows only with the length of the prompt.

A teammate has opened a pull request that adds such a kernel. It's your `flash.py` with three lines changed, more or less. Its check passes for two window sizes, three prompt lengths and both types. The module's gate passes too.

Your job is to decide whether it can merge. You have Triton's interpreter, a reference in double, and what you know about the running softmax. Like most code that an assistant or a hurried colleague hands you, it looks a lot like code that you trust. That's what makes it hard to read closely.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its check passes.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate on it. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first, if you haven't yet. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#17 Attention over a sliding window**
>
> Adds `window_attention(q, k, v, window)`. A token looks back at most `window` tokens, itself included, so the time for a prompt grows with *T* and not with *T*².
>
> - A block starts at the tile that holds the oldest key its first row can see. Older tiles are never loaded.
> - Any window works, and it doesn't have to be a multiple of the tile.
> - Halves in, halves out: in 16 bits, the products for the scores stay in 16 bits as well.
> - `py/bench_window.py` compares it with PyTorch's attention. Going by the number of pairs, it should be about 50 times as fast for 32,768 tokens and a window of 256.
>
> **Testing:** `py/check_window.py` compares it with the whole matrix in double, for two windows, three prompt lengths and both types. All 12 cases pass, and so does the module's gate. I haven't run it on a T4 yet.

The diff, against the lab that lessons 00–07 leave you with:

<!-- file: pr-17.patch -->
~~~diff
diff --git a/py/bench_window.py b/py/bench_window.py
new file mode 100644
index 0000000..c620826
--- /dev/null
+++ b/py/bench_window.py
@@ -0,0 +1,20 @@
+"""Time the window kernel against PyTorch's attention as the prompt grows, on a GPU."""
+import sys
+
+import torch
+from bench import inputs, ms, pytorch
+from window import window_attention
+
+# Each way takes q, k, v and the window.
+WAYS = {
+    "PyTorch": lambda q, k, v, window: pytorch(q, k, v),
+    "window": window_attention,
+}
+
+if __name__ == "__main__":
+    window = int(sys.argv[1]) if len(sys.argv) > 1 else 256
+    for t in (2048, 8192, 32768):
+        x = inputs(t, torch.float16)
+        took = {name: ms(lambda: way(*x, window)) for name, way in WAYS.items()}
+        print(f"{t:6} tokens:", *(f"{name} {time:.2f} ms" for name, time in took.items()),
+              f"-> {took['PyTorch'] / took['window']:.1f} times as fast", flush=True)
diff --git a/py/check_window.py b/py/check_window.py
new file mode 100644
index 0000000..9f1a013
--- /dev/null
+++ b/py/check_window.py
@@ -0,0 +1,27 @@
+"""Compare the window kernel with the whole matrix in double, on the CPU or on a GPU."""
+import sys
+
+import torch
+from window import window_attention
+
+dev = "cuda" if torch.cuda.is_available() else "cpu"
+
+
+def reference(q, k, v, window):
+    q, k, v = q.double(), k.double(), v.double()
+    rows = torch.arange(q.shape[1], device=q.device)[:, None]
+    near = (rows.T <= rows) & (rows.T >= rows - window)
+    scores = q @ k.transpose(1, 2) * q.shape[2] ** -0.5
+    return scores.masked_fill(~near, float("-inf")).softmax(-1) @ v
+
+
+torch.manual_seed(1)
+failed = 0
+for dtype, limit in ((torch.float32, 2e-6), (torch.float16, 1e-2)):
+    for t in (50, 200, 300):
+        for window in (64, 128):
+            q, k, v = (torch.randn(2, t, 32, dtype=dtype, device=dev) for _ in range(3))
+            error = (window_attention(q, k, v, window).double() - reference(q, k, v, window)).abs().max().item()
+            failed += not error < limit
+            print(f"{'ok  ' if error < limit else 'FAIL'} {str(dtype)[6:]}, T {t:3}, window {window:3}: largest error {error:.1e}")
+sys.exit(bool(failed))
diff --git a/py/window.py b/py/window.py
new file mode 100644
index 0000000..959ef84
--- /dev/null
+++ b/py/window.py
@@ -0,0 +1,52 @@
+"""Attention that looks back at most `window` tokens. Its time grows with T, not with T x T."""
+import torch
+import triton
+import triton.language as tl
+
+
+@triton.jit
+def window_kernel(q_ptr, k_ptr, v_ptr, out_ptr, t, d, scale, window,
+                  M: tl.constexpr, N: tl.constexpr, D: tl.constexpr):
+    # One program works out M rows of one head, as in flash.py.
+    first = tl.program_id(0) * M
+    head = tl.program_id(1) * t * d
+    rows = first + tl.arange(0, M)
+    dims = tl.arange(0, D)
+    mine = (rows[:, None] < t) & (dims[None, :] < d)
+    q = tl.load(q_ptr + head + rows[:, None] * d + dims[None, :], mask=mine, other=0.0)
+    top = tl.full([M], float("-inf"), tl.float32)
+    total = tl.zeros([M], tl.float32)
+    acc = tl.zeros([M, D], tl.float32)
+    # Everything older than the first row's window is out of reach for the whole block.
+    oldest = tl.maximum(0, first - window) // N * N
+    end = tl.minimum(t, first + M)
+    for start in range(oldest, end, N):
+        keys = start + tl.arange(0, N)
+        inside = (keys[:, None] < t) & (dims[None, :] < d)
+        at = head + keys[:, None] * d + dims[None, :]
+        k = tl.load(k_ptr + at, mask=inside, other=0.0)
+        v = tl.load(v_ptr + at, mask=inside, other=0.0)
+        # The products stay in the input's type, so 16-bit tiles stay small.
+        score = tl.dot(q, tl.trans(k), out_dtype=q.dtype).to(tl.float32) * scale
+        near = (keys[None, :] <= rows[:, None]) & (keys[None, :] >= rows[:, None] - window)
+        score = tl.where(near, score, float("-inf"))
+        new_top = tl.maximum(top, tl.max(score, axis=1))
+        shrink = tl.exp(top - new_top)
+        p = tl.exp(score - new_top[:, None])
+        total = total * shrink + tl.sum(p, axis=1)
+        acc = acc * shrink[:, None] + tl.dot(p.to(v.dtype), v, out_dtype=tl.float32)
+        top = new_top
+    result = acc / total[:, None]
+    tl.store(out_ptr + head + rows[:, None] * d + dims[None, :], result.to(out_ptr.dtype.element_ty), mask=mine)
+
+
+def window_attention(q, k, v, window, tile=None, warps=8):
+    """Causal attention over the last `window` tokens, a token itself included."""
+    tile = tile or (64 if q.dtype == torch.float32 else 32)
+    heads, t, d = q.shape
+    q, k, v = (x.contiguous() for x in (q, k, v))
+    out = torch.empty_like(q)
+    grid = ((t + tile - 1) // tile, heads)
+    window_kernel[grid](q, k, v, out, t, d, d ** -0.5, window, M=tile, N=tile,
+                        D=max(16, triton.next_power_of_2(d)), num_warps=warps, enable_fp_fusion=True)
+    return out
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. Commit what you have first:

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 02 finished" -->

~~~bash
git add -A && git commit -m "Part 02 finished"
~~~

Save the diff above as `pr-17.patch` at the top of your lab (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-17 && git apply pr-17.patch && rm pr-17.patch -->

~~~bash
git switch -c pr-17
git apply --check pr-17.patch && git apply pr-17.patch && rm pr-17.patch
git status --short
~~~

~~~text
Switched to a new branch 'pr-17'
?? py/bench_window.py
?? py/check_window.py
?? py/window.py
~~~

It only adds files. `py/bench_window.py` uses `inputs`, `ms` and `pytorch` from your `py/bench.py`.

Run the check that the author ran:

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_window.py -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_window.py
~~~

~~~text
ok   float32, T  50, window  64: largest error 3.8e-07
ok   float32, T  50, window 128: largest error 5.9e-07
ok   float32, T 200, window  64: largest error 5.7e-07
ok   float32, T 200, window 128: largest error 3.9e-07
ok   float32, T 300, window  64: largest error 5.2e-07
ok   float32, T 300, window 128: largest error 3.8e-07
ok   float16, T  50, window  64: largest error 1.0e-03
ok   float16, T  50, window 128: largest error 7.8e-04
ok   float16, T 200, window  64: largest error 8.7e-04
ok   float16, T 200, window 128: largest error 9.8e-04
ok   float16, T 300, window  64: largest error 1.1e-03
ok   float16, T 300, window 128: largest error 8.5e-04
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Attention over a sliding window (PR #17)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. `diff py/flash.py py/window.py` shows what the author changed in your kernel. For each difference, ask:

- **The state:** `top` starts at minus infinity. When does a row's `top` get its first real score now? What are all the lines that use it worth until then?
- **The mask:** which is the oldest key that a token may see? Work it out on paper for a window of 1, and then of 2.
- **The first tile:** it's chosen for the block's *first* row. What does it look like to the last one?
- **Each type:** what does lesson 05 say about the number that's stored there?
- **The check:** where does its right answer come from? Which windows, which scores, which limit?
- **The benchmark:** do both sides do the same work?
- **Each claim in the description:** is it true, and does the testing section show it?

Then **run it**. Copy the author's check to `py/try.py`, and change its windows, its lengths and its scores:

~~~bash
cp py/check_window.py py/try.py
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/try.py
~~~

If you find two problems, ask whether one could be hiding the other.

Write what you find in `REVIEW.md` at the top of your lab, in the format from [How to review a change](../../../review-labs/README.md#write-each-finding-so-it-can-be-checked). The gate checks that it has at least three findings, and that each has a severity, a `file:line` from the diff, and a reproduction in a code block. It can't check that you're right. Step 5 is for that.

Write the review **before** you change any code. You'll come back to it in step 5, so commit it as written:

~~~bash
rm py/try.py
git add REVIEW.md && git commit -m "Review of PR #17"
~~~

## Step 3: Run the gate on the pull request as written

The gate runs the kernel on windows, prompts and scores of its own, compares what the benchmark compares, and gives the pull request's check some broken kernels to catch. At the end it runs the module's own gate, because a fix mustn't break what you built.

The program that checks `REVIEW.md` is written in Go, and the lab's container has no Go. Build it once, outside the container:

~~~bash
CGO_ENABLED=0 go build -C "$blueprint/review-labs/check-review" -o "$PWD/build/check-review" .
~~~

Then run the gate. It takes about a minute:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/02-attention-without-the-big-matrix/gate/review-lab.sh" "$PWD"
~~~

On the pull request as written, the review lab's own checks print:

~~~text
PASS  REVIEW.md: 6 findings (5 blocking, 1 nit), each with a location and a reproduction
FAIL  every window gives numbers, not only multiples of 64
      float32, 300 tokens, window 100: 128 of 600 results are NaN
      float32, 300 tokens, window 1: 464 of 600 results are NaN
      float32, 200 tokens, window 37: 108 of 400 results are NaN
      float16, 300 tokens, window 100: 296 of 600 results are NaN
      float16, 300 tokens, window 1: 518 of 600 results are NaN
      float16, 200 tokens, window 37: 222 of 400 results are NaN
      float16, 260 tokens, window 200: 48 of 520 results are NaN
FAIL  a token sees as many tokens as the window says
      window 64: token 241 sees the one 64 places back
      window 128: token 249 sees the one 128 places back
FAIL  large scores survive 16 bits
      float16, queries and keys of size 12: error 1.1e-01
      float16, queries and keys of size 50: error inf
PASS  tiles outside the window cost nothing
FAIL  bench_window compares kernels that do the same job
      'PyTorch' in WAYS doesn't work out attention over a window: it's off by 6.4e-01
PASS  check_window passes your kernel
FAIL  check_window passes a kernel that's right
      FAIL float32, T 300, window  64: largest error 3.6e-01
      FAIL float32, T 300, window 128: largest error 1.9e-01
      ok   float16, T  50, window  64: largest error 4.8e-04
      ok   float16, T  50, window 128: largest error 4.9e-04
      FAIL float16, T 200, window  64: largest error 3.9e-01
      FAIL float16, T 200, window 128: largest error 1.8e-01
      FAIL float16, T 300, window  64: largest error 3.3e-01
      FAIL float16, T 300, window 128: largest error 2.0e-01
FAIL  check_window notices three broken kernels
      it passes these:
      a kernel whose window is one token too long
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/02-attention-without-the-big-matrix/gate/review-lab.sh" "$PWD" > review-gate.out 2>&1; status=$?; { test $status = 1 && test "$(grep -c '^FAIL  ' review-gate.out)" = 7 && grep -q '^FAIL  REVIEW.md' review-gate.out && grep -q '^FAIL  every window gives numbers' review-gate.out && grep -q '^FAIL  a token sees as many' review-gate.out && grep -q '^FAIL  large scores' review-gate.out && grep -q '^FAIL  bench_window compares' review-gate.out && grep -q "^FAIL  check_window passes a kernel that's right" review-gate.out && grep -q '^FAIL  check_window notices' review-gate.out && grep -q '^attention gate: pass' review-gate.out; } || { cat review-gate.out; exit 1; }; rm review-gate.out -->

After those come the module's gate, which passes on this code, and then `review lab failed`. The pull request breaks nothing that the module's gate looks at.

[The gate's page](gate/review-lab.md) says what each check does. Put the gate's failures next to your review. For each failure, did you have a finding, with a reproduction? For each of your findings, does the gate measure it? A finding the gate doesn't measure isn't wrong. The gate checks a few measurable things, and a review covers more.

## Step 4: Fix it

What fixed means here:

- **Every window gives numbers,** from 1 token to more than the prompt has.
- **A window of *n* means *n* tokens,** the token itself included, as the description says.
- **Large scores survive 16 bits,** as they do in your own kernel.
- **Tiles outside the window still cost nothing.** That part of the pull request works, and has to keep working.
- **The benchmark compares two kernels that do the same job.** Every entry of `WAYS`, called with `q, k, v, window`, gives attention over that window.
- **The check would have caught it.** `check_window` passes your kernel and one that's right by other means. It fails one that gives `NaN` for some windows, one whose window is a token too long, and one that keeps its scores in half.

Keep the names of the files, of `window_attention` and its arguments, and of `WAYS`. The rest is yours to change.

Then run the gate again. A pass looks like:

~~~text
PASS  REVIEW.md: 6 findings (5 blocking, 1 nit), each with a location and a reproduction
PASS  every window gives numbers, not only multiples of 64
PASS  a token sees as many tokens as the window says
PASS  large scores survive 16 bits
PASS  tiles outside the window cost nothing
PASS  bench_window compares kernels that do the same job
PASS  check_window passes your kernel
PASS  check_window passes a kernel that's right
PASS  check_window notices three broken kernels
~~~

That's followed by the module's gate, which must pass too, and then `review lab passed`.

`git diff main` now shows the pull request with your fixes. Commit them on the branch. Your `REVIEW.md` stays as you wrote it in step 2.

### If it goes wrong

| Symptom | Likely cause | What to check |
|---|---|---|
| Windows of 64 and 128 worked, and give `NaN` after your fix to the mask | The mask let one key too many through, and that one key hid the other problem | A row that hasn't seen any allowed key yet: what's `top - new_top`? |
| `NaN` is gone from `shrink`, but not from the result | The exponentials have the same problem as the repair factor | `score - new_top` for that row |
| `large scores survive 16 bits` says `inf` | The scores overflow before they're converted | The type that `tl.dot` returns |
| `check_window passes a kernel that's right` fails | Your check's reference still disagrees about the window | Its mask, for a window of 1 |
| `check_window notices` names the kernel with half scores | The check's scores are too small to lose anything, or its limit is too wide | Lesson 05: which size, and which limit? |
| `REVIEW.md has the right shape` says there's no `build/check-review` | The checker isn't built, or `build/` was emptied | The `go build` line in step 3 |

## Step 5: Compare with a worked review

Compare only after your own `REVIEW.md` is committed. Note what you missed and what you found that this review doesn't have. Both are normal: two good reviewers rarely write the same list.

<details>
<summary>A worked review</summary>

In a `REVIEW.md`, each finding's heading starts with `##`. They're smaller here to fit inside this page.

**Review of #17: Attention over a sliding window**

Request changes: five blocking findings and one nit. The idea is right, and so is the way it skips tiles. But most windows give `NaN`, the window is one token too long, and large scores don't survive 16 bits. The check passes because its reference has the same mistake as the kernel, and its two windows are the ones where the first two problems cancel out.

I also tried to break the claim that older tiles are never loaded, and couldn't. I filled every key and value before the window with `NaN`, and the last block of a long prompt stayed clean. That part is right.

Every reproduction below runs from the top of the lab with the pull request applied, after this line:

```bash
try() { ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python -W ignore py/try.py; echo "exit $?"; }
```

#### 1. [blocking] py/window.py:34 Most windows give NaN

The first tile is chosen for the block's first row. The last row is 63 tokens further on, so its window may start after that tile. Then it gets no allowed key there: `new_top` stays at minus infinity, and `top - new_top` is minus infinity minus minus infinity. That's `NaN`, and it stays in the state for good. In `flash.py` this can't happen, because every row may see key 0, and key 0 is in the first tile.

Why the check passes: with windows of 64 and 128, exactly one key of the first tile is still allowed for the last row. And it's allowed only because of finding 2. Fix that one alone, and these windows break too.

Reproduce: the author's check with a window of 100.

```bash
sed 's/(64, 128)/(100,)/' py/check_window.py > py/try.py && try
```

```text
ok   float32, T  50, window 100: largest error 3.8e-07
FAIL float32, T 200, window 100: largest error nan
FAIL float32, T 300, window 100: largest error nan
ok   float16, T  50, window 100: largest error 7.0e-04
FAIL float16, T 200, window 100: largest error nan
FAIL float16, T 300, window 100: largest error nan
exit 1
```

Fix: while a row's top is minus infinity, subtract 0 instead. Then the exponentials of its scores are 0, and its state stays empty until its window begins.

#### 2. [blocking] py/window.py:31 The window is one token too long

A window of `window` tokens, itself included, starts at key `row - window + 1`. The mask allows `row - window`.

Reproduce: with keys of zero, all scores are equal, and each visible token gets the same share. So one token's share says how many are visible:

```bash
cat > py/try.py <<'PY'
import torch
from window import window_attention
q = k = torch.zeros(1, 300, 16)
v = torch.zeros(1, 300, 16)
v[:, 180] = 1
print(f"window 64: token 200 sees {1 / window_attention(q, k, v, 64)[0, 200, 0]:.0f} tokens")
PY
try
```

```text
window 64: token 200 sees 65 tokens
exit 0
```

Fix: `>` instead of `>=`, and `first - window + 1` for the oldest key. One token among thousands changes little in one result, which is why nobody would see this in a benchmark. But a model that was trained with a window of 4,096 has never met 4,097.

#### 3. [blocking] py/window.py:30 Large scores don't survive 16 bits

`out_dtype=q.dtype` keeps the scores in half. A half holds a score of 700 only to within 0.25, and the share is then off by up to 28%. Above 65,504 it's infinite. The conversion to float comes after the damage. The comment says that it keeps the tiles small, and it does save something: the compiler asks for 12 KiB of shared memory for a block instead of 16. But each thread needs about 200 registers either way, so only one block fits on an SM, and the saving buys nothing.

Why the check passes: its scores stay below about 5, and its limit for 16 bits is 1e-2, five times what one rounding costs.

Reproduce: queries and keys twelve times as large.

```bash
sed -e 's/(64, 128)/(128,)/' -e 's/device=dev) for _ in range(3))/device=dev) * s for s in (12, 12, 1))/' py/check_window.py > py/try.py && try | grep float16
```

```text
FAIL float16, T  50, window 128: largest error 6.3e-02
FAIL float16, T 200, window 128: largest error 1.1e-01
FAIL float16, T 300, window 128: largest error 1.8e-01
```

Fix: `out_dtype=tl.float32`, as in `flash.py`. It doesn't take scores in the hundreds to notice: in lesson 05's table, half scores were already off by 1.7e-2 when the largest was 41.

#### 4. [blocking] py/check_window.py:13 The reference repeats the kernel's mistake

The mask in `reference` is the kernel's mask, line for line. Whatever is wrong with one is wrong with the other, and the comparison is happy. This is how finding 2 got through.

Reproduce: give the check a reference with the right window, and leave the kernel alone.

```bash
sed 's/>= rows - window)/> rows - window)/' py/check_window.py > py/try.py && try | grep float32
```

```text
ok   float32, T  50, window  64: largest error 3.8e-07
ok   float32, T  50, window 128: largest error 5.9e-07
FAIL float32, T 200, window  64: largest error 3.4e-01
FAIL float32, T 200, window 128: largest error 1.1e-01
FAIL float32, T 300, window  64: largest error 3.6e-01
FAIL float32, T 300, window 128: largest error 1.9e-01
```

Fix: a reference that works differently. Take one row at a time, and slice its window out of the keys. A slice can be wrong too, but not in the same way. Then add windows like 1, 37 and 100, large scores, and a limit of 2e-3 for halves.

#### 5. [blocking] py/bench_window.py:10 The two sides don't do the same job

`pytorch` works out attention over the *whole* prompt. The factor in the last column would then mostly say that 300 pairs are fewer than 16,000. That's true without a benchmark, and it's no reason to prefer this kernel to PyTorch's.

Reproduce: ask both for the same thing, and compare.

```bash
cat > py/try.py <<'PY'
import torch
from bench_window import WAYS
torch.manual_seed(1)
x = [torch.randn(2, 300, 32) for _ in range(3)]
a, b = (way(*x, 64) for way in WAYS.values())
print(f"largest difference {(a - b).abs().max():.2f}")
PY
try
```

```text
largest difference 0.91
exit 0
```

Fix: give PyTorch the same window, as a mask. It still works on every pair then, because a mask is only data to it, so the comparison is fair and the kernel should still win. Say in the description what was compared. If you also want to show what a window saves, compare with `flash.py`, and call it that.

#### 6. [nit] py/window.py:12 The offset of a head is worked out in 32 bits

`flash.py` converts `program_id(1)` to `int64` first. Here that's gone. A signed 32-bit number ends at 2,147,483,647.

Reproduce: where the last of 40 heads starts, for a prompt of a million tokens.

```bash
python3 -c 'print(39 * 2**20 * 64, 39 * 2**20 * 64 > 2**31 - 1)'
```

```text
2617245696 True
```

A T4 can't hold a prompt like that, so nothing breaks today. But long prompts are what this kernel is for, and the fix is to copy the line as it was.

</details>

## What you practised

- Reading a copy of code that you trust for what the changes do to its assumptions.
- Finding two bugs that hide each other, and saying so before someone fixes only one.
- Asking where a check's right answers come from.
- Asking whether both sides of a benchmark do the same work.
- Trying to break a claim that looked bold, and saying in the review that it's right.

Next: back to [the module](README.md) and its [gate](gate/README.md), or on to the [exercises](exercises.md).
