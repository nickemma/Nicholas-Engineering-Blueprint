"""Run one group of checks on the pull request. usage: drive.py GROUP SEED

Exits with 42 if one fails.
"""
import os
import random
import sys

import torch

sys.path.insert(0, "py")
from engine import Engine, Request  # noqa: E402
from model import stories  # noqa: E402
from pages import Pool  # noqa: E402
from plain import scores_of  # noqa: E402
from remember import Remembering  # noqa: E402

torch.set_grad_enabled(False)
group, seed = sys.argv[1], int(sys.argv[2])
rng, model, SIZE = random.Random(seed), stories(), 16


def text(length):
    return [rng.randrange(3, 512) for _ in range(length)]


def finish(ok, what=""):
    if not ok:
        print(what, flush=True)
    sys.stdout.flush()
    os._exit(0 if ok else 42)


def right(r):
    """Is every token the model's best one? Without any cache."""
    scores = scores_of(model, (r.prompt + r.out)[:-1])[len(r.prompt) - 1:]
    return bool((scores[torch.arange(len(r.out)), torch.tensor(r.out)] > scores.amax(-1) - 1e-3).all())


def run(engine, *requests, steps=1500):
    for r in requests:
        engine.add(r)
    end = engine.steps + steps
    while engine.waiting or engine.running:
        if engine.steps >= end:
            finish(False, f"not done after {steps} steps")
        engine.step()


def beginnings():
    """The same page after another beginning isn't the same page."""
    engine, page = Remembering(model, Pool(model, 200)), text(SIZE)
    wrong = 0
    for _ in range(4):
        # A first request that begins with the page, and one that has it second.
        a, b = Request(page + text(3), 20), Request(text(SIZE), 20)
        run(engine, a), run(engine, b)
        c = Request(b.prompt + page + text(3), 20)
        run(engine, c)
        wrong += not right(c)
    finish(wrong == 0, f"{wrong} of 4 answers are wrong: they reused a page that had come after another text")


def whole():
    """A prompt that is known to its last token still gets an answer."""
    engine, prompt = Remembering(model, Pool(model, 60)), text(SIZE * rng.randrange(1, 4))
    a, b = Request(prompt, 5), Request(prompt, 5)
    run(engine, a, steps=300), run(engine, b, steps=300)
    finish(a.out == b.out, "the second answer is different")


def unread():
    """An answer's last token was written, but never read."""
    wrong = 0
    for _ in range(6):
        engine = Remembering(model, Pool(model, 60))
        prompt = text(rng.randrange(5, 30))
        first = Request(prompt, 4 * SIZE - len(prompt))
        run(engine, first)
        then = Request(first.prompt + first.out + text(3), 20)
        run(engine, then)
        wrong += not right(then)
    finish(wrong == 0, f"{wrong} of 6 conversations go on wrong: a page had a place that was never filled")


def memory():
    """What's remembered must never cost a running request its place."""
    asked, took = [text(rng.choice((20, 40))) for _ in range(30)], []
    for kind in (Engine, Remembering):
        engine = kind(model, Pool(model, 30))
        try:
            for i in range(0, 30, 10):
                requests = [Request(p, 60) for p in asked[i:i + 10]]
                run(engine, *requests)
                took.append(sum(r.evicted for r in requests))
        except Exception as error:
            finish(False, f"{kind.__name__} with 30 pages: {type(error).__name__}: {error}")
        took.append(engine.steps)
    before, after = took[:4], took[4:]
    finish(sum(after[:3]) <= sum(before[:3]) + 3 and after[3] <= 1.15 * before[3],
           f"30 requests, 30 pages: {before[3]} steps and {sum(before[:3])} evictions without memories, {after[3]} and {sum(after[:3])} with them")


def saves():
    """The point of it all, and every page comes back."""
    engine, beginning = Remembering(model, Pool(model, 100)), text(150)
    load = [Request(beginning + text(6), 5) for _ in range(10)]
    run(engine, load[0]), run(engine, *load[1:])
    engine.forget_all()
    needed = sum(len(r.prompt) + len(r.out) - 1 for r in load)
    ok = engine.tokens_read < needed / 2 and len(engine.pool.free) == 100 and all(map(right, load))
    finish(ok, f"read {engine.tokens_read} of {needed} tokens, {len(engine.pool.free)} of 100 pages free")


{f.__name__: f for f in (beginnings, whole, unread, memory, saves)}[group]()
