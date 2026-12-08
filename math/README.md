# Maths

The mathematics that systems work actually uses, tied to systems you've built. Each guide is built like the lessons and checked the same way: the formula, then code that tests it, then a measurement of something real. A parallel track, like [DSA](../dsa/README.md): start each guide when you reach the phase it serves.

| # | Guide | The question | Serves | You'll measure |
|---|---|---|---|---|
| 01 | [Probability and queueing](01-queueing/README.md) | Why does a service at 90% feel broken when one at 70% feels fine? | Core 01's queue; [Core 06](../2-core/06-linux-networking-and-profiling/README.md)'s knee | Little's law and Pollaczek–Khinchine, on your own Switchyard |
| 02 | [Proofs and invariants](02-proofs-invariants/README.md) | How do you know something holds in **every** case? | Core 07 and Consensus in depth; the Research MSc | Every state of a Raft election, with a model checker you write |
| 03 | [Linear algebra for ML and GPUs](03-linear-algebra/README.md) | Why does AI run on GPUs? | Serving and scaling models | Arithmetic intensity and the roofline, on your own CPU |
| 04 | [Capacity planning with headroom](04-capacity-planning/README.md) | What load can the fleet serve after losing a replica? | Core 08 and the capstones | Mean in-flight requests against a recorded proxy trial |
| 05 | [Probability and statistics for measurement](05-probability-and-statistics/README.md) | How sure are you of a rate, a p99, or "B is faster"? | After Core 02; every gate that reports a rate, a percentile or a comparison | Intervals, exact permutation tests and power, on your own Core 02 runs |

## How to work through it

1. Read the guide, and type the code. Use the setup given in each guide.
2. Work out each formula by hand before you run the code.
3. Do the practice alone. There are no solutions in this repository.

CI replays these guides, and runs their tests. It doesn't rerun the measurements, which need your running Switchyard, or a quiet machine. Those outputs were captured by hand on one laptop, and each guide says which ones they are.

## What each one found

- **Queueing:** Little's law held to within about 2% on all 27 stable runs against a real broker and database. Below 93% utilisation, Pollaczek–Khinchine predicted Switchyard's latency with a median measured-to-predicted ratio of 0.88 to 0.97. Making jobs predictable nearly halved their wait at the same load.
- **Proofs:** Raft's vote rules hold in all 8,836 reachable states of a small model, and breaking either rule gives a short counterexample. "At most one leader" is true but not inductive; adding *why* it's true makes it provable.
- **Linear algebra:** the same multiplies and adds ran about 20 times faster as a matrix multiply than as a dot product over main memory, and a roofline fitted to one operation predicted another to within about 15%.
- **Probability and statistics:** with 16 trials and a 2% rate, the textbook "95%" interval for a rate contained the truth 27.5% of the time; Wilson's stayed near 95%. A p99 needs 368 samples before its interval has an upper end. An A/A test checked 20 times declared a difference 23.8% of the time. On real runs, Switchyard's race-detector build was slower in every run (exact p = 0.008, the smallest 5 runs against 5 can give), and the same design would reliably detect a p99 change of about 0.09 ms.

## Limits

Queueing theory describes long-run averages, and a queue near saturation needs far longer to settle than the runs here. A small model is checked for three servers and two terms, which isn't a proof for all sizes. The roofline ignores caches between the two extremes. The statistics guide's intervals assume independent samples, which requests in one run aren't quite. Each guide lists its own.
