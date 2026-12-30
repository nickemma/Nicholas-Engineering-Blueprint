"""Run one group of checks on the pull request. usage: drive.py GROUP SEED. Exits with 42 if one fails."""
import math
import random
import sys

import torch

sys.path.insert(0, "py")
import cache  # noqa: E402

group, seed = sys.argv[1], int(sys.argv[2])
rng = random.Random(seed)
make = torch.Generator().manual_seed(seed)
wrong = []


def compare(what, function, *x):
    want, got = function(*x), cache.call(function, *x)[0]
    limit = 1e-5 if want.dtype == torch.float32 else 2e-2
    if got.dtype != want.dtype:
        wrong.append(f"{what}: the result is {got.dtype} and not {want.dtype}")
    elif got.shape != want.shape or not torch.allclose(got, want, rtol=limit, atol=limit, equal_nan=True):
        wrong.append(f"{what}: got {got.flatten()[0]:.4g}, not {want.flatten()[0]:.4g}")


def normal(*shape):
    return torch.randn(shape, generator=make)


def numbers():
    x = normal(3, 5)
    for k in (rng.uniform(2, 3), rng.uniform(3, 4), rng.uniform(4, 5)):
        compare(f"x * {k:.3f} - 1", lambda x: x * k - 1, x)


def types():
    x = normal(3, 5)
    for dtype in (torch.float32, torch.float16, torch.float32):
        compare(f"x * x + 0.5 in {str(dtype)[6:]}", lambda x: x * x + 0.5, x.to(dtype))


def order():
    x, w = normal(3, 5), normal(1, 5)
    compare("exp(x - w) * (w - x)", lambda x, w: torch.exp(x - w) * (w - x), x, w)
    compare("(x - 1) * (1 - x)", lambda x: (x - 1) * (1 - x), x)


def infinite():
    for value in (math.nan, math.inf, -math.inf):
        x, w = normal(3, 5), normal(1, 5)
        x[0, 0] = value
        compare(f"x * 0 + w, where x has {value}", lambda x, w: x * 0 + w, x, w)


def reuse():
    """What the pull request is for: fewer kernels, and none written twice."""
    from model import block, tensors
    count, fused = [0], cache.Fused
    maps = []

    def counted(graph):
        count[0] += 1
        maps.append(sum(n.op != "input" for n in graph.nodes))
        return fused(graph)

    cache.Fused = counted
    for n in range(3):
        cache.call(block, *tensors(6, seed=seed + n))
    if count[0] != 1:
        wrong.append(f"three calls of the same block built {count[0]} sets of kernels")
    compare("(x + w) * (w + x) * 1", lambda x, w: (x + w) * (w + x) * 1, normal(3, 5), normal(1, 5))
    if maps[-1] != 2:
        wrong.append(f"(x + w) * (w + x) * 1 still has {maps[-1]} operations, and 2 are enough")


{f.__name__: f for f in (numbers, types, order, infinite, reuse)}[group]()
print("\n".join(wrong))
sys.exit(42 if wrong else 0)
