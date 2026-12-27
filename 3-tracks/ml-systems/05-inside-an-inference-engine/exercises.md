# Exercises · Inside an inference engine

Two separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) and the [review lab](review-lab.md)'s gate pass. Neither needs a GPU. Copy `py/`, `tools/`, `models/`, `build/stories.json` and `requirements.txt` from your lab into a new directory for each, and install the requirements there.

## Exercise 1: guess inside the engine

Lesson 06 guesses for one request at a time. A real engine does it for all of them in the same step. Each request brings its newest token and its own guesses, and each keeps a different number of them.

### What you hand in

- **`py/guessing_engine.py`**, with an engine that takes `habits` and `ahead`, and otherwise works like yours.
- **`py/check_guessing_engine.py`**, against the plain loop, with small pools and evictions.
- **`NOTES.md`**: passes and tokens per second for 1, 8 and 32 requests, each with 0, 2 and 4 guesses. From which number of requests on is guessing a loss on your machine?

### Done when

1. For 40 random requests, all answers are the plain loop's, with 400 pages and with 24.
2. No step goes over the budget. Guesses count.
3. A request that ends in the middle of its guesses, because of its limit or its last token, has no token too many, and all pages come back.
4. If memory is short, guesses are dropped before anybody is evicted.

### Hints

`unread()` returns what a request has to read. What if it could end with tokens that nobody has said yet? Then `step` needs the scores after several places of a request, and not only after the last. In what order do you decide who gets the budget: guesses for the first request, or a token for the last?

## Exercise 2: swap instead of recomputing

Lesson 04 throws an evicted request's pages away. The other way is to copy them somewhere else, and to bring them back when the request returns. On a GPU, "somewhere else" is the computer's own memory, behind a slow bus.

### What you hand in

- **`py/swapping_engine.py`**, with a second pool, and a rule that decides for each eviction whether to copy or to recompute.
- **`py/check_swapping_engine.py`**: the same answers, and both pools are full of free pages at the end.
- **`NOTES.md`**: the break-even point, as a formula and as a number. From how many tokens on is copying cheaper, if the bus moves 12 GB/s and the model reads 5,000 tokens a second? Use Llama 3 8B's 128 KiB per token.

### Done when

1. For 40 random requests with 15 pages, all answers are the plain loop's, whichever way is taken.
2. With the rule set to "always copy", no token is read twice.
3. If the second pool is full, the engine recomputes, and nothing breaks.
4. A shared page is copied once and not once per user. Forked tables find each other again after they come back.

### Hints

What does a request need, apart from the bytes, to go on exactly where it was? Its slots will be different ones. For the last point: a page's users are only a number in your pool. Is that enough to know who they are?
