# Evidence · The runtime agent

The reference ran on Ubuntu 24.04 under WSL2 (kernel 6.18) with Rust 1.100.1, Go 1.27, Python 3.15 and Docker 29.7, on a laptop with an 8-core CPU (AMD Ryzen 7 PRO 5850U). The shop, the agent and the desk ran in a virtual machine with KVM, two processors and Ubuntu 26.04's kernel 7.0.

| Check | Observation |
|---|---|
| Ways around it | Without a policy, all 26 work. After the first version 15 were left, then 4, then 2: an allowed program under another name, and an empty file. |
| An attacker with root | 12 tries, all refused, also with the kernel's own protection of debugging turned off. |
| Nobody's there | Attacked without a desk, without an agent, and after a new start with an empty network: no attack got through. What was refused without an agent was told later. |
| A taken-over desk | It can't invent, change or bring back a policy. It can hold one back, and then the machines keep the last one. |
| A trial | A policy that would have stopped a backup was held up on the first machine, before it reached the others. |
| Price of a question | Opening a file: 3.6 µs without, 4.4 to 5.6 µs with it. One that isn't allowed: 3.0 µs. |
| What a visitor feels | An order takes 0.17 to 0.19 ms, with and without it. The three rounds differ more from each other than the two sides do. |
| When you hear of it | Half of the refusals within 96 ms, the last of 60 after 190 ms. |
| A flood | 300,000 forbidden wishes and an attack in the middle: the attack was refused, and 287,001 reports got lost, the one about the attack too. |
| Many machines | 1,000 machines cost the desk 22 % of one processor and 42 MB. |
| Gate | Passes in 3 minutes 47 seconds, with fifteen planted mistakes. The lessons' own tests miss three of them. The exported archive has a gate that runs without this course. |

What this shows and doesn't: one small shop on two processors, not 200 services on 64. The list of ways around it comes from people, and nobody has let a fuzzer look for more. Whoever finds a hole in the kernel itself can turn the guard off. What the agent has read and not yet told is lost if it dies. Reading files isn't guarded at all. And the 1,000 machines were one program that asked like 1,000, on the same computer as the desk.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt)
