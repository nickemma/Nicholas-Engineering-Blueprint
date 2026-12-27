# 04 The causal mask, and work you can skip

## The problem

Your kernel lets every token look at every other one. A language model that writes text can't allow that: a token may only look back. Half of the scores are forbidden.

You could work them all out and then replace half of them with minus infinity. That's what `whole_matrix` does, and it's right. It's also twice the work. In tiles you can do better, because most of the forbidden scores fill whole tiles, and a loop can simply stop before them. In this lesson you'll put in the mask, skip those tiles, and count what's left over. You'll also write the one test that every causal kernel should have.

## The mental model

- **Row *i* may use keys 0 to *i*.** As a picture, it's the triangle below the diagonal.
- **Tiles are squares, so there are three kinds.** Those below the diagonal are needed as a whole. Those above it aren't needed at all. Those *on* the diagonal are half needed, and only they need a mask.
- **The loop ends at the block's last row.** After that key, everything is forbidden for all `M` rows.
- **The blocks aren't equal any more.** The first one looks at one tile, and the last one at all of them. That's fine as long as there are many more blocks than SMs, because an SM that's done takes the next block.
- **"Causal" is a promise you can test directly:** change the future, and the past mustn't change by a single bit.

## The pattern

Skip whole pieces where you can, and mask inside a piece only where you must. Then count the work that's left against the work that's needed. The difference is the price of the piece size.

## Build it

### Step 1. Mask and stop

In `py/flash.py`, whether the kernel is causal becomes a constant for the compiler. So each version contains only the code that it needs:

<!-- edit: py/flash.py -->
~~~python
                     M: tl.constexpr, N: tl.constexpr, D: tl.constexpr):
~~~
~~~python
                     CAUSAL: tl.constexpr, M: tl.constexpr, N: tl.constexpr, D: tl.constexpr):
~~~

<!-- edit: py/flash.py -->
~~~python
    for start in range(0, t, N):
~~~
~~~python
    end = tl.minimum(t, first + M) if CAUSAL else t  # after a block's last row, all is future
    for start in range(0, end, N):
~~~

<!-- edit: py/flash.py -->
~~~python
        score = tl.where(keys[None, :] < t, score, float("-inf"))  # keys that don't exist
~~~
~~~python
        allowed = keys[None, :] < t  # keys that don't exist, and the future
        if CAUSAL:
            allowed = allowed & (keys[None, :] <= rows[:, None])
        score = tl.where(allowed, score, float("-inf"))
~~~

<!-- edit: py/flash.py -->
~~~python
def attention(q, k, v, tile=None, warps=8):
~~~
~~~python
def attention(q, k, v, causal=True, tile=None, warps=8):
~~~

<!-- edit: py/flash.py -->
~~~python
    attention_kernel[grid](q, k, v, out, t, d, d ** -0.5, M=tile, N=tile, D=max(16, triton.next_power_of_2(d)),
~~~
~~~python
    attention_kernel[grid](q, k, v, out, t, d, d ** -0.5, CAUSAL=causal, M=tile, N=tile, D=max(16, triton.next_power_of_2(d)),
~~~

The compiler has to know the constant too. In `py/inspect_flash.py`:

<!-- edit: py/inspect_flash.py -->
~~~python
    signature |= {"t": "i32", "d": "i32", "scale": "fp32", "M": "constexpr", "N": "constexpr", "D": "constexpr"}
~~~
~~~python
    signature |= {"t": "i32", "d": "i32", "scale": "fp32"} | {c: "constexpr" for c in ("CAUSAL", "M", "N", "D")}
~~~

<!-- edit: py/inspect_flash.py -->
~~~python
    source = ASTSource(fn=attention_kernel, signature=signature, constexprs={"M": tile, "N": tile, "D": d}, attrs=attrs)
~~~
~~~python
    constants = {"CAUSAL": True, "M": tile, "N": tile, "D": d}
    source = ASTSource(fn=attention_kernel, signature=signature, constexprs=constants, attrs=attrs)
~~~

### Step 2. Change the future

Now `py/check_flash.py`. It checks both versions, and then it keeps the promise to the test. Replace the file:

<!-- file: py/check_flash.py -->
~~~python
"""Compare the tiled kernel with the reference, on the CPU or on a GPU."""
import sys

import torch
from attention import reference
from flash import attention

dev = "cuda" if torch.cuda.is_available() else "cpu"
torch.manual_seed(1)
failed = 0


def report(ok, what):
    global failed
    failed += not ok
    print(f"{'ok  ' if ok else 'FAIL'} {what}")


for heads, t, d in ((2, 1, 16), (2, 64, 32), (3, 65, 32), (2, 200, 48), (1, 130, 64)):
    for tile in (64, 32):
        for causal in (True, False):
            q, k, v = (torch.randn(heads, t, d, device=dev) for _ in range(3))
            error = (attention(q, k, v, causal, tile).double() - reference(q, k, v, causal)).abs().max().item()
            report(error < 2e-6, f"{heads} heads, T {t:3}, D {d}, tiles of {tile}, "  # false for NaN too
                                 f"{'causal' if causal else 'full'}: largest error {error:.1e}")

# Change everything from token 100 on. What the first 100 tokens get mustn't change by a bit.
for tile in (64, 32):
    past = [torch.randn(2, 200, 32, device=dev) for _ in range(3)]
    future = [torch.cat([x[:, :100], 9 * torch.randn(2, 100, 32, device=dev)], 1) for x in past]
    before, after = (attention(*x, True, tile)[:, :100] for x in (past, future))
    changed = (before != after).any(-1).sum().item()
    report(changed == 0, f"another future, tiles of {tile}: {changed} of 200 earlier results changed")
print(f"{failed} of 22 failed on {dev}")
sys.exit(bool(failed))
~~~

Token 100 is in the middle of a tile, for both sizes. If the cut were at 128, the loop's end alone would pass this test.

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py -->
<!-- run: .venv/bin/python py/inspect_flash.py -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py
ok   2 heads, T   1, D 16, tiles of 64, causal: largest error 0.0e+00
ok   2 heads, T   1, D 16, tiles of 64, full: largest error 0.0e+00
ok   2 heads, T   1, D 16, tiles of 32, causal: largest error 0.0e+00
ok   2 heads, T   1, D 16, tiles of 32, full: largest error 0.0e+00
ok   2 heads, T  64, D 32, tiles of 64, causal: largest error 5.7e-07
ok   2 heads, T  64, D 32, tiles of 64, full: largest error 2.6e-07
ok   2 heads, T  64, D 32, tiles of 32, causal: largest error 5.1e-07
ok   2 heads, T  64, D 32, tiles of 32, full: largest error 2.2e-07
ok   3 heads, T  65, D 32, tiles of 64, causal: largest error 4.0e-07
ok   3 heads, T  65, D 32, tiles of 64, full: largest error 3.7e-07
ok   3 heads, T  65, D 32, tiles of 32, causal: largest error 4.1e-07
ok   3 heads, T  65, D 32, tiles of 32, full: largest error 7.3e-07
ok   2 heads, T 200, D 48, tiles of 64, causal: largest error 4.7e-07
ok   2 heads, T 200, D 48, tiles of 64, full: largest error 3.0e-07
ok   2 heads, T 200, D 48, tiles of 32, causal: largest error 4.2e-07
ok   2 heads, T 200, D 48, tiles of 32, full: largest error 4.0e-07
ok   1 heads, T 130, D 64, tiles of 64, causal: largest error 5.5e-07
ok   1 heads, T 130, D 64, tiles of 64, full: largest error 2.0e-07
ok   1 heads, T 130, D 64, tiles of 32, causal: largest error 4.9e-07
ok   1 heads, T 130, D 64, tiles of 32, full: largest error 2.9e-07
ok   another future, tiles of 64: 0 of 200 earlier results changed
ok   another future, tiles of 32: 0 of 200 earlier results changed
0 of 22 failed on cpu
~~~

This test needs no reference. It works on any causal model, even on one whose right answers nobody knows. Run it on a whole network, and it finds a leak in any layer.

### Step 3. Count the work

How much do you save? Create `py/work.py`. A **pair** is one query with one key. It costs *D* multiply-adds for the score, and *D* more for the value.

<!-- file: py/work.py -->
~~~python
"""How many pairs of query and key the kernel works on, against how many it has to."""


def tiles(t, size, causal):
    """Tiles that all blocks of one head work on together."""
    blocks = -(-t // size)
    return blocks * (blocks + 1) // 2 if causal else blocks * blocks


if __name__ == "__main__":
    print("tokens  tile   full  causal  causal/full  needed of causal")
    for t in (64, 512, 4096, 32768):
        for size in (64, 32):
            full, causal = tiles(t, size, False), tiles(t, size, True)
            needed = t * (t + 1) / 2 / (causal * size * size)
            print(f"{t:6} {size:5} {full:6} {causal:7} {causal / full:12.3f} {needed:17.1%}")
~~~

<!-- run: .venv/bin/python py/work.py -->

~~~bash
./tools/lab .venv/bin/python py/work.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/work.py
tokens  tile   full  causal  causal/full  needed of causal
    64    64      1       1        1.000             50.8%
    64    32      4       3        0.750             67.7%
   512    64     64      36        0.562             89.1%
   512    32    256     136        0.531             94.3%
  4096    64   4096    2080        0.508             98.5%
  4096    32  16384    8256        0.504             99.2%
 32768    64 262144  131328        0.501             99.8%
 32768    32 1048576  524800        0.500             99.9%
~~~

For 4,096 tokens and tiles of 64, 98.5% of the causal kernel's work is needed. The rest is in the tiles on the diagonal, where half is masked. That waste is about *tile* / *T*, so it disappears as the prompt grows. For a prompt of 64 tokens there's a single tile, and you save nothing.

| On the T4, 8 heads of 64, in 32 bits | Our prediction, 2026-12-27 | Measured |
|---|---|---|
| Causal against full, at 4,096 tokens | 0.51 of the time | |
| Causal against full, at 512 tokens | Between 0.56 and 1. There are only 64 blocks for 40 SMs, and the longest one decides | |

> **Not measured yet.** This needs a T4. The module's last lesson runs it, and the results go here.

## Break it

**Trust the loop.** It stops at the block's last row, so nobody gets to see the future. Is the mask still needed?

<!-- edit: py/flash.py -->
~~~python
            allowed = allowed & (keys[None, :] <= rows[:, None])
~~~
~~~python
            allowed = allowed & (keys[None, :] < end)
~~~

<!-- run: ! TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py -->

~~~bash
./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py
~~~

~~~text
$ ./tools/lab env TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py
ok   2 heads, T   1, D 16, tiles of 64, causal: largest error 0.0e+00
ok   2 heads, T   1, D 16, tiles of 64, full: largest error 0.0e+00
ok   2 heads, T   1, D 16, tiles of 32, causal: largest error 0.0e+00
ok   2 heads, T   1, D 16, tiles of 32, full: largest error 0.0e+00
FAIL 2 heads, T  64, D 32, tiles of 64, causal: largest error 2.5e+00
ok   2 heads, T  64, D 32, tiles of 64, full: largest error 2.6e-07
FAIL 2 heads, T  64, D 32, tiles of 32, causal: largest error 2.5e+00
ok   2 heads, T  64, D 32, tiles of 32, full: largest error 2.2e-07
FAIL 3 heads, T  65, D 32, tiles of 64, causal: largest error 2.5e+00
ok   3 heads, T  65, D 32, tiles of 64, full: largest error 3.7e-07
FAIL 3 heads, T  65, D 32, tiles of 32, causal: largest error 3.2e+00
ok   3 heads, T  65, D 32, tiles of 32, full: largest error 7.3e-07
FAIL 2 heads, T 200, D 48, tiles of 64, causal: largest error 2.1e+00
ok   2 heads, T 200, D 48, tiles of 64, full: largest error 3.0e-07
FAIL 2 heads, T 200, D 48, tiles of 32, causal: largest error 2.8e+00
ok   2 heads, T 200, D 48, tiles of 32, full: largest error 4.0e-07
FAIL 1 heads, T 130, D 64, tiles of 64, causal: largest error 3.2e+00
ok   1 heads, T 130, D 64, tiles of 64, full: largest error 2.0e-07
FAIL 1 heads, T 130, D 64, tiles of 32, causal: largest error 2.3e+00
ok   1 heads, T 130, D 64, tiles of 32, full: largest error 2.9e-07
FAIL another future, tiles of 64: 72 of 200 earlier results changed
FAIL another future, tiles of 32: 8 of 200 earlier results changed
10 of 22 failed on cpu
exit 1
~~~

All the causal cases with more than one token fail, and so does the test with another future. It even says where. With tiles of 64, 72 results changed: rows 64 to 99, in both heads. They share a tile with token 100. With tiles of 32 it's rows 96 to 99, so 8 results. The rows before them are clean, because the loop really does stop.

That's what makes this bug nasty in training. Most tokens behave, some can see up to 63 tokens ahead, and the loss gets *better*. Nothing crashes.

Put it back:

<!-- edit: py/flash.py -->
~~~python
            allowed = allowed & (keys[None, :] < end)
~~~
~~~python
            allowed = allowed & (keys[None, :] <= rows[:, None])
~~~

<!-- run: TRITON_INTERPRET=1 .venv/bin/python py/check_flash.py -->

## Check it

All 22 checks pass. A different future changes none of the 200 earlier results. For a long prompt, the causal kernel does a little more than half of the full kernel's work.

**Explain it:** Which tiles need a mask, and which don't need to be worked on at all? Why does the loop's end depend on the block? What does a smaller tile save here, and what does it cost, going by lesson 03? Why does the test cut at token 100 and not at 128? How would you use the same test on a whole model? When do unequal blocks hurt?

**Read.** Tri Dao, [*FlashAttention-2: faster attention with better parallelism and work partitioning*](https://arxiv.org/abs/2307.08691) (2023), section 3: which loop belongs to one block, and why that choice made it faster.

Next: every check so far was a comparison with a limit of 2e-6. Where does that number come from? Lesson 05 finds out what happens when it's wrong.
