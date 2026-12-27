# 03 Send while you compute

## The problem

With what you have, a training step goes: compute the gradient, wait for the ring, update the weights. While the ring runs, the processor has nothing to do. While it computes, the network has nothing to do. Each waits for the other, and you pay for both.

But the backward pass goes through the layers from the last to the first. The last layer's gradient is ready long before the first one's. In this lesson you'll send it right then.

## The mental model

- **The backward pass delivers gradients in pieces**, last layer first. Each piece is final when it arrives, because no other layer adds to it.
- **Sending takes hardly any computation.** So a second thread can do it, while the first one goes on with the backward pass.
- **A step can't be shorter than its longest part.** At best, the ring disappears behind the backward pass, or the other way round. The forward pass and the update don't overlap with anything.
- **All ranks must send the pieces in the same order.** The ring carries bytes without names. If one rank sends layer 3 while its neighbour expects layer 2, they add up numbers that have nothing to do with each other.

## The pattern

Find the earliest moment at which a result is final, and hand it over there. Keep a single queue, so that the order is the same everywhere. And wait for the last piece before you use any of them.

## Build it

### Step 1. A network in one flat tensor

The ring wants flat lists. So let all weights lie in one, and all gradients in another. Create `py/net.py`:

<!-- file: py/net.py -->
~~~python
"""A small network whose weights, and whose gradients, each lie in one flat tensor."""
import torch

SIZES = 32, 64, 64, 1


class Net:
    def __init__(self, sizes=SIZES, seed=1):
        make = torch.Generator().manual_seed(seed)
        shapes = list(zip(sizes, sizes[1:]))
        self.flat = torch.cat([torch.randn(a * b, generator=make) / a ** 0.5 for a, b in shapes])
        self.grad = torch.zeros_like(self.flat)
        self.weights, self.spans, at = [], [], 0
        for a, b in shapes:
            w = self.flat[at:at + a * b].view(a, b).requires_grad_()  # a window into flat, not a copy
            w.grad = self.grad[at:at + a * b].view(a, b)
            self.weights.append(w)
            self.spans.append((at, at + a * b))
            at += a * b

    def loss(self, x, y):
        for w in self.weights[:-1]:
            x = torch.tanh(x @ w)
        return (x @ self.weights[-1] - y).square().sum()


def batch(step, size, width=SIZES[0], seed=7):
    """The examples of one step, for the whole job. They depend on nothing but the step."""
    x = torch.randn(size, width, generator=torch.Generator().manual_seed(seed * 1_000_003 + step))
    return x, torch.sin(x[:, :4].sum(1, keepdim=True))


def share(tensor, rank, world):
    """This rank's part of a batch."""
    n = len(tensor)
    return tensor[n * rank // world:n * (rank + 1) // world]


class Adam:
    """Adam on any slice of the weights. Every number of the state belongs to one weight."""

    def __init__(self, n, lr=1e-3):
        self.m, self.v, self.lr = torch.zeros(n), torch.zeros(n), lr

    def step(self, weights, grad, t):
        """t counts from 1."""
        self.m.mul_(0.9).add_(grad, alpha=0.1)
        self.v.mul_(0.999).addcmul_(grad, grad, value=0.001)
        m, v = self.m / (1 - 0.9 ** t), self.v / (1 - 0.999 ** t)
        weights -= self.lr * m / (v.sqrt() + 1e-8)
~~~

- **`weights`** are windows into `flat`. Change `flat`, and the layers change with it. The same goes for `grad`.
- **`batch`** depends only on the step's number, so any process can work out any step's examples. `share` picks a rank's part of them.
- **`Adam`** is written out, because in lesson 04 you'll cut it into pieces.
- `loss` is a *sum* over the examples. If each rank divides by the size of the *whole* batch, the ranks' gradients add up to the right mean, even if their shares aren't equal.

### Step 2. The step, in two ways

Create `py/parallel.py`:

<!-- file: py/parallel.py -->
~~~python
"""One training step on many ranks, in different ways. All of them give the same weights."""
import queue
import threading

import torch
from net import Adam, batch, share


def backward(net, step, size, rank, world):
    net.grad.zero_()
    x, y = batch(step, size, net.weights[0].shape[0])
    (net.loss(share(x, rank, world), share(y, rank, world)) / size).backward()


class Whole:
    """Reduce the gradient after the backward pass. Every rank updates every weight."""

    def __init__(self, ring, net):
        self.ring, self.net, self.adam = ring, net, Adam(len(net.flat))

    def step(self, t, size):
        backward(self.net, t, size, self.ring.rank, self.ring.world)
        self.reduce()
        with torch.no_grad():
            self.adam.step(self.net.flat, self.net.grad, t + 1)

    def reduce(self):
        self.ring.all_reduce(self.net.grad)


class Overlapped(Whole):
    """Send each layer's gradient as soon as it's ready, while the backward pass goes on."""

    def __init__(self, ring, net):
        super().__init__(ring, net)
        self.ready, self.done = queue.Queue(), queue.Queue()
        for w, span in zip(net.weights, net.spans):
            w.register_post_accumulate_grad_hook(lambda _, span=span: self.ready.put(span))
        threading.Thread(target=self.send, daemon=True).start()

    def send(self):
        while True:
            a, b = self.ready.get()
            try:
                self.ring.all_reduce(self.net.grad[a:b])
                self.done.put(None)
            except Exception as problem:
                self.done.put(problem)

    def reduce(self):
        for _ in self.net.spans:
            problem = self.done.get()
            if problem:
                raise problem


WAYS = {"whole": Whole, "overlapped": Overlapped}
~~~

- **The hook** runs on each rank as soon as a weight's gradient is final. It only puts the layer's place in the list into a queue.
- **`send`** is the one thread that uses the ring. It takes the layers in the order in which they became ready. In this network that order is the same on every rank, since each layer needs the one after it.
- **`reduce`** waits until every layer has come back. An error in the thread is passed on, because an exception in a background thread stops nobody by itself.

### Step 3. The same weights as one process

Create `py/check_parallel.py`:

<!-- file: py/check_parallel.py -->
~~~python
"""Thirty steps on many ranks, in every way we have, against one process that sees all examples."""
import sys

import torch
from net import Net
from parallel import WAYS
from ring import Ring


class Alone:
    """A ring of one."""
    rank, world = 0, 1

    def all_reduce(self, x):
        pass


STEPS, SIZE = 30, 50
ring, failed = Ring(timeout=10), 0
serial = Net()
one = WAYS["whole"](Alone(), serial)
for t in range(STEPS):
    one.step(t, SIZE)
for name, way in WAYS.items():
    net, sent = Net(), ring.sent
    job = way(ring, net)
    for t in range(STEPS):
        job.step(t, SIZE)
    sent = (ring.sent - sent) // STEPS
    error = (net.flat - serial.flat).abs().max()
    everyone = torch.zeros(ring.world, len(net.flat))
    everyone[ring.rank] = net.flat.detach()
    ring.all_reduce(everyone.view(-1))
    same = all(torch.equal(row, everyone[0]) for row in everyone)
    ok = error < 1e-6 and same
    failed += not ok
    if ring.rank == 0:
        print(f"{'ok  ' if ok else 'FAIL'} {name:10} off from one process by {error:.1e}, ranks "
              f"{'agree' if same else 'differ'}, {sent} bytes sent a step, {2 * len(job.adam.m)} numbers of state", flush=True)
sys.exit(failed)
~~~

<!-- run: .venv/bin/python py/launch.py 4 py/check_parallel.py && .venv/bin/python py/launch.py 3 py/check_parallel.py -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py
ok   whole      off from one process by 6.0e-08, ranks agree, 37248 bytes sent a step, 12416 numbers of state
ok   overlapped off from one process by 6.0e-08, ranks agree, 37248 bytes sent a step, 12416 numbers of state
~~~

With 50 examples and four ranks, two ranks get 12 and two get 13. It still comes out right.

### Step 4. How much time does it hide?

Create `py/bench_step.py`, with a larger network of six equal layers:

<!-- file: py/bench_step.py -->
~~~python
"""A step's parts, and whole steps, on this link. usage: bench_step.py [BATCH]"""
import sys
import time

import torch
from net import Net
from parallel import WAYS, backward
from ring import Ring

ring = Ring(timeout=60)
sizes, batch = [1024] * 7, int(sys.argv[1]) if len(sys.argv) > 1 else 1024


def ms(call, rounds=3):
    call()
    ring.barrier()
    start = time.perf_counter()
    for _ in range(rounds):
        call()
    return (time.perf_counter() - start) / rounds * 1e3


net = Net(sizes)
job = WAYS["whole"](ring, net)
with torch.no_grad():
    parts = {
        "compute": ms(lambda: torch.enable_grad()(backward)(net, 0, batch, ring.rank, ring.world)),
        "all-reduce": ms(job.reduce),
        "update": ms(lambda: job.adam.step(net.flat, net.grad, 1)),
    }
if ring.rank == 0:
    print(f"{len(net.flat) / 1e6:.1f} million weights:", ", ".join(f"{name} {t:.0f} ms" for name, t in parts.items()))
for name, way in WAYS.items():
    net = Net(sizes)
    job, t = way(ring, net), iter(range(100))
    took = ms(lambda: job.step(next(t), batch))
    if ring.rank == 0:
        print(f"{name:10} {took:.0f} ms a step", flush=True)
~~~

Predict before you run it. The parts come first in the output, but work out what you'd do with them now. If the three parts take *C*, *R* and *U*, the whole step takes their sum. In the best case, which part of *C* can hide the ring?

<!-- run: .venv/bin/python py/launch.py 4 py/bench_step.py 64 -->

~~~bash
./tools/link 1gbit 0.1ms .venv/bin/python py/launch.py 4 py/bench_step.py
~~~

~~~text
$ ./tools/link 1gbit 0.1ms .venv/bin/python py/launch.py 4 py/bench_step.py
6.3 million weights: compute 194 ms, all-reduce 328 ms, update 220 ms
whole      754 ms a step
overlapped 648 ms a step
~~~

The whole step is the sum of its parts, as predicted. The overlapped one is about 100 ms shorter. Why not more, when the ring takes over 300?

- Only the backward pass can hide it, and that's about two thirds of the computation: 140 ms here.
- The first piece is ready after a sixth of that. So there's room for about 115 ms, and we got most of it.
- The rest of the ring has nothing to hide behind. If the computation took longer, or the link were faster, it would disappear altogether.

And the update takes as long as the whole computation. All four ranks do it, with the same numbers. Keep that in mind for the next lesson.

> **Not measured here.** On GPUs, the arithmetic runs on one device and the network on another, so there's less to fight over, and the gain should be larger. We haven't measured that.

## Break it

**Don't wait.** Take `reduce` out of the way, so that the update starts as soon as the backward pass ends:

<!-- edit: py/parallel.py -->
~~~python
        for _ in self.net.spans:
            problem = self.done.get()
            if problem:
                raise problem
~~~
~~~python
        pass
~~~

<!-- run: ! .venv/bin/python py/launch.py 4 py/check_parallel.py -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py 2>&1 | grep -E '^ok|^FAIL'
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py 2>&1 | grep -E '^ok|^FAIL'
ok   whole      off from one process by 6.0e-08, ranks agree, 37248 bytes sent a step, 12416 numbers of state
FAIL overlapped off from one process by 2.7e-02, ranks differ, 6357 bytes sent a step, 12416 numbers of state
~~~

Every rank updates its weights with whatever the ring has finished by then. The result is wrong, and the ranks don't even agree with each other.

Your output may look different, and that's part of the lesson. This is a race between two threads. In other runs of ours, the check's own all-reduce got mixed up with pieces that were still on their way, and a rank died before it could print the second line. And if the link is fast and the network small, the ring may even win the race on most steps. Then you have a bug that comes and goes.

<!-- edit: py/parallel.py -->
~~~python
        pass
~~~
~~~python
        for _ in self.net.spans:
            problem = self.done.get()
            if problem:
                raise problem
~~~

<!-- run: .venv/bin/python py/launch.py 4 py/check_parallel.py -->

## Check it

Both ways differ from a single process by less than 1e-6, and all ranks agree.

**Explain it:** When is a layer's gradient final? Which parts of a step can overlap, and which can't? Why does one queue and one thread matter for being right, and not only for being tidy? What would happen if two layers became ready in a different order on two ranks? Why divide by the size of the whole batch and not of the rank's share?

**Read.** Shen Li and others, [*PyTorch distributed: experiences on accelerating data parallel training*](https://arxiv.org/abs/2006.15704) (2020), section 3.2. PyTorch collects gradients in buckets. What would go wrong with one all-reduce for each tiny tensor? Your formula from lesson 02 knows.

Next: every rank holds the whole optimiser, and they all do the same update. Lesson 04 splits that work.
