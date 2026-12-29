# Evidence · The guard

The reference ran on Ubuntu 24.04 under WSL2 (kernel 6.18) with Rust 1.100.1, Python 3.15 and Docker 29.7, on a laptop with an 8-core CPU (AMD Ryzen 7 PRO 5850U). Factory, guard and office shared this machine.

| Check | Observation |
|---|---|
| The reader | 200,000 messages from the gate's judge and 3 million from the fuzzer: no wrong yes, and no good message refused. |
| What can leak | 204 bits in a frame with eight machines, down from 328 before the coarser steps. A page of 3,000 letters needs 2 minutes with a frame every second, and 118 with one every minute. |
| The low half's place | Seven tries to get back, all refused by the kernel. No route to the other network, neither by name nor by address. |
| Bad offices | Away, silent, and a flood: no frame missing. Frames come twice if an office has read one and doesn't say so. |
| A liar | Two million answers in three seconds changed nothing. The first strange byte stopped the guard. |
| Speed | 4.4 million good messages a second over one connection, 6.6 million over eight. |
| Delay | With a frame every second: 498 ms in the middle and 991 ms for 99 of 100, in a quiet factory. 500 and 991 ms while eight others sent 5.9 million bad messages a second. |
| Gate | Passes in 1 minute 48 seconds, with seventeen planted mistakes. The lessons' own tests miss two of them. The exported archive has a gate that runs without this course. |

What this shows and doesn't: both halves run on one kernel, so a hole in that kernel is a hole in the wall. A real data diode doesn't have this problem. The queue is in memory, so a restart of the high half loses it. Nobody has measured what one half can tell the other through the time or the load of the shared processor. There were eight machines, not hundreds, and the power has never been cut.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt)
