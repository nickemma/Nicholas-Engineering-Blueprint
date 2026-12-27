# 01 All-reduce in a ring

## The problem

Four processes have each worked out a gradient: a million numbers. Each needs the sum of all four. The obvious way is to send everything to one of them, add it up there, and send the result back. With four processes that's fine. With a thousand, one machine has to receive and send a thousand gradients, while the other 999 wait for it.

You'll write the version in which nobody is special and everybody sends the same amount. It's called a ring.

## The mental model

- **A rank** is one process of the job, numbered from 0. The **world** is how many there are.
- **In a ring, you only talk to two others.** You send to the next rank and receive from the one before. The last one's next is rank 0.
- **Cut the list into as many parts as there are ranks.** Each rank is the home of one part.
- **First round: add on the way.** Every part travels around the ring towards its home, and each rank adds its own numbers to it before passing it on. After *P* − 1 steps, each part has arrived with everybody's numbers in it. This half is called **reduce-scatter**.
- **Second round: hand out.** Each finished part goes around once more, and everybody keeps a copy. This half is called **all-gather**.
- **All ranks work in every step**, each on another part. That's the trick.

For three ranks, with parts A, B and C at home on ranks 0, 1 and 2:

| Step | Rank 0 sends | Rank 1 sends | Rank 2 sends | Now finished |
|---|---|---|---|---|
| 1 | C (its own) | A (its own) | B (its own) | |
| 2 | B (0 + 2) | C (1 + 0) | A (2 + 1) | A on 0, B on 1, C on 2 |
| 3 | A | B | C | two of three on every rank |
| 4 | C | A | B | everything, everywhere |

## The pattern

Split the work so that every rank does the same thing at the same time to a different part. Then count the bytes: if one rank sends more than the others, it's the one that all others will wait for.

## Build it

### Step 1. Start the processes

Create `py/launch.py`. It gives each process its number and its place to meet:

<!-- file: py/launch.py -->
~~~python
"""Start one process for each rank, and stop them all as soon as one fails.

usage: launch.py WORLD PROGRAM [ARGUMENTS...]
"""
import os
import random
import subprocess
import sys
import time


def start(world, command, **more):
    port = random.randrange(20000, 30000)
    return [subprocess.Popen(command, env=os.environ | more | {
        "RANK": str(rank), "WORLD": str(world), "PORT": str(port), "OMP_NUM_THREADS": "1"}) for rank in range(world)]


def wait(ranks):
    """0 if every rank finishes. Otherwise the first failure's exit code, after stopping the others."""
    while True:
        codes = [r.poll() for r in ranks]
        bad = [c for c in codes if c]
        if bad or None not in codes:
            break
        time.sleep(0.02)
    for r in ranks:
        if r.poll() is None:
            r.kill()
        r.wait()
    return bad[0] if bad else 0


if __name__ == "__main__":
    sys.exit(abs(wait(start(int(sys.argv[1]), [sys.executable, *sys.argv[2:]]))))
~~~

If one rank fails, the others can only wait for it, so `wait` stops them. A launcher that forgets this leaves processes behind that hold the port, the memory and, on real machines, the GPUs.

### Step 2. The ring

Create `py/ring.py`:

<!-- file: py/ring.py -->
~~~python
"""A ring of processes over TCP: each one sends to the next and receives from the one before."""
import os
import socket
import time
from concurrent.futures import ThreadPoolExecutor

import torch


def address(rank):
    """Each rank has its own loopback address, so its traffic can be told apart."""
    return f"127.0.0.{rank + 1}"


class Ring:
    def __init__(self, rank=None, world=None, port=None, timeout=20):
        self.rank = int(os.environ["RANK"]) if rank is None else rank
        self.world = int(os.environ["WORLD"]) if world is None else world
        port = int(os.environ["PORT"]) if port is None else port
        self.sent = 0  # bytes, for checking against the formula
        self.pool = ThreadPoolExecutor(1)
        listener = socket.create_server((address(self.rank), port))
        listener.settimeout(timeout)
        deadline = time.monotonic() + timeout
        while True:  # the next rank may not listen yet
            try:
                self.next = socket.create_connection(
                    (address((self.rank + 1) % self.world), port), timeout, (address(self.rank), 0))
                break
            except ConnectionRefusedError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.02)
        self.previous, _ = listener.accept()
        listener.close()
        for s in (self.next, self.previous):
            s.settimeout(timeout)
            s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

    def receive(self, into):
        while len(into):
            got = self.previous.recv_into(into)
            if got == 0:
                raise ConnectionError(f"rank {(self.rank - 1) % self.world} is gone")
            into = into[got:]

    def exchange(self, out, into):
        """Send to the next rank and receive from the one before, at the same time."""
        sending = self.pool.submit(self.next.sendall, out)
        self.receive(into)
        sending.result()
        self.sent += len(out)

    def bounds(self, x):
        """Where each rank's part of a flat tensor starts, and the end of the last one."""
        return [len(x) * r // self.world for r in range(self.world + 1)]

    def reduce_scatter(self, x):
        """Afterwards, this rank's own part of x holds the sum over all ranks."""
        at, data = self.bounds(x), memoryview(x.numpy()).cast("B")
        arrived = torch.empty(max(b - a for a, b in zip(at, at[1:])))
        for step in range(self.world - 1):
            out, into = (self.rank - step - 1) % self.world, (self.rank - step - 2) % self.world
            part = arrived[:at[into + 1] - at[into]]
            self.exchange(data[4 * at[out]:4 * at[out + 1]], memoryview(part.numpy()).cast("B") if len(part) else b"")
            x[at[into]:at[into + 1]] += part

    def all_gather(self, x):
        """Everybody gets every rank's own part of x."""
        at, data = self.bounds(x), memoryview(x.numpy()).cast("B")
        for step in range(self.world - 1):
            out, into = (self.rank - step) % self.world, (self.rank - step - 1) % self.world
            self.exchange(data[4 * at[out]:4 * at[out + 1]], data[4 * at[into]:4 * at[into + 1]])

    def all_reduce(self, x):
        """Every rank gets the sum of all ranks' x, a flat float32 tensor, in place."""
        self.reduce_scatter(x)
        self.all_gather(x)

    def barrier(self):
        """Nobody leaves before everybody has arrived."""
        self.all_reduce(torch.zeros(self.world))
~~~

- **`address`** gives rank 0 the address 127.0.0.1, rank 1 gets 127.0.0.2, and so on. All of them are your own machine. In lesson 02, each will get its own slow link.
- **The constructor** listens first, then connects to the next rank, then accepts the one before. If everybody accepted first, nobody would connect.
- **`receive`** loops, because TCP delivers a stream. One call may return any part of what was sent. And 0 bytes means that the other side has closed.
- **`exchange`** sends in a second thread while it receives. "Break it" shows why.
- **In `reduce_scatter`**, follow one part through the table above. At the end, `x[at[rank]:at[rank + 1]]` is right, and everything else in `x` is a half-finished sum.

### Step 3. Check values, bytes and agreement

Create `py/check_ring.py`. It checks three things: the sum, the number of bytes, and that all ranks have the same bits:

<!-- file: py/check_ring.py -->
~~~python
"""All-reduce against a sum in one process: the values, the bytes sent, and that all ranks agree."""
import sys

import torch
from ring import Ring

ring = Ring(timeout=5)
P = ring.world
failed = 0
for n in (1, 3, 1000, 1_000_003):
    everyone = [torch.randn(n, generator=torch.Generator().manual_seed(100 * n + r)) for r in range(P)]
    x, before = everyone[ring.rank].clone(), ring.sent
    ring.all_reduce(x)
    error = (x - sum(e.double() for e in everyone)).abs().max().item()
    copies = torch.zeros(P * n)  # each rank's result, to compare them bit by bit
    copies[ring.rank * n:(ring.rank + 1) * n] = x
    sent = ring.sent - before
    ring.all_reduce(copies)
    same = all(torch.equal(copies[r * n:(r + 1) * n], x) for r in range(P))
    ok = error < 1e-5 and same and abs(sent - 2 * (P - 1) / P * 4 * n) <= 8 * P
    failed += not ok
    if ring.rank == 0:
        print(f"{'ok  ' if ok else 'FAIL'} {n:8} numbers: error {error:.1e}, {sent:8} bytes sent, ranks {'agree' if same else 'differ'}")
sys.exit(bool(failed))
~~~

Before you run it: how many bytes should each of four ranks send for 1,000 numbers? In each of 6 steps it sends a quarter of 4,000 bytes.

<!-- run: .venv/bin/python py/launch.py 4 py/check_ring.py && .venv/bin/python py/launch.py 3 py/check_ring.py && .venv/bin/python py/launch.py 1 py/check_ring.py -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/check_ring.py
./tools/lab .venv/bin/python py/launch.py 3 py/check_ring.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/check_ring.py
ok          1 numbers: error 6.0e-08,        8 bytes sent, ranks agree
ok          3 numbers: error 6.9e-08,       20 bytes sent, ranks agree
ok       1000 numbers: error 4.8e-07,     6000 bytes sent, ranks agree
ok    1000003 numbers: error 7.2e-07,  6000020 bytes sent, ranks agree
$ ./tools/lab .venv/bin/python py/launch.py 3 py/check_ring.py
ok          1 numbers: error 0.0e+00,        8 bytes sent, ranks agree
ok          3 numbers: error 1.1e-07,       16 bytes sent, ranks agree
ok       1000 numbers: error 3.6e-07,     5336 bytes sent, ranks agree
ok    1000003 numbers: error 6.0e-07,  5333352 bytes sent, ranks agree
~~~

6,000 bytes, as counted. In general it's 2(*P* − 1)/*P* times the list. For four ranks that's 1.5 lists, and for a thousand it's still less than 2. That's the whole point of the ring: what you send hardly depends on how many you are.

And the ranks agree to the last bit. That's no accident. Every part is added up once, along one path, and then copied. If each rank added the four lists itself, in its own order, they'd differ in the last digits. After thousands of steps, their weights would drift apart.

The sum isn't exactly the one that a single process gets, though. Adding floats in another order rounds differently.

## Break it

**First send, then receive.** It looks simpler, and saves a thread. Create `py/big.py` first, which only tries sizes:

<!-- file: py/big.py -->
~~~python
"""All-reduce for bigger and bigger lists. Does each one end?"""
import torch
from ring import Ring

ring = Ring(timeout=5)
for n in (1000, 1_000_000, 10_000_000, 60_000_000):
    ring.all_reduce(torch.ones(n))
    if ring.rank == 0:
        print(f"{n:9} numbers: done", flush=True)
~~~

<!-- run: .venv/bin/python py/launch.py 2 py/big.py -->

Now change `exchange`:

<!-- edit: py/ring.py -->
~~~python
        sending = self.pool.submit(self.next.sendall, out)
        self.receive(into)
        sending.result()
~~~
~~~python
        self.next.sendall(out)
        self.receive(into)
~~~

<!-- run: .venv/bin/python py/launch.py 4 py/check_ring.py && ! .venv/bin/python py/launch.py 2 py/big.py -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/check_ring.py
./tools/lab .venv/bin/python py/launch.py 2 py/big.py 2>&1 | grep -E 'done|Error' | sort | uniq
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/check_ring.py
ok          1 numbers: error 6.0e-08,        8 bytes sent, ranks agree
ok          3 numbers: error 6.9e-08,       20 bytes sent, ranks agree
ok       1000 numbers: error 4.8e-07,     6000 bytes sent, ranks agree
ok    1000003 numbers: error 7.2e-07,  6000020 bytes sent, ranks agree
$ ./tools/lab .venv/bin/python py/launch.py 2 py/big.py 2>&1 | grep -E 'done|Error' | sort | uniq
     1000 numbers: done
  1000000 numbers: done
TimeoutError: timed out
~~~

The whole check passes, and so do messages of 20 MB. The largest list hangs until the timeout. `sendall` returns when the kernel has taken all the bytes, and the kernel has buffers for them. They grow with the traffic, up to a limit that depends on the system. Ours stops at 32 MB on the receiving side: `cat /proc/sys/net/ipv4/tcp_rmem` shows it as the third number. When they're full, the kernel waits for the other side to read. But the other side is in `sendall` as well, and so is everybody else around the ring.

So this bug passes every test that a careful person would write. In a real job, it appears on the day when somebody makes the model bigger. And without a timeout you'd get no error at all, only silence.

<!-- edit: py/ring.py -->
~~~python
        self.next.sendall(out)
        self.receive(into)
~~~
~~~python
        sending = self.pool.submit(self.next.sendall, out)
        self.receive(into)
        sending.result()
~~~

<!-- run: .venv/bin/python py/launch.py 4 py/check_ring.py -->

## Check it

`check_ring.py` passes for 1, 2, 3 and 4 ranks. For 1,000,003 numbers, four ranks send about 6 million bytes each.

**Explain it:** What does a rank do in each of the two rounds? Which part is it home to, and when is that part finished? Why does nobody send more than twice the list? Why do all ranks get the same bits, and why aren't they the bits of a sum on one machine? Why does the version without a thread pass for a million numbers? What does `recv` returning 0 bytes mean?

**Read.** Andrew Gibiansky, [*Bringing HPC techniques to deep learning*](https://andrew.gibiansky.com/blog/machine-learning/baidu-allreduce/) (2017). It's the post that brought the ring to deep learning. Compare its pictures with your two loops.

Next: you know how many bytes travel. Lesson 02 puts them on a slow network and predicts the time.
