# 07 Read NCCL

## The problem

On real GPUs, nobody uses your ring. They use NCCL, NVIDIA's library for these operations. PyTorch calls it whenever you train on more than one NVIDIA GPU. It has hundreds of thousands of lines, and a reputation for hanging without saying why.

You've written the core of it. In this lesson you'll find your own loops in its source, compare its formula with yours, and learn what its messages mean. It's a reading lesson, and it needs no GPU.

## The mental model

- **NCCL is a set of kernels and a set of threads.** The kernels run on the GPUs, add numbers and copy them. The threads on the CPU move bytes to other machines.
- **It chooses.** Ring or tree, one of three protocols, how many rings at once: a cost model predicts the time for every combination and takes the smallest.
- **It starts with TCP, whatever the fast network is.** The ranks have to find each other before they can use anything better.
- **Its rules are yours.** Everybody calls the same operations in the same order. If one rank doesn't, all of them wait.

## The pattern

To read a big code base, bring something small that you understand, and look for the place where it matches. Write down what's the same, and then ask about each difference what it buys.

## Build it

### Step 1. Get the source

Fetch one tagged version, without its history:

~~~bash
mkdir -p build
git clone -q --depth 1 --branch v2.32.7-1 https://github.com/NVIDIA/nccl build/nccl
grep -n 'void runRing' -A 65 build/nccl/src/device/all_reduce.h
~~~

Line numbers and names below are from this version.

### Step 2. Your loops

`runRing` in `src/device/all_reduce.h` runs on the GPU. Put it next to your `reduce_scatter` and `all_gather`. The parts of the list are called chunks there, and the function `modRanks` is your `% self.world`:

| NCCL | Yours |
|---|---|
| step 0: `chunk = modRanks(ringIx + nranks - 1)`, then `directSend` | step 0 of `reduce_scatter`: send part `rank - 1` |
| "k-2 steps: reduce and copy to next GPU": `directRecvReduceDirectSend` | the steps between: receive, add, and send that part in the next step |
| "step k-1": `chunk = ringIx`, `directRecvReduceCopyDirectSend` | the last addition, for your own part, and the first step of `all_gather` |
| "k-2 steps: copy to next GPU": `directRecvCopyDirectSend` | the other steps of `all_gather` |
| the last `directRecv` | the last receive |

The same parts, in the same order. Now the differences. For each one, work out what it buys before you read on:

1. **Receiving, adding and sending are one call.** Your ranks wait for a whole part, then add, then send it. NCCL works on small slices. It sends the first slice of a part on while the rest is still arriving.
2. **There's an outer loop** over `elemOffset`. A long list goes through a buffer of fixed size, piece by piece.
3. **It runs on several channels.** Each is a ring of its own, for its own share of the list, and the rings may use different cables.
4. **`fence` and `sendall` have no counterpart.** On one machine, a GPU writes straight into its neighbour's memory, and then sets a flag.

### Step 3. Your formula

Now `src/tuning/ring.cc`. The line that sets the bandwidth is:

~~~cpp
comm->tuningContext.generalBandwidths[c][algo][proto] = busBw * comm->nRanks / nSteps;
~~~

For an all-reduce over *P* ranks, `nSteps` is 2(*P* − 1). So the time for *n* bytes is *n* × 2(*P* − 1) / (*P* × bandwidth). That's the second half of your formula. The first half is a few lines further down:

~~~cpp
comm->tuningContext.generalLatencies[c][algo][proto] +=
  (nSteps - nInterSteps) * intraLat + nInterSteps * interLat;
~~~

That's 2(*P* − 1) delays, only that a step inside a machine has another delay than one between machines.

Look for two more things in the file, and write down what you think they mean:

- `plateauFactor`: the model multiplies the delay by 1.4 or 1.9 for some sizes. Lesson 02 has a range of sizes where the formula was off as well.
- `getNetOverhead`: it asks for the maker of the CPU. Why would a GPU library do that?

Then open `src/tuning/tree.cc`. A tree has about log₂(*P*) levels and not 2(*P* − 1) steps. For which sizes will it win?

### Step 4. How they meet

In `src/bootstrap.cc`, find `socketRingConnect`:

~~~bash
grep -n 'socketRingConnect(' -A 13 build/nccl/src/bootstrap.cc | head -16
~~~

Compare it with the constructor of your `Ring`. The first connections of every NCCL job form a TCP ring, and the ranks use it to tell each other their addresses. That explains the most common trouble. If NCCL picks the wrong network card for it, for example one that Docker made, the job hangs before the first GPU does anything. The setting for that is `NCCL_SOCKET_IFNAME`.

### Step 5. When it hangs

Match each symptom with something that you've seen in this module, and say what you'd look at first:

| Symptom | Think of |
|---|---|
| All GPUs show 100% load, and no step ends | Lesson 01: everybody waits for somebody. A GPU that waits in a kernel looks busy |
| It works with small models and hangs with big ones | Lesson 01's "Break it" |
| It hangs at the first step after somebody added `if rank == 0: validate()` | Rank 0 calls an operation that the others don't. The order isn't the same any more |
| `Connection closed by remote peer` on one rank | Lesson 06: the *neighbour* died. The interesting log is the neighbour's |
| Ten minutes of nothing, then a timeout from PyTorch's watchdog | Lesson 06's silence |

`NCCL_DEBUG=INFO` makes NCCL print its version, the network it found, the rings it built, and what it uses for each connection. Turn it on for the first run on any new machine, while everything works. Then you know what healthy looks like.

### Step 6. Optional: two real GPUs

This is the only step in the module that needs GPUs, and it's not free. A machine with two GPUs can be rented by the hour. Predict first. Look up the bandwidth of the link between the two, use your formula for *P* = 2, and write down the time for 1 KB, 1 MB and 1 GB. Then:

~~~bash
NCCL_DEBUG=INFO torchrun --nproc-per-node=2 py/nccl_ring.py 2>&1 | tee nccl.txt
~~~

<!-- file: py/nccl_ring.py -->
~~~python
"""All-reduce between real GPUs. Run it with torchrun, one process for each GPU."""
import time

import torch
import torch.distributed as dist

dist.init_process_group("nccl")
rank = dist.get_rank()
torch.cuda.set_device(rank)
for n in (256, 262_144, 268_435_456):
    x = torch.ones(n, device="cuda")
    dist.all_reduce(x)  # the first call also builds the connections
    rounds = 20
    torch.cuda.synchronize()
    start = time.perf_counter()
    for _ in range(rounds):
        dist.all_reduce(x)
    torch.cuda.synchronize()
    took = (time.perf_counter() - start) / rounds
    if rank == 0:
        print(f"{4 * n:11} bytes: {took * 1e6:10.1f} us, {4 * n / took / 1e9:6.1f} GB/s")
dist.destroy_process_group()
~~~

<!-- run: .venv/bin/python -m py_compile py/nccl_ring.py -->

> **Not measured.** We haven't rented such a machine, so there are no numbers of ours here, and no claim about how fast it is.

## Break it

**Another order on one rank.** The mistake behind most hangs takes one line. Create `py/order.py`, where one rank validates first:

<!-- file: py/order.py -->
~~~python
"""Two all-reduces, and one rank that puts another one in between."""
import sys

import torch
from ring import Ring

ring = Ring(timeout=3)
loss, grad = torch.full((4,), 1.0), torch.full((4 * int(sys.argv[1]),), 10.0)
if ring.rank == 0:
    score = torch.full((4,), 100.0)
    ring.all_reduce(score)  # "only rank 0 needs the score"
ring.all_reduce(loss)
ring.all_reduce(grad)
print(f"rank {ring.rank}: loss {loss.tolist()}, grad {grad[:4].tolist()}", flush=True)
~~~

<!-- run: ! .venv/bin/python py/launch.py 4 py/order.py 1 -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/order.py 1 2>&1 | grep -E 'rank .:|Error' | sort | uniq -c
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/order.py 1 2>&1 | grep -E 'rank .:|Error' | sort | uniq -c
      1     raise ConnectionError(f"rank {(self.rank - 1) % self.world} is gone")
      1 ConnectionError: rank 3 is gone
      1 rank 1: loss [103.0, 103.0, 103.0, 103.0], grad [31.0, 31.0, 31.0, 31.0]
      1 rank 2: loss [103.0, 103.0, 103.0, 103.0], grad [31.0, 31.0, 31.0, 31.0]
      1 rank 3: loss [103.0, 103.0, 103.0, 103.0], grad [31.0, 31.0, 31.0, 31.0]
~~~

ordernotes

## Check it

You can point to the line in `runRing` for each of your two loops, and to both halves of your formula in `ring.cc`.

Then run the module's gate.

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/04-training-on-many-machines/gate/run.sh" "$PWD" -->

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/04-training-on-many-machines/gate/run.sh" "$PWD"
~~~

[The gate's page](../gate/README.md) says what it checks. After it comes the [review lab](../review-lab.md), which is required too.

**Explain it:** Which part does a rank send first, in your code and in NCCL's? What does passing on slices buy, compared with your version? Where do `nSteps` and `nRanks` in the bandwidth come from? When does a tree beat a ring? Why does a GPU that's waiting look busy? A log says that the connection was closed by the remote peer. Whose log do you read next?

**Read.** NCCL's user guide, the page on [troubleshooting](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting.html). Which of its settings would have helped you with the bugs in this module?
