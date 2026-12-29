# 06 Kill a rank, and carry on

## The problem

One machine fails perhaps once in a few years. A thousand of them fail several times a week. A training run of two months on a thousand machines *will* lose some, usually at three in the morning. If every loss means that somebody has to get up, the job won't finish.

You have checkpoints that can be trusted. What's missing is something that notices, cleans up and starts again. The hard part is noticing.

## The mental model

- **A dead process is easy to notice.** The kernel closes its sockets, and its neighbour reads 0 bytes.
- **A frozen one isn't.** Its sockets stay open and it says nothing. From the outside it looks just like one that's busy. Only a timeout helps, and a timeout is a guess: too short, and you kill healthy jobs. Too long, and everybody waits.
- **One rank down means all down.** The ring is broken, and the others can't do anything useful. So stop them all and start again from the last checkpoint.
- **What you lose** is the work since the last checkpoint, on average half the distance between two of them, plus the time to notice and to start.
- **Saving more often costs time too.** So there's a best distance, and it depends on how often things fail.

## The pattern

A supervisor that knows nothing about the job except how to start it, and how to tell success from failure. All knowledge about how to go on belongs in the job itself, which looks for its own checkpoint at every start. Then the first start and the tenth are the same thing.

## Build it

### Step 1. The supervisor

Create `py/supervise.py`:

<!-- file: py/supervise.py -->
~~~python
"""Run a job, and start it again when a rank fails.

usage: supervise.py [--shrink] WORLD PROGRAM [ARGUMENTS...]
With --shrink, every new attempt has one rank less.
"""
import sys
import time

from launch import start, wait

arguments = sys.argv[1:]
shrink = arguments[0] == "--shrink"
world, *program = arguments[shrink:]
world = int(world)
for attempt in range(4):
    began = time.monotonic()
    code = wait(start(world, [sys.executable, *program], ATTEMPT=str(attempt)))
    if code == 0:
        sys.exit(0)
    print(f"attempt {attempt} failed after {time.monotonic() - began:.1f} s, exit {code}", flush=True)
    world -= shrink
sys.exit(1)
~~~

It uses `start` and `wait` from `launch.py`. `wait` already does the cleaning up: at the first failure it kills the rest. And it uses `SIGKILL`, because a frozen process doesn't react to anything milder.

### Step 2. A death

Kill rank 2 at the start of step 17:

<!-- run: .venv/bin/python py/launch.py 4 py/train.py ckpt/quiet | tail -1 > build/quiet.txt && FAULT="2 kill step 17" .venv/bin/python py/supervise.py 4 py/train.py ckpt/kill | tail -1 | diff - build/quiet.txt -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/quiet
./tools/lab env FAULT="2 kill step 17" .venv/bin/python py/supervise.py 4 py/train.py ckpt/kill 2> build/kill.log
grep Error build/kill.log | sort | uniq -c
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/train.py ckpt/quiet
loss 0.402575, weights 408721c175782546
$ ./tools/lab env FAULT="2 kill step 17" .venv/bin/python py/supervise.py 4 py/train.py ckpt/kill 2> build/kill.log
attempt 0 failed after 2.2 s, exit -9
4 ranks go on after step 10
loss 0.402575, weights 408721c175782546
$ grep Error build/kill.log | sort | uniq -c
      1     raise ConnectionError(f"rank {(self.rank - 1) % self.world} is gone")
      1 ConnectionError: rank 2 is gone
~~~

Compare the two hashes. A job that lost a process at step 17 and did seven steps twice has the same weights as one that ran in peace.

Look at the errors as well, if there are any. A neighbour may have noticed before the supervisor got to it.

### Step 3. A silence

Now freeze rank 2 in place of killing it:

<!-- run: FAULT="2 stop step 17" .venv/bin/python py/supervise.py 4 py/train.py ckpt/stop | tail -1 | diff - build/quiet.txt -->

~~~bash
./tools/lab env FAULT="2 stop step 17" .venv/bin/python py/supervise.py 4 py/train.py ckpt/stop 2> build/stop.log
grep Error build/stop.log | sort | uniq -c
~~~

~~~text
$ ./tools/lab env FAULT="2 stop step 17" .venv/bin/python py/supervise.py 4 py/train.py ckpt/stop 2> build/stop.log
attempt 0 failed after 7.8 s, exit 1
4 ranks go on after step 10
loss 0.402575, weights 408721c175782546
$ grep Error build/stop.log | sort | uniq -c
      3 TimeoutError: timed out
~~~

It took longer, by the five seconds of timeout that `train.py` gives to the ring, and a little more. All three healthy ranks ran into it at nearly the same time. The one after rank 2 waited for rank 2, and the others waited for somebody who was waiting.

How long should the timeout be? Longer than the longest honest silence. Here, that's a step or a save, a few milliseconds. In a big job, one rank may spend minutes on writing a checkpoint or compiling a kernel, while all others wait at the barrier. NCCL can't tell such a wait from a dead neighbour either. PyTorch puts a watchdog in front of it, with a timeout of ten minutes unless you say otherwise.

### Step 4. Go on with fewer

If the machine is gone for good, you can wait for a new one or go on without it. Your checkpoint doesn't care how many ranks wrote it:

<!-- run: FAULT="2 kill step 17" .venv/bin/python py/supervise.py --shrink 4 py/train.py ckpt/shrink -->

~~~bash
./tools/lab env FAULT="2 kill step 17" .venv/bin/python py/supervise.py --shrink 4 py/train.py ckpt/shrink 2> /dev/null
~~~

~~~text
$ ./tools/lab env FAULT="2 kill step 17" .venv/bin/python py/supervise.py --shrink 4 py/train.py ckpt/shrink 2> /dev/null
attempt 0 failed after 2.0 s, exit -9
3 ranks go on after step 10
loss 0.402575, weights 15ef89c445c3a7ff
~~~

The loss agrees to six places, but the hash is another one. Three ranks cut the examples and the sums differently, so they round differently. So with a changed number of ranks, you lose your best test. That's a good reason to keep it fixed while you're looking for a bug.

### Step 5. How often should it save?

Say a save takes *C* seconds, and something fails every *M* seconds on average. Saving every *T* seconds costs *C* / *T* of the time. A failure costs half of *T*, so *T* / (2 *M*) of the time. The sum is smallest at

**T = √(2 × C × M)**

If a save takes 60 seconds and a failure comes every 6 hours, that's √(2 × 60 × 21,600) ≈ 1,610 seconds, or 27 minutes. The cost is 3.7% for saving and 3.7% for work done twice. Try it with saves that take 10 minutes. What would you improve first: the machines, or the save?

## Break it

**No timeout.** "It killed a healthy job once, so I turned it off":

<!-- edit: py/train.py -->
~~~python
ring = Ring(timeout=5)
~~~
~~~python
ring = Ring(timeout=None)
~~~

A listener without a timeout is fine, but the constructor adds the timeout to a clock. Give it a very long one there:

<!-- edit: py/ring.py -->
~~~python
        deadline = time.monotonic() + timeout
~~~
~~~python
        deadline = time.monotonic() + (timeout or 1e9)
~~~

<!-- run: FAULT="2 stop step 17" timeout -s KILL 15 .venv/bin/python py/supervise.py 4 py/train.py ckpt/forever; case $? in 124|137) ;; *) false ;; esac -->

~~~bash
time ./tools/lab env FAULT="2 stop step 17" timeout 20 .venv/bin/python py/supervise.py 4 py/train.py ckpt/forever
~~~

~~~text
$ time ./tools/lab env FAULT="2 stop step 17" timeout 20 .venv/bin/python py/supervise.py 4 py/train.py ckpt/forever

real	0m20.595s
user	0m0.029s
sys	0m0.026s
exit 124
~~~

Nothing for twenty seconds, and it would have been nothing for twenty days. We ended it from outside with `timeout`. No error, no log line, no processor in use. On a dashboard, this job is "running".

<!-- edit: py/train.py -->
~~~python
ring = Ring(timeout=None)
~~~
~~~python
ring = Ring(timeout=5)
~~~

<!-- edit: py/ring.py -->
~~~python
        deadline = time.monotonic() + (timeout or 1e9)
~~~
~~~python
        deadline = time.monotonic() + timeout
~~~

<!-- run: FAULT="1 stop part 20" .venv/bin/python py/supervise.py 4 py/train.py ckpt/last | tail -1 | diff - build/quiet.txt -->

## Check it

After a kill and after a freeze, the job ends with the same hash as one without faults.

**Explain it:** How does a rank notice that its neighbour is dead? Why doesn't that work for a frozen one? Why do all healthy ranks run into the timeout, and not only the neighbour? Why does the supervisor stop healthy ranks? Why is there nothing about checkpoints in `supervise.py`? What do you gain and lose if you go on with fewer ranks? What does the best distance between checkpoints depend on?

**Read.** John Young, [*A first order approximation to the optimum checkpoint interval*](https://dl.acm.org/doi/10.1145/361147.361115) (1974). It's one page, and it has your formula. Then the introduction to PyTorch's [`torchrun`](https://docs.pytorch.org/docs/2.15/elastic/run.html). Which of its options does your supervisor have?

Next: your ring moves bytes between processes. Lesson 07 opens the library that does it between GPUs, and looks for your loops in it.
