# Stream processor capstone · Evidence

The reference ran on Ubuntu 24.04 under WSL2 (kernel 6.18) with Go 1.27.4, Rust 1.100.1, Python 3.15.2 and Docker 29.7, on an 8-core laptop CPU (AMD Ryzen 7 PRO 5850U). All peers, brokers and meters shared this machine and one disk, on which a single sync takes about 4.7 ms.

| Check | Observation |
|---|---|
| Copies | Three brokers with the same files, to the last byte, after each answer. With one copy frozen, the producer got no answer and readers saw nothing. |
| Leaders | A new one 1.2 to 1.5 s after the old one's death, when its session of 1.5 s ran out. The old one came back with another record at offset 2, and took it back. Without the comparison of epochs, it kept it, while the controller listed it as in sync. |
| Clients | 400 records through two dead leaders, none lost and none twice. The longest pause was 1.6 s. |
| Meters | 400,000 reports with a frozen meter, a dead broker and a dead meter: 140 of 140 totals right, each told once. |
| Chaos | 25 different seeds ended with a right bill: 15 in lesson 05, four after the change in lesson 06, and six with replaced disks among the faults. Of six planted bugs, it found three, in 4 of 4, 3 of 4 and 2 of 5 runs. The other three passed all of their nine runs. Tests find those. |
| Speed | Batches of 100 records, on disk on all copies: 6,100, 28,250 and 183,300 records/s with 1, 8 and 64 producers. After the copies could sync at the same time as the leader: 9,250, 38,400 and 218,550. |
| Kafka 4.1.0 | The same work: 26,200, 57,050 and 198,975 records/s when it answers from memory, and 4,025, 13,150 and 22,125 when it syncs every batch. Another run in memory gave 325,725 with 64 producers. |
| A new disk | A broker that came back at once with an empty disk made all three copies empty. Lesson 07 closes that. The old controller failed both chaos runs with replaced disks, and the new one passed all. |
| Gate | All tests, six labs and twelve negative controls, in 2 minutes 6 seconds, on battery. The exported archive passed its labs in an empty directory, without this course. |

What this shows and doesn't: one machine, so no network was slow or cut in one direction. Processes were killed, and the power never was. Nothing is compacted, so the state and the positions grow without an end. Kafka does much more than these brokers, and the comparison covers one kind of load.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt), Storage 02 and 08 included
- Labs: [leaders](labs/leaders.txt), [clients](labs/clients.txt), [swap](labs/swap.txt), [meters](labs/meters.txt), [chaos](labs/chaos.txt), [syncs](labs/syncs.txt)
- Broken on purpose: [no comparison of pasts](runs/l02-lab-noalign.txt), [the same under chaos](runs/l05-align.txt), [counting what was sent](runs/l05-sent.txt), [a new disk, before](runs/l07-swap-before.txt)
- Speed: [before](runs/l06-before.txt), [after](runs/l06-after.txt), [without a disk](runs/l06-memory.txt), [Kafka](runs/l06-kafka.txt), and when each broker syncs, [before](runs/l06-syncs-before.txt) and [after](runs/l06-syncs-after.txt)
- [Three copies and a lost disk](runs/l01-lab.txt)
