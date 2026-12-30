# 05 Where wrong numbers come from

## The problem

Your check allows an error of 2e-6. All its scores are small, below 10 or so. Nobody promised you that they'd stay small. Give the kernel queries and keys that are twelve times as big, and the check fails, with an error twenty times over the limit. Is the kernel broken?

Someone in a hurry raises the limit until the check is green. Then it accepts the right kernel, and a few wrong ones too. In this lesson you'll find out which step of attention loses the digits, and how much is lost no matter who writes the kernel. Then you'll set a limit that means something.

## The mental model

- **A float keeps about 7 digits**, wherever they are. A score of 5 is stored to within 0.0000002, and a score of 700 only to within 0.00003.
- **`exp` turns an absolute error into a relative one.** If a score is off by 0.00003, its share is off by a factor of `exp(0.00003)`: 0.003%. So what counts is how far off the score is, not how far off it is *for its size*. Big scores give worse shares.
- **A half keeps about 3 digits.** A score of 700 is stored to within 0.25, and `exp(0.25)` is 1.28. And above 65,504 there's only infinity.
- **Some of the loss is nobody's fault.** If the result has to be a half, even the perfect answer gets rounded.
- **A reference in double tells you how wrong you are. A second implementation tells you how wrong you have to be.** PyTorch's attention does the same job in the same type. If both are off by the same amount, look at the numbers, and not at your code.

## The pattern

Swap one step at a time for its exact version. If the error drops, you've found the step that causes it. If it doesn't, put the step back and swap the next one.

## Build it

### Step 1. Swap the steps

Create `py/errors.py`. It makes the queries and keys larger from line to line. In 32 bits, it sets your kernel beside PyTorch's, and beside a version whose *scores* are worked out in double and everything after them in float. In 16 bits, it sets it beside the right answer rounded to a half, and beside `whole_matrix`:

<!-- file: py/errors.py -->
~~~python
"""Which step of attention loses the digits? Largest errors against the reference."""
import torch
import torch.nn.functional as F
from attention import reference, whole_matrix
from flash import attention


def scores_in_double(q, k, v):
    """Only the scores are exact. Softmax and the sum of the values are in float."""
    t, d = q.shape[1:]
    scores = q.double() @ k.double().transpose(1, 2) * d ** -0.5
    future = torch.ones(t, t, dtype=torch.bool, device=q.device).triu(1)
    scores = scores.masked_fill(future, float("-inf"))
    return (scores - scores.amax(-1, keepdim=True)).float().softmax(-1) @ v


def pytorch(q, k, v):
    return F.scaled_dot_product_attention(q, k, v, is_causal=True)


dev = "cuda" if torch.cuda.is_available() else "cpu"
torch.manual_seed(1)
print("                  |          float32           |          float16")
print("size  top score   | PyTorch  ours     exact s. | rounded  ours     whole matrix")
for size in (1, 3, 12, 60):
    q, k, v = (s * torch.randn(2, 200, 32, device=dev) for s in (size, size, 1))
    top = (q @ k.transpose(1, 2)).abs().max() * 32 ** -0.5
    line = f"{size:4} {top:10.1f}   |"
    want = reference(q, k, v)
    for way in (pytorch, attention, scores_in_double):
        line += f" {(way(q, k, v).double() - want).abs().max():.1e} "
    q, k, v = q.half(), k.half(), v.half()
    want = reference(q, k, v)
    line += "|"
    for got in (want.half(), attention(q, k, v), whole_matrix(q, k, v)):
        line += f" {(got.double() - want).abs().max():.1e} "
    print(line)
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/errors.py > build/errors.txt && grep -c nan build/errors.txt | grep -qx 1 -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/errors.py
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/errors.py
                  |          float32           |          float16
size  top score   | PyTorch  ours     exact s. | rounded  ours     whole matrix
   1        4.6   | 4.7e-07  5.2e-07  2.6e-07 | 4.8e-04  5.8e-04  2.3e-03 
   3       40.7   | 5.4e-06  5.3e-06  8.7e-07 | 9.8e-04  9.8e-04  1.7e-02 
  12      741.0   | 6.2e-05  3.9e-05  3.3e-07 | 9.4e-04  9.4e-04  2.7e-01 
  60    19346.0   | 2.6e-04  2.5e-04  1.7e-07 | 6.8e-04  6.8e-04  nan
~~~

Start with float32:

- PyTorch and your kernel lose about the same, on every line. Whatever costs the digits, it isn't something that you did.
- The error grows with the score, from 5e-7 to 3e-4. For a score of 741 a float is off by up to 0.00003, and that's roughly the error you see.
- With exact scores, the error stays below 1e-6 on every line. The same softmax and the same sums, still in float. **So the scores lose the digits, in the dot product, before anyone's softmax runs.**

Now float16:

- "Rounded" is the right answer, stored as a half. It's off by up to 1e-3, and nothing can beat it.
- Your kernel gets there, except on the first line. It keeps the scores, the sums and the state in 32 bits, and only the inputs, `p` and the result are halves.
- `whole_matrix` keeps the scores in halves too. At a score of 741 its results are off by 0.27, with values that are around 1. At 60 the scores no longer fit into a half, and everything ends in `NaN`.

### Step 2. A limit that means something

One fixed number can't be right for all of this. Let the limit follow the difficulty: at most four times PyTorch's error on the same input, and never stricter than what the type itself can hold. In `py/check_flash.py`, also check halves and larger scores:

<!-- edit: py/check_flash.py -->
~~~python
import torch
from attention import reference
~~~
~~~python
import torch
import torch.nn.functional as F
from attention import reference
~~~

<!-- edit: py/check_flash.py -->
~~~python
for heads, t, d in ((2, 1, 16), (2, 64, 32), (3, 65, 32), (2, 200, 48), (1, 130, 64)):
    for tile in (64, 32):
        for causal in (True, False):
            q, k, v = (torch.randn(heads, t, d, device=dev) for _ in range(3))
            error = (attention(q, k, v, causal, tile).double() - reference(q, k, v, causal)).abs().max().item()
            report(error < 2e-6, f"{heads} heads, T {t:3}, D {d}, tiles of {tile}, "  # false for NaN too
                                 f"{'causal' if causal else 'full'}: largest error {error:.1e}")
~~~
~~~python
for heads, t, d in ((2, 1, 16), (2, 64, 32), (3, 65, 32), (2, 200, 48), (1, 130, 64)):
    for dtype, floor in ((torch.float32, 2e-6), (torch.float16, 2e-3)):
        for size in (1, 60):
            for causal in (True, False):
                q, k, v = (torch.randn(heads, t, d, dtype=dtype, device=dev) * s for s in (size, size, 1))
                want = reference(q, k, v, causal)
                torchs = F.scaled_dot_product_attention(q.float(), k.float(), v.float(), is_causal=causal)
                error, theirs = ((x.double() - want).abs().max().item() for x in (attention(q, k, v, causal), torchs))
                report(error <= max(floor, 4 * theirs),  # false for NaN too
                       f"{str(dtype)[6:]}, {heads} heads, T {t:3}, D {d}, size {size:2}, {'causal' if causal else 'full  '}:"
                       f" ours {error:.1e}, PyTorch in float {theirs:.1e}")
~~~

<!-- edit: py/check_flash.py -->
~~~python
print(f"{failed} of 22 failed on {dev}")
~~~
~~~python
print(f"{failed} of 42 failed on {dev}")
~~~

PyTorch works in float32 here even when the inputs are halves, because your kernel keeps its scores in float32 as well.

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py > build/check.txt; tail -1 build/check.txt
grep 'T 200' build/check.txt
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py > build/check.txt; tail -1 build/check.txt
0 of 42 failed on cpu
$ grep 'T 200' build/check.txt
ok   float32, 2 heads, T 200, D 48, size  1, causal: ours 8.2e-07, PyTorch in float 7.0e-07
ok   float32, 2 heads, T 200, D 48, size  1, full  : ours 2.6e-07, PyTorch in float 3.4e-07
ok   float32, 2 heads, T 200, D 48, size 60, causal: ours 5.3e-04, PyTorch in float 5.3e-04
ok   float32, 2 heads, T 200, D 48, size 60, full  : ours 2.8e-07, PyTorch in float 2.8e-07
ok   float16, 2 heads, T 200, D 48, size  1, causal: ours 5.7e-04, PyTorch in float 4.6e-07
ok   float16, 2 heads, T 200, D 48, size  1, full  : ours 2.2e-04, PyTorch in float 3.2e-07
ok   float16, 2 heads, T 200, D 48, size 60, causal: ours 3.3e-04, PyTorch in float 2.9e-07
ok   float16, 2 heads, T 200, D 48, size 60, full  : ours 1.3e-03, PyTorch in float 5.6e-04
~~~

Look at the third line, float32 with size 60, causal. Your kernel is off by 5.3e-4, and so is PyTorch. That's 260 times the old limit, and there's nothing to fix.

## Break it

**Save some shared memory.** In float32, a block with tiles of 64 needs 48 KiB, so only one fits on an SM. The exponentials are between 0 and 1, and the values are small. Halves should do for that product:

<!-- edit: py/flash.py -->
~~~python
        acc = acc * shrink[:, None] + tl.dot(p.to(v.dtype), v, out_dtype=tl.float32)
~~~
~~~python
        acc = acc * shrink[:, None] + tl.dot(p.to(tl.float16), v.to(tl.float16), out_dtype=tl.float32)
~~~

<!-- run: ! TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py > build/check.txt && grep -q "^19 of 42 failed" build/check.txt -->

~~~bash
./tools/lab .venv/bin/python py/inspect_flash.py | grep -E 'type|fp32    64'
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py > build/check.txt; tail -1 build/check.txt
grep 'float32.*T 200' build/check.txt
~~~

~~~text
$ ./tools/lab .venv/bin/python py/inspect_flash.py | grep -E 'type|fp32    64'
type  tile  warps  shared  registers  spilled  blocks  warps/SM
fp32    64      4   32768        255     2888       2         8
fp32    64      8   32768        255      352       1         8
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py > build/check.txt; tail -1 build/check.txt
19 of 42 failed on cpu
$ grep 'float32.*T 200' build/check.txt
FAIL float32, 2 heads, T 200, D 48, size  1, causal: ours 6.6e-04, PyTorch in float 7.0e-07
FAIL float32, 2 heads, T 200, D 48, size  1, full  : ours 1.8e-04, PyTorch in float 3.4e-07
ok   float32, 2 heads, T 200, D 48, size 60, causal: ours 9.8e-04, PyTorch in float 5.3e-04
FAIL float32, 2 heads, T 200, D 48, size 60, full  : ours 9.8e-04, PyTorch in float 2.8e-07
~~~

The compiler is pleased: 32 KiB instead of 48, and with 4 warps two blocks fit where there was one. But 19 checks fail. A half keeps a share to 3 digits, and with that the results are off by up to 1e-3.

Now read the numbers of those four lines again, and imagine a fixed limit of 1e-3, which is what somebody would have picked after the kernel failed for large scores. All four pass. Even with our limit one of them does, because PyTorch isn't any more exact there. The case that gives the bug away is the easy one, with small scores: PyTorch gets 7.0e-07, and you don't.

Sometimes the trade is worth it. The first module's `matmul_half` made it on purpose. But then it's a decision that you write down, and not something that a loose limit hid.

Put it back:

<!-- edit: py/flash.py -->
~~~python
        acc = acc * shrink[:, None] + tl.dot(p.to(tl.float16), v.to(tl.float16), out_dtype=tl.float32)
~~~
~~~python
        acc = acc * shrink[:, None] + tl.dot(p.to(v.dtype), v, out_dtype=tl.float32)
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py -->

## Check it

All 42 checks pass, with halves, and with scores in the thousands. The table shows that the scores cause the loss, and the shortcut with halves fails the check for small scores.

**Explain it:** Why does a large score cost accuracy, even though a float has as many digits for large numbers? Which experiment shows that the scores are to blame, and not the softmax? Why does `whole_matrix` give `NaN` in 16 bits, and your kernel doesn't? Why is a fixed limit either too strict or too loose? What would you do if your kernel and PyTorch's were both off by the same 1e-3?

**Read.** NVIDIA's [*Train with mixed precision*](https://docs.nvidia.com/deeplearning/performance/mixed-precision-training/index.html): which operations stay in 32 bits, and why.

Next: the kernel is right, and it's economical. Lesson 06 asks whether it's any good.
