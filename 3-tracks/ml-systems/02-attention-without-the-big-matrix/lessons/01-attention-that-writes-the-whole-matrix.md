# 01 Attention that writes the whole matrix

## The problem

A model that handles 1,000 tokens easily can run out of memory at 30,000. Its weights haven't grown. What has grown is one intermediate result inside attention: a table with a row and a column for each token. Nobody asked for that table. It's written, read once, and thrown away.

In this lesson you'll write attention the way the formula says it, work out what the table costs before you measure it, and predict the length of prompt that breaks it. You'll also write a slow second version to check everything against, and find out why it must not look like the first.

## The mental model

- **Attention, for one token:** take its query, and dot it with the key of every token. Those are the **scores**. Softmax turns them into shares. The result is the sum of all values, each times its share.
- **For all tokens at once** it's two matrix multiplies with a softmax between them: `softmax(q @ k.T * scale) @ v`. The scale is 1 / √*d*. It keeps the scores from growing with the length *d* of the vectors.
- **Heads** do this independently, each with its own shorter vectors. Eight heads mean eight tables.
- **What goes in is small.** For *T* tokens, `q`, `k` and `v` are *T* × *d* each, and so is the result. They grow in step with the prompt. The table is *T* × *T*.
- **A causal mask** hides the future. A token may look at itself and at earlier tokens. Every other score becomes minus infinity, so its share is 0.

## The pattern

Before you optimise something, work out what it costs, in a formula. Then measure, and don't go on until both agree. When they do, you can use the formula for sizes that you can't run.

## Build it

### Step 1. The formula, as code

Create `py/attention.py`:

<!-- file: py/attention.py -->
~~~python
"""Attention the obvious way, and a slow reference to check it against.

q, k and v are (heads, T, D), and so is the result.
"""
import torch


def whole_matrix(q, k, v, causal=True):
    """The formula as it's written: all T x T scores of every head exist at once."""
    t, d = q.shape[1:]
    scores = q @ k.transpose(1, 2) * d ** -0.5
    if causal:
        future = torch.ones(t, t, dtype=torch.bool, device=q.device).triu(1)
        scores = scores.masked_fill(future, float("-inf"))
    return scores.softmax(-1) @ v


def reference(q, k, v, causal=True):
    """One token at a time, in double. It never sees the future, so it needs no mask."""
    heads, t, d = q.shape
    q, k, v = q.double(), k.double(), v.double()
    out = torch.empty_like(q)
    for h in range(heads):
        for i in range(t):
            seen = i + 1 if causal else t
            scores = k[h, :seen] @ q[h, i] * d ** -0.5
            shares = (scores - scores.max()).exp()
            out[h, i] = shares @ v[h, :seen] / shares.sum()
    return out
~~~

- **`whole_matrix`** is what you'd write from a paper. Each line makes a new tensor of *T* × *T* for every head.
- **`triu(1)`** keeps what's above the diagonal: the pairs where the key comes after the query.
- **`reference`** is slow on purpose, and different on purpose. It has no mask that could be off by one, because it only slices the tokens that may be seen. It also doesn't call PyTorch's softmax. If both functions shared a line, a mistake in it would be right twice.

### Step 2. Check one against the other

Create `py/check_whole.py`:

<!-- file: py/check_whole.py -->
~~~python
"""Compare attention over the whole matrix with the reference."""
import sys

import torch
from attention import reference, whole_matrix

torch.manual_seed(1)
failed = 0
for t in (1, 2, 65, 200):
    for causal in (True, False):
        q, k, v = (torch.randn(2, t, 32) for _ in range(3))
        error = (whole_matrix(q, k, v, causal).double() - reference(q, k, v, causal)).abs().max().item()
        ok = error < 1e-6  # false for NaN too
        failed += not ok
        print(f"{'ok  ' if ok else 'FAIL'} T {t:3}, {'causal' if causal else 'full  '}: largest error {error:.1e}")
sys.exit(bool(failed))
~~~

<!-- run: .venv/bin/python py/check_whole.py -->

~~~bash
./tools/lab .venv/bin/python py/check_whole.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_whole.py
ok   T   1, causal: largest error 0.0e+00
ok   T   1, full  : largest error 0.0e+00
ok   T   2, causal: largest error 1.5e-07
ok   T   2, full  : largest error 1.8e-07
ok   T  65, causal: largest error 6.5e-07
ok   T  65, full  : largest error 4.0e-07
ok   T 200, causal: largest error 5.1e-07
ok   T 200, full  : largest error 3.0e-07
~~~

### Step 3. The bill, on paper

Count the big tensors in `whole_matrix`, in float32, with *H* heads:

| Line | Makes | Bytes |
|---|---|---|
| `q @ k.transpose(1, 2)` | The scores | 4 *H T*² |
| `* d ** -0.5` | The scaled scores | 4 *H T*² |
| `torch.ones(...).triu(1)` | The mask, for all heads together | *T*² |
| `masked_fill` | The masked scores | 4 *H T*² |
| `softmax` | The shares | 4 *H T*² |

They aren't all alive at the same time. Each line needs its input and its output, and Python frees the input as soon as nothing refers to it any more. So the most that's alive at once is **two copies and the mask**: (8 *H* + 1) *T*² bytes. With 8 heads, that's 65 *T*² bytes. For 4,096 tokens it makes 1,040 MiB. The three inputs together take 24.

### Step 4. The bill, measured

Linux keeps the largest amount of memory that a process ever had in RAM. It's `VmHWM` in `/proc/self/status`, for "high water mark". Writing a 5 to `/proc/self/clear_refs` sets it back to the current amount. One more trap: C's `malloc` likes to keep freed memory for the next request. Whatever comes out of that reserve doesn't raise the mark, so the script gives it back first, with `malloc_trim`. Create `py/memory.py`:

<!-- file: py/memory.py -->
~~~python
"""How much memory attention over the whole matrix takes, beside the formula.

usage: memory.py             a table for growing prompts
       memory.py --limit N   the longest prompt that fits into N MiB more than now
"""
import ctypes
import resource
import sys

import torch
from attention import whole_matrix

HEADS, D, MIB = 8, 64, 2 ** 20


def status(field):
    """A field of /proc/self/status, in bytes."""
    for line in open("/proc/self/status"):
        if line.startswith(field + ":"):
            return int(line.split()[1]) * 1024


def peak(attention, t):
    """The memory that one call needs on top of its inputs."""
    q, k, v = (torch.randn(HEADS, t, D) for _ in range(3))
    ctypes.CDLL("libc.so.6").malloc_trim(0)  # hand back what was freed, or it gets used again unseen
    before = status("VmRSS")
    open("/proc/self/clear_refs", "w").write("5")  # forget the old high water mark
    attention(q, k, v)
    return status("VmHWM") - before


def predicted(t):
    return (2 * HEADS * 4 + 1) * t * t


if __name__ == "__main__":
    peak(whole_matrix, 64)  # loads what PyTorch loads on first use
    if "--limit" in sys.argv:
        limit = int(sys.argv[sys.argv.index("--limit") + 1]) * MIB
        fits = int((limit / predicted(1)) ** 0.5)
        print(f"the formula says {fits} tokens")
        room = status("VmSize") + limit
        resource.setrlimit(resource.RLIMIT_AS, (room, room))
        for t in range(fits // 256 * 256 - 512, 100000, 256):
            try:
                peak(whole_matrix, t)
                print(f"{t} tokens: fits")
            except RuntimeError as error:
                if "allocate" not in str(error):
                    raise
                print(f"{t} tokens: out of memory")
                break
    else:
        print("tokens   formula   measured")
        for t in (512, 1024, 2048, 4096):
            print(f"{t:6} {predicted(t) / MIB:6.0f} MiB {peak(whole_matrix, t) / MIB:6.0f} MiB")
~~~

<!-- run: .venv/bin/python py/memory.py -->

~~~bash
./tools/lab .venv/bin/python py/memory.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/memory.py
tokens   formula   measured
   512     16 MiB     20 MiB
  1024     65 MiB     70 MiB
  2048    260 MiB    272 MiB
  4096   1040 MiB   1056 MiB
~~~

The formula is right to within 2% for the longest prompt. For the short ones, a few MiB more show up that don't belong to any tensor in the table. We didn't look into them: they hardly grow, and *T*² makes them irrelevant.

Look at the last column again. Twice the prompt, four times the memory.

### Step 5. Find the end

You trust the formula now, so turn it round. How many tokens fit into *M* bytes? The answer is √(*M* / 65). Let the script take 1,024 MiB more than it has, and see where it stops:

<!-- run: .venv/bin/python py/memory.py --limit 1024 -->

~~~bash
./tools/lab .venv/bin/python py/memory.py --limit 1024
~~~

~~~text
$ ./tools/lab .venv/bin/python py/memory.py --limit 1024
the formula says 4064 tokens
3328 tokens: fits
3584 tokens: fits
3840 tokens: fits
4096 tokens: out of memory
~~~

The formula promised 4,064 tokens. 3,840 fit, and 4,096 don't. The program fails at the point where the arithmetic said it would.

Now the T4, which you haven't got. It has 14.6 GiB, and halves take two bytes instead of four, so the formula becomes (4 *H* + 1) *T*². Work out the longest prompt for one layer with 8 heads, and write it down before you read on.

| On the T4, in 16 bits, 8 heads | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Longest prompt that fits | About 21,800 tokens. 16,384 work, and 32,768 don't | 16,384 fit, and 32,768 ran out of memory |
| Extra memory at 8,192 tokens | 2.1 GiB, for inputs of 24 MiB | 2,128 MiB, so 2.1 GiB |

**Measured on Colab's T4, 2026-12-27.** Both held.

Halves bought us only a factor of 1.4 in length. More memory won't save you either: for twice the prompt, you need four times as much.

## Break it

**Mask after the softmax.** It reads just as well: work out the shares, then set the forbidden ones to zero.

<!-- edit: py/attention.py -->
~~~python
        scores = scores.masked_fill(future, float("-inf"))
    return scores.softmax(-1) @ v
~~~
~~~python
        return scores.softmax(-1).masked_fill(future, 0) @ v
    return scores.softmax(-1) @ v
~~~

<!-- run: ! .venv/bin/python py/check_whole.py -->

~~~bash
./tools/lab .venv/bin/python py/check_whole.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_whole.py
ok   T   1, causal: largest error 0.0e+00
ok   T   1, full  : largest error 0.0e+00
FAIL T   2, causal: largest error 1.2e+00
ok   T   2, full  : largest error 1.8e-07
FAIL T  65, causal: largest error 2.3e+00
ok   T  65, full  : largest error 4.0e-07
FAIL T 200, causal: largest error 3.0e+00
ok   T 200, full  : largest error 3.0e-07
exit 1
~~~

Every causal case with more than one token fails. The shares were divided by a sum that still counts the future, so what's left of a row no longer adds up to 1. The first token of 200 gets about a two-hundredth of its value. And it leaks: change a token at the end, and the sum changes, so every earlier result does too. A model trained like this learns from words that it won't have later.

The case with one token passes. It has no future.

Put it back:

<!-- edit: py/attention.py -->
~~~python
        return scores.softmax(-1).masked_fill(future, 0) @ v
    return scores.softmax(-1) @ v
~~~
~~~python
        scores = scores.masked_fill(future, float("-inf"))
    return scores.softmax(-1) @ v
~~~

<!-- run: .venv/bin/python py/check_whole.py -->

## Check it

All eight cases agree with the reference. The measured memory follows the formula, and the script fails close to the length that the formula gives.

**Explain it:** Which of the tensors in attention grow with *T*, and which with *T*²? Why are two copies of the table alive at once, and not four? Why does the reference avoid PyTorch's softmax and a mask? What's wrong with zeroing the shares after the softmax? If you had four times the memory, how much longer could your prompt be?

**Read.** Ashish Vaswani and others, [*Attention is all you need*](https://arxiv.org/abs/1706.03762) (2017), section 3.2: the formula, the reason for the scale, and the heads.

Next: the table is written, read once, and thrown away. Lesson 02 works out how to do without it.
