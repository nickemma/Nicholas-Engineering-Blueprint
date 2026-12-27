# 02 Pages and a page table

## The problem

The waste comes from one wish: each request's keys and values should lie in one piece. An operating system had the same problem with programs, and solved it 60 years ago. It cuts memory into pages of one size, and gives each program a table that says which pages are its own. The program sees one piece. The memory is a patchwork.

You'll do the same for keys and values. As a bonus, two requests with the same beginning can use the same pages.

## The mental model

- **A pool** is all the memory, taken once, cut into pages of 16 tokens. A list says which pages are free.
- **A table** belongs to a request: its pages, in the order of its tokens. Token *t* is in page `table[t // 16]`, at place `t % 16`.
- **Any free page will do.** So memory can't fall to pieces, and at most one page per request is partly empty.
- **Pages can have several users.** Count them. A page is free when the count is zero, and not before.
- **Never write in a page that somebody else reads.** Copy it first. That's copy-on-write, as in `fork()`.

## The pattern

Keep all the counting in one place. Make each operation do everything or nothing: if there aren't enough pages, say so before you've taken the first. Test with random operations against a version that has no pages at all.

## Build it

### Step 1. The pool and the tables

Create `py/pages.py`:

<!-- file: py/pages.py -->
~~~python
"""Keys and values in pages, and a table for each request that says which pages are its own."""
import torch
from model import look


class OutOfPages(Exception):
    pass


class Pool:
    """All the memory for keys and values, taken once."""

    def __init__(self, model, pages, size=16):
        self.size = size
        shape = (model.layers, pages * size, model.kv_heads, model.d)
        self.k, self.v = (torch.zeros(shape, dtype=model.dtype, device=model.device) for _ in range(2))
        self.free = list(reversed(range(pages)))
        self.users = [0] * pages

    def take(self):
        page = self.free.pop()
        self.users[page] = 1
        return page

    def share(self, page):
        self.users[page] += 1

    def give_back(self, page):
        self.users[page] -= 1
        if self.users[page] == 0:
            self.free.append(page)


class Table:
    """The pages of one request, in the order of its tokens."""

    def __init__(self, pool):
        self.pool, self.pages, self.length = pool, [], 0

    def grow(self, new):
        """Make room for so many more tokens, or raise OutOfPages and change nothing."""
        pool, size = self.pool, self.pool.size
        more = max(0, -(-(self.length + new) // size) - len(self.pages))
        # Only the page that we're going to write in has to be ours alone.
        copy = new > 0 and self.length % size > 0 and pool.users[self.pages[self.length // size]] > 1
        if more + copy > len(pool.free):
            raise OutOfPages
        if copy:
            old, mine = self.pages[self.length // size], pool.take()
            for x in (pool.k, pool.v):
                x[:, mine * size:(mine + 1) * size] = x[:, old * size:(old + 1) * size]
            pool.give_back(old)
            self.pages[self.length // size] = mine
        self.pages += [pool.take() for _ in range(more)]
        self.length += new

    def hold(self, tokens):
        """Take the pages for so many tokens now, before there are any."""
        self.grow(tokens)
        self.length = 0

    def slots(self):
        """Where each token's keys and values are in the pool."""
        size = self.pool.size
        starts = torch.tensor(self.pages, dtype=torch.long)[:, None] * size
        return (starts + torch.arange(size)).flatten()[:self.length]

    def fork(self):
        """A second request that begins with the same tokens."""
        twin = Table(self.pool)
        twin.pages, twin.length = list(self.pages), self.length
        for page in self.pages:
            self.pool.share(page)
        return twin

    def cut(self, length):
        """Forget all tokens after the first `length`."""
        keep = -(-length // self.pool.size)
        for page in self.pages[keep:]:
            self.pool.give_back(page)
        del self.pages[keep:]
        self.length = length


class One:
    """Attention for the newest tokens of one request."""

    def __init__(self, table, new):
        self.pool, self.slots, self.new = table.pool, table.slots(), new
        self.allowed = torch.ones(new, table.length, dtype=torch.bool).tril(table.length - new)

    def __call__(self, layer, q, k, v):
        all_k, all_v = self.pool.k[layer], self.pool.v[layer]
        all_k[self.slots[-self.new:]], all_v[self.slots[-self.new:]] = k, v
        return look(q, all_k[self.slots], all_v[self.slots], self.allowed)


def read(model, table, tokens):
    """Read more tokens of one request. Returns the scores after each of them."""
    start = table.length
    table.grow(len(tokens))
    positions = torch.arange(start, table.length)
    return model(torch.tensor(tokens), positions, One(table, len(tokens)))
~~~

- **`grow`** works out what it needs, including the copy, and only then takes something. A caller that catches `OutOfPages` finds everything as it was.
- **When to copy:** only if the next token goes into a page that's partly full and has other users. Full pages are never written again, so they can be shared for ever.
- **`hold`** takes pages in advance. Lesson 03 needs it, and lesson 04 gets rid of it.
- **`One`** is the `attend` for one request. Its line with `look` first *copies* the request's keys and values out of the pages into one piece, for each layer and step. It's correct, and it's what lesson 07's kernel will save.

### Step 2. Check it with random operations

Create `py/check_pages.py`. Six requests at a time read their texts in pieces of random length. In between, some are forked, some forget their last tokens, and some leave:

<!-- file: py/check_pages.py -->
~~~python
"""Random reads, forks, cuts and goodbyes, against a cache without pages."""
import random
import sys

import torch
from model import stories
from pages import OutOfPages, Pool, Table, read
from plain import scores_of

torch.set_grad_enabled(False)
model = stories()


def check(seed, pages=40, size=16):
    rng = random.Random(seed)
    pool = Pool(model, pages, size)
    alive, seen = [], dict.fromkeys(("read", "fork", "cut", "leave", "full", "copies"), 0)
    apart, most_shared = [], 0

    def new():
        return Table(pool), []

    for _ in range(300):
        while len(alive) < 6:
            alive.append(new())
        table, text = rng.choice(alive)
        action = rng.choices(("read", "fork", "cut", "leave"), (8, 1, 1, 1))[0]
        if action == "read":
            more = [rng.randrange(3, 512) for _ in range(rng.choice((1, 1, 1, 2, 15, 16, 17, 40)))]
            before = list(table.pages), table.length, list(pool.free)
            shared = pool.users[table.pages[-1]] > 1 if table.length % size else False
            try:
                scores = read(model, table, more)
            except OutOfPages:
                assert before == (table.pages, table.length, pool.free), "a failed read changed something"
                action = "full"
                alive.remove((table, text))
                table.cut(0)
            else:
                text += more
                seen["copies"] += shared
                right = scores_of(model, text)[-len(more):]
                apart.append((scores - right).abs().max())
        elif action == "fork" and len(alive) < 9:
            alive.append((table.fork(), list(text)))
        elif action == "cut":
            keep = rng.randint(0, len(text))
            table.cut(keep)
            del text[keep:]
        elif action == "leave":
            alive.remove((table, text))
            table.cut(0)
        seen[action] += 1
        most_shared = max(most_shared, sum(n > 1 for n in pool.users))
        held = sum(-(-t.length // size) for t, _ in alive)
        assert sum(pool.users) == held, "the counts don't match the tables"
        assert len(pool.free) == sum(n == 0 for n in pool.users), "the free list doesn't match the counts"
    for table, _ in alive:
        table.cut(0)
    worst = torch.stack(apart).max()
    ok = worst < 1e-3 and sorted(pool.free) == list(range(pages))
    print("ok  " if ok else "FAIL", f"seed {seed}: scores differ by {worst:.1e}, {len(pool.free)} of {pages} pages free,",
          f"up to {most_shared} shared;", ", ".join(f"{k} {n}" for k, n in seen.items()))
    return ok


if __name__ == "__main__":
    results = [check(seed) for seed in range(int(sys.argv[1]) if len(sys.argv) > 1 else 4)]
    sys.exit(not all(results))
~~~

<!-- run: .venv/bin/python py/check_pages.py -->

~~~bash
./tools/lab .venv/bin/python py/check_pages.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_pages.py
ok   seed 0: scores differ by 2.2e-05, 40 of 40 pages free, up to 20 shared; read 210, fork 26, cut 25, leave 29, full 10, copies 17
ok   seed 1: scores differ by 2.3e-05, 40 of 40 pages free, up to 23 shared; read 204, fork 31, cut 27, leave 31, full 7, copies 22
ok   seed 2: scores differ by 2.1e-05, 40 of 40 pages free, up to 13 shared; read 222, fork 25, cut 25, leave 23, full 5, copies 17
ok   seed 3: scores differ by 2.0e-05, 40 of 40 pages free, up to 14 shared; read 209, fork 27, cut 34, leave 27, full 3, copies 25
~~~

The scores agree with a cache that has never heard of pages, to within rounding. Every page came home. And the last columns show that the test did see the interesting cases: forks, copies, and a pool that ran full. A test that never fills the pool says nothing about a full one.

### Step 3. One prompt, four answers

Some services write several answers to a question and keep the best. All of them begin with the same prompt. Create `py/four.py`:

<!-- file: py/four.py -->
~~~python
"""Four stories with the same beginning: how many pages?"""
import torch
from model import stories
from pages import Pool, Table, read
from tokens import Tokenizer

torch.set_grad_enabled(False)
model = stories()
words = Tokenizer(model.settings)
pool = Pool(model, 64)
dice = torch.Generator().manual_seed(3)


def used():
    return len(pool.users) - len(pool.free)


beginning = words.encode("One day, a little girl named Lily went to the park with her mom. She saw a big tree. The dog")
first = Table(pool)
scores = read(model, first, beginning)[-1]
print(f"{len(beginning)} tokens in {used()} pages {first.pages}")
tables = [first] + [first.fork() for _ in range(3)]
print(f"4 tables, {used()} pages, each with {pool.users[first.pages[0]]} users")
for table in tables:
    text, best = [], scores
    while len(text) < 40:
        text.append(int(torch.multinomial(best.softmax(0), 1, generator=dice)))
        best = read(model, table, text[-1:])[-1]
    print(table.pages, "..." + words.decode(text)[:70].replace("\n", " "))
print(f"{used()} pages; without sharing it would be {sum(len(t.pages) for t in tables)}")
for table in tables:
    table.cut(0)
print(f"{used()} pages after everybody left")
~~~

<!-- run: .venv/bin/python py/four.py -->

~~~bash
./tools/lab .venv/bin/python py/four.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/four.py
33 tokens in 3 pages [0, 1, 2]
4 tables, 3 pages, each with 4 users
[0, 1, 3, 4, 5] ...is a ladder that said, but soft. He knew it was cool and yummy. Lily a
[0, 1, 6, 7, 8] ...was locked and wanted to go to dinner. Lily saw a big, round tree near
[0, 1, 9, 10, 11] ...was scared at a big park. The dog did not mix it. It belonged to the t
[0, 1, 2, 12, 13] ...was very happy. She wanted to play with the bird. In the end, she both
14 pages; without sharing it would be 20
0 pages after everybody left
~~~

The four tables share the full pages. The last page of the beginning was only partly full, so each of the first three to write there made a copy. The fourth was then its only user, and wrote in the original.

## Break it

**Forget to count.** Give pages back without looking whether somebody else uses them:

<!-- edit: py/pages.py -->
~~~python
        if self.users[page] == 0:
            self.free.append(page)
~~~
~~~python
        if page not in self.free:
            self.free.append(page)
~~~

First the check that a person would do, then the real one:

<!-- run: ! .venv/bin/python py/check_pages.py 1 -->

~~~bash
./tools/lab .venv/bin/python py/four.py | tail -6
./tools/lab .venv/bin/python py/check_pages.py 1 2>&1 | tail -1
~~~

~~~text
$ ./tools/lab .venv/bin/python py/four.py | tail -6
[0, 1, 3, 2, 4] ...is a ladder that said, but soft. He knew it was cool and yummy. Lily a
[0, 1, 2, 5, 6] ...was locked at had a big cituild a broke another sky. Lily was so excit
[0, 1, 2, 7, 8] ...was fakees said, "Lily, raced I decided to eat it."  Her mom smiled an
[0, 1, 2, 9, 10] ...was very realluty. Lily wanted the toys and held her her in the park. 
11 pages; without sharing it would be 20
0 pages after everybody left
$ ./tools/lab .venv/bin/python py/check_pages.py 1 2>&1 | tail -1
AssertionError: the free list doesn't match the counts
~~~

Look at the words. *Cituild*, *fakees*, *realluty*: the model can't have meant them. The first table made its copy, and gave the old page back while three others were still reading it. The next `take` handed it out again, and from then on the beginning's last token and the first story's words lay in the same place.

The bookkeeping looks better than before: 11 pages and not 14, and nothing is left at the end. If you watch only the memory, this bug is an improvement. The random check stops at once, because it compares the counts with the tables after every step.

Put it back:

<!-- edit: py/pages.py -->
~~~python
        if page not in self.free:
            self.free.append(page)
~~~
~~~python
        if self.users[page] == 0:
            self.free.append(page)
~~~

<!-- run: .venv/bin/python py/check_pages.py 1 -->

## Check it

Four runs of 300 random operations agree with the cache without pages, and leave no page behind.

**Explain it:** Why can't memory in pages fall to pieces? How much does each request waste? When does `grow` copy a page, and why never a full one? Why does `grow` count everything before it takes anything? What does `One` do in every layer that a better kernel wouldn't have to?

**Read.** [*Efficient Memory Management for Large Language Model Serving with PagedAttention*](https://arxiv.org/abs/2309.06180), sections 3 and 4.1 to 4.4. It's the paper behind vLLM. Compare its figure of memory waste with your `waste.py`. Which of its kinds of sharing can your `fork` do already?

Next: with memory in pages, requests can come and go at any time. So the batch can change at every step.
