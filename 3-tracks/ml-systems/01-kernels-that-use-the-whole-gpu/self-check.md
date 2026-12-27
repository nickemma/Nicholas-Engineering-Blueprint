# Self-check · Kernels that use the whole GPU

| Lesson | Explain from memory |
|---|---|
| 01 | What are the two limits of a roofline, and what decides which one applies? Why does a processor need many independent multiply-adds at once? How can a benchmark give right answers and a false peak? |
| 02 | Why can one formula have two intensities? Why does a column of 1,024 floats not fit in a cache with room for 8,192 lines? What does it mean if a loop is far *below* its roof? |
| 03 | What does each of the two barriers wait for? Why must a thread outside the matrix keep working? What does a run on the CPU prove, and what doesn't it? |
| 04 | Which four things can limit how many blocks fit on an SM? How does an `R` × `R` patch save loads? When do more warps stop helping? |
| 05 | What do you lose with fewer digits, and what with a smaller exponent? Why are values around zero a weak test? Why is a sum in 32 bits nearly free? |
| 06 | Why may you subtract the largest score? Which two accidents does that prevent? Why can `std::max` hide a `NaN`? |
| 07 | Why can a kernel be far below its roof, with nothing wrong with the roof? When does a load cost no time? How did the compiler undo your change, and how did you see it? |
| 08 | Why does the dry run refuse a step without a prediction? What do you do with a prediction that was wrong? |

## Rebuild it from memory

Write `matmul_tiled` on paper: the tiles in shared memory, the loads, both barriers and the sum. Next to each barrier, write what goes wrong without it, and at which matrix sizes a test would notice.

Then take a kernel with tiles of 32, patches of 4 and 40 registers per thread. Work out its intensity in global memory, how many bytes of shared memory a block takes, how many blocks fit on an SM, and which limit it meets first. `py/limits.py` knows the answer.

Last, describe how you'd find out, without a GPU, whether a kernel's loads for the next tile really start early.

Check your answers against [lesson 03](lessons/03-tiles-in-shared-memory.md), [lesson 04](lessons/04-registers-and-occupancy.md) and [lesson 07](lessons/07-against-cublas.md).
