# Exercises · Attention without the big matrix

Two separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) and the [review lab](review-lab.md)'s gate pass. Neither needs a GPU. Copy `py/`, `tools/` and `requirements.txt` from your lab into a new directory for each, and install the requirements there.

## Exercise 1: one new token, many old keys

When a model writes, it adds one token at a time. The keys and values of all earlier tokens are kept, and only the new token brings a query. So `q` has one row, and `k` has thousands. Many models save memory on top: several query heads share one head of keys and values. You'll need both in Part 05.

### What you hand in

- **`py/cached.py`**, with `cached_attention(q, k, v)`. `k` and `v` are (key heads, *T*, *d*). `q` is (heads, new, *d*), and its rows belong to the *last* `new` tokens. The number of heads is a multiple of the number of key heads, and neighbouring query heads share one. It returns a result for each query.
- **`py/check_cached.py`**, which compares it with your `reference` over the whole prompt, of which you keep the last rows.
- **`NOTES.md`**: how many tiles one new token costs at *T* = 4,096, and which side of the tile is mostly empty then. What would you change in the kernel if `new` were always 1?

### Done when

1. The error is below 2e-6 for normal random numbers in float32, with *T* = 1, 65 and 200, with 1, 5, 64 and all tokens new, and with 4 query heads over 4, 2 and 1 key heads.
2. If all tokens are new and no heads are shared, it agrees with your `attention` to within 2e-6.
3. Changing a key that comes after a query's own token doesn't change that query's result by a bit.
4. It compiles for the T4, and `NOTES.md` has the shared memory and the spilled bytes.

### Hints

Two numbers in the kernel were the same until now: a query's row in `q`, and its position in the prompt. Find every place that uses one of them, and decide which it means. The offsets for `q` and for `k` differ now, too.

## Exercise 2: who was looked at most?

If a model gives a strange answer, you may want to know which token it was looking at. With the whole matrix that's easy: take the largest share in each row. Your kernel never has the matrix. But it can still tell you, for almost nothing.

### What you hand in

- **`py/peak.py`**, a version of your kernel that returns three tensors: the result, the number of the key with the largest share in each row, and that share.
- **`py/check_peak.py`**, against the whole matrix in double.
- **`NOTES.md`**: what you added to the state, and why the largest share needs no new sum.

### Done when

1. The result hasn't changed: it passes the checks of your `check_flash.py`.
2. For *T* = 1, 65 and 200, causal and full, the share is right to within 1e-6.
3. The share of the key you name, looked up in the whole matrix, is within 1e-6 of the row's largest. With equal scores, several keys may be right.
4. Your check also has a prompt where the largest score is in the first tile, and one where it's in the last.

### Hints

The state already has the largest score. What's `exp(top - top)`? For the key's number: when does a tile change it, and when does it leave it alone? `tl.argmax` gives you a position within the tile.
