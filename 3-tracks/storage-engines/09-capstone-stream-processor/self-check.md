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

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Your three brokers move to London, Frankfurt and Lagos, 180 ms from the other two. All copies are in sync. What happens to your producers, and what are your choices?

<details>
<summary>One good answer</summary>

Each batch waits for the slowest copy on the list, so for every producer it takes 180 ms and more, also for one in London. Three choices, and each gives up something:

- Leave Lagos off the list. It copies as fast as it can, and is some hundred milliseconds behind. If London *and* Frankfurt are gone, the last batches are missing.
- Keep it on the list, and let producers send several batches without waiting. The speed comes back, and each single answer still takes 180 ms.
- Give partitions leaders near their producers. That saves the producer's own trip, and not the wait for the copies.

Look at the session as well: 1.5 seconds is short for a line over an ocean, and a needless change of leaders costs more there. [lesson 01](lessons/01-copy-a-partition.md) for the list, [lesson 02](lessons/02-decide-who-leads.md) for the session, [lesson 06](lessons/06-measure-it-against-kafka.md) for what waiting costs.

</details>

**2.** One broker is down for a day, for repairs. Then a second one fails. The third is healthy and has every record that was ever promised. What works, what doesn't, and is that right?

<details>
<summary>One good answer</summary>

Nothing can be written. The list has one copy left, and you've decided that two must have a batch before it's promised. The third broker still leads, and shows what's there.

You could allow writing with one copy, and the shop would stay open. But each new record would be on a single disk, on the very day when disks are failing. For a bill, refusing is right. For a page-view counter it isn't. It's a setting for each kind of data, and somebody should decide it *before* that day. And the real mistake was earlier: a day of repairs with only two brokers left leaves no room for a surprise. Add a fourth first. [lesson 01](lessons/01-copy-a-partition.md) and [lesson 02](lessons/02-decide-who-leads.md)

</details>

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
