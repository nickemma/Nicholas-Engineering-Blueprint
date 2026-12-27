# Review lab: pages that are kept for later

> Module: Inside an inference engine · Time: ~5 h · Builds on: lessons 02, 03 and 04 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

Many requests begin the same. A chat service puts the same instructions in front of every question. In a conversation, each new question brings the whole conversation along. Your engine reads all of it again each time, although it had the keys and values in its pages a second ago, and gave them back.

A teammate has opened a pull request that keeps the pages of finished requests. If a new prompt begins with the same tokens, it gets the old pages. Every serious engine does this. The check shows seven times less to read, the answers are the same, and the module's gate passes, because the engine you built hasn't changed.

Your job is to decide whether it can merge. A wrong page gives no error. The model reads somebody else's past and goes on talking.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its check passes.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate on it. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first, if you haven't yet. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#14 Keep the pages of finished requests**
>
> Adds `Remembering`, an `Engine` that remembers. When a request is done, each of its full pages goes into a dictionary, under the tokens that are in it. A new request takes pages from there as long as its prompt matches.
>
> - Pages in use can't be lost: every reuse counts as a user, as with `fork`.
> - If a new request doesn't fit, the oldest pages are given back.
> - `forget_all()` empties the memory.
>
> **Testing:** `py/check_remember.py` asks 30 questions with the same beginning of 200 tokens. The answers are the same as without remembering. It reads 934 tokens and not 6,870, and takes a quarter of the time.

The diff, against the lab that lessons 00–07 leave you with:

<!-- file: pr-14.patch -->
~~~diff
diff --git a/py/check_remember.py b/py/check_remember.py
new file mode 100644
--- /dev/null
+++ b/py/check_remember.py
@@ -0,0 +1,29 @@
+"""Thirty questions with the same long beginning: same answers, and less to read?"""
+import json
+import sys
+import time
+
+import torch
+from engine import Engine, Request
+from model import stories
+from pages import Pool
+from remember import Remembering
+
+torch.set_grad_enabled(False)
+model, texts = stories(), json.load(open("build/stories.json"))
+beginning = texts[0][:200]
+answers = []
+for kind in (Engine, Remembering):
+    engine = kind(model, Pool(model, 1000))
+    requests = [Request(beginning + text[1:11], 20) for text in texts[1:31]]
+    engine.add(requests[0])
+    engine.run()  # the first one fills the memory
+    begin = time.perf_counter()
+    for request in requests[1:]:
+        engine.add(request)
+    engine.run()
+    answers.append([r.out for r in requests])
+    print(f"{kind.__name__:12} read {engine.tokens_read:5} tokens, {(time.perf_counter() - begin) * 1e3:4.0f} ms for the last 29")
+same = answers[0] == answers[1]
+print("same answers" if same else "DIFFERENT ANSWERS")
+sys.exit(not same)
diff --git a/py/remember.py b/py/remember.py
new file mode 100644
--- /dev/null
+++ b/py/remember.py
@@ -0,0 +1,47 @@
+"""Keep the pages of finished requests, for prompts that begin the same."""
+from engine import Engine
+
+
+class Remembering(Engine):
+    """An engine that doesn't read a page of tokens again if it has read it before."""
+
+    def __init__(self, *arguments, **options):
+        super().__init__(*arguments, **options)
+        self.known = {}  # the tokens of a full page -> the page
+        self.reused = 0  # tokens that didn't have to be read
+
+    def add(self, request):
+        super().add(request)
+        size, table = self.pool.size, request.table
+        for at in range(0, len(request.prompt), size):
+            page = self.known.get(tuple(request.prompt[at:at + size]))
+            if page is None:
+                break
+            self.pool.share(page)
+            table.pages.append(page)
+            table.length += size
+        self.reused += table.length
+
+    def give(self, request, token):
+        text, size = request.prompt + request.out + [token], self.pool.size
+        if token == self.last or len(request.out) + 1 == request.count:
+            for at, page in zip(range(0, len(text) - size + 1, size), request.table.pages):
+                key = tuple(text[at:at + size])
+                if key not in self.known:
+                    self.pool.share(page)  # so it isn't free when the request leaves
+                    self.known[key] = page
+        super().give(request, token)
+
+    def admit(self):
+        # If a new request doesn't fit, the oldest pages go.
+        while self.waiting and self.known and self.needs(self.waiting[0]) > len(self.pool.free):
+            self.forget()
+        super().admit()
+
+    def forget(self):
+        oldest = next(iter(self.known))
+        self.pool.give_back(self.known.pop(oldest))
+
+    def forget_all(self):
+        while self.known:
+            self.forget()
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. Commit what you have first:

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 05 finished" -->

~~~bash
git add -A && git commit -m "Part 05 finished"
~~~

Save the diff above as `pr-14.patch` at the top of your lab (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-14 && git apply pr-14.patch && rm pr-14.patch -->

~~~bash
git switch -c pr-14
git apply --check pr-14.patch && git apply pr-14.patch && rm pr-14.patch
git status --short
~~~

~~~text
Switched to a new branch 'pr-14'
?? py/remember.py
?? py/check_remember.py
~~~

Run the check that the author ran:

<!-- run: .venv/bin/python py/check_remember.py -->

~~~bash
./tools/lab .venv/bin/python py/check_remember.py
~~~

~~~text
Engine       read  6870 tokens,  661 ms for the last 29
Remembering  read   934 tokens,  141 ms for the last 29
same answers
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Keep the pages of finished requests (PR #14)"
~~~

## Step 2: Review it

Read the description, then every line of the diff, next to `py/engine.py` and `py/pages.py`. Ask:

- **The key:** what do the numbers in a page depend on? Only on the 16 tokens in it?
- **`add`:** which prompts leave nothing to read? What does the engine do with a request like that? Look at `plan`, then at `step`.
- **`give`:** at the moment when a request ends, which of its tokens has the model read? Which of its pages are full of what?
- **`admit` and `evict`:** who's counted as using a page that's only remembered? What happens if a running request needs a page, and all the free ones are memories?
- **`forget`:** which page is the oldest, if everybody uses the same beginning?
- **Whose memory is it?** What can one user find out about another one's prompt?
- **The check:** how many different beginnings does it have? How long are its prompts, in pages? How much memory does it get?

Then **run it**, with prompts that are made for the case you suspect. Whole pages, 16 or 32 tokens, are a good start.

Write what you find in `REVIEW.md` at the top of your lab, in the format from [How to review a change](../../../review-labs/README.md#write-each-finding-so-it-can-be-checked). The gate checks that it has at least three findings, and that each has a severity, a `file:line` from the diff, and a reproduction in a code block. It can't check that you're right. Step 5 is for that.

Write the review **before** you change any code. You'll come back to it in step 5, so commit it as written:

~~~bash
git add REVIEW.md && git commit -m "Review of PR #14"
~~~

## Step 3: Run the gate on the pull request as written

The gate sends requests that share pages in all kinds of ways, and requests that hardly fit into memory. Then it gives the pull request's check some broken engines to catch. At the end it runs the module's own gate, because a fix mustn't break what you built.

The program that checks `REVIEW.md` is written in Go, and the lab's container has no Go. Build it once, outside the container:

~~~bash
CGO_ENABLED=0 go build -C "$blueprint/review-labs/check-review" -o "$PWD/build/check-review" .
~~~

Then run the gate. It takes about a minute:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/05-inside-an-inference-engine/gate/review-lab.sh" "$PWD"
~~~

On the pull request as written, the review lab's own checks print:

~~~text
PASS  REVIEW.md: 7 findings (5 blocking, 2 nit), each with a location and a reproduction
FAIL  a page is reused only after the same beginning
      3 of 4 answers are wrong: they reused a page that had come after another text
FAIL  a prompt that's known to its end gets its answer
        File "/home/ada/engine-lab/py/batch.py", line 10, in __init__
          self.pool = tables[0].pool
                      ~~~~~~^^^
      IndexError: list index out of range
FAIL  only tokens that were read are remembered
      5 of 6 conversations go on wrong: a page had a place that was never filled
FAIL  memories make room for requests
      Remembering with 30 pages: IndexError: list index out of range
PASS  a known beginning isn't read again, and every page comes back
PASS  check_remember passes your engine
PASS  check_remember passes an engine that's right
FAIL  check_remember notices three broken engines
      it passes these:
      an engine that reuses a page after any beginning
      an engine that never answers a known prompt
      an engine that remembers a token it never read
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/05-inside-an-inference-engine/gate/review-lab.sh" "$PWD" > review-gate.out 2>&1; status=$?; { test $status = 1 && test "$(grep -c '^FAIL  ' review-gate.out)" = 6 && grep -q '^FAIL  REVIEW.md' review-gate.out && grep -q '^FAIL  a page is reused only' review-gate.out && grep -q "^FAIL  a prompt that's known" review-gate.out && grep -q '^FAIL  only tokens that were read' review-gate.out && grep -q '^FAIL  memories make room' review-gate.out && grep -q '^FAIL  check_remember notices' review-gate.out && grep -q '^engine gate: pass' review-gate.out; } || { cat review-gate.out; exit 1; }; rm review-gate.out -->

After those come the module's gate, which passes on this code, and then `review lab failed`.

[The gate's page](gate/review-lab.md) says what each check does. Put the gate's failures next to your review. For each failure, did you have a finding, with a reproduction? For each of your findings, does the gate measure it? A finding the gate doesn't measure isn't wrong. The gate checks a few measurable things, and a review covers more.

## Step 4: Fix it

What fixed means here:

- **A page is reused only if everything before it is the same, too.**
- **Every request gets its answer**, even if its whole prompt is known.
- **A remembered page holds 16 tokens that the model has read.**
- **Memories never cost a running request anything.** If a page is needed, memories go first, and requests are evicted only after that.
- **The point of the pull request survives.** A known beginning isn't read again, and `forget_all()` brings every page home.
- **The check would have caught it.** `check_remember` passes your engine and one that's right by other means. It fails one that ignores the beginning, one that never answers a known prompt, and one that remembers a token it never read.

Keep the names of the files, of `Remembering` and `forget_all()`, and what `Engine` offers. The rest is yours to change.

Then run the gate again. A pass looks like:

~~~text
PASS  REVIEW.md: 7 findings (5 blocking, 2 nit), each with a location and a reproduction
PASS  a page is reused only after the same beginning
PASS  a prompt that's known to its end gets its answer
PASS  only tokens that were read are remembered
PASS  memories make room for requests
PASS  a known beginning isn't read again, and every page comes back
PASS  check_remember passes your engine
PASS  check_remember passes an engine that's right
PASS  check_remember notices three broken engines
~~~

That's followed by the module's gate, which must pass too, and then `review lab passed`.

`git diff main` now shows the pull request with your fixes. Commit them on the branch. Your `REVIEW.md` stays as you wrote it in step 2.

### If it goes wrong

| Symptom | Likely cause | What to check |
|---|---|---|
| `IndexError` in `batch.py` | A step without any request: nobody has an unread token, or the last one has evicted itself | Print the plan. Whose `unread()` is empty? |
| The memory is short, although much is remembered | You ask `pool.free`, and memories aren't free | Which method runs when `grow` fails? That's a good place to forget something |
| Forgetting a page doesn't free it | A running request uses it, too | Go on with the next one, until a page has no users |
| A request in the queue holds pages for ever | It got them in `add`, long before its turn | Look things up when it's admitted |
| `check_remember passes an engine that's right` fails | Your check looks inside, at a dictionary that another engine doesn't have | Use `add`, `step`, `run`, `forget_all` and the pool only |

## Step 5: Compare with a worked review

Compare only after your own `REVIEW.md` is committed. Note what you missed and what you found that this review doesn't have. Both are normal: two good reviewers rarely write the same list.

<details>
<summary>A worked review</summary>

In a `REVIEW.md`, each finding's heading starts with `##`. They're smaller here to fit inside this page.

**Review of #14: Keep the pages of finished requests**

Request changes: five blocking findings and two nits. The saving is real, and I measured the same. But a page can come back after the wrong beginning, two kinds of prompt give wrong answers or none, and a full memory stops the whole engine. The check has one beginning, one length and a thousand pages, so it meets none of this.

I also checked that pages are counted correctly while they're shared. They are: after `forget_all()` all of them are free.

Every reproduction below runs from the top of the lab with the pull request applied, after these lines. `right` compares an answer with the model's own best tokens, without any cache:

```bash
try() { { cat <<'PY'
import sys, torch
from engine import Engine, Request
from model import stories
from pages import Pool
from plain import plain
from remember import Remembering
from tokens import Tokenizer
torch.set_grad_enabled(False)
model = stories(); words = Tokenizer(model.settings)
def ask(engine, prompt, count=20):
    request = Request(prompt, count)
    engine.add(request); engine.run()
    return request
def right(r): return "right" if r.out == plain(model, r.prompt, r.count) else "WRONG"
def page(n): return [(7 * n + 31 * i) % 500 + 5 for i in range(16)]  # 16 tokens, different for each n
PY
cat; } > py/try.py; ./tools/lab .venv/bin/python py/try.py 2>&1 | grep -v '^  '; }
```

#### 1. [blocking] py/remember.py:17 The key forgets what came before

A token's keys and values depend on its position and on every token before it. The dictionary's key has only the page's own 16 tokens. So a page that somebody had at the start of a prompt is reused as the second page of another one.

Reproduce: teach the engine page 1 and page 2, each as a beginning. Then ask for page 2 after page 1.

```bash
try <<'PY'
engine = Remembering(model, Pool(model, 100))
ask(engine, page(1) + [9]); ask(engine, page(2) + [9])
print("page 2 after page 1:", right(ask(engine, page(1) + page(2) + [9])))
PY
```

```text
page 2 after page 1: WRONG
```

No error, and a fluent answer from a past that never was. Fix: put everything up to the end of the page into the key, or a hash that includes the hash of the page before.

#### 2. [blocking] py/remember.py:16 A prompt that's known to its end stops the engine

If all pages of a prompt are known, and it ends at the end of a page, nothing is unread. But the model has to read at least one token to give scores for the next. `plan` gives this request no work. If it's alone, the step is empty, and the engine crashes with everything in it.

Reproduce: ask the same 32 tokens twice.

```bash
try <<'PY'
engine = Remembering(model, Pool(model, 100))
print("first:", right(ask(engine, page(1) + page(2))), flush=True)
print("second:", right(ask(engine, page(1) + page(2))))
PY
```

```text
first: right
Traceback (most recent call last):
IndexError: list index out of range
```

Asking the same question twice is about the most normal thing that a user does. One prompt in 16 has such a length. Fix: leave the last token of a prompt unread, always.

#### 3. [blocking] py/remember.py:28 The last token was never read

`text` has the token that was just chosen. The model hasn't read it yet, and now it never will, so its place in the page is empty, or has what an earlier user left there. If the text ends at the end of a page, that page is remembered as full.

Reproduce: an answer that ends with its page, and then the next question in the same conversation.

```bash
try <<'PY'
engine = Remembering(model, Pool(model, 100))
first = ask(engine, page(1) + page(2)[:8], 24)
print(len(first.prompt + first.out), "tokens; the conversation goes on:", right(ask(engine, first.prompt + first.out + [9, 9])))
PY
```

```text
48 tokens; the conversation goes on: WRONG
```

This is the case that the pull request was made for. Fix: remember `table.length // size` pages, and not `len(text) // size`.

#### 4. [blocking] py/remember.py:37 Memories count as used, so the engine runs out

`admit` forgets pages only until the *next* request fits by itself. But `needs` is asked for all running requests together, and later, when `grow` finds no free page, nobody thinks of the memories at all: the engine evicts a request. If it's the only one, it evicts itself, the step is empty, and that's the crash of finding 2 again.

Reproduce: fill 8 pages with memories, and then ask for something that fits easily into 8 pages.

```bash
try <<'PY'
engine = Remembering(model, Pool(model, 8))
ask(engine, page(1) + page(2) + [9], 60)
print("free:", len(engine.pool.free), " remembered:", len(engine.known), flush=True)
print(right(ask(engine, page(3) + [9], 90)))
PY
```

```text
free: 3  remembered: 5
Traceback (most recent call last):
IndexError: list index out of range
```

Without remembering, this request is served. A service would reach this state after some minutes, and then stay in it. Fix: forget before evicting, and count the memories as free when somebody asks for admission.

#### 5. [blocking] py/check_remember.py:14 One beginning, one length, endless memory

All 30 questions share the same beginning, at the same place. The prompts have 210 tokens, which isn't a multiple of 16. Each request is asked once. And 1,000 pages never run out. Every one of the four problems above needs something else.

Reproduce: make the prompts 208 tokens long, which is 13 pages, and let all 30 users ask the same.

```bash
sed -e 's/\[:200\]/[:198]/' -e 's/in texts\[1:31\]/in texts[1:2] * 30/' py/check_remember.py > py/try.py
./tools/lab .venv/bin/python py/try.py 2>&1 | grep -v '^  '
```

```text
Traceback (most recent call last):
Engine       read  6810 tokens,  711 ms for the last 29
IndexError: list index out of range
```

Fix: build prompts from a few pages in random order, let conversations go on, repeat whole prompts, and do it again with little memory. Compare with the model itself, and stop after some number of steps, so that an engine that hangs fails the check.

#### 6. [nit] py/remember.py:42 The page that everybody uses goes first

`forget` drops the page that was remembered first. That's often the common beginning, which every request uses. It should drop the one that hasn't been used for the longest time.

Reproduce: use page 1 again and again, and let the memory forget something.

```bash
try <<'PY'
engine = Remembering(model, Pool(model, 100))
for n in (1, 2, 3, 1, 1): ask(engine, page(n) + [9], 2)
engine.forget()
print("page 1 is", "still there" if tuple(page(1)) in engine.known else "gone, and pages 2 and 3 aren't")
PY
```

```text
page 1 is gone, and pages 2 and 3 aren't
```

Fix: an `OrderedDict`, and `move_to_end` at every use. Move a text's later pages first. Otherwise its beginning goes first, and the rest can never be found again.

#### 7. [nit] py/remember.py:17 A quick answer tells what others have asked

All users share one memory. Whoever sends a guess and gets a quick answer knows that somebody has sent the same beginning before. With 16 tokens a page, a secret can be guessed page by page.

Reproduce: someone else has sent page 1. Try two guesses, and count what's read.

```bash
try <<'PY'
engine = Remembering(model, Pool(model, 100))
ask(engine, page(1) + [9], 2)
for name, guess in (("wrong guess", page(2)), ("right guess", page(1))):
    before = engine.tokens_read; ask(engine, guess + [9], 1); print(name, "- tokens read:", engine.tokens_read - before)
PY
```

```text
wrong guess - tokens read: 17
right guess - tokens read: 1
```

It isn't blocking here, because the engine has no idea of users yet. Before it gets them, somebody has to decide who may share with whom. Fix then: put the customer into the key.

</details>

## What you practised

- Asking what a stored result depends on, and whether all of it is in the key.
- Trying the sizes at the edge: a whole page, a whole prompt, a full memory.
- Knowing which of your data has really been computed.
- Counting what's only kept for convenience as free.
- Reading a check for what it never varies.

Next: back to [the module](README.md) and its [gate](gate/README.md), or on to the [exercises](exercises.md).
