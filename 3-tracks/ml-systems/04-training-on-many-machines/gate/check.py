"""Run one group of checks. usage: check.py GROUP SEED

ring, big and steps run as ranks, under the lab's own launch.py. recover and freeze start
whole jobs themselves. Exits with 42 if a check fails.
"""
import json
import os
import random
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import torch

sys.path.insert(0, "py")
group, seed = sys.argv[1], int(sys.argv[2])
rng = random.Random(seed)
rank = int(os.environ.get("RANK", 0))


def report(ok, what):
    if rank == 0 or not ok:
        print(f"{'PASS' if ok else 'FAIL'}  {what}", flush=True)
    if not ok:
        sys.stdout.flush()
        os._exit(42)  # at once, even if a thread still waits for another rank


def agree(ring, x):
    """Whether all ranks hold the same bits. It uses the lab's ring, which has passed its own check."""
    rows = torch.zeros(ring.world, len(x))
    rows[ring.rank] = x
    ring.all_reduce(rows.view(-1))
    return all(torch.equal(row, rows[0]) for row in rows)


def ring():
    from ring import Ring
    r = Ring(timeout=6)
    P = r.world
    for n in (1, P - 1, P, P + 1, rng.randrange(1000, 9999), rng.randrange(100_000, 300_000)):
        everyone = [torch.randn(n, generator=torch.Generator().manual_seed(seed * 100 + i)) for i in range(P)]
        want, x, before = sum(e.double() for e in everyone), everyone[r.rank].clone(), r.sent
        r.all_reduce(x)
        sent = r.sent - before
        error = (x - want).abs().max().item()
        report(error < 1e-5 and abs(sent - 8 * n * (P - 1) / P) <= 8 * P,
               f"{P} ranks, {n} numbers: error {error:.1e}, {sent} bytes sent")
        report(agree(r, x), f"{P} ranks, {n} numbers: all ranks have the same bits")
        y, at = everyone[r.rank].clone(), r.bounds(everyone[0])
        r.reduce_scatter(y)
        mine = slice(at[r.rank], at[r.rank + 1])
        report(torch.equal(y[mine], x[mine]), f"{P} ranks, {n} numbers: after half the way, a rank's own part is done")


def big():
    from ring import Ring
    r, x = Ring(timeout=6), torch.ones(50_000_000)
    try:
        r.all_reduce(x)
    except OSError as problem:
        report(False, f"{4 * len(x) // 10 ** 6} MB between two ranks: {type(problem).__name__}")
    report(bool((x == 2).all()), f"{4 * len(x) // 10 ** 6} MB between two ranks: done")


class Alone:
    rank, world = 0, 1

    def bounds(self, x):
        return [0, len(x)]

    def all_reduce(self, x):
        pass


def steps():
    from net import Net
    from parallel import WAYS
    from ring import Ring
    r = Ring(timeout=6)
    sizes, size = (rng.randrange(8, 40), rng.randrange(20, 70), rng.randrange(20, 70), 1), rng.randrange(17, 60)
    for name in ("whole", "overlapped", "sharded"):
        serial, net = Net(sizes, seed), Net(sizes, seed)
        one, job = WAYS["whole"](Alone(), serial), WAYS[name](r, net)
        before = r.sent
        try:
            for t in range(12):
                one.step(t, size)
                job.step(t, size)
        except OSError as problem:
            report(False, f"{name}, {r.world} ranks: {type(problem).__name__}")
        sent, error = (r.sent - before) / 12, (net.flat - serial.flat).abs().max().item()
        report(error < 2e-6, f"{name}, {r.world} ranks, layers {sizes}, {size} examples: off by {error:.1e}")
        report(agree(r, net.flat.detach()), f"{name}: all ranks have the same weights")
        whole = 8 * len(net.flat) * (r.world - 1) / r.world
        report(sent < 1.02 * whole + 200, f"{name}: {sent:.0f} bytes a step, {whole:.0f} are needed")
        if name == "sharded":
            report(len(job.adam.m) <= len(net.flat) // r.world + 1, f"sharded: {len(job.adam.m)} of {len(net.flat)} weights have their state here")
    # The last layer's gradient has to leave while the first layer's isn't there yet.
    net, seen = Net(sizes, seed), []
    job, before = WAYS["overlapped"](r, net), r.sent

    def last(_):
        time.sleep(0.5)
        seen.append(r.sent - before)

    net.weights[0].register_post_accumulate_grad_hook(last)
    job.step(0, size)
    report(seen[0] > 0, f"overlapped: {seen[0]} bytes had left before the backward pass ended")


def job(folder, world=3, fault="", program="supervise.py", steps=30, limit=40):
    """Run the lab's training job. Returns its lines."""
    try:
        done = subprocess.run([sys.executable, f"py/{program}", str(world), "py/train.py", str(folder), str(steps), "10"],
                              env=os.environ | {"FAULT": fault}, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=limit)
    except subprocess.TimeoutExpired:
        subprocess.run(["pkill", "-KILL", "-f", str(folder)])
        return ["nothing: it never ended"]
    return done.stdout.splitlines() or [f"nothing: exit {done.returncode}"]


def recover():
    home = Path(tempfile.mkdtemp(dir=os.environ["WORK"]))
    want = job(home / "quiet", program="launch.py")[-1]
    for point in ("part", "hash", "complete", "step"):
        victim = 0 if point == "complete" else rng.randrange(3)
        fault = f"{victim} kill {point} 20"
        got = job(home / point, fault=fault)
        report(got[-1] == want and any("go on after step" in line for line in got), f"FAULT='{fault}': {got[-1]}")
    # One byte of one part of the newest checkpoint.
    newest = home / "quiet/step-000030"
    part = newest / f"part-{rng.randrange(3)}"
    data = bytearray(part.read_bytes())
    data[len(data) // 2] ^= 64
    part.write_bytes(data)
    got = job(home / "quiet", program="launch.py")
    report(got[-1] == want and any("after step 20" in line for line in got), f"a damaged {part.name}: {' / '.join(got)}")
    # A checkpoint of three ranks, taken up by two.
    got = job(home / "quiet", world=2, program="launch.py", steps=40)
    three = job(home / "three", program="launch.py", steps=40)
    loss = [float(line.split()[1].rstrip(",")) for line in (got[-1], three[-1]) if line.startswith("loss")]
    report("2 ranks go on after step 30" in got and len(loss) == 2 and abs(loss[0] - loss[1]) < 1e-4, f"three ranks' checkpoint on two: {' / '.join(got)}")
    report(len(json.loads((home / "quiet/step-000040/complete.json").read_text())["parts"]) == 2, "the new checkpoint has two parts")


def freeze():
    home = Path(tempfile.mkdtemp(dir=os.environ["WORK"]))
    want = job(home / "quiet", program="launch.py")[-1]
    fault = f"{rng.randrange(3)} stop step {rng.randrange(11, 19)}"
    got = job(home / "stop", fault=fault, limit=25)
    report(got[-1] == want, f"FAULT='{fault}': {got[-1]}")


{"ring": ring, "big": big, "steps": steps, "recover": recover, "freeze": freeze}[group]()
sys.stdout.flush()
