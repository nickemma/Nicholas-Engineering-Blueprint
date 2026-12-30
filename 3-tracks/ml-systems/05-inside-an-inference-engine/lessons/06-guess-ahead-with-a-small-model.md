# 06 Guess ahead with a small model

## The problem

If you're the only user, no batch helps you. Each of your tokens needs a pass through the whole model, one after the other, because the next token depends on the last one. Most of each pass goes into bringing the weights, which would serve ten tokens as well as one.

But much of a text is easy. After "Once upon a", everyone knows what comes. So let something cheap guess a few tokens, and let the real model check them all in one pass.

## The mental model

- **Checking is cheaper than writing.** Give the model a text with four guesses at the end, and one pass gives the scores after each of them. That tells you what the model itself would have said at all five places.
- **Keep the guesses up to the first wrong one.** At that place you already have the model's own token, so every pass brings at least one token, as before.
- **A wrong guess only costs time.** The model decides, so the text is the same as without guessing.
- **With dice, it takes more care.** If the model gives a token a share of 30%, it has to come in 30% of cases, no matter how often the cheap one guesses it. So keep a guess with a certain chance, and after a refusal, draw from what's left.
- **The pages after a wrong guess** hold keys and values of a text that never was. Cut them off.

## The pattern

Separate the part that may be wrong from the part that decides. Then the cheap part can be as simple as you like. Prove that it can't change the result, and measure how often it's right.

## Build it

### Step 1. The guesser and the loop

A real engine takes a small model for the guesses. Your model is already the smallest around, so yours will be a table: what usually came after these two tokens? Create `py/guess.py`:

<!-- file: py/guess.py -->
~~~python
"""Guess a few tokens with a cheap model, and let the real one check them all in one pass."""
import collections
import json

import torch
from pages import Table, read


class Habits:
    """The cheap model: what usually came after the last two tokens, or the last one."""

    def __init__(self, texts, tokens=512):
        self.tokens, self.tables = tokens, [collections.defaultdict(collections.Counter) for _ in range(3)]
        for text in texts:
            for back, table in enumerate(self.tables):
                for i in range(back, len(text)):
                    table[tuple(text[i - back:i])][text[i]] += 1

    def counts(self, text):
        for back in (2, 1, 0):
            found = self.tables[back].get(tuple(text[len(text) - back:]))
            if found:
                return found

    def best(self, text):
        return self.counts(text).most_common(1)[0][0]

    def shares(self, text):
        found, q = self.counts(text), torch.zeros(self.tokens)
        q[list(found)] = torch.tensor(list(found.values()), dtype=torch.float)
        return q / q.sum()


def guessing(model, pool, habits, prompt, count, ahead):
    """The best token each time, as in plain(). Also returns how often the model ran."""
    table, new, out, runs = Table(pool), list(prompt), [], 0
    while len(out) < count:
        text = prompt + out
        for _ in range(ahead):
            text = text + [habits.best(text)]
        guesses = text[len(prompt) + len(out):]
        best = read(model, table, new + guesses)[len(new) - 1:].argmax(-1).tolist()
        runs += 1
        right = 0
        while right < ahead and guesses[right] == best[right]:
            right += 1
        out += best[:right + 1]  # the guesses that were right, and one more from the model itself
        table.cut(table.length - (ahead - right))
        new = out[-1:]
    table.cut(0)
    return out[:count], runs


def rule(p, q):
    """p are the model's shares and q the cheap one's. Returns the chance to keep each guess, and
    the shares to draw from after a refusal."""
    keep = (p / q.clamp(min=1e-30)).clamp(max=1)
    left = (p - q).clamp(min=0)
    return keep, left / left.sum() if left.sum() > 0 else p


def draw(shares, dice):
    return int(torch.multinomial(shares, 1, generator=dice))


def rolling(model, pool, habits, prompt, count, ahead, dice):
    """Rolls dice with the model's shares. The guesses make it faster and mustn't change the odds."""
    table, new, out, runs = Table(pool), list(prompt), [], 0
    while len(out) < count:
        text, shares = prompt + out, []
        for _ in range(ahead):
            shares.append(habits.shares(text))
            text = text + [draw(shares[-1], dice)]
        guesses = text[len(prompt) + len(out):]
        p = read(model, table, new + guesses)[len(new) - 1:].softmax(-1)
        runs += 1
        right = 0
        for i, guess in enumerate(guesses):
            keep, left = rule(p[i], shares[i])
            if torch.rand((), generator=dice) >= keep[guess]:
                last = draw(left, dice)
                break
            right += 1
        else:
            last = draw(p[ahead], dice)
        out += guesses[:right] + [last]
        table.cut(table.length - (ahead - right))
        new = out[-1:]
    table.cut(0)
    return out[:count], runs


def texts():
    return json.load(open("build/stories.json"))
~~~

- **`Habits`** has counted 192 stories. If it has never seen the last two tokens together, it looks at the last one only.
- **`guessing`** reads the newest token and the guesses together, `ahead + 1` tokens. `best[i]` is what the model wants after the first `i` guesses.
- **`table.cut`** is all it takes to go back. This is where pages pay off once more.
- **`rolling`** is the same with dice. The rule for keeping a guess has its own function, because you'll want to check it alone.

Work the rule out once by hand. Two tokens, A and B. The model says 30% and 70%, the cheap one 80% and 20%:

- A is guessed in 80% of cases and kept with a chance of 0.3 / 0.8. So it's kept in exactly 30%.
- B is guessed in 20% and always kept, because the model likes it better than the cheap one does.
- That leaves 50% of cases with a refusal. What does the model have more of than the cheap one? Only B, by 50%. So draw B.

Together, A comes in 30% and B in 70%. The cheap one has left no trace.

### Step 2. Prove it

Create `py/check_guess.py`:

<!-- file: py/check_guess.py -->
~~~python
"""Guessing must not change what the model says: not its best tokens, and not its odds."""
import sys

import torch
from guess import Habits, guessing, rolling, rule, texts
from model import stories
from pages import Pool, Table, read
from plain import plain, scores_of

torch.set_grad_enabled(False)
model, stories_ = stories(), texts()
habits = Habits(stories_[64:])
failed = 0


def check(name, ok, about):
    global failed
    failed += not ok
    print("ok  " if ok else "FAIL", name, about)


for ahead in (1, 4, 9):
    pool, wrong = Pool(model, 30), 0
    for text in stories_[:6]:
        wrong += guessing(model, pool, habits, text[:12], 80, ahead)[0] != plain(model, text[:12], 80)
    check(f"best tokens, {ahead} ahead:", wrong == 0 and len(pool.free) == 30, f"{wrong} of 6 texts differ, {len(pool.free)} pages free")

# The odds, without any dice: the chance of token t is the chance that it's guessed and kept,
# plus the chance of a refusal times its share after one.
apart = []
for text in stories_[:20]:
    for length in (5, 30, 100):
        p, q = scores_of(model, text[:length])[-1].softmax(0).double(), habits.shares(text[:length]).double()
        keep, left = rule(p, q)
        chance = q * keep + (1 - (q * keep).sum()) * left
        apart.append((chance - p).abs().max())
worst = torch.stack(apart).max()
check("odds of one token:", worst < 1e-6, f"off by up to {worst:.1e} at 60 places")

# And with dice: 3,000 first tokens, some of them kept guesses and some not.
dice, prompt, pool = torch.Generator().manual_seed(1), stories_[0][:30], Pool(model, 8)
p = scores_of(model, prompt)[-1].softmax(0)
seen = torch.zeros(len(p))
for _ in range(3000):
    seen[rolling(model, pool, habits, prompt, 1, 1, dice)[0][0]] += 1
top = p.topk(5).indices
off = ((seen - 3000 * p) / (3000 * p * (1 - p)).sqrt())[top].abs().max()
check("3,000 rolls:", off < 4, f"the five likeliest tokens came {[int(n) for n in seen[top]]} times, expected {[round(3000 * float(x)) for x in p[top]]}")
sys.exit(failed > 0)
~~~

The second check needs no dice at all. It adds up the chances of all ways to a token, as you just did. The third rolls 3,000 times, because the rule can be right and the loop around it wrong.

<!-- run: .venv/bin/python py/check_guess.py -->

~~~bash
./tools/lab .venv/bin/python py/check_guess.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_guess.py
ok   best tokens, 1 ahead: 0 of 6 texts differ, 30 pages free
ok   best tokens, 4 ahead: 0 of 6 texts differ, 30 pages free
ok   best tokens, 9 ahead: 0 of 6 texts differ, 30 pages free
ok   odds of one token: off by up to 1.9e-07 at 60 places
ok   3,000 rolls: the five likeliest tokens came [1865, 417, 255, 63, 45] times, expected [1838, 414, 243, 66, 54]
~~~

### Step 3. How far ahead?

If a guess is right in a share *a* of cases, a pass with *n* guesses brings 1 + *a* + *a*² + ... + *aⁿ* tokens. The first guess helps most, and each further one only counts if all before it were right. Create `py/bench_guess.py`:

<!-- file: py/bench_guess.py -->
~~~python
"""How many tokens per pass, and per second, with 0 to 8 guesses?"""
import time

import torch
from guess import Habits, guessing, rolling, texts
from model import stories
from pages import Pool

torch.set_grad_enabled(False)
model, all_ = stories(), texts()
habits = Habits(all_[64:])
print(f"the cheap model: {sum(len(t) for t in habits.tables):,} beginnings, from {len(all_) - 64} texts")
print("               best token                    dice")
print("ahead  tokens a pass  tokens/s     tokens a pass  tokens/s")
for ahead in (0, 1, 2, 4, 8):
    row = f"{ahead:5}"
    for way in ("best", "dice"):
        times = []
        for _ in range(2):  # the faster of two
            pool, runs, begin = Pool(model, 40), 0, time.perf_counter()
            dice = torch.Generator().manual_seed(0)
            for text in all_[:12]:
                if way == "best":
                    runs += guessing(model, pool, habits, text[:8], 150, ahead)[1]
                else:
                    runs += rolling(model, pool, habits, text[:8], 150, ahead, dice)[1]
            times.append(time.perf_counter() - begin)
        row += f" {12 * 150 / runs:14.2f} {12 * 150 / min(times):9.0f}    "
    print(row, flush=True)
~~~

<!-- run: .venv/bin/python py/bench_guess.py -->

~~~bash
./tools/lab .venv/bin/python py/bench_guess.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/bench_guess.py
the cheap model: 5,878 beginnings, from 192 texts
               best token                    dice
ahead  tokens a pass  tokens/s     tokens a pass  tokens/s
    0           1.00       519               1.00       505    
    1           1.64       717               1.47       633    
    2           2.04       849               1.76       638    
    4           2.40       935               1.90       702    
    8           2.59       961               1.97       532
~~~

With four guesses, a pass brings 2.4 tokens where the model always takes its best one, and the speed almost doubles. Eight guesses bring little more, because all of them have to be right in a row. With dice it's less. The model often picks an unusual token, and a table of habits can't foresee that.

The tokens per second here say little about a real engine, where a pass takes many times longer and Python hardly matters. The tokens per pass do carry over. And remember when it pays: when reading the weights is the limit. In a full batch, arithmetic is, and every wrong guess is work that somebody else is waiting for.

## Break it

**A refusal without the rest.** After a refusal you need a token, and `p` has the model's own shares. Drawing from them can't be wrong, can it?

<!-- edit: py/guess.py -->
~~~python
    return keep, left / left.sum() if left.sum() > 0 else p
~~~
~~~python
    return keep, p
~~~

<!-- run: ! .venv/bin/python py/check_guess.py -->

~~~bash
./tools/lab .venv/bin/python py/check_guess.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_guess.py
ok   best tokens, 1 ahead: 0 of 6 texts differ, 30 pages free
ok   best tokens, 4 ahead: 0 of 6 texts differ, 30 pages free
ok   best tokens, 9 ahead: 0 of 6 texts differ, 30 pages free
FAIL odds of one token: off by up to 2.2e-01 at 60 places
FAIL 3,000 rolls: the five likeliest tokens came [2184, 300, 309, 76, 13] times, expected [1838, 414, 243, 66, 54]
exit 1
~~~

The best tokens are still right, because that way doesn't use the rule. The odds are off by up to 0.22. The likeliest token should come 1,838 times in 3,000, and came 2,184 times.

It's easy to see why, once you've done the sum above. A token that the cheap one likes too much gets its fair share from the kept guesses already. If you draw from `p` after a refusal, it gets a second helping. So the text leans towards the cheap one's habits. It gets a bit duller, and no one could prove it by reading.

<!-- edit: py/guess.py -->
~~~python
    return keep, p
~~~
~~~python
    return keep, left / left.sum() if left.sum() > 0 else p
~~~

<!-- run: .venv/bin/python py/check_guess.py -->

## Check it

With 1, 4 and 9 guesses, the text is the plain loop's. With dice, the odds are the model's, on paper and in 3,000 rolls.

**Explain it:** Why does checking five tokens cost about as much as writing one? What happens to the pages after a wrong guess? Why does every pass bring at least one token? What's left to draw from after a refusal, and why not the model's own shares? When would guessing make a server slower?

**Read.** [*Fast Inference from Transformers via Speculative Decoding*](https://arxiv.org/abs/2211.17192), sections 2 and 3. Find your `rule` in its algorithm 1, and your sum of powers in its equation for the expected number of tokens.

Next: your attention still copies all keys and values together before it uses them. The last kernel of this module reads them where they are.
