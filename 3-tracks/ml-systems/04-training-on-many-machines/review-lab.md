# Review lab: checkpoints in the background

> Module: Training on many machines · Time: ~5 h · Builds on: lessons 01, 05 and 06 · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

Your job stops for every checkpoint. For the lab's tiny network that's nothing. For a real one it's gigabytes, and all ranks stand still until the last of them has written its part.

A teammate has opened a pull request that writes checkpoints in a thread, so that the training goes on. That's what large training systems do. The check passes, and so does the module's gate, which only looks at the old way of saving.

Your job is to decide whether it can merge. Remember lesson 05: a checkpoint is only ever read after something has gone wrong. So nobody will notice a bad one until the day it's needed.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its check passes.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate on it. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../../review-labs/README.md) first, if you haven't yet. It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#12 Save checkpoints in the background**
>
> Adds `Background(folder, way)`. `save(step)` returns at once, and a thread writes the files. `wait()` returns when the last save is on the disk.
>
> - The files are the same as before, so `checkpoint.load` reads them.
> - The thread can't use the barrier, because the training is using the ring. So rank 0 watches the folder and writes `complete.json` when all parts are there.
> - The note's hashes are made from the files that are really on the disk.
> - The training no longer waits: `save` takes about a millisecond.
>
> **Testing:** `py/check_background.py` trains for 30 steps, saves three times, loads the newest checkpoint into a fresh job, and compares weights and optimiser state bit by bit. They're equal. `train.py` will use it in the next pull request.

The diff, against the lab that lessons 00–07 leave you with:

<!-- file: pr-12.patch -->
~~~diff
diff --git a/py/background.py b/py/background.py
new file mode 100644
--- /dev/null
+++ b/py/background.py
@@ -0,0 +1,41 @@
+"""Save checkpoints in the background, so that the training doesn't have to wait for the disk."""
+import hashlib
+import io
+import json
+import threading
+import time
+from pathlib import Path
+
+import torch
+from checkpoint import durable
+
+
+class Background:
+    def __init__(self, folder, way):
+        self.folder, self.way, self.thread = Path(folder), way, None
+
+    def save(self, step):
+        """Returns at once. The files are written by a thread."""
+        way = self.way
+        state = {"weights": way.net.flat[way.mine].detach(), "m": way.adam.m, "v": way.adam.v}
+        self.thread = threading.Thread(target=self.write, args=(state, step))
+        self.thread.start()
+
+    def write(self, state, step):
+        ring, place = self.way.ring, self.folder / f"step-{step:06}"
+        place.mkdir(parents=True, exist_ok=True)
+        buffer = io.BytesIO()
+        torch.save(state, buffer)
+        durable(place / f"part-{ring.rank}", buffer.getvalue(), step)
+        if ring.rank == 0:
+            # The training is using the ring, so look at the disk to see who's done.
+            while len(list(place.glob("part-*"))) < ring.world:
+                time.sleep(0.01)
+            # Read the parts back, so that the note describes what's really on the disk.
+            hashes = [hashlib.sha256((place / f"part-{r}").read_bytes()).hexdigest() for r in range(ring.world)]
+            durable(place / "complete.json", json.dumps({"step": step, "parts": hashes}).encode(), step)
+
+    def wait(self):
+        """Until the last save is on the disk."""
+        if self.thread:
+            self.thread.join()
diff --git a/py/check_background.py b/py/check_background.py
new file mode 100644
--- /dev/null
+++ b/py/check_background.py
@@ -0,0 +1,35 @@
+"""Save in the background, load, and compare. Run it with launch.py."""
+import sys
+import tempfile
+import time
+from pathlib import Path
+
+import torch
+from background import Background
+from checkpoint import load
+from net import Net
+from parallel import Sharded
+from ring import Ring
+
+ring = Ring(timeout=10)
+folder = Path(tempfile.gettempdir()) / f"background-{ring.next.getpeername()[1]}"
+net = Net()
+way = Sharded(ring, net)
+saver, slowest = Background(folder, way), 0.0
+for step in range(1, 31):
+    way.step(step, 48)
+    if step % 10 == 0:
+        start = time.perf_counter()
+        saver.save(step)
+        slowest = max(slowest, time.perf_counter() - start)
+        saver.wait()
+ring.barrier()
+time.sleep(0.2)  # rank 0 writes the note last
+
+other = Net(seed=2)
+again = Sharded(ring, other)
+step = load(folder, again)
+same = torch.equal(other.flat, net.flat) and torch.equal(again.adam.m, way.adam.m) and torch.equal(again.adam.v, way.adam.v)
+if ring.rank == 0:
+    print(f"loaded step {step}, {'the same state' if same else 'ANOTHER STATE'}; save() returned after {slowest * 1e3:.1f} ms at most")
+sys.exit(not same or step != 30)
~~~

## Step 1: Apply it

Work in Git, so your finished module stays on `main` and your fixes show up separately from the author's code. Commit what you have first:

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Part 04 finished" -->

~~~bash
git add -A && git commit -m "Part 04 finished"
~~~

Save the diff above as `pr-12.patch` at the top of your lab (the code block's copy button keeps the spaces a patch needs), then check that it applies before applying it:

<!-- run: git switch -q -c pr-12 && git apply pr-12.patch && rm pr-12.patch -->

~~~bash
git switch -c pr-12
git apply --check pr-12.patch && git apply pr-12.patch && rm pr-12.patch
git status --short
~~~

~~~text
Switched to a new branch 'pr-12'
?? py/background.py
?? py/check_background.py
~~~

Run the check that the author ran:

<!-- run: for i in 1 2 3 4 5 6; do .venv/bin/python py/launch.py 4 py/check_background.py && break; done -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/check_background.py
~~~

~~~text
loaded step 30, the same state; save() returned after 0.5 ms at most
~~~

Green. If it isn't always green for you, don't just run it again: write down what it said, because that's evidence for your review. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Save checkpoints in the background (PR #12)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. Put `save` in `py/checkpoint.py` next to it. For each difference, ask:

- **The state:** which tensors does the thread read, and who else touches them meanwhile? What does `detach()` do, and what doesn't it?
- **The barrier's replacement:** what did the barrier promise? Which files can be in that folder, apart from the finished parts of *this* save? Think of lesson 05's list of what was left.
- **The hash:** what did the old one prove, and what does the new one prove?
- **The thread:** what happens to an exception in it? What does the job do if the disk is full?
- **Two saves:** what if the second comes before the first is done?
- **`wait()`:** what does it promise, and to which rank?
- **The check:** what is the training doing while the thread writes? In which folder does it save?

Then **run it**. A race is hard to catch, so make it wide: put a `time.sleep` in front of the thing that you want to be slow.

Write what you find in `REVIEW.md` at the top of your lab, in the format from [How to review a change](../../../review-labs/README.md#write-each-finding-so-it-can-be-checked). The gate checks that it has at least three findings, and that each has a severity, a `file:line` from the diff, and a reproduction in a code block. It can't check that you're right. Step 5 is for that.

Write the review **before** you change any code. You'll come back to it in step 5, so commit it as written:

~~~bash
git add REVIEW.md && git commit -m "Review of PR #12"
~~~

## Step 3: Run the gate on the pull request as written

The gate saves on three ranks, with a slow disk, with a full one, and in a folder where an earlier job died. Then it gives the pull request's check some broken savers to catch. At the end it runs the module's own gate, because a fix mustn't break what you built.

The program that checks `REVIEW.md` is written in Go, and the lab's container has no Go. Build it once, outside the container:

~~~bash
CGO_ENABLED=0 go build -C "$blueprint/review-labs/check-review" -o "$PWD/build/check-review" .
~~~

Then run the gate. It takes one to two minutes:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/04-training-on-many-machines/gate/review-lab.sh" "$PWD"
~~~

On the pull request as written, the review lab's own checks print:

~~~text
PASS  REVIEW.md: 7 findings (5 blocking, 2 nit), each with a location and a reproduction
FAIL  a checkpoint holds the weights of its own step
      the checkpoint of step 1: off by 3.0e-03, after three more steps
FAIL  leftover files don't count as finished parts
      skipping step-000001: part-1 is damaged
      the note was written before the other ranks had saved their parts
FAIL  a save that fails is reported, and doesn't count
      rank 2 had no space left, and neither save() nor wait() said so
FAIL  wait() waits for every save
      wait() returned, and step 1 isn't complete
PASS  checkpoint.load() gets the state back
PASS  check_background passes your saver
PASS  check_background passes a saver that's right
FAIL  check_background notices three broken savers
      it passes these:
      a saver that writes weights which are still changing
      a saver that writes the note too early
      a saver that keeps its errors to itself
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/04-training-on-many-machines/gate/review-lab.sh" "$PWD" > review-gate.out 2>&1; status=$?; { test $status = 1 && grep -q '^FAIL  REVIEW.md' review-gate.out && grep -q '^FAIL  a checkpoint holds the weights' review-gate.out && grep -q '^FAIL  leftover files' review-gate.out && grep -q '^FAIL  a save that fails' review-gate.out && grep -q '^FAIL  wait() waits' review-gate.out && grep -q '^FAIL  check_background notices' review-gate.out && test "$(grep '^FAIL  ' review-gate.out | grep -vcE 'gets the state back|passes your saver')" = 6 && grep -q '^ring gate: pass' review-gate.out; } || { grep -v '^PASS' review-gate.out; exit 1; }; rm review-gate.out -->

Now and then, `checkpoint.load() gets the state back` or `check_background passes your saver` fails, too. Then that's the pull request's doing, and not the gate's. After those come the module's gate, which passes on this code, and then `review lab failed`.

[The gate's page](gate/review-lab.md) says what each check does. Put the gate's failures next to your review. For each failure, did you have a finding, with a reproduction? For each of your findings, does the gate measure it? A finding the gate doesn't measure isn't wrong. The gate checks a few measurable things, and a review covers more.

## Step 4: Fix it

What fixed means here:

- **A checkpoint of step 20 holds the state after step 20,** whatever the training does meanwhile.
- **The note is written when every rank has finished *this* save.** What an earlier job left in the folder doesn't matter.
- **A save that fails is reported** by `wait()` or by the next `save()`, and its checkpoint doesn't count.
- **`wait()` waits for every save**, and afterwards the checkpoint is complete.
- **The point of the pull request survives.** `save` returns while the disk is still busy. Making a copy of the state is allowed.
- **The check would have caught it.** `check_background` passes your saver and one that's right by other means. It fails one that writes live weights, one that writes the note too early, and one that keeps its errors to itself.

Keep the names of the files, of `Background(folder, way)`, `save(step)` and `wait()`, and the files that `checkpoint.load` needs. The rest is yours to change.

Then run the gate again. A pass looks like:

~~~text
PASS  REVIEW.md: 7 findings (5 blocking, 2 nit), each with a location and a reproduction
PASS  a checkpoint holds the weights of its own step
PASS  leftover files don't count as finished parts
PASS  a save that fails is reported, and doesn't count
PASS  wait() waits for every save
PASS  checkpoint.load() gets the state back
PASS  check_background passes your saver
PASS  check_background passes a saver that's right
PASS  check_background notices three broken savers
~~~

That's followed by the module's gate, which must pass too, and then `review lab passed`.

`git diff main` now shows the pull request with your fixes. Commit them on the branch. Your `REVIEW.md` stays as you wrote it in step 2.

### If it goes wrong

| Symptom | Likely cause | What to check |
|---|---|---|
| You need a barrier in the thread, and the ring is taken | One ring carries one thing at a time | `Ring(...)` takes a port. What stops you from building a second ring? |
| The other ranks hang when one has a full disk | They wait at a barrier that the failed rank never reaches | Let every rank come to the barrier, and bring the news about its own write |
| `save()` took too long | It waits for the previous save, or it writes something itself | A copy in memory is fast. Everything else belongs in the thread |
| `check_background passes a saver that's right` fails | Your check looks at something other than `save`, `wait` and the files | Use the public names only |
| `REVIEW.md has the right shape` says there's no `build/check-review` | The checker isn't built, or `build/` was emptied | The `go build` line in step 3 |

## Step 5: Compare with a worked review

Compare only after your own `REVIEW.md` is committed. Note what you missed and what you found that this review doesn't have. Both are normal: two good reviewers rarely write the same list.

<details>
<summary>A worked review</summary>

In a `REVIEW.md`, each finding's heading starts with `##`. They're smaller here to fit inside this page.

**Review of #12: Save checkpoints in the background**

Request changes: five blocking findings and two nits. The idea is right, and the files fit the old loader. But a checkpoint can mix the weights of different steps, it can be declared complete when it isn't, and a full disk goes unnoticed. The check can't see any of this, because it stops the training during every save.

I also checked the claim that the state in the files is the same as before. It is, if nothing else happens in the meantime.

Every reproduction below runs on three ranks from the top of the lab with the pull request applied, after these lines. `slow` and `slow_save` stand for a slow disk:

```bash
try() { { cat <<'PY'
import os, sys, time, torch, background
from pathlib import Path
from background import Background
from checkpoint import parts
from net import Net
from parallel import Sharded
from ring import Ring
ring, real, real_save = Ring(timeout=10), background.durable, torch.save
way, folder = Sharded(ring, Net()), Path("/tmp") / os.environ["PORT"]
saver, first, rank = Background(folder, way), folder / "step-000001", ring.rank
def slow(*a): time.sleep(0.3); real(*a)
def slow_save(*a): time.sleep(0.3); real_save(*a)
def say(*a):
    if rank == 0: print(*a, flush=True)
PY
cat; } > py/try.py; ./tools/lab .venv/bin/python py/launch.py 3 py/try.py 2> /dev/null; }
```

#### 1. [blocking] py/background.py:20 The thread reads weights that are still changing

`detach()` gives a tensor without a history. It doesn't copy anything. So `state` points at the live weights and at Adam's live state, and the training changes them while the thread writes. What ends up on the disk is from a later step, or from two steps at once.

Reproduce: save, take one more step, and compare the file with the weights at the time of the save.

```bash
try <<'PY'
torch.save = slow_save
way.step(0, 48); kept = way.net.flat.detach().clone()
saver.save(1); way.step(1, 48); saver.wait(); ring.barrier(); time.sleep(0.3)
if rank == 0: say(f"off by {(parts(first)[1]['weights'] - kept).abs().max():.1e}")
PY
```

```text
off by 1.0e-03
```

Fix: `clone()` all three before the thread starts. That costs memory for one more copy of this rank's part, and a memory copy's time. The hash can't help here. It confirms that the wrong numbers arrived safely.

#### 2. [blocking] py/background.py:32 Counting files isn't a barrier

`part-*` matches every file with such a name. That includes `part-1.tmp`, which is half-written by definition. And it includes parts that an earlier job left behind when it died. In both cases rank 0 stops waiting too early.

Reproduce: leave three old files in the folder, and let ranks 1 and 2 be slow.

```bash
try <<'PY'
if rank == 0:
    first.mkdir(parents=True)
    for r in range(3): (first / f"part-{r}").write_text("old")
else: background.durable = slow
ring.barrier(); saver.save(1); saver.wait(); ring.barrier()
if rank == 0: say(parts(first) and "good")
PY
```

```text
skipping step-000001: part-1 is damaged
None
```

The loader notices this one, thanks to the hash, and skips the checkpoint. So a job that dies at every save would never get a new checkpoint. Fix: a real barrier. The thread needs a ring of its own, on another port.

#### 3. [blocking] py/background.py:21 An error in the thread disappears

If `write` raises an exception, Python prints it and ends the thread. Neither `save` nor `wait` knows. On rank 0 it's worse: it waits for a part that never comes, forever.

Reproduce: a full disk on rank 1.

```bash
try <<'PY'
def full(*a): raise OSError(28, "No space left on device")
if rank == 1: background.durable = full
if rank != 0:
    saver.save(1); saver.wait()
if rank == 1: print("rank 1 trains on, and thinks it has a checkpoint", flush=True)
PY
```

```text
rank 1 trains on, and thinks it has a checkpoint
```

A job could run for weeks like this, and then lose them all. Fix: catch it in the thread, keep it, and raise it from the next `save` or `wait`. And tell the other ranks, so that nobody waits.

#### 4. [blocking] py/background.py:21 A second save forgets the first

`self.thread` is overwritten. If a save takes longer than the distance between two checkpoints, two threads write at once, and `wait` only waits for the newer one.

Reproduce: a slow save, a quick one, and `wait`.

```bash
try <<'PY'
background.durable = slow; saver.save(1); time.sleep(0.05)
background.durable = real; saver.save(2); saver.wait()
say("step 2:", (folder / "step-000002/complete.json").exists(), " step 1:", (first / "complete.json").exists())
PY
```

```text
step 2: True  step 1: False
```

Fix: `save` begins with `self.wait()`. If the disk can't keep up, the training has to wait in the end, and that's better than a growing pile of copies in memory.

#### 5. [blocking] py/check_background.py:25 The check waits after every save

`saver.wait()` comes directly after `saver.save(step)`. So the training never runs while a thread writes, which is the one thing that this pull request is for. It also saves into a fresh folder, and no write ever fails.

Reproduce: take that line out of the loop, and give the thread a slow start.

```bash
sed -e 's/^        saver.wait()$/        pass/' -e 's/^net = Net()$/net = Net(); real = torch.save; torch.save = lambda *a: (time.sleep(0.3), real(*a))/' -e 's/^ring.barrier()$/saver.wait(); ring.barrier()/' py/check_background.py > py/try.py
./tools/lab .venv/bin/python py/launch.py 4 py/try.py
```

```text
loaded step 30, the same state; save() returned after 1.5 ms at most
```

It prints the same as before, and that's the second half of the finding. The newest checkpoint is right, because after step 30 nothing changes any more. The bad ones are 10 and 20, and nobody looks at them. Fix: keep a copy of the weights at each save, go on training, and compare *every* checkpoint with its copy.

#### 6. [nit] py/background.py:35 The hash is made from the file

The old hash came from the bytes in memory. If the disk stored something else, the two didn't match. The new one is made from whatever the disk gives back, so it can only find damage that happens later. Rank 0 also has to read every rank's part, which is slow for a big model.

Reproduce: a disk that loses a byte while it writes.

```bash
try <<'PY'
def lossy(path, data, step): real(path, data[:900] + b"X" + data[901:] if path.name == "part-1" else data, step)
background.durable = lossy; saver.save(1); saver.wait(); ring.barrier(); time.sleep(0.3)
if rank == 0: say("accepted" if parts(first) else "refused")
PY
```

```text
accepted
```

Fix: let each rank write the hash of its own bytes, as `checkpoint.py` does.

#### 7. [nit] py/check_background.py:27 A sleep in place of a promise

"rank 0 writes the note last", so the check sleeps for 0.2 seconds and hopes. It's needed because `wait()` means something else on each rank: on rank 0 the checkpoint is complete, and on the others only their own part is done.

Reproduce: ask rank 2 after its `wait()`, if rank 0 is slow.

```bash
try <<'PY'
if rank == 0: background.durable = slow
saver.save(1); saver.wait()
if rank == 2: print("rank 2, after wait(): complete is", (first / "complete.json").exists(), flush=True)
ring.barrier()
PY
```

```text
rank 2, after wait(): complete is False
```

Fix: a barrier at the end of `write`. Then the sleep can go.

</details>

## What you practised

- Asking of every tensor in a thread: who else can change it?
- Replacing "I can see the files" by "everybody told me that they're done".
- Following an error to the place where somebody hears it.
- Making a race wide enough to see.
- Noticing that a check avoids exactly what the change is about.

Next: back to [the module](README.md) and its [gate](gate/README.md), or on to the [exercises](exercises.md).
