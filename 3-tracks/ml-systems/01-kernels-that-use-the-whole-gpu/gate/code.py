"""Read the T4's machine code of the kernels, without a GPU.

usage: code.py PTXAS_OUTPUT DISASSEMBLY   (both through c++filt)
"""

import re
import sys

log, code = (open(path).read() for path in sys.argv[1:])
failed = False


def check(ok, what, found):
    global failed
    failed |= not ok
    print(f"{'PASS' if ok else 'FAIL'}  {what}: {found}")


kernels, name = {}, None
for line in code.splitlines():
    if found := re.match(r"\s*\.global\s+(.*)", line):
        name = found[1]
        kernels[name] = []
    elif name and (found := re.search(r"/\*[0-9a-f]{4,}\*/\s+(?:@!?\S+\s+)?([A-Z0-9]+)", line)):
        kernels[name].append(found[1])


def one(part):
    found = [ops for name, ops in kernels.items() if part in name]
    assert len(found) == 1, f"{len(found)} kernels are called {part}"
    return found[0]


spills = [int(n) for n in re.findall(r"(\d+) bytes spill stores", log)]
check(spills and not any(spills), "no kernel spills registers", f"{max(spills, default=0)} bytes at most")

ops = one("matmul_tiled<16>")
loads, adds = ops.count("LDG"), ops.count("FFMA")
check(loads * 8 <= adds, "tiles: at most 1 global load for 8 multiply-adds", f"{loads} for {adds}")

ops = one("matmul_registers<64, 4>")
loads, adds = ops.count("LDS"), ops.count("FFMA")
check(loads * 8 <= adds, "patches: at most 1 shared load for 8 multiply-adds", f"{loads} for {adds}")

# After the barrier that completes a tile, the next tile's loads must start before
# most of the arithmetic, or there's nothing to overlap.
ops = one("matmul_ahead<64, 4>")
ops = ops[ops.index("BAR") + 1 :]
ops = ops[: ops.index("BAR")]
adds = [i for i, op in enumerate(ops) if op == "FFMA"]
loads = [i for i, op in enumerate(ops) if op == "LDG"]
early = sum(i < adds[len(adds) // 4] for i in loads)
check(early == len(loads) > 0, "ahead: every load starts before a quarter of the arithmetic is done",
      f"{early} of {len(loads)}")
sys.exit(42 if failed else 0)
