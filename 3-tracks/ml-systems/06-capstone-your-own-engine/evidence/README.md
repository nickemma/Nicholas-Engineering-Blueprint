# Capstone: your own inference engine · Evidence

The reference ran on Linux (WSL2) with Python 3.12, PyTorch 2.15.0 for the CPU and Triton 3.9.0, on an 8-core laptop (AMD Ryzen 7 PRO 5850U) with 7 GB of memory. The server, its clients and llama.cpp shared that machine.

Every timing was taken twice on mains power. Most rows came within 15% of each other, and a few moved by about a quarter. The tables show the second run.

| Check | Observation |
|---|---|
| 40 people at once | Every answer is the plain loop's, and 60 of 60 pages are free afterwards. |
| Somebody hangs up after 5 pieces | The engine stops after about 98 steps, not 900. |
| Chaos | 20 seconds, 28 people, 22 pages, three kills: no promise broken. The server was back after 2 to 3 seconds each time, most of it spent loading PyTorch. |
| A count that's lost | With no kill, the server ends up refusing everybody while it's empty. Kills hide it. |
| The words of llama.cpp (build b12030) | 184 of 200 texts are the same. Five differ in the middle, because llama.cpp keeps keys and values in float16. In float32, 189 are the same, and in the other 11 llama.cpp goes on after our end. |
| Speed against llama.cpp | One person: 349 against 1,650 tokens a second. 16 people: 527 against 1,779, and 975 after two changes. |
| Where a step goes | One token takes 480 calls into PyTorch and 1.91 ms. Its arithmetic needs 0.004 ms. |
| The slow crowd | A step took 16.9 ms: 6 ms of it for places that were filled with nothing, and 5 ms for 2,900 page faults. Without both, it takes 6.6 ms, with the same answers. |
| Speed against vLLM 0.36.0, on the T4 | One person: 38 against 90 tokens a second. 32 people: 514 against 1,204. Of 96 answers, 92 to 94 are the same. |
| Where a step goes on the T4 | Reading the weights takes 9 ms. A step takes 20 ms for one person and 25 ms for 32, because of 1,500 calls into PyTorch. |
| Real weights | A model of 15 million weights from Hugging Face writes sensible stories. Without the change of order, it's confused after one sentence. |
| Gate | Every check passed, and all ten planted bugs were caught, with several seeds. The export passed its own gate in an empty directory. |

**On a T4** (Colab, 2026-12-27): TinyLlama's 1.1 billion weights, 96 requests for each row, both servers in float16. Colab lends a machine with two slow CPU cores, and that matters for a server in Python. It was run once.

What this shows and doesn't: a very small model on one machine, with short prompts and people who wait for their answer before they ask again. It says little about a big model, and nothing about how many customers a server could take.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt)
- The server: [a session](runs/02-session.txt), [chaos, and the bug it finds](runs/03-chaos.txt)
- The words: [against llama.cpp](runs/04-same.txt), [the same with float32](runs/04-f32.txt)
- The speed: [both servers](runs/04-fire.txt), [after the changes](runs/04-after.txt), [against vLLM on a T4](runs/04-duel.txt)
- The reasons: [the small model's steps](runs/04-where.txt), [the 15M model's](runs/04-where15.txt), [one crowd's numbers](runs/04-stats.txt), [both causes apart](runs/04-crowd.txt)
