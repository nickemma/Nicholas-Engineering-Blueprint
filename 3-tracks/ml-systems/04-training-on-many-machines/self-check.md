# Self-check · Training on many machines

| Lesson | Explain from memory |
|---|---|
| 01 | What are the two rounds of a ring all-reduce? How many bytes does each rank send, and why does that hardly grow with the number of ranks? Why does "send, then receive" work in tests and hang later? |
| 02 | What's the formula for the ring's time? Which part wins for a short list, and which for a long one? Why can a clock behind a barrier show less than the delays allow? |
| 03 | When may a layer's gradient leave? What's the shortest possible step? Why does the order of the pieces matter? |
| 04 | Why can Adam be split without extra traffic? Why do all ranks agree even when the result is wrong? Which operations need the whole gradient? |
| 05 | What makes a set of files count as a checkpoint? What does each of the two barriers promise? Why does every rank read all the parts? |
| 06 | How do you notice a dead rank, and how a frozen one? Why do all ranks stop when one does? How far apart should checkpoints be? |
| 07 | What do NCCL's `runRing` and your code have in common? What does it do that yours doesn't? What happens if only one rank makes a call? |

## Rebuild it from memory

Draw a ring of four ranks and a list in four parts. For rank 2, write down which part it sends and which it receives in each of the six steps. Mark the step after which its own part is finished.

Then plan a job. A model has 3 billion weights in float32, on 16 machines with 25 Gbit/s between them. How long does one all-reduce take? How many bytes of Adam's state does each machine keep, with and without sharding? If the computation takes two seconds per step, what's the best you can hope for with and without overlap?

Last, the machines fail once a day on average, all together, and a save takes 40 seconds. How often do you save, and how much time do saves and repeated work cost?

Check the drawing with `print` in `reduce_scatter`, and the rest with the formulas in [lesson 02](lessons/02-what-the-ring-costs.md), [lesson 04](lessons/04-shard-the-optimiser.md) and [lesson 06](lessons/06-kill-a-rank-and-carry-on.md).
