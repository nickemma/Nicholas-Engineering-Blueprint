# 02 What the ring costs

## The problem

On your machine, the ring adds up ten million numbers in a few hundredths of a second. That tells you nothing about a cluster, where the machines are joined by cables. Before anybody rents 64 of them, they'll want to know how much of each step goes to waiting for the network.

You can work that out with two numbers about the link. In this lesson you'll write the formula, slow your own loopback down to a link that you choose, and see how close the formula gets.

## The mental model

- **A link has a bandwidth and a delay.** Bandwidth is how many bytes leave per second. Delay is how long each byte is on its way. A message of *n* bytes arrives after *delay + n / bandwidth*.
- **The ring has 2(*P* − 1) steps**, one after the other, because each step passes on what the last one brought. Each moves 1/*P* of the list.
- So **time = 2(*P* − 1) × (delay + *n* / (*P* × bandwidth))**.
- **For big lists, the delay doesn't matter.** The time comes to nearly 2*n* / bandwidth, for any number of ranks.
- **For small lists, only the delay matters**, and it grows with the number of ranks.

## The pattern

Write the formula with one term for each thing that costs time. Ask which term wins for your size. Then measure at both ends, where only one term counts, and only then in the middle.

## Build it

### Step 1. On paper

Everybody sends to rank 0, which adds and sends back. That takes (*P* − 1) lists in and (*P* − 1) lists out over rank 0's link. For a gradient of 100 million floats, so 400 MB, on 10 Gbit/s links:

| Ranks | Through rank 0 | Ring |
|---:|---:|---:|
| 2 | 0.64 s | 0.32 s |
| 4 | 1.9 s | 0.48 s |
| 64 | 40 s | 0.63 s |

Check one entry of each column with a calculator. Then use the ring's formula for a list of one single number, with a delay of 50 µs and 64 ranks. Which way of adding up would you choose for that?

### Step 2. A slow loopback

Linux can shape any network device, even loopback. The tool is `tc`, from the `iproute2` package, which the lab's image doesn't have. Create `tools/ringlab/Dockerfile`:

<!-- file: tools/ringlab/Dockerfile -->
~~~text
# The lab's image, and tc to shape a network link.
FROM cxxlab
RUN apt-get update \
 && apt-get install -y --no-install-recommends iproute2 \
 && rm -rf /var/lib/apt/lists/*
~~~

Create `tools/link`:

<!-- file: tools/link -->
~~~sh
#!/bin/sh
# Runs a command in the ringlab image, with a shaped loopback device: everything that a
# rank sends leaves at RATE and arrives DELAY later. The shape lives in the container's
# own network, so it's gone when the command ends, and your machine never sees it.
#   tools/link 1gbit 1ms .venv/bin/python py/launch.py 4 py/bench_ring.py
set -eu
rate=$1 delay=$2
shift 2
exec docker run --rm -i --init --cap-add=NET_ADMIN -e HOME=/tmp -v "$PWD:$PWD" -w "$PWD" ringlab sh -c '
rate=$1 delay=$2 user=$3
shift 3
tc qdisc add dev lo root handle 1: htb default 99 r2q 1000
for rank in 1 2 3 4 5 6 7 8; do
    tc class add dev lo parent 1: classid 1:$rank htb rate $rate
    tc qdisc add dev lo parent 1:$rank netem delay $delay limit 100000
    tc filter add dev lo parent 1: protocol ip u32 match ip src 127.0.0.$rank flowid 1:$rank
done
exec setpriv --reuid "${user%:*}" --regid "${user#*:}" --clear-groups "$@"' link "$rate" "$delay" "$(id -u):$(id -g)" "$@"
~~~

- **The container has a loopback of its own.** `NET_ADMIN` lets the script change that one, and nothing outside.
- **`htb`** has a class for each rank, and limits its rate. **`netem`** below it holds every packet back for the delay. **The filters** sort packets by the address that they come *from*. That's why each rank got one.
- **`setpriv`** then gives up being root, so that your files stay yours.

<!-- run: chmod +x tools/link && sh -n tools/link -->

~~~bash
chmod +x tools/link
docker build -q -t ringlab tools/ringlab
~~~

### Step 3. The formula against the clock

Create `py/bench_ring.py`:

<!-- file: py/bench_ring.py -->
~~~python
"""All-reduce times on this link, next to what bandwidth and delay predict.

usage: bench_ring.py [RATE in Mbit/s] [DELAY in ms]
"""
import sys
import time

import torch
from ring import Ring


def ring_time(world, n, rate, delay):
    return 2 * (world - 1) * (delay + 4 * n / world / rate)


ring = Ring(timeout=60)
rate, delay = (float(a) for a in sys.argv[1:3]) if len(sys.argv) > 2 else (0, 0)
for n in (4, 10_000, 100_000, 1_000_000, 10_000_000):
    x, rounds = torch.zeros(n), 2 if n > 1e6 else 10
    ring.all_reduce(x)
    start = time.perf_counter()
    for _ in range(rounds):  # one by one, ranks would start their clocks at different moments
        ring.all_reduce(x)
    took = (time.perf_counter() - start) / rounds * 1e3
    if ring.rank == 0:
        guess = f"predicted {ring_time(ring.world, n, rate * 1e6 / 8, delay / 1e3) * 1e3:8.1f} ms" if rate else ""
        print(f"{n:9} numbers: {took:8.1f} ms  {guess}", flush=True)
~~~

Predict for 1 Gbit/s and 1 ms, with four ranks: from which size on does the bandwidth cost more than the delay?

<!-- run: .venv/bin/python py/launch.py 4 py/bench_ring.py -->

~~~bash
./tools/link 1gbit 1ms .venv/bin/python py/launch.py 4 py/bench_ring.py 1000 1
./tools/link 1gbit 1ms .venv/bin/python py/launch.py 2 py/bench_ring.py 1000 1
./tools/link 200mbit 5ms .venv/bin/python py/launch.py 4 py/bench_ring.py 200 5
~~~

~~~text
$ ./tools/link 1gbit 1ms .venv/bin/python py/launch.py 4 py/bench_ring.py 1000 1
        4 numbers:      7.2 ms  predicted      6.0 ms
    10000 numbers:      7.3 ms  predicted      6.5 ms
   100000 numbers:     10.5 ms  predicted     10.8 ms
  1000000 numbers:     57.0 ms  predicted     54.0 ms
 10000000 numbers:    549.5 ms  predicted    486.0 ms
$ ./tools/link 1gbit 1ms .venv/bin/python py/launch.py 2 py/bench_ring.py 1000 1
        4 numbers:      2.4 ms  predicted      2.0 ms
    10000 numbers:      2.5 ms  predicted      2.3 ms
   100000 numbers:      5.8 ms  predicted      5.2 ms
  1000000 numbers:     36.5 ms  predicted     34.0 ms
 10000000 numbers:    369.2 ms  predicted    322.0 ms
$ ./tools/link 200mbit 5ms .venv/bin/python py/launch.py 4 py/bench_ring.py 200 5
        4 numbers:     32.5 ms  predicted     30.0 ms
    10000 numbers:     32.3 ms  predicted     32.4 ms
   100000 numbers:     47.9 ms  predicted     54.0 ms
  1000000 numbers:    268.7 ms  predicted    270.0 ms
 10000000 numbers:   2584.7 ms  predicted   2430.0 ms
~~~

The formula has two numbers in it, and it's right to within about 20% over a range of a million in size. At the small end you see six delays and nothing else. At 1 Gbit/s, the two terms are equal at 500,000 numbers.

The largest size is always slower than predicted, by around a tenth. The formula leaves out the additions, the copies in and out of the kernel, and the packets' headers. Without any shaping, the same list still takes time:

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/bench_ring.py | tail -1
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/bench_ring.py | tail -1
 10000000 numbers:     97.5 ms
~~~

### Step 4. What it means for training

Take four ranks and the 1 Gbit/s link. A model of 10 million weights spends half a second per step on the ring. If the computation takes a second, a third of the time goes to the network. There are three ways out: send less, send while you compute, or buy a faster link. Lesson 03 is about the second.

> **Not measured here.** GPUs in one machine often talk over NVLink, at tens to hundreds of gigabytes per second, with delays of microseconds. The formula is the same, and NCCL uses one like it, as you'll see in lesson 07. But we haven't measured any such link.

## Break it

**Time each call on its own.** This is how we first wrote the benchmark. Create `py/skewed.py`:

<!-- file: py/skewed.py -->
~~~python
"""One all-reduce at a time, each after a barrier: a clock that starts too late on some ranks."""
import statistics
import time

import torch
from ring import Ring

ring = Ring()
x, times = torch.zeros(4), []
for _ in range(20):
    ring.barrier()  # everybody has arrived...
    start = time.perf_counter()  # ...but not everybody has left yet
    ring.all_reduce(x)
    times.append((time.perf_counter() - start) * 1e3)
median = torch.zeros(ring.world)
median[ring.rank] = statistics.median(times)
ring.all_reduce(median)
if ring.rank == 0:
    print("each rank's median:", *(f"{t:.1f} ms" for t in median.tolist()))
~~~

<!-- run: .venv/bin/python py/launch.py 4 py/skewed.py -->

~~~bash
./tools/link 1gbit 5ms .venv/bin/python py/launch.py 4 py/skewed.py
~~~

~~~text
$ ./tools/link 1gbit 5ms .venv/bin/python py/launch.py 4 py/skewed.py
each rank's median: 38.0 ms 42.2 ms 26.4 ms 21.9 ms
~~~

Six steps of 5 ms can't take less than 30 ms. And yet some ranks report less. A barrier promises that everybody has *arrived*. It doesn't let everybody go at the same moment. A rank that leaves late finds its first messages already waiting, and its clock has missed the time that they took.

`bench_ring.py` runs many in a row and divides. The skew happens once, and the rounds in between are honest. If a measurement beats physics, suspect the clock.

## Check it

Your measured times are within about 20% of the formula from 10,000 to 10 million numbers. At 4 numbers, they're close to six delays.

**Explain it:** Where does each part of the formula come from? Why does the ring's time hardly grow with the number of ranks for a big list, and why does it for a small one? When is sending everything to rank 0 the better choice? Which costs does the formula leave out? Why can a clock behind a barrier show less time than the delays allow?

**Read.** `man tc-netem` and `man tc-htb`, the introductions. Then the section on ring all-reduce in Rajeev Thakur and others, [*Optimization of collective communication operations in MPICH*](https://web.cels.anl.gov/~thakur/papers/ijhpca-coll.pdf) (2005). Which algorithm do they use for short messages?

Next: half a second per step. Lesson 03 hides most of it behind the computation.
