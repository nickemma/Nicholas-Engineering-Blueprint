"""Run one group of checks on the lab's code, on the CPU. usage: check.py GROUP SEED

Exits with 42 if a check fails. The references here are the gate's own, in numpy.
"""
import sys

import numpy as np
import torch

sys.path.insert(0, "py")
group, seed = sys.argv[1], int(sys.argv[2])
rng = np.random.default_rng(seed)
failed = False


def report(ok, what):
    global failed
    failed |= not ok
    print(f"{'PASS' if ok else 'FAIL'}  {what}")


def exact(q, k, v, causal):
    """One row at a time in double. Also how far off a row may be if its scores are floats."""
    q, k, v = (x.double().numpy() for x in (q, k, v))
    out, allowed = np.zeros_like(q), 0.0
    for h in range(q.shape[0]):
        for i in range(q.shape[1]):
            seen = i + 1 if causal else q.shape[1]
            scores = k[h, :seen] @ q[h, i] / q.shape[2] ** 0.5
            shares = np.exp(scores - scores.max())
            out[h, i] = shares @ v[h, :seen] / shares.sum()
            # What a float loses in the products of a score, worst case, for the scores that matter.
            size = (np.abs(k[h, :seen]) @ np.abs(q[h, i]) / q.shape[2] ** 0.5)[shares > 1e-9].max()
            allowed = max(allowed, size * 2.0 ** -24)
    return out, allowed


def inputs(heads, t, d, size, dtype):
    return [torch.tensor(rng.standard_normal((heads, t, d)) * s, dtype=dtype) for s in (size, size, 1)]


def values(dtype, floor):
    from flash import attention
    count = 0
    for t, d in ((1, 32), (31, 16), (97, 64), (129, 48)):
        for size in (1, 50):
            for causal in (True, False):
                for tile in (64, 32):
                    q, k, v = inputs(2, t, d, size, dtype)
                    want, allowed = exact(q, k, v, causal)
                    error = np.abs(attention(q, k, v, causal, tile).double().numpy() - want).max()
                    if not error <= max(floor, 16 * allowed):  # true for NaN
                        what = f"{str(dtype)[6:]}, T {t}, D {d}, size {size}, tiles of {tile}, {'causal' if causal else 'full'}"
                        return report(False, f"{what}: error {error:.1e}")
                    count += 1
    report(True, f"{str(dtype)[6:]}: {count} cases match the reference")


def future():
    from flash import attention
    t = 256
    for tile in (64, 32):
        cut = int(rng.integers(tile + 1, t - tile) // 2 * 2 + 1)  # never at a tile's edge
        before = inputs(2, t, 32, 1, torch.float32)
        after = [torch.cat([x[:, :cut], 5 - 9 * x[:, cut:]], 1) for x in before]
        a, b = (attention(*x, True, tile)[:, :cut] for x in (before, after))
        changed = int((a != b).any(-1).sum())
        report(changed == 0, f"tiles of {tile}: another future after token {cut} changes {changed} earlier results")
    # Later tiles are full of NaN. A kernel that doesn't work on them can't notice.
    q, k, v = inputs(1, t, 32, 1, torch.float32)
    k[:, 64:] = v[:, 64:] = float("nan")
    clean = bool(torch.isfinite(attention(q, k, v, True, 64)[:, :64]).all())
    report(clean, "the first block never works on later tiles")


def running():
    from running import absorb, attend, finish, merge, start
    t, d = 300, 16
    worst = apart = 0.0
    for shape in (rng.standard_normal(t) * 9, np.linspace(-30, 30, t), np.linspace(30, -30, t), np.full(t, -1000.0)):
        values = rng.standard_normal((t, d))
        shares = np.exp(shape - shape.max())
        want = shares @ values / shares.sum()
        query, keys = torch.ones(d), torch.tensor(shape / d ** 0.5, dtype=torch.float32)[:, None].expand(t, d)
        scores, v = torch.tensor(shape, dtype=torch.float32), torch.tensor(values, dtype=torch.float32)
        for tile in (1, 13, t):
            worst = max(worst, np.nan_to_num(np.abs(attend(query, keys, v, tile).numpy() - want).max(), nan=np.inf))
        cut = int(rng.integers(1, t))
        parts = (absorb(start(d), scores[:cut], v[:cut]), absorb(start(d), scores[cut:], v[cut:]))
        apart = max(apart, np.nan_to_num(np.abs(finish(merge(*parts)).numpy() - want).max(), nan=np.inf))
    report(worst < 2e-5, f"a row in tiles of 1, 13 and {t}: error {worst:.1e}")
    report(apart < 2e-5, f"two parts merged: error {apart:.1e}")


def code():
    """What the T4 would run, with the settings that attention() picks by itself."""
    import re
    import subprocess
    import tempfile
    from pathlib import Path

    import flash
    import triton
    from triton.backends.compiler import GPUTarget
    from triton.compiler import ASTSource, compile

    picked = {}

    class Launch:
        def __getitem__(self, grid):
            return lambda *args, **options: picked.update(options)

    kernel, flash.attention_kernel = flash.attention_kernel, Launch()
    tool = Path(triton.__file__).parent / "backends/nvidia/bin/cuobjdump"
    for kind, dtype in (("fp32", torch.float32), ("fp16", torch.float16)):
        flash.attention(*(torch.zeros(1, 64, 64, dtype=dtype) for _ in range(3)))
        constants = {name: picked[name] for name in ("CAUSAL", "M", "N", "D")}
        signature = {name: f"*{kind}" for name in ("q_ptr", "k_ptr", "v_ptr", "out_ptr")}
        signature |= {"t": "i32", "d": "i32", "scale": "fp32"} | dict.fromkeys(constants, "constexpr")
        attrs = {(i,): [["tt.divisibility", 16]] for i in (0, 1, 2, 3, 5)}
        built = compile(ASTSource(fn=kernel, signature=signature, constexprs=constants, attrs=attrs),
                        target=GPUTarget("cuda", 75, 32),
                        options={"num_warps": picked.get("num_warps", 4), "enable_fp_fusion": True})
        with tempfile.NamedTemporaryFile(suffix=".cubin") as cubin:
            cubin.write(built.asm["cubin"])
            cubin.flush()
            usage = subprocess.run([tool, "-res-usage", cubin.name], capture_output=True, text=True, check=True).stdout
        spilled = int(re.search(r"STACK:(\d+)", usage)[1])
        shared = built.metadata.shared
        report(spilled <= 64 and shared <= 65536,
               f"{kind}, tiles of {picked['M']}, {picked.get('num_warps', 4)} warps: {shared} bytes of shared memory, {spilled} bytes spilled")


{"float32": lambda: values(torch.float32, 3e-6), "float16": lambda: values(torch.float16, 2.5e-3),
 "future": future, "running": running, "code": code}[group]()
sys.exit(42 if failed else 0)
