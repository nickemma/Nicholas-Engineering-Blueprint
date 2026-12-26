# Stream processor capstone · Self-check

Write an answer before reopening the lessons.

1. A follower asks for offset 8. What has it just promised, and which system call makes the promise true?
2. A list of copies in sync, or a majority: with three copies, how many can you lose in each case, and what does each one cost when a copy is slow?
3. A producer gets no answer. Name two moments at which the leader may have died, so that the record is there afterwards in one case and not in the other.
4. The old leader comes back with a record at offset 2 that nobody else has. The others have another one there. Which question does it ask, what's the answer, and what does it do?
5. After a cut, why must the log also forget what it knew about its producers? Tell the story of a record that's lost if it doesn't.
6. A copy is taken off the list only when the controller has agreed, but counts as on the list as soon as the leader has asked. Which rule covers both?
7. A new leader's high mark is at zero, and a copy at offset 5 asks to join. Why is that not enough?
8. The controller refuses a change because its version is old. Tell a story in which accepting it would lose a promised record.
9. A broker is cut off from the metadata group but not from its clients. What can it still do, what can't it do, and why is that safe?
10. A client asks three brokers who leads, and gets three answers. Which one does it believe?
11. In Storage 08, the groups didn't save who owns which partition. Here they do. What has changed?
12. The coordinator hasn't heard from anyone for 1.5 seconds. Why may it be wrong to call them all dead?
13. A meter takes over a partition. In which order does it read the state and announce itself, and what happens the other way round?
14. The bills aren't fenced. Why can a meter that has been replaced not spoil them?
15. Fifteen chaos runs were green. Three of six planted bugs passed them too. What do these three have in common, and how are they found?
16. Kafka in memory was four times as fast as your brokers with one producer. What do you say to somebody who concludes that Kafka is four times as fast?
17. The copies may now have a batch on disk before the leader does. Why is nothing promised too early, and what happens if the leader then loses its power?
18. A batch takes 10.8 ms, and a single sync 4.7. Where does the rest go, and how was that found out?
19. A broker is back after a millisecond with an empty disk. Why did all three copies lose everything, and which sentence in your design should have warned you?
20. Pick two of the eleven negative controls. For each, name the bug, the test that finds it, and what a customer would notice if nobody did.

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
