"""Run one group of checks on the lab's code, on the CPU. usage: check.py GROUP SEED

Exits with 42 if a check fails. The programs here are the gate's own.
"""
import contextlib
import io
import logging
import math
import random
import sys
import warnings

import torch

warnings.filterwarnings("ignore")
logging.disable(logging.WARNING)
sys.path.insert(0, "py")
group, seed = sys.argv[1], int(sys.argv[2])
make = torch.Generator().manual_seed(seed)
failed = False


def report(ok, what):
    global failed
    failed |= not ok
    print(f"{'PASS' if ok else 'FAIL'}  {what}")


def normal(*shape):
    return torch.randn(shape, generator=make)


def recorded():
    from graph import record, run

    def f(a, b):
        for _ in range(2):
            a = 3 - a * b
        return (a @ torch.exp(0.1 * b)) * a.mean(-1, keepdim=True), a

    x = normal(4, 4), normal(4, 4)
    graph = record(f, *x)
    ops = [n.op for n in graph.nodes if n.op != "input"]
    same = all(torch.equal(p, q) for p, q in zip(run(graph, *x), f(*x)))
    report(sorted(ops) == sorted(["mul", "sub"] * 2 + ["mul", "exp", "matmul", "mean", "mul"]) and same,
           f"a loop, a reversed subtraction and two results: {len(ops)} operations, "
           f"and the graph {'runs like' if same else 'does something other than'} the function")
    try:
        record(lambda a: a * 2 if a.mean(-1, keepdim=True) > 0 else a, x[0])
        report(False, "a branch on a value: the recording guessed")
    except TypeError:
        report(True, "a branch on a value is an error")


def program(number):
    def random_function(x, y, w, s):
        rng = random.Random(f"{seed} {number}")
        known = [x, y, w, s]
        for _ in range(rng.randint(2, 12)):
            # Mostly recent values, so that long chains come up too.
            a, b = known[-rng.randint(1, min(4, len(known)))], rng.choice(known)
            known.append(rng.choice([
                lambda: a + b, lambda: b - a, lambda: a * b, lambda: 0.75 - a * 0.5, lambda: a * 1e-3 + 2.0,
                lambda: torch.sigmoid(a), lambda: torch.rsqrt(b * b + 0.5), lambda: torch.exp(torch.sigmoid(a)),
                lambda: a.mean(-1, keepdim=True), lambda: b * a.mean(-1, keepdim=True) + a,
            ])())
        return known[-1], rng.choice(known[4:]), rng.choice(known[4:])
    return random_function


def programs(count=150):
    from fuse import Fused
    from graph import record
    for number in range(count):
        f, (rows, cols) = program(number), ((3, 11), (9, 4), (1, 6), (5, 1))[number % 4]
        x = normal(rows, cols), normal(rows, cols), normal(1, cols), normal(rows, 1)
        name = f"program {number} on {rows} x {cols}"
        try:
            got = Fused(record(f, *x))(*x, block=8)
        except Exception as problem:
            return report(False, f"{name}: {type(problem).__name__}")
        # A result may have been built from differences of nearly equal numbers, so ask double how far float is off.
        for a, b, exact in zip(got, f(*x), f(*(t.double() for t in x))):
            allowed = 1e-5 * max(1.0, exact.abs().max().item()) + 20 * (b.double() - exact).abs().max().item()
            error = (a.double() - exact).abs().max().item()
            if a.shape != b.shape or not error <= allowed:
                return report(False, f"{name}: error {error:.1e}")
    report(True, f"{count} random programs give the same results")


def kernels():
    from fuse import Fused, results, sources
    from graph import MAPS, record
    from model import block, tensors
    x = tensors(24, 20, 44, seed=seed)
    fused = Fused(record(block, *x))
    error = (fused(*x)[0] - block(*x)).abs().max().item()
    graph = fused.graph
    moved = [n for _, g, *_ in fused.steps if g[0].op in MAPS for n in sources(g) + results(graph, g)]
    apart = [m for n in graph.nodes if n.op in MAPS for m in sources([n]) + [n]]
    share = sum(math.prod(n.shape) for n in moved) / sum(math.prod(n.shape) for n in apart)
    report(error < 1e-5 and len(fused.steps) <= 8 and share < 0.55,
           f"the block: {len(fused.steps)} kernels, maps move {share:.0%} of the bytes, error {error:.1e}")


def halves():
    from fuse import Fused
    from graph import record, run

    def f(x, w):
        return x * x * w * 0.0001 + 1.0

    worst, plain = 0.0, 0.0
    for size in (1, 30, 400):
        x = (normal(6, 50) * size).half(), normal(1, 50).half()
        graph, want = record(f, *x), f(*(t.double() for t in x))
        got = Fused(graph)(*x)[0]
        assert got.dtype == torch.float16
        relative = ((got.double() - want) / want.abs().clamp(min=1)).abs()
        worst = max(worst, relative.max().nan_to_num(nan=math.inf, posinf=math.inf).item())
        plain = max(plain, ((run(graph, *x)[0].double() - want) / want.abs().clamp(min=1)).abs().max().nan_to_num(nan=math.inf, posinf=math.inf).item())
    report(worst < 6e-4, f"halves are computed in 32 bits: error {worst:.1e}, one by one {plain:.1e}")


def compiled():
    import step
    from backend import Backend
    from model import block, tensors
    torch.compiler.reset()
    backend = Backend()
    x = tensors(20, 16, 40, seed=seed)
    error = (torch.compile(block, backend=backend)(*x) - block(*x)).abs().max().item()
    report(error < 1e-5 and backend.graphs == 1 and backend.kernels <= 8 and not backend.refused,
           f"torch.compile with your backend: {backend.graphs} graph, {backend.kernels} kernels, error {error:.1e}")

    def slow(x, weights, limit):
        hit = 0
        for w in weights:
            x = block(x, *w)
            if x.abs().max() > limit:
                x, hit = x * (limit / x.abs().max()), hit + 1
        return x, hit

    torch.compiler.reset()
    backend, worst, hits = Backend(fuse=False), 0.0, set()
    try:
        fast = torch.compile(step.step, backend=backend, fullgraph=True)
        weights = [tensors(d=16, hidden=40, seed=seed + n)[1:] for n in range(3)]
        for *_, down in weights:
            down *= 0.1  # with any seed, small inputs stay below the limit
        for rows in random.Random(seed).sample(range(2, 60), 10):
            for size in (0.1, 9.0):
                x = normal(rows, 16) * size
                want, hit = slow(x, weights, 2.0)
                worst, _ = max(worst, (fast(x, weights) - want).abs().max().nan_to_num(nan=math.inf).item()), hits.add(hit > 0)
    except Exception as problem:
        return report(False, f"your step doesn't compile as one graph: {str(problem).splitlines()[0]}")
    assert hits == {True, False}
    report(backend.graphs <= 2 and worst < 1e-5,
           f"your step: {backend.graphs} graphs for 10 sizes, above and below the limit, error {worst:.1e}")


with contextlib.redirect_stderr(io.StringIO()):
    {"recorded": recorded, "programs": programs, "kernels": kernels, "halves": halves, "compiled": compiled}[group]()
sys.exit(42 if failed else 0)
