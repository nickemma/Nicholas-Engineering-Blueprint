# Consensus in depth · Evidence

The live gate, client histories and simulator files were recaptured on 2026-12-09 with Go 1.27.4, Rust 1.100.1, Porcupine 1.3.1 and PostgreSQL 17.11; every value in the table below came out the same as in the earlier run with Go 1.26.6 and Rust 1.94.1. The Raft runs used local Unix sockets and the Rust writer from Core 07. The TLC transcripts show the verdict and trace from each run. TLA+ republishes its 1.8.0 pre-release, so the gate now pins the stable 1.7.4 release; on 2026-11-30 it found the same 14,029 generated and 4,687 distinct states and caught the double-vote violation.

| Fixture | Observation |
|---|---|
| Seeded snapshot run | Peer 2 lagged behind the compacted prefix and installed index 9. |
| WAL replacement | The repeated-write fixture dropped from 13,140 to 1,311 bytes before a new append. Reopening preserved term 3, vote 2, and three suffix entries after the append. |
| Seeded election | The original leader advanced from term 1 to term 6 with safeguards disabled. With PreVote enabled, the healthy majority committed in term 1. CheckQuorum stepped down the isolated leader within two windows. |
| Live client history | Porcupine accepted seven observations and rejected the completed stale read in the control. |
| Simulated search | 2,000 seeds of the reference with crash points found no violation. With the driver replying before it saves, seed 10 failed at tick 309 with different commands applied at index 10, and its 365-line trace replayed identically. |
| Election model | TLC examined 4,687 distinct states and exhausted the queue. The double-vote variant elected two leaders in term 1. |
| Handoff | The source fenced epoch 1. After activation, only epoch 2 on the destination could write the range. The original and retried CAS results matched. |
| Prepared transfer | Before a decision the lock probe failed with 55P03. Recovery aborted and left balances (100, 50). After a durable commit and one participant commit, recovery finished at (80, 70). |
| Saga | The debit was visible before completion. After the destination failed, applying the same compensation twice restored the same balances as applying it once. |

- [Live gate](gate.txt) and [clean lesson replay](replay.txt)
- [Captured client history](history.json) and [stale-read control](stale.json)
- [Simulator search of the reference](sim-reference.txt), [search with the planted mistake](sim-planted.txt), and [the failing seed's trace](sim-trace.txt)
- [TLC reference](tlc.txt) and [double-vote counterexample](tlc-double-vote.txt)

The file-size observation applies to a repeated-value fixture. The client history uses one key. The simulator's search covers the seeds and fault mix it ran, not every schedule. The model checks election safety within the configured term bound. The PostgreSQL lab uses one durable decision table and runs one coordinator at a time.
