"""Run one group of checks on the pull request. usage: drive.py GROUP SEED. Exits with 42 if one fails."""
import sys

import numpy as np
import torch

sys.path.insert(0, "py")
from window import window_attention  # noqa: E402

group, seed = sys.argv[1], int(sys.argv[2])
rng = np.random.default_rng(seed)
wrong = []


def inputs(t, size, dtype, d=32):
    return [torch.tensor(rng.standard_normal((2, t, d)) * s, dtype=dtype) for s in (size, size, 1)]


def exact(q, k, v, window):
    q, k, v = (x.double().numpy() for x in (q, k, v))
    out = np.zeros_like(q)
    for h in range(q.shape[0]):
        for i in range(q.shape[1]):
            seen = slice(max(0, i - window + 1), i + 1)
            scores = k[h, seen] @ q[h, i] / q.shape[2] ** 0.5
            shares = np.exp(scores - scores.max())
            out[h, i] = shares @ v[h, seen] / shares.sum()
    return out


def numbers():
    for dtype in (torch.float32, torch.float16):
        for t, window in ((300, 100), (300, 1), (200, 37), (260, 200)):
            got = window_attention(*inputs(t, 1, dtype), window)
            bad = int((~torch.isfinite(got)).any(-1).sum())
            if bad:
                wrong.append(f"{str(dtype)[6:]}, {t} tokens, window {window}: {bad} of {2 * t} results are NaN")


def width():
    for window in (64, 128):
        q, k, v = inputs(300, 0.1, torch.float32)
        row = int(rng.integers(200, 256))
        before = window_attention(q, k, v, window)[:, row]
        for back, visible in ((window, False), (window - 1, True)):
            other = v.clone()
            other[:, row - back] += 100
            seen = bool((window_attention(q, k, other, window)[:, row] != before).any())
            if seen != visible:
                wrong.append(f"window {window}: token {row} {'sees' if seen else 'does not see'} the one {back} places back")


def scores():
    for size in (12, 50):
        q, k, v = inputs(200, size, torch.float16)
        got = window_attention(q, k, v, 128).double().numpy()
        # Judged by the closer of the two readings of "window", which has its own check.
        error = min(np.nan_to_num(np.abs(got - exact(q, k, v, 128 + more)).max(), nan=np.inf) for more in (0, 1))
        if not error <= 1e-2:
            wrong.append(f"float16, queries and keys of size {size}: error {error:.1e}")


def linear():
    q, k, v = inputs(512, 1, torch.float32)
    k[:, :256] = v[:, :256] = float("nan")
    if not torch.isfinite(window_attention(q, k, v, 64, 64)[:, 448:]).all():
        wrong.append("the last block of 512 tokens still works on tokens far outside its window of 64")


def opponent():
    from bench_window import WAYS
    q, k, v = inputs(300, 1, torch.float32)
    want = exact(q, k, v, 100)
    for name, way in WAYS.items():
        if name in ("window", "ours"):
            continue
        error = np.abs(way(q, k, v, 100).double().numpy() - want).max()
        if not error < 1e-3:
            wrong.append(f"{name!r} in WAYS doesn't work out attention over a window: it's off by {error:.1e}")


{f.__name__: f for f in (numbers, width, scores, linear, opponent)}[group]()
print("\n".join(wrong))
sys.exit(42 if wrong else 0)
