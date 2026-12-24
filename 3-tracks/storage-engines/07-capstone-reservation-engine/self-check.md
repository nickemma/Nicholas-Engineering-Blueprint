# Reservation engine capstone · Self-check

Write an answer before reopening the lessons.

1. A follower applies a hold entry 400 ms after the leader did. What does the entry carry so that both expire the hold at the same moment, and why does apply take the maximum of the machine's clock and the entry's time?
2. A client's hold commits, the leader dies before replying, and the client retries on the new leader with the same request ID. What does it get back, where is that answer stored, and why must the store be part of the checkpoint?
3. The Raft snapshot is capped at 128 KiB and a day's state is nearly 2 MB. What does the snapshot carry instead, how does a follower get the state, and what stops it installing a corrupted copy?
4. Why does `readyForInstall` fetch the checkpoint *before* Raft sees the snapshot, rather than after? What did it cost when it fetched again for every resent `Install`?
5. Why can't a charge be made inside apply? Count the calls a single `pay` would cause across three peers and one restart.
6. The leader's payment driver times out after 500 ms and calls again. What makes the second call safe at the provider, and what makes a second `payment_result` entry safe in the machine?
7. A capture arrives after the order's holds expired. Walk through what each side does, and say which step is the compensation.
8. The chaos lab can't check each reply as it arrives. What does it check instead, and why does a buyer's `unknown` outcome not count as a failure?
9. A leader is cut off from both followers. Why must it never answer a write with 200, why may it keep answering searches, and how does a client tell a stale search?
10. The disruption service commits its Kafka offset only after handling. List the three requests it sends and say what makes each safe to repeat when the event comes back after a crash.
11. Between reading spare seats and sending a rebooking, another buyer takes the last seat. What does the machine do with the rebooking, and what does the service do next?
12. With 32 clients, the first benchmark showed 1.0 entries per save. What did that tell you, and why didn't group commit change the one-client number?
13. Group commit crashed two peers with `invalid persisted suffix`. Explain the bug in `replaceSuffix` in terms of two proposals and one `Take`.
14. `disrupt check` reported stranded orders with room right after a clean run. Why, and why did group commit make it more likely?
15. Pick two of the eleven negative controls. For each, name the bug, the check that catches it, and what would happen in production if nothing did.
16. Why are most of the benchmark targets ratios and counts rather than times? Which one catches the regression lesson 06 fixed?

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
