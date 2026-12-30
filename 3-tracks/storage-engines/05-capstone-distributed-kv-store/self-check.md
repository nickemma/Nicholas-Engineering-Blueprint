# Distributed KV capstone · Self-check

Answer from the protocol and recorded evidence before opening the implementation.

1. Which request fields identify one logical mutation? How does a client reuse that identity when the response is lost?
2. Where is a tenant established, and when is plaintext turned into a ciphertext envelope?
3. What does the Rust store receive when a Raft snapshot is installed? Why can a local Rust sequence differ from a Raft log index?
4. How can a peer rebuild without its local Rust directory? Which entries may it apply after a snapshot?
5. Why does the reference gate interrupt a leader after apply, and why is the minority-write control a separate fixture?
6. How do the client history and the peer logs answer different recovery questions?
7. Why does a singleton range match its exact key even if another key is a longer byte sequence with the same prefix?
8. Which costs are inside the YCSB timing that are outside the Rust lookup replay?
9. If throughput improves in the read-only runs but read p99 grows in some mixed runs, what can the data support?
10. Which files should a reviewer need to rebuild the package and reproduce its comparisons?

Check your answers with the [module](README.md) and [reference evidence](evidence/README.md).

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

The indexed lookup is 1.75 times as fast as the range path in your profile. In production, 95% of the requests are reads now, and nobody has noticed any improvement. The team wants to make the lookup even faster. Do you agree?

<details>
<summary>One good answer</summary>

No. In the full benchmark, both paths did about 30 to 50 operations a second, with no steady difference ([evidence](evidence/README.md)). So a request spends its time somewhere else, and the lookup is a tiny part of it. If you made it free, users still wouldn't notice.

Look at what a read has to go through: HTTP, the Raft log, a sync on disk, an answer from another peer. A read changes nothing, so does it need an entry in the log? A leader could make sure with one round of messages that it still leads, and then answer from its own state, or do that for many reads at once. That saves the syncs, and that's where the time is. [lesson 04](lessons/04-benchmark-the-client-api-with-ycsb.md) for the benchmark, [lesson 05](lessons/05-profile-equivalent-read-paths.md) for the profile.

</details>
