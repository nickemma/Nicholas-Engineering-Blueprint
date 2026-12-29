"""Run one group of checks. usage: check.py GROUP SEED

model, pages, engine, int8, guess or paged. Exits with 42 if a check fails.
"""
import math
import os
import random
import sys
import traceback

import torch

sys.path.insert(0, "py")
torch.set_grad_enabled(False)
group, seed = sys.argv[1], int(sys.argv[2])
rng = random.Random(seed)
torch.manual_seed(seed)


def report(ok, what):
    print(f"{'PASS' if ok else 'FAIL'}  {what}", flush=True)
    if not ok:
        os._exit(42)


def text(length):
    return [rng.randrange(3, 512) for _ in range(length)]


def best(model, prompt, out):
    """Is every token of the answer the model's best one? One pass over everything, without a cache.

    Two scores that are within a thousandth of each other count as equal."""
    from plain import scores_of
    scores = scores_of(model, prompt + out[:-1])[len(prompt) - 1:]
    mine = scores[torch.arange(len(out)), torch.tensor(out)]
    return bool((mine > scores.amax(-1) - 1e-3).all())


def model():
    from model import stories
    from plain import forgetful, plain
    from tokens import Tokenizer
    m = stories()
    words = Tokenizer(m.settings)
    prompt = words.encode("Once upon a time")
    said = words.decode(prompt + plain(m, prompt, 16))
    report(prompt == [1, 403, 407, 261, 378] and said == "Once upon a time, there was a little girl named Lily. She loved to play", f"like llama.cpp: {said}")
    odd = "Zoë paid 5€"
    report(words.decode(words.encode(odd)) == odd, "letters that aren't in the list survive")
    prompts = [text(rng.randrange(2, 90)) for _ in range(4)]
    for loop in (plain, forgetful):
        report(all(best(m, p, loop(m, p, 40)) for p in prompts), f"{loop.__name__}: 40 best tokens for prompts of {', '.join(str(len(p)) for p in prompts)}")


def pages():
    from model import stories
    from pages import OutOfPages, Pool, Table, read
    from plain import scores_of
    m = stories()
    for size in (16, 5):
        number = 400 // size
        pool, worst, full, copies, alive, step = Pool(m, number, size), 0.0, 0, 0, [], 0
        # With some seeds, 250 steps never fill the pool. Then go on until they do.
        while step < 250 or (not (full and copies) and step < 5000):
            step += 1
            if len(alive) < 5:
                alive.append((Table(pool), []))
            table, its = rng.choice(alive)
            action = rng.choices(("read", "fork", "cut", "leave"), (8, 2, 1, 1))[0]
            if action == "read":
                more = text(rng.choice((1, 1, 1, size - 1, size, size + 1, 40)))
                before = list(table.pages), table.length, sorted(pool.free), list(pool.users)
                copies += len(its) % size > 0 and pool.users[table.pages[-1]] > 1
                try:
                    scores = read(m, table, more)
                except OutOfPages:
                    full += 1
                    report(before == (table.pages, table.length, sorted(pool.free), pool.users), "a table that can't grow is left as it was") if full == 1 else None
                    table.cut(0)
                    alive.remove((table, its))
                    continue
                its += more
                worst = max(worst, float((scores - scores_of(m, its)[-len(more):]).abs().max().nan_to_num(nan=math.inf)))
            elif action == "fork" and len(alive) < 9:
                alive.append((table.fork(), list(its)))
            elif action == "cut":
                keep = rng.randint(0, len(its))
                table.cut(keep)
                del its[keep:]
            elif action == "leave":
                table.cut(0)
                alive.remove((table, its))
            if worst > 1e-3:
                break
        for table, _ in alive:
            table.cut(0)
        report(worst < 1e-3 and full and copies, f"pages of {size}: {step} random reads, forks, cuts: scores off by {worst:.1e}, {copies} copies, {full} times full")
        report(sorted(pool.free) == list(range(number)) and not any(pool.users), f"pages of {size}: all {number} pages came back")


def serve(engine, load, together=True):
    """Runs the requests, which come a few at a time, and returns the most tokens of one step."""
    later, most = list(load), 0
    while later or engine.waiting or engine.running:
        for _ in range(rng.choice((0, 1, 6)) if together else 1):
            if later:
                engine.add(later.pop(0))
        if engine.waiting or engine.running:
            before = engine.tokens_read
            engine.step()
            most = max(most, engine.tokens_read - before)
        if engine.steps > 20000:
            report(False, "20,000 steps, and still not done")
    return most


def engine():
    from engine import Engine, Request
    from model import stories
    from pages import Pool
    m = stories()
    for number, size, budget, most in ((300, 16, 64, 32), (18, 16, 40, 12), (40, 7, 9, 32)):
        load = [Request(text(rng.choice((1, size - 1, size, size + 1, 90, 170))), rng.choice((1, 2, 20, 100))) for _ in range(30)]
        e = Engine(m, Pool(m, number, size), budget=budget, most=most)
        widest = serve(e, load)
        wrong = sum(not best(m, r.prompt, r.out) or len(r.out) != r.count for r in load)
        lost = number - len(e.pool.free)
        report(not wrong and not lost and widest <= budget,
               f"{number} pages of {size}: {wrong} of 30 answers wrong, {sum(r.evicted for r in load)} evictions, {lost} pages lost, at most {widest} tokens a step")
    # Dice: the answer mustn't depend on who else is there.
    def rolled():
        return [Request([1] + p, 40, heat=1.0, seed=i) for i, p in enumerate(prompts)]
    prompts = [text(rng.randrange(1, 40)) for _ in range(12)]
    alone, crowd = rolled(), rolled()
    for r in alone:
        serve(Engine(m, Pool(m, 20)), [r])
    serve(Engine(m, Pool(m, 24)), crowd)
    report([r.out for r in alone] == [r.out for r in crowd], "with dice: 12 answers are the same alone and in a crowd")
    # A stop token, and the order.
    r = Request([1], 60, heat=0.0)
    serve(Engine(m, Pool(m, 9)), [r])
    stop = r.out[20]
    again = Request([1], 60)
    e = Engine(m, Pool(m, 9), last=stop)
    serve(e, [again])
    report(again.out == r.out[:r.out.index(stop) + 1] and len(e.pool.free) == 9, "an answer ends with the stop token")
    long = Request(text(200), 100)
    load = [Request(text(8), 100) for _ in range(30)]
    load.insert(3, long)
    e = Engine(m, Pool(m, 40))
    for r in load:
        e.add(r)
    e.run()
    place = sorted(load, key=lambda r: r.times[-1]).index(long) + 1
    report(place <= 8 and sum(r.evicted for r in load) > 0, f"a long request came as number 4 and was done as number {place} of 31")


def int8():
    from int8 import distance, shares, shrink, shrunk
    from model import stories
    from times import times
    w = torch.randn(rng.randrange(20, 60), rng.randrange(70, 200))
    w[3] *= 50
    w[5] = 0
    codes, steps = shrink(w)
    back = codes * steps
    off = ((back - w).abs() / steps).max().item()
    report(codes.dtype == torch.int8 and off < 0.5001, f"no weight of {tuple(w.shape)} is off by more than half a step: {off:.3f}")
    x = torch.randn(w.shape[1])
    for name, way, right in (("floats", w, w), ("bytes", (codes, steps), back)):
        want = right.double() @ x.double()
        error = float((times(way, x) - want).abs().max() / want.abs().max())
        report(error < 1e-5, f"{name}: the kernel is off by {error:.1e}")
    m, texts = stories(), [text(100) for _ in range(6)]
    right = shares(m, texts)
    row, whole = (distance(right, shares(shrunk(m, by, 8), texts)) for by in ("row", "all"))
    report(0 < row.mean() < whole.mean() and row.min() > -1e-5 and row.mean() < 0.01, f"distance on random texts: {row.mean():.4f} with a step per row, {whole.mean():.4f} with one for all")


class Sure:
    """A model that's always sure of its best token. With it, dice have nothing to decide."""

    def __init__(self, m):
        self.m = m

    def __getattr__(self, name):
        return getattr(self.m, name)

    def __call__(self, *a):
        return self.m(*a) * 1e4


def guess():
    from guess import Habits, guessing, rolling, rule
    from model import stories
    from pages import Pool
    from plain import plain
    m = stories()
    prompts = [text(rng.randrange(2, 40)) for _ in range(5)]
    habits = Habits([p + plain(m, p, 60) for p in prompts[:3]] + [text(400)])
    for ahead in (1, 3, 8):
        pool = Pool(m, 12)
        outs = [guessing(m, pool, habits, p, 60, ahead) for p in prompts]
        report(all(best(m, p, o) and len(o) == 60 for p, (o, _) in zip(prompts, outs)) and len(pool.free) == 12,
               f"{ahead} ahead: 5 answers are the model's best, with {sum(r for _, r in outs)} passes for 300 tokens")
    report(sum(r for _, r in outs) < 250, "good guesses save passes")
    worst = 0.0
    for _ in range(50):
        p, q = (torch.softmax(torch.randn(30) * 3, 0).double() for _ in range(2))
        q[rng.randrange(30)] = 0
        q /= q.sum()
        keep, left = rule(p, q)
        worst = max(worst, float((q * keep + (1 - (q * keep).sum()) * left - p).abs().max().nan_to_num(nan=math.inf)))
    report(worst < 1e-6, f"the rule keeps the odds: off by up to {worst:.1e} for 50 random pairs")
    pool, dice = Pool(m, 12), torch.Generator().manual_seed(seed)
    outs = [rolling(Sure(m), pool, habits, p, 60, 4, dice)[0] for p in prompts]
    report(all(best(m, p, o) for p, o in zip(prompts, outs)) and len(pool.free) == 12, "with dice and a model that's sure: 5 answers are its best tokens")


def paged():
    from batch import Many
    from paged import InPlace
    from pages import Pool, Table

    class Shape:
        layers, device, dtype = 1, "cpu", torch.float32

        def __init__(self, kv_heads, d):
            self.kv_heads, self.d = kv_heads, d

    for heads, kv_heads, d, size in ((4, 2, 8, 16), (3, 3, 16, 8), (4, 1, 4, 16)):
        lengths = [1, size, size + 1, rng.randrange(20, 50)]
        pool = Pool(Shape(kv_heads, d), sum(-(-n // size) for n in lengths) + 2, size)
        rng.shuffle(pool.free)
        pool.k.normal_(), pool.v.normal_()
        tables, news = [Table(pool) for _ in lengths], [1, 2, 1, 2]
        for table, length in zip(tables, lengths):
            table.grow(length)
        q = torch.randn(sum(news), heads, d)
        k, v = (torch.randn(sum(news), kv_heads, d) for _ in range(2))
        a, b = (way(tables, news)(0, q, k, v) for way in (Many, InPlace))
        error = float((a - b).abs().max())
        report(error < 1e-5, f"{heads} heads on {kv_heads}, d = {d}, pages of {size}, {', '.join(map(str, lengths))} tokens: off by {error:.1e}")


try:
    {"model": model, "pages": pages, "engine": engine, "int8": int8, "guess": guess, "paged": paged}[group]()
except Exception as error:
    traceback.print_exc()
    report(False, f"{type(error).__name__}: {str(error).splitlines()[0] if str(error) else ''}")
