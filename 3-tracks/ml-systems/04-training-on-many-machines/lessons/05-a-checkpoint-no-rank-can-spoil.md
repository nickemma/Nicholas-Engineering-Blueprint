# 05 A checkpoint that no rank can spoil

## The problem

Every rank has a part of the optimiser's state, and nobody has all of it. So a checkpoint consists of one part from each rank. If one of four dies while they're writing, you have three good parts and half a fourth. If the job then starts from *that*, it either crashes, or, worse, it goes on with nonsense.

In [Serving and scaling models](../../../ai-infrastructure/02-serving-and-scaling-models/lessons/10-data-parallelism-with-a-reference-you-can-check.md), one rank wrote one file and renamed it. Now several write, and they have to agree on whether it worked. If you've done the storage track, you know this problem as an atomic commit.

## The mental model

- **A file** is safe if you write it under another name, flush it to the disk, and rename it. Then it's there in full or not at all.
- **A set of files** needs one more: a note that says "complete", written last, when all parts are known to be on the disk. A checkpoint without the note doesn't exist.
- **Known to be on the disk** means that every rank said so. That's what a barrier is for.
- **The note carries a hash of every part.** So it doesn't only say that the parts were there once. It says what they must look like now.
- **An old checkpoint is worth more than a broken new one.** Whoever loads looks for the newest *good* one.

## The pattern

Write the pieces, wait until everybody is done, then write one small file that makes them count. Kill the job at every point in between, and look at what's left.

## Build it

### Step 1. A way to break things on purpose

You can't wait for a rank to die at the right moment. Create `py/faults.py`:

<!-- file: py/faults.py -->
~~~python
"""Break one rank at a chosen moment, on the first attempt only.

FAULT="2 kill step 17"   rank 2 dies at the start of step 17
FAULT="0 stop part 20"   rank 0 freezes halfway through writing its part at step 20
"""
import os
import signal


def here(place, step):
    fault = os.environ.get("FAULT", "").split()
    if fault and os.environ.get("ATTEMPT", "0") == "0" and fault == [os.environ["RANK"], fault[1], place, str(step)]:
        os.kill(os.getpid(), {"kill": signal.SIGKILL, "stop": signal.SIGSTOP}[fault[1]])
~~~

`SIGKILL` can't be caught, so nothing gets cleaned up, just as if the machine had lost power. `SIGSTOP` freezes a process without ending it. You'll need that one in lesson 06.

### Step 2. Write and read

Create `py/checkpoint.py`:

<!-- file: py/checkpoint.py -->
~~~python
"""Checkpoints that are complete or don't count.

  ckpt/step-000020/part-0, part-1, ...   one for each rank
  ckpt/step-000020/complete.json         written last, with every part's hash
"""
import hashlib
import io
import json
import os
from pathlib import Path

import faults
import torch


def durable(path, data, step):
    """Write a file so that it's there in full, even after a power cut, or not there at all."""
    unfinished = path.with_suffix(".tmp")
    with open(unfinished, "wb") as f:
        f.write(data[:len(data) // 2])
        f.flush()
        faults.here(path.name.split("-")[0].split(".")[0], step)
        f.write(data[len(data) // 2:])
        f.flush()
        os.fsync(f.fileno())
    os.replace(unfinished, path)
    folder = os.open(path.parent, os.O_RDONLY)
    os.fsync(folder)  # the new name is in the folder, not in the file
    os.close(folder)


def save(folder, way, step):
    """Every rank writes its own part. Then rank 0 declares the checkpoint complete."""
    ring, place = way.ring, Path(folder) / f"step-{step:06}"
    place.mkdir(parents=True, exist_ok=True)
    buffer = io.BytesIO()
    torch.save({"weights": way.net.flat[way.mine].detach().clone(), "m": way.adam.m, "v": way.adam.v}, buffer)
    data = buffer.getvalue()
    durable(place / f"part-{ring.rank}", data, step)
    durable(place / f"hash-{ring.rank}", hashlib.sha256(data).hexdigest().encode(), step)
    ring.barrier()  # from here on, every part is on the disk
    if ring.rank == 0:
        hashes = [(place / f"hash-{r}").read_text() for r in range(ring.world)]
        durable(place / "complete.json", json.dumps({"step": step, "parts": hashes}).encode(), step)
    ring.barrier()


def parts(place):
    """The tensors of a checkpoint, whatever number of ranks wrote it. None if anything is off."""
    try:
        note, found = json.loads((place / "complete.json").read_bytes()), []
        for r, wanted in enumerate(note["parts"]):
            data = (place / f"part-{r}").read_bytes()
            if hashlib.sha256(data).hexdigest() != wanted:
                raise ValueError(f"part-{r} is damaged")
            found.append(torch.load(io.BytesIO(data)))
        return note["step"], {name: torch.cat([p[name] for p in found]) for name in ("weights", "m", "v")}
    except (OSError, ValueError, KeyError) as problem:
        if int(os.environ.get("RANK", 0)) == 0:
            print(f"skipping {place.name}: {problem}", flush=True)
        return None


def load(folder, way):
    """Take up the newest good checkpoint. Returns the number of steps that it had done."""
    for place in sorted(Path(folder).glob("step-*"), reverse=True):
        if state := parts(place):
            step, tensors = state
            with torch.no_grad():
                way.net.flat.copy_(tensors["weights"])
                way.adam.m.copy_(tensors["m"][way.mine])
                way.adam.v.copy_(tensors["v"][way.mine])
            return step
    return 0
~~~

- **`durable`** flushes the file, renames it, and then flushes the *folder*. A new name is a change to the folder, and without the last step a power cut may forget it.
- **`save`** has two barriers. After the first, rank 0 knows that every part is safe. After the second, all ranks know that the checkpoint counts.
- **`parts`** reads *all* parts on every rank. Each needs all weights anyway. It has a second advantage: all ranks look at the same files, so they all come to the same verdict. If each checked only its own part, one rank might go back to step 10 while the others go on from 20.
- **`load`** cuts the state for the ranks that there are *now*. The number of ranks that wrote it doesn't matter.

### Step 3. A job that takes up where it stopped

Create `py/train.py`:

<!-- file: py/train.py -->
~~~python
"""Train, save, and take up where the last run stopped.

usage: train.py FOLDER [STEPS] [EVERY]     run it with launch.py or supervise.py
"""
import hashlib
import sys

import checkpoint
import faults
from net import Net, batch
from parallel import Sharded
from ring import Ring

folder = sys.argv[1]
steps, every = (int(a) for a in (sys.argv[2:] + ["60", "10"][len(sys.argv) - 2:]))
SIZE = 48

ring = Ring(timeout=5)
net = Net()
way = Sharded(ring, net)
first = checkpoint.load(folder, way)
if ring.rank == 0 and first:
    print(f"{ring.world} ranks go on after step {first}", flush=True)
for step in range(first, steps):
    faults.here("step", step)
    way.step(step, SIZE)
    if (step + 1) % every == 0:
        checkpoint.save(folder, way, step + 1)
ring.barrier()
if ring.rank == 0:
    x, y = batch(999_999, 1000)
    print(f"loss {net.loss(x, y).item() / 1000:.6f}, weights {hashlib.sha256(net.flat.detach().numpy().tobytes()).hexdigest()[:16]}")
~~~

A step's examples depend only on its number. So a job that goes on after step 20 sees exactly what the first one would have seen.

<!-- run: .venv/bin/python py/launch.py 4 py/train.py ckpt/whole && .venv/bin/python py/launch.py 4 py/train.py ckpt/twice 30 && .venv/bin/python py/launch.py 4 py/train.py ckpt/twice > build/twice.txt && .venv/bin/python py/launch.py 4 py/train.py ckpt/again > build/again.txt && test "$(tail -1 build/twice.txt)" = "$(tail -1 build/again.txt)" -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/whole
./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/twice 30
./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/twice
ls ckpt/twice/step-000060
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/whole
loss 0.402575, weights 408721c175782546
$ ./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/twice 30
loss 0.406753, weights 693f615d68ce5c1d
$ ./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/twice
4 ranks go on after step 30
loss 0.402575, weights 408721c175782546
$ ls ckpt/twice/step-000060
complete.json
hash-0
hash-1
hash-2
hash-3
part-0
part-1
part-2
part-3
~~~

The first and the third line end with the same hash. So stopping after 30 steps and going on gives the same weights, to the last bit. That's a much better test than comparing the loss.

### Step 4. Kill it at every point

Create `py/crash_points.sh`. It kills one rank at each point of saving step 20, starts the job again, and compares:

<!-- file: py/crash_points.sh -->
~~~sh
#!/bin/bash
# Kill one rank at every point of a save, start again, and compare the weights at the end.
want=$(.venv/bin/python py/launch.py 4 py/train.py "$1/none" | tail -1)
failed=0
for fault in "1 kill part 20" "3 kill hash 20" "0 kill complete 20" "2 kill step 20"; do
    folder="$1/${fault// /-}"
    FAULT=$fault .venv/bin/python py/launch.py 4 py/train.py "$folder" 2> /dev/null
    left=$(cd "$folder/step-000020" && ls | tr '\n' ' ')
    got=$(ATTEMPT=1 .venv/bin/python py/launch.py 4 py/train.py "$folder")
    from=$(grep -o 'after step.*' <<< "$got")
    if [ "$(tail -1 <<< "$got")" = "$want" ]; then verdict="same weights"; else verdict="OTHER WEIGHTS" failed=1; fi
    printf '%-20s went on %-14s %s   left: %s\n' "$fault" "$from" "$verdict" "$left"
done
exit $failed
~~~

What will be left in the folder in each case, and where will the next run go on from?

<!-- run: bash py/crash_points.sh "$(mktemp -d)" -->

~~~bash
./tools/lab bash py/crash_points.sh ckpt/crash
~~~

~~~text
$ ./tools/lab bash py/crash_points.sh ckpt/crash
1 kill part 20       went on after step 10  same weights   left: hash-0 hash-2 hash-3 part-0 part-1.tmp part-2 part-3 
3 kill hash 20       went on after step 10  same weights   left: hash-0 hash-1 hash-2 hash-3.tmp part-0 part-1 part-2 part-3 
0 kill complete 20   went on after step 10  same weights   left: complete.tmp hash-0 hash-1 hash-2 hash-3 part-0 part-1 part-2 part-3 
2 kill step 20       went on after step 20  same weights   left: complete.json hash-0 hash-1 hash-2 hash-3 part-0 part-1 part-2 part-3
~~~

- **`part`** and **`hash`**: the killed rank leaves a `.tmp`. The others got as far as the barrier, and no further.
- **`complete`**: all parts are there and fine. But the note was only half written, and it isn't under its real name. The next run throws away good work, and that's the right thing to do.
- **`step 20`** is the first moment after the save. So this one goes on from 20.

### Step 5. Damage

Disks and people damage files too. Change one byte in the newest checkpoint:

<!-- run: printf X | dd of=ckpt/whole/step-000060/part-2 bs=1 seek=2000 conv=notrunc status=none && .venv/bin/python py/launch.py 4 py/train.py ckpt/whole | grep -q 'part-2 is damaged' -->

~~~bash
printf X | dd of=ckpt/whole/step-000060/part-2 bs=1 seek=2000 conv=notrunc status=none
./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/whole
~~~

~~~text
$ printf X | dd of=ckpt/whole/step-000060/part-2 bs=1 seek=2000 conv=notrunc status=none
$ ./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/whole
skipping step-000060: part-2 is damaged
4 ranks go on after step 50
loss 0.402575, weights 408721c175782546
~~~

It went back to 50, did ten steps again, and arrived at the same weights. It also wrote a new checkpoint for step 60 over the damaged one.

## Break it

**Trust the files.** A hash of several gigabytes takes time, so somebody removes the check:

<!-- edit: py/checkpoint.py -->
~~~python
            if hashlib.sha256(data).hexdigest() != wanted:
~~~
~~~python
            if False:
~~~

<!-- run: printf X | dd of=ckpt/whole/step-000050/part-2 bs=1 seek=2000 conv=notrunc status=none && mv ckpt/whole/step-000060 build/ && test "$(.venv/bin/python py/launch.py 4 py/train.py ckpt/whole | tail -1)" != "$(tail -1 build/again.txt)" -->

~~~bash
mv ckpt/whole/step-000060 build/
printf X | dd of=ckpt/whole/step-000050/part-2 bs=1 seek=2000 conv=notrunc status=none
./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/whole
~~~

~~~text
$ mv ckpt/whole/step-000060 build/
$ printf X | dd of=ckpt/whole/step-000050/part-2 bs=1 seek=2000 conv=notrunc status=none
$ ./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/whole
4 ranks go on after step 50
loss 0.402575, weights 7af40268be64c1f5
~~~

No complaint, and the loss is right to the last printed digit. But the hash is wrong. One byte in the state of one rank changed the weights of the whole model, and nothing you'd look at in practice shows it. A more important byte would have done more. With the check, you'd have lost ten steps.

<!-- edit: py/checkpoint.py -->
~~~python
            if False:
~~~
~~~python
            if hashlib.sha256(data).hexdigest() != wanted:
~~~

<!-- run: bash py/crash_points.sh "$(mktemp -d)" -->

## Check it

`crash_points.sh` ends with the same weights in all four cases. A damaged part is noticed, and the job goes one checkpoint back.

**Explain it:** Why isn't renaming each part enough? What does rank 0 know after the first barrier, and what do the others know after the second? Why does `durable` flush the folder? Why does every rank read all the parts? Why is it right to throw away four good parts without a note? What makes it possible to compare hashes of weights at all, in a job with four processes?

**Read.** `man 2 fsync`, the description and the notes: which sentence is about the folder? Then Thanumalayan Sankaranarayana Pillai and others, [*All file systems are not created equal*](https://www.usenix.org/system/files/conference/osdi14/osdi14-paper-pillai.pdf) (2014), section 1.

Next: you started the job again by hand. Lesson 06 leaves that to a program, and finds a kind of death that this one doesn't notice.
