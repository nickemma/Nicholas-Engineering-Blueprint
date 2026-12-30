"""Does the block calculate while the next tiles are on their way? Read it in the T4's code.

usage: overlap.py PTXAS_OUTPUT DISASSEMBLY
"""

import re
import sys

log, code = (open(path).read() for path in sys.argv[1:])
registers, shared = map(int, re.search(r"Used (\d+) registers.* (\d+) bytes smem", log).groups())
spilled = int(re.search(r"(\d+) bytes spill stores", log)[1])
fits = min(65536 // (registers * 256), 65536 // shared)
print(f"      {registers} registers, {shared} bytes of shared memory, {spilled} bytes spilled: {fits} blocks fit on an SM")

ops = re.findall(r"/\*[0-9a-f]{4,}\*/\s+(?:@!?\S+\s+)?(LDG|STS|BAR|FFMA|HFMA2)\b", code)
adds = [i for i, op in enumerate(ops) if op in ("FFMA", "HFMA2")]
# The instructions of one step: from the last barrier before the arithmetic to its end.
start = max(i for i in range(adds[0]) if ops[i] == "BAR")
quarter = adds[len(adds) // 4]
loads = sum(op == "LDG" for op in ops[start:quarter])
stores = sum(op == "STS" for op in ops[start : adds[0]])
if spilled or fits < 2:
    print("      too much for one block")
    sys.exit(42)
if stores:
    print(f"      {stores} stores into shared memory come between the barrier and the first multiply-add.")
    print("      Each needs a number that's still on its way, so the arithmetic waits for the loads.")
    sys.exit(42)
if loads < 16:
    print(f"      only {loads} loads start before a quarter of the arithmetic is done")
    sys.exit(42)
print(f"      {loads} loads start early, and nothing waits for them")
