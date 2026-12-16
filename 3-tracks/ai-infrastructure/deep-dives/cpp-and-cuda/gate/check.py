"""Build an RMSNorm operator's CPU source and check it against a float64 reference.

Usage: check.py SOURCE.cpp BUILD_DIR
Exit 0 if every check passes, 42 if any fails, anything else if it can't run.
"""
import sys
from pathlib import Path

import torch
from torch.utils.cpp_extension import load

DTYPES = (torch.float32, torch.float16, torch.bfloat16)
SHAPES = ((1, 1), (3, 7), (4, 64), (2, 5, 4096), (64, 8192), (2, 3, 4, 128))


def reference(x, w, eps):
    xd, wd = x.double(), w.double()
    return (xd / torch.sqrt(xd.pow(2).mean(dim=-1, keepdim=True) + eps) * wd).to(x.dtype)


def layouts(shape, dtype):
    """One logical shape in four memory layouts. Cast first, then slice:
    .to() on a tensor with gaps returns a packed copy."""
    x = (torch.randn(shape) * 4).to(dtype)
    yield "row-major", x
    yield "column-major", x.mT.contiguous().mT
    yield "every other", torch.randn(*shape[:-1], 2 * shape[-1]).to(dtype)[..., ::2]
    yield "offset", torch.randn(shape[0] + 1, *shape[1:]).to(dtype)[1:]


class Checks:
    def __init__(self):
        self.failed = 0

    def expect(self, ok, what):
        if not ok:
            self.failed += 1
            print(f"FAIL {what}")
        return ok

    def raises(self, call, what):
        try:
            call()
        except RuntimeError:  # TORCH_CHECK; NotImplementedError is a subclass
            return True
        return self.expect(False, f"{what}: no error raised")


def main():
    source, build = Path(sys.argv[1]).resolve(), Path(sys.argv[2])
    build.mkdir(parents=True, exist_ok=True)
    load(name="lab_ops", sources=[str(source)], build_directory=str(build),
         extra_cflags=["-O2"], is_python_module=False)
    op = torch.ops.lab.rms_norm
    c = Checks()
    torch.manual_seed(1234)

    cases = 0
    for dtype in DTYPES:
        for shape in SHAPES:
            w = torch.randn(shape[-1]).to(dtype)
            for layout, x in layouts(shape, dtype):
                before = x.clone()
                for eps in (1e-5, 1e-6):
                    cases += 1
                    y = op(x, w, eps)
                    name = f"{str(dtype)[6:]} {shape} {layout} eps={eps}"
                    if not c.expect(y.shape == x.shape and y.dtype == x.dtype, f"{name}: shape or dtype"):
                        continue
                    try:
                        torch.testing.assert_close(y, reference(x, w, eps))
                    except AssertionError as err:
                        c.expect(False, f"{name}: {str(err).splitlines()[2].strip()}")
                c.expect(torch.equal(x, before), f"{str(dtype)[6:]} {shape} {layout}: input changed")
    print(f"values: {cases} cases across {len(DTYPES)} dtypes, {len(SHAPES)} shapes, 4 layouts, 2 eps")

    x, w = torch.randn(16, 256), torch.randn(256)
    y = op(x, w, 1e-5)
    c.expect(y.data_ptr() != x.data_ptr(), "output aliases the input")
    zeros = op(torch.zeros(2, 64), torch.ones(64), 1e-5)
    c.expect(bool((zeros == 0).all()), "an all-zero row must give zeros, not NaN")
    empty = op(torch.randn(0, 64), torch.randn(64), 1e-5)
    c.expect(empty.shape == (0, 64), "zero rows must give an empty (0, 64) result")
    big = torch.randn(512, 1024)
    torch.set_num_threads(1)
    one = op(big, torch.ones(1024), 1e-5)
    torch.set_num_threads(4)
    c.expect(torch.equal(one, op(big, torch.ones(1024), 1e-5)), "1 and 4 threads differ")
    print("edges: no aliasing, all-zero rows, zero rows, same result on 1 and 4 threads")

    c.raises(lambda: op(torch.randn(2, 8), torch.randn(7), 1e-5), "w shorter than a row")
    c.raises(lambda: op(torch.randn(2, 8), torch.randn(2, 8), 1e-5), "2-D w")
    c.raises(lambda: op(torch.randn(2, 8), torch.randn(8).double(), 1e-5), "w dtype differs")
    c.raises(lambda: op(torch.randn(2, 0), torch.randn(0), 1e-5), "empty rows")
    c.raises(lambda: op(torch.ones(2, 8, dtype=torch.int64), torch.ones(8, dtype=torch.int64), 1e-5), "integer x")
    c.raises(lambda: op(torch.randn(2, 8), torch.randn(8), -1.0), "negative eps")
    print("errors: 6 bad calls raise RuntimeError")

    if c.failed:
        print(f"{c.failed} checks failed")
        return 42
    return 0


if __name__ == "__main__":
    sys.exit(main())
