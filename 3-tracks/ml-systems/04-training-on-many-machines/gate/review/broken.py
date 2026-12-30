"""A saver with one mistake, named by BROKEN, or with none: does the pull request's check notice?"""
import hashlib
import io
import json
import os
import threading
import time
from pathlib import Path

import torch
from checkpoint import durable
from ring import Ring

MISTAKE = os.environ["BROKEN"]


class Background:
    def __init__(self, folder, way):
        self.folder, self.way, self.thread, self.problem = Path(folder), way, None, None
        self.ring = Ring(way.ring.rank, way.ring.world, int(os.environ["PORT"]) + 5, timeout=60)

    def save(self, step):
        self.wait()
        way = self.way
        state = {"weights": way.net.flat[way.mine].detach(), "m": way.adam.m, "v": way.adam.v}
        if MISTAKE != "live":
            state = {name: tensor.clone() for name, tensor in state.items()}
        self.thread = threading.Thread(target=self.write, args=(state, step))
        self.thread.start()

    def write(self, state, step):
        place, problem = self.folder / f"step-{step:06}", None
        time.sleep(0.3)  # a slow disk
        try:
            place.mkdir(parents=True, exist_ok=True)
            buffer = io.BytesIO()
            torch.save(state, buffer)
            if MISTAKE == "early" and self.ring.rank > 0:
                time.sleep(0.2)
            durable(place / f"part-{self.ring.rank}", buffer.getvalue(), step)
            if MISTAKE == "early" and self.ring.rank == 0:
                self.note(place, step)
        except OSError as error:
            problem = error
        flags = torch.zeros(self.ring.world)
        flags[self.ring.rank] = problem is not None
        self.ring.all_reduce(flags)
        if flags.sum() == 0:
            if MISTAKE != "early" and self.ring.rank == 0:
                self.note(place, step)
            self.ring.barrier()
        elif MISTAKE != "silent":
            self.problem = problem or OSError(f"another rank couldn't save step {step}")

    def note(self, place, step):
        while sum(p.suffix != ".tmp" for p in place.glob("part-*")) < self.ring.world:
            time.sleep(0.01)
        hashes = [hashlib.sha256((place / f"part-{r}").read_bytes()).hexdigest() for r in range(self.ring.world)]
        durable(place / "complete.json", json.dumps({"step": step, "parts": hashes}).encode(), step)

    def wait(self):
        if self.thread:
            self.thread.join()
            self.thread = None
        if self.problem:
            problem, self.problem = self.problem, None
            raise problem
