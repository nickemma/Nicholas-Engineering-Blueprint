# Gate · Training on many machines

From your lab directory, after [lesson 07](../lessons/07-read-nccl.md), run:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/04-training-on-many-machines/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint, and `tools/lab` mounts it read-only, as you set it up in the deep dive's lesson 08. The gate leaves your code alone, and trains in a temporary directory. It takes one to two minutes, and needs about a gigabyte of free memory for a moment.

The first line of its output names the seed. To repeat a run, set it inside the container: `./tools/lab env GATE_SEED=7 bash ...`.

| Check | Passing result |
|---|---|
| The ring | Six lengths on two and on five ranks, some shorter than the number of ranks. The sum is right, all ranks have the same bits, nobody sends more than the formula says, and after half the way each rank's own part is finished |
| A big list | 200 MB between two ranks, without a hang |
| Training | All three ways match one process to within 2e-6 for random layer sizes and batches that don't divide evenly, with clipping. The sharded one keeps only its own state and sends no more bytes than the others |
| Overlap | Bytes have left before the backward pass has ended |
| Recovery | After a kill at four points around a save, the job ends with the same bits. A damaged part is skipped. A checkpoint of three ranks goes on with two |
| Silence | After a freeze, the supervisor ends the attempt, and the next one ends with the same bits |
| Planted bugs | Seven copies with one bug each are caught: a lost tail, sending before receiving, no waiting, clipping by a rank's own length, no hash check, a forgotten moment, and a supervisor that's too gentle for a frozen process |

It can't tell you how fast your ring is on a real network.

The [review lab](../review-lab.md) has its own gate, `gate/review-lab.sh`. Its checks are on [a separate page](review-lab.md), because each one is named after the problem it looks for: read it after you've written your review.

A pass looks like this:

~~~text
== your code, with data from seed 7
PASS  2 ranks, 1 numbers: error 0.0e+00, 4 bytes sent
PASS  2 ranks, 1 numbers: error 0.0e+00, 4 bytes sent
PASS  2 ranks, 2 numbers: error 3.0e-08, 8 bytes sent
PASS  2 ranks, 3 numbers: error 3.0e-08, 12 bytes sent
PASS  2 ranks, 6305 numbers: error 2.4e-07, 25220 bytes sent
PASS  2 ranks, 139544 numbers: error 2.4e-07, 558176 bytes sent
PASS  5 ranks, 1 numbers: error 0.0e+00, 8 bytes sent
PASS  5 ranks, 4 numbers: error 1.2e-07, 28 bytes sent
PASS  5 ranks, 5 numbers: error 6.0e-08, 32 bytes sent
PASS  5 ranks, 6 numbers: error 6.0e-08, 40 bytes sent
PASS  5 ranks, 6305 numbers: error 6.6e-07, 40352 bytes sent
PASS  5 ranks, 139544 numbers: error 9.5e-07, 893084 bytes sent
PASS  200 MB between two ranks: done
PASS  whole, 3 ranks, layers (28, 29, 45, 1), 58 examples: off by 6.0e-08
PASS  whole: all ranks have the same weights
PASS  whole: 11532 bytes a step, 11531 are needed
PASS  overlapped, 3 ranks, layers (28, 29, 45, 1), 58 examples: off by 6.0e-08
PASS  overlapped: all ranks have the same weights
PASS  overlapped: 11532 bytes a step, 11531 are needed
PASS  sharded, 3 ranks, layers (28, 29, 45, 1), 58 examples: off by 3.0e-08
PASS  sharded: all ranks have the same weights
PASS  sharded: 11548 bytes a step, 11531 are needed
PASS  sharded: 720 of 2162 weights have their state here
PASS  overlapped: 11532 bytes had left before the backward pass ended
PASS  whole, 4 ranks, layers (28, 29, 45, 1), 58 examples: off by 6.0e-08
PASS  whole: all ranks have the same weights
PASS  whole: 12972 bytes a step, 12972 are needed
PASS  overlapped, 4 ranks, layers (28, 29, 45, 1), 58 examples: off by 6.0e-08
PASS  overlapped: all ranks have the same weights
PASS  overlapped: 12976 bytes a step, 12972 are needed
PASS  sharded, 4 ranks, layers (28, 29, 45, 1), 58 examples: off by 4.5e-08
PASS  sharded: all ranks have the same weights
PASS  sharded: 12996 bytes a step, 12972 are needed
PASS  sharded: 540 of 2162 weights have their state here
PASS  overlapped: 12976 bytes had left before the backward pass ended
PASS  FAULT='1 kill part 20': loss 0.406753, weights 288257b023d75b6e
PASS  FAULT='0 kill hash 20': loss 0.406753, weights 288257b023d75b6e
PASS  FAULT='0 kill complete 20': loss 0.406753, weights 288257b023d75b6e
PASS  FAULT='1 kill step 20': loss 0.406753, weights 288257b023d75b6e
PASS  a damaged part-2: skipping step-000030: part-2 is damaged / 3 ranks go on after step 20 / loss 0.406753, weights 288257b023d75b6e
PASS  three ranks' checkpoint on two: 2 ranks go on after step 30 / loss 0.402125, weights 5d6a6fca5a3ab849
PASS  the new checkpoint has two parts
PASS  FAULT='1 stop step 13': loss 0.406753, weights 288257b023d75b6e
== planted bugs
caught: a forgotten moment: FAULT='1 kill part 20': loss 0.432229, weights 44b63fc253111a91
caught: a gentle supervisor: FAULT='1 stop step 13': nothing: it never ended
caught: a lost tail: 3 ranks, 1 numbers: error 5.2e-01, 0 bytes sent
caught: a rank of its own length: sharded, 3 ranks, layers (28, 29, 45, 1), 58 examples: off by 6.4e-04
caught: no hash check: a damaged part-2: 3 ranks go on after step 30 / loss 0.406753, weights 288257b023d75b6e
caught: no waiting: overlapped, 3 ranks, layers (28, 29, 45, 1), 58 examples: off by 1.4e-02
caught: send before receive: 200 MB between two ranks: TimeoutError
ring gate: pass
~~~
