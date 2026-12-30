# 03 Batches that change at every step

## The problem

Your loop serves one request, and the next one waits. On a GPU that's a terrible use of the machine. To read one token, it has to bring every weight of the model from memory. To read 32 tokens, it brings them once as well.

So run requests together. The simple way is to collect some, run them side by side until the last one is done, and collect again. But answers have very different lengths. Soon most places in the batch belong to requests that are done, and new ones stand outside and wait. You'll build the version where anyone can join and leave at every step.

## The mental model

- **One step is one pass through the model.** It takes some tokens of some requests and gives each request at most one new token.
- **A request is a list of tokens, of which the model has read some.** While a request is writing, one token is unread, its newest. One that has just come has its whole prompt unread. That's the only difference, so one rule serves both.
- **The batch is chosen again at every step.** Who's done leaves right away, and the next one takes the place.
- **Tokens a step has a limit**, the budget. A long prompt would make one step very long, and everybody who's writing waits for that step. So read long prompts in pieces.

## The pattern

Only `attend` knows which tokens belong together, so mix requests there and nowhere else. Choose the work for one step in one function that you can read in a minute. Then check: the answers are the same as when each request is alone.

## Build it

### Step 1. Attention for a mixed batch

Create `py/batch.py`:

<!-- file: py/batch.py -->
~~~python
"""One forward pass for tokens of many requests."""
import torch
from model import look


class Many:
    """Attention for the newest tokens of several requests. news[i] of them are from tables[i]."""

    def __init__(self, tables, news):
        self.pool = tables[0].pool
        rows, longest, widest = len(tables), max(t.length for t in tables), max(news)
        slots = [t.slots() for t in tables]
        written = torch.cat([s[-n:] for s, n in zip(slots, news)])
        # Every request gets a row, filled up to the longest. Row and column of each new token:
        row = torch.repeat_interleave(torch.arange(rows), torch.tensor(news))
        column = torch.cat([torch.arange(n) for n in news])
        keys = torch.zeros(rows, longest, dtype=torch.long)
        allowed = torch.zeros(rows, 1, widest, longest, dtype=torch.bool)
        for i, (t, s, n) in enumerate(zip(tables, slots, news)):
            keys[i, :t.length] = s
            allowed[i, 0, :n, :t.length] = torch.ones(n, t.length, dtype=torch.bool).tril(t.length - n)
            allowed[i, 0, n:, 0] = True  # rows that nobody reads, but a softmax needs one key
        self.written, self.row, self.column, self.keys, self.allowed = (
            x.to(self.pool.k.device) for x in (written, row, column, keys, allowed))

    def __call__(self, layer, q, k, v):
        all_k, all_v = self.pool.k[layer], self.pool.v[layer]
        all_k[self.written], all_v[self.written] = k, v
        padded = q.new_zeros(len(self.keys), self.allowed.shape[2], *q.shape[1:])
        padded[self.row, self.column] = q
        return look(padded, all_k[self.keys], all_v[self.keys], self.allowed)[self.row, self.column]
~~~

Suppose three requests have 5, 40 and 17 tokens, and bring 1, 1 and 17 new ones. The model gets a flat list of 19 tokens. For the attention, each request becomes a row: `keys` has 3 rows of 40 numbers of slots, and the queries 3 rows of 17. `allowed` says which of these places mean something. The rest is filling.

The filling has slot 0 in it, and that belongs to somebody. `allowed` is the only thing that keeps requests out of each other's memory. Remember that for later.

### Step 2. The engine

Create `py/engine.py`:

<!-- file: py/engine.py -->
~~~python
"""Many requests at once, in batches that change at every step."""
import time
from dataclasses import dataclass, field

import torch
from batch import Many
from pages import Table


@dataclass(eq=False)
class Request:
    prompt: list
    count: int         # the most tokens it may get
    heat: float = 0.0  # 0 takes the best token, 1 rolls dice with the model's own shares
    seed: int = 0
    out: list = field(default_factory=list)
    times: list = field(default_factory=list)  # when each token came

    def unread(self):
        """Tokens that the model has to read before this request can go on."""
        return (self.prompt + self.out)[self.table.length:]


class Engine:
    def __init__(self, model, pool, last=None, budget=64, most=32, static=False, attention=Many):
        self.model, self.pool, self.last, self.attention = model, pool, last, attention
        self.budget, self.most, self.static = budget, most, static
        self.waiting, self.running = [], []
        self.steps = self.tokens_read = 0

    def add(self, request):
        pages = -(-(len(request.prompt) + request.count) // self.pool.size)
        if pages > len(self.pool.users):
            raise ValueError(f"the request may need {pages} pages, and there are {len(self.pool.users)}")
        request.table = Table(self.pool)
        request.dice = torch.Generator().manual_seed(request.seed)
        self.waiting.append(request)

    def needs(self, request):
        """Pages that it may still ask for."""
        tokens = len(request.prompt) + request.count
        return -(-tokens // self.pool.size) - len(request.table.pages)

    def admit(self):
        if self.static and self.running:
            return
        while self.waiting and len(self.running) < self.most:
            if sum(map(self.needs, self.running + self.waiting[:1])) > len(self.pool.free):
                return
            self.running.append(self.waiting.pop(0))

    def plan(self):
        """Which requests read in this step, and how many tokens each."""
        self.admit()
        plan, left = {}, self.budget
        # First those that are writing. They have one unread token, their newest.
        for request in sorted(self.running, key=lambda r: len(r.unread()) > 1):
            new = min(len(request.unread()), left)
            if new:
                request.table.grow(new)
                plan[request] = new
                left -= new
        return plan

    def step(self):
        plan = self.plan()
        tokens, positions, ends = [], [], []
        for request, new in plan.items():
            start = request.table.length - new
            tokens += (request.prompt + request.out)[start:start + new]
            positions += range(start, start + new)
            ends.append(len(tokens) - 1)
        attend = self.attention([r.table for r in plan], list(plan.values()))
        scores = self.model(torch.tensor(tokens), torch.tensor(positions), attend)[ends].cpu()
        self.steps += 1
        self.tokens_read += len(tokens)
        for request, its_scores in zip(plan, scores):
            if not request.unread():
                self.give(request, choose(its_scores, request))

    def give(self, request, token):
        request.out.append(token)
        request.times.append(time.perf_counter())
        if token == self.last or len(request.out) == request.count:
            self.running.remove(request)
            request.table.cut(0)

    def run(self):
        while self.waiting or self.running:
            self.step()


def choose(scores, request):
    if request.heat == 0:
        return int(scores.argmax())
    return int(torch.multinomial(torch.softmax(scores.float() / request.heat, 0), 1, generator=request.dice))
~~~

- **`plan`** is the heart. The writers come first, with one token each, and the rest of the budget goes to prompts, oldest first.
- **`needs`** counts the pages that a request may still ask for, up to its limit. `admit` lets the next one in only if there are enough for everybody. So nobody can ever run out of pages. That's safe, and wasteful in the way that `waste.py` showed: lesson 04 changes it.
- **`step`** never asks whether a request is reading or writing. If nothing is unread after the pass, there's a new token.
- **`dice`:** each request has its own random numbers. With one generator for all, a request's answer would depend on who else is in the batch.

### Step 3. Is it the same?

You need texts to work with, and you have a model that writes them. Create `py/write_stories.py`:

<!-- file: py/write_stories.py -->
~~~python
"""Let the model write 256 stories: the texts that later lessons work with."""
import json
import time

import torch
from engine import Engine, Request
from model import stories
from pages import Pool
from tokens import Tokenizer

torch.set_grad_enabled(False)
model = stories()
words = Tokenizer(model.settings)
engine = Engine(model, Pool(model, 32 * 17))
requests = [Request([words.first], 256, heat=1.0, seed=seed) for seed in range(256)]
begin = time.perf_counter()
for request in requests:
    engine.add(request)
engine.run()
seconds = time.perf_counter() - begin
with open("build/stories.json", "w") as file:
    json.dump([r.prompt + r.out for r in requests], file)
print(f"{len(requests)} texts of 256 tokens in {seconds:.0f} s, {engine.steps} steps")
print(words.decode(requests[1].out)[:240])
~~~

<!-- run: .venv/bin/python py/write_stories.py -->

~~~bash
./tools/lab .venv/bin/python py/write_stories.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/write_stories.py
256 texts of 256 tokens in 23 s, 2048 steps
Once upon a time, there was a serious sunny day and many little girl named Lily. She loved to play with her toys and play with her. One day, Lily and her owner went to play outside in the sun. They saw a bird outside and asked if she could
~~~

With `heat=1.0` it no longer takes the best token, but rolls dice, so every story is different, and stranger. Now the check, `py/check_engine.py`:

<!-- file: py/check_engine.py -->
~~~python
"""Does the engine write what the plain loop writes, and does every page come back?"""
import json
import random
import sys

import torch
from engine import Engine, Request
from model import stories
from pages import Pool
from plain import plain

torch.set_grad_enabled(False)
TEXTS = json.load(open("build/stories.json"))


def requests(rng, number=40):
    texts = rng.sample(TEXTS, number)
    return [Request(t[:rng.choice((1, 5, 15, 16, 17, 60, 200))], rng.choice((1, 2, 30, 100))) for t in texts]


def check(model, seed, pages, budget, most):
    rng = random.Random(seed)
    load = requests(rng)
    engine = Engine(model, Pool(model, pages), budget=budget, most=most)
    later = list(load)
    while later or engine.waiting or engine.running:
        for _ in range(rng.choice((0, 0, 1, 5))):  # they come while others are being served
            if later:
                engine.add(later.pop(0))
        if engine.waiting or engine.running:
            engine.step()
    wrong = sum(r.out != plain(model, r.prompt, r.count) for r in load)
    home = sorted(engine.pool.free) == list(range(pages))
    ok = wrong == 0 and home
    print("ok  " if ok else "FAIL", f"seed {seed}, {pages} pages, budget {budget}, at most {most}:",
          f"{wrong} of {len(load)} answers differ, {len(engine.pool.free)} pages free, {engine.steps} steps")
    return ok


if __name__ == "__main__":
    model = stories()
    cases = (400, 64, 32), (100, 500, 5), (60, 7, 32), (24, 64, 32), (15, 64, 32)
    results = [check(model, seed, *case) for seed, case in enumerate(cases)]
    sys.exit(not all(results))
~~~

<!-- run: .venv/bin/python py/check_engine.py -->

~~~bash
./tools/lab .venv/bin/python py/check_engine.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_engine.py
ok   seed 0, 400 pages, budget 64, at most 32: 0 of 40 answers differ, 400 pages free, 151 steps
ok   seed 1, 100 pages, budget 500, at most 5: 0 of 40 answers differ, 100 pages free, 267 steps
ok   seed 2, 60 pages, budget 7, at most 32: 0 of 40 answers differ, 60 pages free, 513 steps
ok   seed 3, 24 pages, budget 64, at most 32: 0 of 40 answers differ, 24 pages free, 750 steps
ok   seed 4, 15 pages, budget 64, at most 32: 0 of 40 answers differ, 15 pages free, 739 steps
~~~

Requests come at random moments, with prompts from 1 to 200 tokens, and the engine has much memory or little, a big budget or a tiny one. All 200 answers are the plain loop's.

### Step 4. What does it bring?

Create `py/load.py`:

<!-- file: py/load.py -->
~~~python
"""How long do 64 requests take, and how long does each of them wait?

usage: load.py --batches     one by one, in fixed batches, and in batches that change
       load.py --budget      a long prompt arrives while 16 requests are writing
"""
import json
import random
import statistics
import sys
import time

import torch
from engine import Engine, Request
from model import stories
from pages import Pool

torch.set_grad_enabled(False)
TEXTS = json.load(open("build/stories.json"))


def requests(number=64):
    rng = random.Random(5)
    return [Request(t[:rng.choice((8, 16, 32, 64, 128, 200))], rng.choice((4, 8, 30, 120))) for t in TEXTS[:number]]


def run(engine, load):
    begin = time.perf_counter()
    for request in load:
        engine.add(request)
    engine.run()
    seconds = time.perf_counter() - begin
    first = [(r.times[0] - begin) * 1e3 for r in load]
    return seconds, statistics.median(first), max(first)


def batches(model):
    print("                 steps  tokens a step  tokens/s  first token: median   last")
    for name, options in (("one by one", {"most": 1}), ("fixed", {"static": True}), ("changing", {})):
        engine, load = Engine(model, Pool(model, 400), **options), requests()
        seconds, median, worst = run(engine, load)
        written = sum(len(r.out) for r in load)
        print(f"{name:15} {engine.steps:6} {engine.tokens_read / engine.steps:14.1f} {written / seconds:9.0f}"
              f" {median:16.0f} ms {worst:6.0f} ms", flush=True)


def budget(model):
    print("budget  between two tokens: median   longest   first token of the long prompt")
    for tokens in (32, 64, 256, 4096):
        engine = Engine(model, Pool(model, 400), budget=tokens)
        writers = [Request(t[:8], 200) for t in TEXTS[:16]]
        for request in writers:
            engine.add(request)
        for _ in range(50):
            engine.step()
        long = Request(sum(TEXTS[20:24], [])[:1000], 20)
        begin = time.perf_counter()
        engine.add(long)
        engine.run()
        gaps = [(b - a) * 1e3 for r in writers for a, b in zip(r.times, r.times[1:])]
        print(f"{tokens:6} {statistics.median(gaps):25.1f} ms {max(gaps):6.0f} ms {(long.times[0] - begin) * 1e3:28.0f} ms", flush=True)


if __name__ == "__main__":
    {"--batches": batches, "--budget": budget}[sys.argv[1]](stories())
~~~

Predict first. In the fixed batches, a place stays empty from the moment its request is done until the longest one is. The answers have 4, 8, 30 or 120 tokens. What share of the places is in use, on average?

<!-- run: .venv/bin/python py/load.py --batches -->

~~~bash
./tools/lab .venv/bin/python py/load.py --batches
~~~

~~~text
$ ./tools/lab .venv/bin/python py/load.py --batches
                 steps  tokens a step  tokens/s  first token: median   last
one by one        1908            3.1       387             2511 ms   4781 ms
fixed              299           20.0      1213              475 ms   1091 ms
changing           198           30.2      1407              275 ms    900 ms
~~~

BATCHESHERE

### Step 5. Long prompts in pieces

Sixteen requests are writing, when somebody sends a prompt with 1,000 tokens:

<!-- run: .venv/bin/python py/load.py --budget -->

~~~bash
./tools/lab .venv/bin/python py/load.py --budget
~~~

~~~text
$ ./tools/lab .venv/bin/python py/load.py --budget
budget  between two tokens: median   longest   first token of the long prompt
    32                       6.3 ms     36 ms                         1258 ms
    64                       5.3 ms     49 ms                          545 ms
   256                       4.4 ms    142 ms                          392 ms
  4096                       4.0 ms    600 ms                          596 ms
~~~

BUDGETHERE

## Break it

**Trust the filling.** While everybody is writing, each request brings one token, and may look at everything that it has. Then a mask seems pointless, so start with one that allows everything:

<!-- edit: py/batch.py -->
~~~python
        allowed = torch.zeros(rows, 1, widest, longest, dtype=torch.bool)
~~~
~~~python
        allowed = torch.ones(rows, 1, widest, longest, dtype=torch.bool)
~~~

<!-- run: ! .venv/bin/python py/check_engine.py -->

~~~bash
./tools/lab .venv/bin/python py/check_engine.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_engine.py
FAIL seed 0, 400 pages, budget 64, at most 32: 23 of 40 answers differ, 400 pages free, 151 steps
FAIL seed 1, 100 pages, budget 500, at most 5: 31 of 40 answers differ, 100 pages free, 267 steps
FAIL seed 2, 60 pages, budget 7, at most 32: 24 of 40 answers differ, 60 pages free, 513 steps
FAIL seed 3, 24 pages, budget 64, at most 32: 24 of 40 answers differ, 24 pages free, 750 steps
FAIL seed 4, 15 pages, budget 64, at most 32: 14 of 40 answers differ, 15 pages free, 739 steps
exit 1
~~~

A short request now looks at its filling too. All of it is slot 0, the first token in page 0, and that's from another request. The answers are still stories. But what one user gets now depends on what another one wrote. In a service with real customers, that's not a quality problem. It's a leak.

And look at which answers are still right: the longest request in a batch has no filling. If you test one request alone, there's nothing to see at all.

<!-- edit: py/batch.py -->
~~~python
        allowed = torch.ones(rows, 1, widest, longest, dtype=torch.bool)
~~~
~~~python
        allowed = torch.zeros(rows, 1, widest, longest, dtype=torch.bool)
~~~

<!-- run: .venv/bin/python py/check_engine.py -->

## Check it

200 answers from the engine agree with the plain loop's, and you have measured what a changing batch and a budget are worth.

**Explain it:** Why does the engine treat a prompt and an answer in the same way? Why do places in a fixed batch stay empty? What does the budget protect, and whom does it cost something? Why does each request need its own dice? What keeps one request from reading another one's memory?

**Read.** [*Orca: A Distributed Serving System for Transformer-Based Generative Models*](https://www.usenix.org/conference/osdi22/presentation/yu), section 3. The paper that brought both ideas: choosing the batch anew at each step, and mixing requests everywhere except in the attention. Find `plan` and `Many` in it.

Next: stop reserving memory for answers that never get that long, and deal with the day when it runs out.
