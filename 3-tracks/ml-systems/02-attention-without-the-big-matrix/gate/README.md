# Gate · Attention without the big matrix

From your lab directory, after [lesson 07](../lessons/07-one-session-on-the-t4.md), run:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/02-attention-without-the-big-matrix/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint, and `tools/lab` mounts it read-only, as you set it up in the deep dive's lesson 08. The gate needs no GPU and leaves your code alone. It takes about a minute.

The first line of its output names the seed of its random numbers. To repeat a run, set it inside the container: `./tools/lab env GATE_SEED=7 bash ...`.

| Check | Passing result |
|---|---|
| The state | `running.py` matches a sum in double for rows with the largest score first, last or anywhere, in tiles of 1, 13 and 300, and after merging two parts |
| Values | `attention` matches the gate's own reference in 32 cases for each type: four prompt lengths, small and large scores, causal and full, tiles of 64 and 32. The limit follows the size of the scores |
| The future | Changing every token after a random one changes none of the earlier results. The first block gives clean results even if later tiles are full of `NaN`, so it never works on them |
| The T4's version | With the settings that `attention` picks by itself, a block needs at most 64 KiB of shared memory and spills at most 64 bytes for each thread |
| The session | The rehearsal passes: every step has a prediction, and the steps that can run here run |
| Planted bugs | Six copies with one bug each are caught: a missing repair in the kernel and in the Python version, keys that don't exist, the future within a tile, work on later tiles, and shares in half |

It can't tell you how fast your kernel is. That needs the T4, and lesson 07's report.

The [review lab](../review-lab.md) has its own gate, `gate/review-lab.sh`. Its checks are on [a separate page](review-lab.md), because each one is named after the problem it looks for: read it after you've written your review.

A pass looks like this:

~~~text
== your code, with data from seed 7
PASS  a row in tiles of 1, 13 and 300: error 1.8e-06
PASS  two parts merged: error 5.1e-07
PASS  float32: 32 cases match the reference
PASS  float16: 32 cases match the reference
PASS  tiles of 64: another future after token 185 changes 0 earlier results
PASS  tiles of 32: another future after token 153 changes 0 earlier results
PASS  the first block never works on later tiles
== what the T4 would run
PASS  fp32, tiles of 64, 8 warps: 49152 bytes of shared memory, 0 bytes spilled
PASS  fp16, tiles of 32, 8 warps: 16384 bytes of shared memory, 0 bytes spilled
== the session
PASS  every step has a prediction, and what can run here runs
== planted bugs
caught: keys that do not exist: float32, T 1, D 32, size 1, tiles of 64, full: error 2.4e+00
caught: no repair for one row: a row in tiles of 1, 13 and 300: error 1.6e+00
caught: no repair: float32, T 97, D 64, size 1, tiles of 64, causal: error 5.3e-01
caught: shares in half: float32, T 1, D 32, size 1, tiles of 64, causal: error 4.1e-04
caught: the future in its own tile: tiles of 64: another future after token 185 changes 114 earlier results
caught: work on the future: the first block never works on later tiles
attention gate: pass
~~~
