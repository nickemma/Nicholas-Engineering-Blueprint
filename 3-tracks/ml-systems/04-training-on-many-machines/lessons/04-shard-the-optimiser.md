# 04 Shard the optimiser

## The problem

Adam keeps two extra numbers for every weight. So a model with 7 billion weights in float32 needs 28 GB for the weights, 28 GB for the gradients and 56 GB for Adam, on *every* rank. And every rank then works out the same update as all others, from the same numbers.

You'll give each rank a quarter of the optimiser's state, and find that it costs no extra traffic at all.

## The mental model

- **Adam works on each weight by itself**, like a map. Weight 7 needs only its own gradient and its own two numbers. So any slice can be updated separately.
- **An all-reduce was two halves.** After the first half, each rank holds the finished sum for its own part, and nothing else. That's exactly what it needs to update its own part.
- **So put the update between the two halves.** Reduce-scatter the gradient, update your part, all-gather the *weights*. The same bytes travel as before.
- **To shard** something is to split it so that every piece has one owner. This recipe is the first stage of what's called ZeRO.
- **Whatever isn't a map needs care.** Anything that looks at all weights at once must now ask all ranks.

## The pattern

Look for state that every rank keeps, and that each number of the result needs only a small part of. Give every part one owner. Then go through the program again and look for lines that quietly assumed they could see everything.

## Build it

### Step 1. Count first

For four ranks and *N* weights, in float32:

| On each rank | Whole | Optimiser sharded | Weights sharded as well |
|---|---:|---:|---:|
| Weights | 4 *N* bytes | 4 *N* | *N*, and one layer at a time |
| Gradient | 4 *N* | 4 *N* | *N*, and one layer at a time |
| Adam's state | 8 *N* | 2 *N* | 2 *N* |
| Sent in a step | 6 *N* | 6 *N* | 9 *N* |

The last column goes further: a rank keeps only its own weights, fetches each layer before using it, and forgets it again. It fetches once for the forward pass and once for the backward pass. That's the third stage of ZeRO, and PyTorch's version is called FSDP. You'll find it in the [exercises](../exercises.md). Here you build the middle column.

### Step 2. The update between the halves

Put this into `py/parallel.py`, before `WAYS`:

<!-- edit: py/parallel.py -->
~~~python
WAYS = {"whole": Whole, "overlapped": Overlapped}
~~~
~~~python
class Sharded(Whole):
    """Each rank keeps the optimiser's state for its own part of the weights only."""

    def __init__(self, ring, net):
        super().__init__(ring, net)
        at = ring.bounds(net.flat)
        self.mine = slice(at[ring.rank], at[ring.rank + 1])
        self.adam = Adam(self.mine.stop - self.mine.start)

    def step(self, t, size):
        backward(self.net, t, size, self.ring.rank, self.ring.world)
        self.ring.reduce_scatter(self.net.grad)
        with torch.no_grad():
            self.adam.step(self.net.flat[self.mine], self.net.grad[self.mine], t + 1)
            self.ring.all_gather(self.net.flat)


WAYS = {"whole": Whole, "overlapped": Overlapped, "sharded": Sharded}
~~~

`self.mine` is the part of the flat list that this rank is home to. The ring cuts every list of the same length in the same places, so the gradient's part and the weights' part belong together.

<!-- run: .venv/bin/python py/launch.py 4 py/check_parallel.py && .venv/bin/python py/launch.py 3 py/check_parallel.py -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py
ok   whole      difference from one process 6.0e-08, ranks agree, 37248 bytes sent a step, 12416 numbers of state
ok   overlapped difference from one process 6.0e-08, ranks agree, 37248 bytes sent a step, 12416 numbers of state
ok   sharded    difference from one process 6.0e-08, ranks agree, 37248 bytes sent a step, 3104 numbers of state
~~~

The same number of bytes, and a quarter of the state. The result agrees as well.

### Step 3. And the time?

~~~bash
./tools/link 1gbit 0.1ms .venv/bin/python py/launch.py 4 py/bench_step.py
~~~

~~~text
$ ./tools/link 1gbit 0.1ms .venv/bin/python py/launch.py 4 py/bench_step.py
6.3 million weights: compute 209 ms, all-reduce 327 ms, update 228 ms
whole      785 ms a step
overlapped 659 ms a step
sharded    577 ms a step
~~~

Sharding is *faster* than the whole version, and by about three quarters of the update. Each rank now updates only its own weights, and that work was the same on all four before. We set out to save memory, and got time on top.

### Step 4. A line that sees everything

Large models are trained with **clipping**: if the gradient as a whole is too long, it's scaled down. Its length is the root of the sum of *all* squares. No rank has all the gradient any more. But each has its own part of it, finished, and sums can be shared.

Teach all versions to clip. In `Whole`:

<!-- edit: py/parallel.py -->
~~~python
        self.reduce()
        with torch.no_grad():
            self.adam.step(self.net.flat, self.net.grad, t + 1)
~~~
~~~python
        self.reduce()
        with torch.no_grad():
            self.clip(self.net.grad)
            self.adam.step(self.net.flat, self.net.grad, t + 1)

    def clip(self, grad, longest=0.5):
        """Scale the gradient down if it's too long as a whole."""
        length = self.squares(grad) ** 0.5
        if length > longest:
            grad *= longest / length

    def squares(self, grad):
        return grad.square().sum().item()
~~~

And in `Sharded`:

<!-- edit: py/parallel.py -->
~~~python
        with torch.no_grad():
            self.adam.step(self.net.flat[self.mine], self.net.grad[self.mine], t + 1)
            self.ring.all_gather(self.net.flat)
~~~
~~~python
        with torch.no_grad():
            self.clip(self.net.grad[self.mine])
            self.adam.step(self.net.flat[self.mine], self.net.grad[self.mine], t + 1)
            self.ring.all_gather(self.net.flat)

    def squares(self, grad):
        """Every rank knows the squares of its own part. Together they know them all."""
        total = torch.zeros(self.ring.world)
        total[self.ring.rank] = grad.square().sum()
        self.ring.all_reduce(total)
        return total.sum().item()
~~~

<!-- run: .venv/bin/python py/launch.py 4 py/check_parallel.py -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py
ok   whole      difference from one process 3.0e-08, ranks agree, 37248 bytes sent a step, 12416 numbers of state
ok   overlapped difference from one process 6.0e-08, ranks agree, 37248 bytes sent a step, 12416 numbers of state
ok   sharded    difference from one process 1.2e-07, ranks agree, 37272 bytes sent a step, 3104 numbers of state
~~~

A few more bytes, for the four numbers that travel around. `squares` puts each rank's sum in a place of its own, and only then adds them. So all ranks add the same four numbers in the same order, and get the same bits.

## Break it

**Clip by what you can see.** Leave out the override, so that each rank uses the length of its own part:

<!-- edit: py/parallel.py -->
~~~python
        self.ring.all_reduce(total)
        return total.sum().item()
~~~
~~~python
        return total.sum().item()
~~~

<!-- run: ! .venv/bin/python py/launch.py 4 py/check_parallel.py -->

~~~bash
./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/launch.py 4 py/check_parallel.py
ok   whole      difference from one process 3.0e-08, ranks agree, 37248 bytes sent a step, 12416 numbers of state
ok   overlapped difference from one process 6.0e-08, ranks agree, 37248 bytes sent a step, 12416 numbers of state
FAIL sharded    difference from one process 2.1e-03, ranks agree, 37248 bytes sent a step, 3104 numbers of state
exit 1
~~~

Look closely at the last line. The ranks *agree*. They have to, because every weight has one owner, and the others copy it. But each owner scaled its part differently, so the direction of the step is wrong. Nothing crashes, and nobody disagrees. Only the comparison with a single process shows it.

<!-- edit: py/parallel.py -->
~~~python
        return total.sum().item()
~~~
~~~python
        self.ring.all_reduce(total)
        return total.sum().item()
~~~

<!-- run: .venv/bin/python py/launch.py 4 py/check_parallel.py -->

## Check it

All three ways differ from a single process by less than 1e-6, with clipping. With four ranks, the sharded one has 3,104 numbers of state on each, and the others have 12,416.

**Explain it:** Why can Adam be cut into slices? What travels in the second half now, and why is it the same number of bytes? Why did sharding make the step faster here? What does "agree" prove about the weights of a sharded job, and what doesn't it? Name another line of a training loop that looks at the whole gradient or all weights. How much memory does the third stage save, and what does it cost?

**Read.** Samyam Rajbhandari and others, [*ZeRO: memory optimizations toward training trillion parameter models*](https://arxiv.org/abs/1910.02054) (2019), sections 3 to 5. Which columns of the table in Step 1 are its stages 1 and 3?

Next: no rank has the whole optimiser any more. So who writes the checkpoint? Lesson 05.
