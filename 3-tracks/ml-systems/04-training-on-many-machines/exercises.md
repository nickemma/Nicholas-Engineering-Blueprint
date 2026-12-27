# Exercises · Training on many machines

Two separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) and the [review lab](review-lab.md)'s gate pass. Copy `py/`, `tools/` and `requirements.txt` from your lab into a new directory for each, and install the requirements there.

## Exercise 1: keep only your own weights

Lesson 04's table has a third column. In it, a rank keeps only its part of the weights and of the gradient. Before it needs a layer, it gathers that layer from everybody. After using it, it lets go. That's how models are trained that don't fit on any single GPU.

### What you hand in

- **`py/own_part.py`**, with a class `OwnPart(ring, net_sizes)` whose `step(t, size)` trains like the others.
- **`py/check_own_part.py`**, which compares its weights with one process, and reports the largest number of weight and gradient bytes that a rank held at any moment.
- **`NOTES.md`**: bytes sent in a step, counted and on paper, and the memory against lesson 04's table.

### Done when

1. After 30 steps with clipping, the gathered weights differ from one process by less than 1e-6, on 2, 3 and 4 ranks.
2. With eight equal layers and four ranks, a rank never holds more than its own quarter and two whole layers of weights.
3. The bytes match your formula to within 1%.
4. A job that's killed and started again ends with the same bits.

### Hints

Cut each layer into parts, not the whole flat list. The backward pass needs a layer's weights again after the forward pass has let go of them. `torch.autograd.Function` lets you write both directions of one layer yourself: what does its backward have to fetch, and what does it have to send away?

## Exercise 2: a tree for short lists

NCCL chooses between a ring and a tree. For a list of four numbers on eight ranks, your ring takes 14 delays. If ranks pair up, and then pairs of pairs, three rounds are enough to add everything up.

### What you hand in

- **`py/tree.py`**, with `all_reduce(x)` for ranks that can talk to more than two others. Every pair of ranks may have a connection.
- **`py/bench_tree.py`**, which finds the size at which the ring starts to win, on a link that you choose.
- **`NOTES.md`**: the tree's formula, the predicted and the measured crossing, and a rule for `choose(n, world, rate, delay)`.

### Done when

1. It's right for 2, 4 and 8 ranks, and all of them have the same bits.
2. On a link with 5 ms of delay, a list of four numbers on eight ranks takes less than half of the ring's time.
3. Your predicted crossing is within a factor of 2 of the measured one, on two different links.
4. `choose` picks the faster way for ten sizes on each side of it.

### Hints

In each round, rank *r* swaps everything it has with one partner. Which bit of *r* tells you who that is? Both sides then add the same two lists. Do they add them in the same order, and does that matter for the bits? And what does the pairing do to the bytes: how much does each rank send in total, compared with the ring?
