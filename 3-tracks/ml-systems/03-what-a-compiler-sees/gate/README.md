# Gate · What a compiler sees

From your lab directory, after [lesson 06](../lessons/06-the-same-model-in-xla-and-tvm.md), run:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/03-what-a-compiler-sees/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint, and `tools/lab` mounts it read-only, as you set it up in the deep dive's lesson 08. The gate needs no GPU and leaves your code alone. It takes one to two minutes.

The first line of its output names the seed of its random programs. To repeat a run, set it inside the container: `./tools/lab env GATE_SEED=7 bash ...`.

| Check | Passing result |
|---|---|
| Recording | A function with a loop, a number on the left of a minus, and two results gives the right graph. A branch on a value is an error |
| Random programs | 150 programs of the gate's own, on four shapes with single rows and columns among them, give PyTorch's results. The limit follows what float32 itself loses |
| The block | At most 8 kernels, and the maps move at most 55% of the bytes |
| Halves | Values up to about 1,000, whose squares overflow a half, come out right to within a half's rounding |
| `torch.compile` | With your backend, the block is one graph and at most 8 kernels. Your `step` compiles with `fullgraph=True`, makes at most 2 graphs for ten sizes, and does the right thing above and below the limit |
| The session | The rehearsal passes: every step has a prediction, and the steps that can run here run |
| Planted bugs | Seven copies with one bug each are caught: a guessed branch, a reversed subtraction, a circle, a lost result, one weight for all columns, halves in between, and a fuser that joins nothing |

It can't tell you whether your kernels are faster. That needs the T4, and lesson 05's report.

The [review lab](../review-lab.md) has its own gate, `gate/review-lab.sh`. Its checks are on [a separate page](review-lab.md), because each one is named after the problem it looks for: read it after you've written your review.

A pass looks like this:

~~~text
== your code, with programs and data from seed 7
PASS  a loop, a reversed subtraction and two results: 9 operations, and the graph runs like the function
PASS  a branch on a value is an error
PASS  150 random programs give the same results
PASS  the block: 8 kernels, maps move 51% of the bytes, error 2.4e-07
PASS  halves are computed in 32 bits: error 4.9e-04, one by one inf
PASS  torch.compile with your backend: 1 graph, 8 kernels, error 1.2e-07
PASS  your step: 2 graphs for 10 sizes, above and below the limit, error 0.0e+00
== the session
PASS  every step has a prediction, and what can run here runs
== planted bugs
caught: a circle: program 0 on 3 x 11: StopIteration
caught: a guessed branch: a branch on a value: the recording guessed
caught: a lost result: program 0 on 3 x 11: KeyError
caught: a reversed subtraction: a loop, a reversed subtraction and two results: 9 operations, and the graph does something other than the function
caught: halves all the way: halves are computed in 32 bits: error inf, one by one inf
caught: nothing joined: the block: 13 kernels, maps move 100% of the bytes, error 2.4e-07
caught: one weight for all: program 0 on 3 x 11: error 3.9e-01
graph gate: pass
~~~
