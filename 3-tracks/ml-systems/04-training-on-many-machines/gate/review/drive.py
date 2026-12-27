"""Run one group of checks on the pull request, on every rank. usage: launch.py 3 drive.py GROUP SEED

Exits with 42 if one fails. A slow disk is simulated by a delay in front of every write.
"""
import json
import os
import random
import sys
import tempfile
import threading
import time
from pathlib import Path

import torch

sys.path.insert(0, "py")
import background  # noqa: E402
import checkpoint  # noqa: E402
from net import Net  # noqa: E402
from parallel import Sharded  # noqa: E402
from ring import Ring  # noqa: E402

group, seed = sys.argv[1], int(sys.argv[2])
rng = random.Random(seed)
ring = Ring(timeout=20)
folder = Path(tempfile.gettempdir()) / f"drive-{group}-{os.environ['PORT']}"
way = Sharded(ring, Net(seed=seed % 1000))
threading.excepthook = lambda _: None  # a thread's own complaint isn't a report
delay = [0.0]


def slow(function):
    def slowed(*arguments, **options):
        time.sleep(delay[0])
        return function(*arguments, **options)
    return slowed


torch.save = slow(torch.save)
background.durable = slow(background.durable)


def finish(ok, what):
    """All ranks fail if one does."""
    flags = torch.zeros(ring.world)
    flags[ring.rank] = not ok
    ring.all_reduce(flags)
    bad = [r for r, flag in enumerate(flags.tolist()) if flag]
    if bad and ring.rank == bad[0]:
        print(what, flush=True)
    sys.stdout.flush()
    if bad:
        time.sleep(0.2)
    os._exit(42 if bad else 0)


def weights(step):
    found = checkpoint.parts(folder / f"step-{step:06}")
    return None if found is None else found[1]["weights"]


def settled(saver):
    saver.wait()
    ring.barrier()
    time.sleep(0.5)  # a note that rank 0 writes late still counts here
    ring.barrier()


def own():
    """A checkpoint holds the weights of its own step, even if the training goes on."""
    way.step(0, 40)
    saver = background.Background(folder, way)
    ring.barrier()
    delay[0] = 0.3
    kept = way.net.flat.detach().clone()
    start = time.perf_counter()
    saver.save(1)
    took = time.perf_counter() - start
    for t in range(1, 4):
        way.step(t, 40)
    settled(saver)
    got = weights(1)
    ok = got is not None and torch.equal(got, kept)
    off = "there's no complete checkpoint" if got is None else f"off by {(got - kept).abs().max():.1e}, after three more steps"
    if took > 0.25:
        ok, off = False, f"save() took {took:.2f} s, so the training had to wait"
    finish(ok, f"the checkpoint of step 1: {off}")


def leftovers():
    """Files of an earlier job with more ranks don't count as finished parts."""
    place = folder / "step-000001"
    if ring.rank == 0:
        place.mkdir(parents=True)
        for r in range(ring.world + 1):
            (place / f"part-{r}").write_bytes(b"left by a job that died")
            (place / f"hash-{r}").write_bytes(b"0" * 64)
    ring.barrier()
    way.step(0, 40)
    saver = background.Background(folder, way)
    ring.barrier()
    delay[0] = 0.0 if ring.rank == 0 else 0.3
    saver.save(1)
    settled(saver)
    got = weights(1)
    finish(got is not None and torch.equal(got, way.net.flat), "the note was written before the other ranks had saved their parts")


def failure():
    """If one rank can't write, somebody has to say so, and the checkpoint must not count."""
    victim, real = rng.randrange(1, ring.world), background.durable
    saver = background.Background(folder, way)
    ring.barrier()

    def full(path, data, step):
        if ring.rank == victim:
            raise OSError(28, "No space left on device")
        real(path, data, step)

    background.durable = full
    try:
        saver.save(1)
        join(saver)
        heard = False
    except Exception:
        heard = True
    counts = (folder / "step-000001/complete.json").exists()
    if ring.rank == victim:
        finish(heard and not counts, f"rank {victim} had no space left, and neither save() nor wait() said so")
    finish(not counts, "a checkpoint with a missing part is marked as complete")


def join(saver):
    """wait(), but not for ever: rank 0 may be looking for a part that never comes."""
    problem = []

    def call():
        try:
            saver.wait()
        except Exception as error:
            problem.append(error)
    t = threading.Thread(target=call, daemon=True)
    t.start()
    t.join(8)
    if problem:
        raise problem[0]


def both():
    """wait() waits for every save, not only for the last one."""
    way.step(0, 40)
    saver = background.Background(folder, way)
    ring.barrier()
    delay[0] = 0.6
    saver.save(1)
    time.sleep(0.05)
    delay[0] = 0.0
    saver.save(2)
    saver.wait()
    missing = [s for s in (1, 2) if ring.rank == 0 and not (folder / f"step-{s:06}/complete.json").exists()]
    finish(not missing, f"wait() returned, and step {missing[0] if missing else 0} isn't complete")


def order():
    """The parts, the note and the real loader fit together, from three ranks to three."""
    for t in range(3):
        way.step(t, 40)
    saver = background.Background(folder, way)
    saver.save(3)
    settled(saver)
    again = Sharded(ring, Net(seed=5))
    step = checkpoint.load(folder, again)
    same = torch.equal(again.net.flat, way.net.flat) and torch.equal(again.adam.v, way.adam.v)
    count = len(json.loads((folder / "step-000003/complete.json").read_text())["parts"])
    finish(step == 3 and same and count == ring.world, "checkpoint.load() doesn't get the state back")


{f.__name__: f for f in (own, leftovers, failure, both, order)}[group]()
