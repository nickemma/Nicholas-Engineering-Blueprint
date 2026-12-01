# Caching · Evidence

The reference run uses Go 1.26.6 with the `redis:8` and `postgres:17` images.

- [Gate capture](gate.txt). Cold and warm reads, write invalidation, Redis expiry, a stalled Redis server, and the singleflight negative control.
- [Clean lesson replay](replay.txt). A fresh build from the Markdown lessons with the live gate enabled.

## Lesson captures

[lessons/](lessons/) holds the runs the lessons quote, captured on 2026-12-01 with Go 1.26.6, `redis:8` and `postgres:17`. The command grows in two stages: lesson 01's talks to PostgreSQL only, and lesson 02's is the final one. The repository grows through lesson 03's edits. Each part of the walkthrough used that lesson's build, and the final code is byte-identical to the code the gate checks.

- `walkthrough.txt`: lessons 01, 02 and 04 in one lab. It covers revisions and 20 concurrent writers ending at revision 20, hits and misses in Redis's own counters, invalidation, a corrupted copy repaired, the no-invalidation "Break it" serving revision 3 after revision 4 committed, and a write during a Redis pause leaving a stale copy until its TTL ran out.
- `l03-test.txt` and `l03-break.txt`: the burst and cancellation tests, and the burst test with singleflight removed (32 origin reads).
- `l04-live.txt`: `TestLive` against the lab's containers.

Findings while building the lessons:

- **Redis counts your own `redis-cli` reads.** After one miss and one cached read, `keyspace_hits` was 3: the `GET` and `TTL` typed by hand count too.
- **A paused read costs three cache timeouts, about 0.4 s:** the first lookup, the recheck inside singleflight, and the fill.
- **A write during a Redis pause leaves its old copy behind.** Revision 4 was served for the rest of its 5-second TTL after revision 5 committed.
- **TTL jitter breaks lesson 04's own expiry check.** An extension reference with 0–20% jitter failed `expiry` nearly every run (`PTTL = 590ms ... want up to 500ms`). The extension's spec now tells learners to expect it and update their test. The reference passed the full gate with the bound raised to TTL + 20%.

The extension sample sessions on the exercises page came from a private reference solution, which isn't published.

