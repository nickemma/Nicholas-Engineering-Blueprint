# Gate · Kernels that use the whole GPU

From your lab directory, after [lesson 08](../lessons/08-one-session-on-the-t4.md), run:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/01-kernels-that-use-the-whole-gpu/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint, and `tools/lab` mounts it read-only, as you set it up in the deep dive's lesson 08. The gate needs no GPU and leaves your files alone. It takes about a minute.

The first line of its output names the seed of its random numbers. To repeat a run, set it inside the container: `./tools/lab env GATE_SEED=15616 bash ...`.

| Check | Passing result |
|---|---|
| Values | Your kernels match sums in double: matrix multiply at six sizes that aren't in the lessons, the 16-bit kernel with float sums on positive values only, and softmax on scores up to 1,000, near -5,000, near 1e30, and with one score left by the mask. The random numbers are new each time |
| Races | ThreadSanitizer is silent in all of them |
| Bounds | AddressSanitizer and UndefinedBehaviorSanitizer are silent in all of them |
| Machine code | No kernel spills registers. Tiles of 16 make at most one global load for 8 multiply-adds, and 64, 4 at most one shared load for 8. In `matmul_ahead`, every load for the next tile comes before a quarter of the arithmetic |
| Predictions | The session's dry run passes: six programs compile, and every step has a prediction in `gpu/REPORT.md` |
| Planted bugs | Six copies with one bug each are caught: a lost barrier, a softmax without the shift, a maximum that starts at 0, sums in half, one tile too many, and loads that the compiler may move |

The kernels run through the gate's own `cpu.h`, not through your `csrc/cpu_cuda.h`, so a mistake there can't hide one in a kernel.

It can't tell you how fast your kernels are. That needs the T4, and lesson 08's report.

The [review lab](../review-lab.md) has its own gate, `gate/review-lab.sh`. Its checks are on [a separate page](review-lab.md), because each one is named after the problem it looks for: read it after you've written your review.

A pass looks like this:

~~~text
== your kernels, with data from seed 32095
PASS  matmul_naive: 6 cases
PASS  matmul_tiled: 6 cases
PASS  matmul_registers: 12 cases
PASS  matmul_ahead: 6 cases
PASS  half precision, summed in float: 4 cases
PASS  softmax: 20 cases
PASS  no data race, says ThreadSanitizer
PASS  no access outside the arrays, says AddressSanitizer
== the T4's machine code
PASS  no kernel spills registers: 0 bytes at most
PASS  tiles: at most 1 global load for 8 multiply-adds: 2 for 16
PASS  patches: at most 1 shared load for 8 multiply-adds: 128 for 1024
PASS  ahead: every load starts before a quarter of the arithmetic is done: 32 of 32
== predictions
PASS  every step of the T4 session has a prediction
== planted bugs
caught: loads left to the compiler: ahead: every load starts before a quarter of the arithmetic is done: 0 of 31
caught: no second barrier: data race
caught: sums in half: matmul_half<FloatSums>, n = 64
caught: no shift: softmax, scores to 1000
caught: one tile too many: heap-buffer-overflow
caught: the largest starts at 0: softmax, scores near -5000
kernel gate: pass
~~~
