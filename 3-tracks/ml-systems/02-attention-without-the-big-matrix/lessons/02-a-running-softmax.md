# 02 A running softmax

## The problem

To avoid the big table, you'd like to look at 64 keys at a time: work out their scores, use them, forget them. The sums are no problem, because you can always add more to a sum. But softmax first subtracts the largest score of the row. You don't know it until you've seen the last key.

In this lesson you'll find a way round that with pencil and paper, on four numbers. Then you'll write it for one row, and check that it doesn't matter how you cut the row into pieces.

## The mental model

- **The largest score is only there for safety.** From the last module: you may subtract any number from all scores of a row, and the shares stay the same. So take the largest one *so far*.
- **When a larger one turns up, repair the old sums.** They were made of `exp(score - old_top)`. You want `exp(score - new_top)`. The two differ by the factor `exp(old_top - new_top)`, and it's the same factor for every term. So one multiplication repairs a whole sum.
- **That factor is never above 1**, since the new top is never smaller than the old one. Nothing can overflow.
- **Three things remember everything:** `top`, the largest score so far. `total`, the sum of the exponentials. `acc`, the sum of the values, each times its exponential. At the end, the result is `acc / total`.
- They take 2 + *d* numbers for each row, whether the prompt has 100 tokens or 100,000.

## The pattern

Look for a small **state** that you can update piece by piece, and that gives the same answer as seeing everything at once. If the state's scale can change along the way, carry the scale in the state, and bring the old part to the new scale before you add to it.

## Build it

### Step 1. On paper

One query, four keys. The scores are 1, 3, 4 and 2, and to keep it short the values are single numbers: 10, 20, 30 and 40. Look at two keys at a time.

| | First two: scores 1, 3 | Last two: scores 4, 2 |
|---|---|---|
| New top | 3 | 4 |
| Repair factor | none yet | exp(3 − 4) = 0.3679 |
| Old `total`, repaired | 0 | 1.1353 × 0.3679 = 0.4177 |
| Old `acc`, repaired | 0 | 21.353 × 0.3679 = 7.855 |
| New exponentials | exp(−2) = 0.1353, exp(0) = 1 | exp(0) = 1, exp(−2) = 0.1353 |
| `total` | 1.1353 | 0.4177 + 1.1353 = 1.5530 |
| `acc` | 0.1353 × 10 + 1 × 20 = 21.353 | 7.855 + 1 × 30 + 0.1353 × 40 = 43.268 |

The result is 43.268 / 1.5530 = 27.86. Do it in one go to check: the exponentials are 2.718, 20.086, 54.598 and 7.389. They add up to 84.791, and the weighted sum is 2,362.4. Divide, and you get 27.86 again.

Work it out yourself with the pairs swapped, scores 4 and 2 first. What's the repair factor now?

### Step 2. In Python

Create `py/running.py`. It handles one row, so nothing distracts from the state:

<!-- file: py/running.py -->
~~~python
"""One row of attention, a few keys at a time. The state never grows."""
import torch


def start(d):
    """top, total and acc, before any key."""
    return torch.tensor(float("-inf")), torch.tensor(0.0), torch.zeros(d)


def absorb(state, scores, values):
    """Take some more keys into the state."""
    top, total, acc = state
    new_top = torch.maximum(top, scores.max())
    shrink = (top - new_top).exp()  # what the old sums are worth under the new top
    p = (scores - new_top).exp()
    return new_top, total * shrink + p.sum(), acc * shrink + p @ values


def finish(state):
    top, total, acc = state
    return acc / total


def attend(query, keys, values, tile):
    """The same as softmax(keys @ query * scale) @ values, `tile` keys at a time."""
    d = len(query)
    state = start(d)
    for i in range(0, len(keys), tile):
        state = absorb(state, keys[i:i + tile] @ query * d ** -0.5, values[i:i + tile])
    return finish(state)
~~~

At the start `top` is minus infinity, so the first `shrink` is `exp(-inf)`, which is 0. It multiplies sums that are 0 anyway. No special case is needed for the first tile.

### Step 3. Any cut gives the same answer

Create `py/check_running.py`. The rows differ in *where* their largest score is, because that's what the repair depends on:

<!-- file: py/check_running.py -->
~~~python
"""One row in tiles, against the reference, wherever the largest score is."""
import sys

import torch
from attention import reference
from running import attend

torch.manual_seed(1)
T, D = 200, 32
query, values = torch.ones(D), torch.randn(T, D)
rising = torch.linspace(-1, 1, T)[:, None].expand(T, D)  # keys that fit the query better and better
rows = {
    "random": torch.randn(T, D),
    "largest first": rising.flip(0) * 3,
    "largest last": rising * 3,
    "all equal": torch.ones(T, D),
    "scores to 1000": rising * 1000 / D ** 0.5,
}
failed = 0
for name, keys in rows.items():
    want = reference(query.expand(1, T, D), keys[None], values[None], causal=False)[0, 0]
    errors = [(attend(query, keys, values, tile).double() - want).abs().max().item() for tile in (1, 7, 64, T)]
    ok = all(error < 2e-6 for error in errors)
    failed += not ok
    print(f"{'ok  ' if ok else 'FAIL'} {name:15} tiles of 1, 7, 64 and {T}:", *(f"{error:.1e}" for error in errors))
sys.exit(bool(failed))
~~~

<!-- run: .venv/bin/python py/check_running.py -->

~~~bash
./tools/lab .venv/bin/python py/check_running.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_running.py
ok   random          tiles of 1, 7, 64 and 200: 1.8e-07 6.4e-08 6.6e-08 1.3e-07
ok   largest first   tiles of 1, 7, 64 and 200: 9.7e-07 6.3e-07 9.8e-07 9.8e-07
ok   largest last    tiles of 1, 7, 64 and 200: 6.8e-07 6.4e-07 5.1e-07 5.7e-07
ok   all equal       tiles of 1, 7, 64 and 200: 4.4e-08 1.7e-08 2.4e-08 4.4e-08
ok   scores to 1000  tiles of 1, 7, 64 and 200: 2.4e-07 2.4e-07 2.4e-07 2.4e-07
~~~

The errors are as large as what a float loses anyway. The last row has scores up to 1,000, and nothing overflows. A tile of 200 is the whole row, and a tile of 1 is the other extreme: 200 repairs in a row, one per key.

### Step 4. Two halves that never met

One more property will matter later. Work on the first half of a row and on the second half separately, even on two machines, and you can still combine the two states. Bring both to the larger top, and add:

<!-- append: py/running.py -->
~~~python
def merge(a, b):
    """The state of two pieces that were worked on separately."""
    top = torch.maximum(a[0], b[0])
    shrink_a, shrink_b = (a[0] - top).exp(), (b[0] - top).exp()
    return top, a[1] * shrink_a + b[1] * shrink_b, a[2] * shrink_a + b[2] * shrink_b
~~~

Create `py/halves.py` to try it:

<!-- file: py/halves.py -->
~~~python
"""Work on two parts of a row separately, then put the states together."""
import torch
from running import absorb, finish, merge, start

torch.manual_seed(1)
scores, values = torch.randn(200) * 5, torch.randn(200, 32)
whole = finish(absorb(start(32), scores, values))
first = absorb(start(32), scores[:90], values[:90])
second = absorb(start(32), scores[90:], values[90:])
difference = (finish(merge(first, second)) - whole).abs().max()
print(f"tops {first[0]:.2f} and {second[0]:.2f}, largest difference {difference:.1e}")
assert difference < 2e-6
~~~

<!-- run: .venv/bin/python py/halves.py -->

~~~bash
./tools/lab .venv/bin/python py/halves.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/halves.py
tops 11.79 and 12.79, largest difference 1.8e-07
~~~

A sum whose pieces can be worked on in any grouping can be spread over threads, blocks or machines. You'll use that again when training is split over several processes.

## Break it

**Forget the repair.** Take the new top for the new keys, and just add to the old sums:

<!-- edit: py/running.py -->
~~~python
    return new_top, total * shrink + p.sum(), acc * shrink + p @ values
~~~
~~~python
    return new_top, total + p.sum(), acc + p @ values
~~~

<!-- run: ! .venv/bin/python py/check_running.py -->

~~~bash
./tools/lab .venv/bin/python py/check_running.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_running.py
FAIL random          tiles of 1, 7, 64 and 200: 2.3e-01 2.1e-01 6.6e-08 1.3e-07
ok   largest first   tiles of 1, 7, 64 and 200: 9.7e-07 6.3e-07 9.8e-07 9.8e-07
FAIL largest last    tiles of 1, 7, 64 and 200: 7.3e-01 7.3e-01 5.5e-01 5.7e-07
ok   all equal       tiles of 1, 7, 64 and 200: 4.4e-08 1.7e-08 2.4e-08 4.4e-08
FAIL scores to 1000  tiles of 1, 7, 64 and 200: 2.3e+00 2.2e+00 2.5e+00 2.4e-07
exit 1
~~~

Look at what still passes. If the largest score comes first, the top never changes, and there's nothing to repair. The same goes for rows of equal scores. And the random row passes for tiles of 64, but not of 7: its largest score happens to be among the first 64.

So a test with random numbers and one comfortable tile size would have called this correct. That's why the rows in `check_running.py` differ in where the largest score is.

Put it back:

<!-- edit: py/running.py -->
~~~python
    return new_top, total + p.sum(), acc + p @ values
~~~
~~~python
    return new_top, total * shrink + p.sum(), acc * shrink + p @ values
~~~

<!-- run: .venv/bin/python py/check_running.py -->

## Check it

All five rows agree with the reference for tiles of 1, 7, 64 and 200 keys. Without the repair, only the rows whose top never changes still pass.

**Explain it:** Why may the subtracted number change halfway through a row? What exactly does `exp(old_top - new_top)` repair, and why is one factor enough for a whole sum? Why can't the state overflow? Why does the first tile need no special case? Which test rows can't see a missing repair, and why? How much memory does the state take for a prompt of a million tokens?

**Read.** Tri Dao and others, [*FlashAttention: fast and memory-efficient exact attention with IO-awareness*](https://arxiv.org/abs/2205.14135) (2022), section 3.1. Find `top`, `total` and `acc` in it, under other names.

Next: one row at a time in Python is slow. Lesson 03 gives each GPU block 64 rows and 64 keys at a time.
