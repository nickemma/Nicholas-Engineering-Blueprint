# 04 Out of pages: evict, and recompute

## The problem

Your engine never runs out of memory, because it lets nobody in who might need too much. A request that may write 200 tokens gets room for 200, and most of them stop after 40. It's the waste from lesson 01, in pages this time.

Airlines know the answer: sell more seats than there are. It works on most days. On the others, somebody has to give up a seat, and you need a rule for who that is.

## The mental model

- **Let requests in by what they need now**, not by what they might need. Then there are more at once, and each step does more.
- **Some day the pages run out** in the middle of an answer. Then take somebody's pages away.
- **Nothing is lost except time.** The request keeps its tokens. Keys and values can be computed again from them, by reading prompt and answer once more. To the engine it looks like a new request with a longer prompt.
- **The oldest must always win.** If the victim is always the one that came last, the oldest is safe, gets done, and makes room. Then the next one is the oldest. That's the whole proof that everybody gets done.

## The pattern

Take a risk that you can undo, and know what undoing costs. Give the rule for the victim an order that no one can jump. Test with so little memory that it happens all the time, because in production it'll happen on your worst day.

## Build it

### Step 1. Who has to go

These are the changes to `py/engine.py`. The engine keeps the old way behind the switch `reserve`, so that you can compare:

<!-- edit: py/engine.py -->
~~~python
from pages import Table
~~~
~~~python
from pages import OutOfPages, Table
~~~

<!-- edit: py/engine.py -->
~~~python
    times: list = field(default_factory=list)  # when each token came
~~~
~~~python
    times: list = field(default_factory=list)  # when each token came
    evicted: int = 0   # how often it lost its pages
~~~

<!-- edit: py/engine.py -->
~~~python
    def __init__(self, model, pool, last=None, budget=64, most=32, static=False, attention=Many):
        self.model, self.pool, self.last, self.attention = model, pool, last, attention
        self.budget, self.most, self.static = budget, most, static
~~~
~~~python
    def __init__(self, model, pool, last=None, budget=64, most=32, static=False, reserve=False, attention=Many):
        self.model, self.pool, self.last, self.attention = model, pool, last, attention
        self.budget, self.most, self.static, self.reserve = budget, most, static, reserve
~~~

<!-- edit: py/engine.py -->
~~~python
        """Pages that it may still ask for."""
        tokens = len(request.prompt) + request.count
        return -(-tokens // self.pool.size) - len(request.table.pages)
~~~
~~~python
        """Pages that it may still ask for, or without `reserve`, that it will ask for soon."""
        size = self.pool.size
        tokens = len(request.prompt) + (request.count if self.reserve else len(request.out) + size)
        return max(0, -(-tokens // size) - len(request.table.pages))
~~~

<!-- edit: py/engine.py -->
~~~python
            if sum(map(self.needs, self.running + self.waiting[:1])) > len(self.pool.free):
                return
            self.running.append(self.waiting.pop(0))
~~~
~~~python
            if self.running and sum(map(self.needs, self.running + self.waiting[:1])) > len(self.pool.free):
                return
            self.running.append(self.waiting.pop(0))

    def evict(self, plan):
        """Take the pages of the request that came last. It keeps its tokens, and waits."""
        victim = self.running.pop()
        victim.table.cut(0)
        plan.pop(victim, None)
        self.waiting.insert(0, victim)
        victim.evicted += 1
~~~

<!-- edit: py/engine.py -->
~~~python
            if new:
                request.table.grow(new)
                plan[request] = new
                left -= new
~~~
~~~python
            while new and request in self.running:
                try:
                    request.table.grow(new)
                    plan[request] = new
                    left -= new
                    break
                except OutOfPages:
                    self.evict(plan)
~~~

- **`needs`** without `reserve`: enough for what the request has already, and for one page more. That page of air makes evictions rare.
- **`evict`** takes the pages of the last in `running`, and puts the request back at the *front* of the queue. It has waited long enough.
- **The loop in `plan`** goes on evicting until there's room. If the request that asks is itself the last, it evicts itself, and the loop ends because it isn't running any more.
- **`plan.pop`:** the victim may already have been given work in this step. That's easy to forget.
- **One request alone** always fits. `add` has checked that, and `admit` lets it in without counting.

### Step 2. The same answers with 15 pages

The check should say how often it happened:

<!-- edit: py/check_engine.py -->
~~~python
          f"{wrong} of {len(load)} answers differ, {len(engine.pool.free)} pages free, {engine.steps} steps")
~~~
~~~python
          f"{wrong} of {len(load)} answers differ, {len(engine.pool.free)} pages free, {engine.steps} steps, {sum(r.evicted for r in load)} evicted")
~~~

<!-- run: .venv/bin/python py/check_engine.py | tee build/evict.txt && ! grep -q "24 pages.* 0 evicted" build/evict.txt -->

~~~bash
./tools/lab .venv/bin/python py/check_engine.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_engine.py
ok   seed 0, 400 pages, budget 64, at most 32: 0 of 40 answers differ, 400 pages free, 151 steps, 0 evicted
ok   seed 1, 100 pages, budget 500, at most 5: 0 of 40 answers differ, 100 pages free, 267 steps, 0 evicted
ok   seed 2, 60 pages, budget 7, at most 32: 0 of 40 answers differ, 60 pages free, 513 steps, 0 evicted
ok   seed 3, 24 pages, budget 64, at most 32: 0 of 40 answers differ, 24 pages free, 532 steps, 6 evicted
ok   seed 4, 15 pages, budget 64, at most 32: 0 of 40 answers differ, 15 pages free, 539 steps, 6 evicted
~~~

Compare the last two lines with lesson 03's. The answers are the same, and there are far fewer steps.

### Step 3. Less and less memory

Add two measurements to `py/load.py`:

<!-- edit: py/load.py -->
~~~python
       load.py --budget      a long prompt arrives while 16 requests are writing
~~~
~~~python
       load.py --budget      a long prompt arrives while 16 requests are writing
       load.py --pages       less and less memory, with and without reserving it
       load.py --long        one long request among 40 short ones, and too little memory
~~~

<!-- edit: py/load.py -->
~~~python
from pages import Pool
~~~
~~~python
from pages import Pool
from tokens import Tokenizer
~~~

<!-- edit: py/load.py -->
~~~python
if __name__ == "__main__":
    {"--batches": batches, "--budget": budget}[sys.argv[1]](stories())
~~~
~~~python
def pages(model):
    # Every answer may have 200 tokens, but it ends with its paragraph.
    newline = Tokenizer(model.settings).number["<0x0A>"]
    print("pages  way         steps  at once  tokens/s  read again  evicted  most for one")
    for number in (256, 128, 64, 32):
        for reserve in (True, False):
            load = [Request(r.prompt, 200) for r in requests()]
            engine = Engine(model, Pool(model, number), last=newline, reserve=reserve)
            seconds, _, _ = run(engine, load)
            needed = sum(len(r.prompt) + len(r.out) - 1 for r in load)
            written = sum(len(r.out) for r in load)
            print(f"{number:5}  {'reserved' if reserve else 'as needed':9} {engine.steps:7} {written / engine.steps:8.1f}"
                  f" {written / seconds:9.0f} {engine.tokens_read / needed - 1:11.1%}"
                  f" {sum(r.evicted for r in load):8} {max(r.evicted for r in load):13}", flush=True)


def long(model):
    long = Request(TEXTS[0][:200], 120)
    load = [Request(t[:8], 120) for t in TEXTS[1:41]]
    load.insert(4, long)
    engine = Engine(model, Pool(model, 48))
    seconds, _, _ = run(engine, load)
    needed = sum(len(r.prompt) + len(r.out) - 1 for r in load)
    done = sorted(load, key=lambda r: r.times[-1]).index(long) + 1
    print(f"{engine.steps} steps, {sum(r.evicted for r in load)} evictions, {engine.tokens_read / needed - 1:.0%} read again")
    print(f"the long request came as number 5, was evicted {long.evicted} times, and was done as number {done} of {len(load)}")


if __name__ == "__main__":
    {"--batches": batches, "--budget": budget, "--pages": pages, "--long": long}[sys.argv[1]](stories())
~~~

In the first, every request may write 200 tokens, but it stops at the end of its paragraph, as real answers do. Predict: how much sooner is the engine done if it doesn't reserve?

<!-- run: .venv/bin/python py/load.py --pages -->

~~~bash
./tools/lab .venv/bin/python py/load.py --pages
~~~

~~~text
$ ./tools/lab .venv/bin/python py/load.py --pages
pages  way         steps  at once  tokens/s  read again  evicted  most for one
  256  reserved      354      9.2      1857        0.0%        0             0
  256  as needed     293     11.1      1773        0.0%        0             0
  128  reserved      539      6.1      1643        0.0%        0             0
  128  as needed     315     10.4      1941        0.0%        0             0
   64  reserved     1062      3.1       973        0.0%        0             0
   64  as needed     441      7.4      1492        0.0%        0             0
   32  reserved     2323      1.4       507        0.0%        0             0
   32  as needed     985      3.3      1071       10.6%       10             1
~~~

PAGESHERE

### Step 4. One long request among short ones

The second measurement is about fairness. One request has a prompt of 200 tokens and 40 others have 8. All of them write 120, and there are 48 pages:

<!-- run: .venv/bin/python py/load.py --long | tee build/long.txt && grep -q "done as number 5 of 41" build/long.txt -->

~~~bash
./tools/lab .venv/bin/python py/load.py --long
~~~

~~~text
$ ./tools/lab .venv/bin/python py/load.py --long
640 steps, 28 evictions, 27% read again
the long request came as number 5, was evicted 1 times, and was done as number 5 of 41
~~~

It came fifth and was done fifth. The memory is far too small, more than a quarter of all tokens are read again, and still the order holds.

## Break it

**Take from the one who has the most.** If you need pages, why not evict the request with the most of them? One eviction, and there's room for a long time:

<!-- edit: py/engine.py -->
~~~python
        victim = self.running.pop()
~~~
~~~python
        victim = max(self.running, key=lambda r: len(r.table.pages))
        self.running.remove(victim)
~~~

<!-- run: .venv/bin/python py/check_engine.py > /dev/null && .venv/bin/python py/load.py --long | tee build/long.txt && ! grep -q "done as number 5 of 41" build/long.txt -->

~~~bash
./tools/lab .venv/bin/python py/check_engine.py | grep -c '^ok'
./tools/lab .venv/bin/python py/load.py --long
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_engine.py | grep -c '^ok'
5
$ ./tools/lab .venv/bin/python py/load.py --long
676 steps, 23 evictions, 43% read again
the long request came as number 5, was evicted 4 times, and was done as number 37 of 41
~~~

Every answer is still right, and no page is lost, so your check has nothing to say. There are even fewer evictions. But the long request pays for all of them. It's thrown out whenever memory is short, and each time it has to read its 200 tokens again. Then it's the biggest again. It came fifth, and almost all the others were done before it.

An average over all requests would hardly show it. In real life, that's the customer with the long document who writes to say that your service hangs every day at ten.

<!-- edit: py/engine.py -->
~~~python
        victim = max(self.running, key=lambda r: len(r.table.pages))
        self.running.remove(victim)
~~~
~~~python
        victim = self.running.pop()
~~~

<!-- run: .venv/bin/python py/load.py --long | grep -q "done as number 5 of 41" -->

## Check it

With 15 pages for up to 32 requests, all answers are still the plain loop's. You know what an eviction costs, and why the order matters.

**Explain it:** Why is it safe to take a request's pages away? What has to be computed again, and what doesn't? Why does everybody get done if the newest is always the victim? Why does the victim go to the front of the queue? What does the extra page in `needs` buy? What would you have to watch to notice the unfair rule in production?

**Read.** Section 4.5 of the [PagedAttention paper](https://arxiv.org/abs/2309.06180), "Scheduling and Preemption". It has a second way: copy the pages to the CPU's memory and back. When would that beat reading the tokens again? Section 7.3 has the measurements.

Next: the other big thing in memory is the weights. Make them a quarter as large, and find out what that costs.
