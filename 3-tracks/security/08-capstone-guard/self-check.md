# Self-check · The guard

Answer from memory first. If you have to look, that's the lesson to read again.

1. Why does the guard write each message anew, instead of removing what doesn't belong there?
2. Your judge has said "0 of them wrong", and there was a mistake. How can that be?
3. A machine has been taken over and only sends good readings. How can it still tell a secret? What are the two levers that make that slower?
4. Why are there two programs, and which of them would you rather lose?
5. How does the guard know that it can't write into the factory's network from the low side? What's the evidence?
6. Why does every frame have the same length, and why is one sent when there's nothing new?
7. How can one bit be enough to lose nothing?
8. Something strange comes back. Why does the guard stop, instead of ignoring it?
9. What does a real data diode have that your pipe hasn't?
10. A test is green in the copy, and the copy is broken. Name a reason.

<details><summary>Answers</summary>

1. Because "what doesn't belong there" is a list without an end. If not one byte is copied, there's nothing to forget.
2. Nobody has asked the right question. Its made-up messages hardly ever had a value right at the edge.
3. With the values themselves: 104 bar, 105 bar is "hi". Coarser steps help a bit, and fewer frames help a lot. Zero is impossible.
4. So that a hole on the office's side doesn't lead into the factory. The low one: with it, an attacker gets what the office gets anyway.
5. From a program in the low side's place, with the same user, network and volume, that has tried it in every way we know. Not from the sentence in the design.
6. So that nobody can see from the outside how much is going on, and so that silence means that something's broken.
7. The high side sends the same frame until the answer has its turn. Only one frame is on its way at a time, so 0 or 1 says which one is meant.
8. It has met something that nobody has thought of. Whoever sent it could stop the readings anyway, so stopping costs nothing new, and a human will look.
9. Physics. Here, the kernel keeps the two apart, and both halves run on one processor.
10. The test may start the original's program, because its path was fixed when the test was compiled.

</details>
