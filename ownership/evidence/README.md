# Production ownership evidence

## Triage lab

[triage/](triage/) holds the runs behind the [triage lab](../triage-lab.md), [its worked triage](../triage-lab.md#step-6-compare-with-a-worked-triage) and [its gate](../gate/triage-lab.md), from [capture-triage.sh](capture-triage.sh). They were captured on 2026-12-22 on Linux (WSL 2, ext4), with Go 1.27.4, Rust 1.100.1, curl 8.5.0 and OpenSSL 3.0.13. The Core 08 code came from replaying Core 08's lessons. The script commits it to a fresh Git repository and applies the inherited changes with `git apply`, as the lab does.

- `t01`–`t02`: the inherited changes applied, and their checks passing.
- `t03`–`t13`: one run of `ops/triage/up.sh`, from start until the gateway reached its open-file limit, then `down.sh`. `t07` measures a writer with the importer running and then paused with `SIGSTOP`. `t10` samples the gateway's open files and the term every 30 s.
- `gate-inherited`: the lab's gate on the inherited code, before any `TRIAGE.md`.
- `gate-fix`: the gate on a reference fix with the worked triage as `TRIAGE.md`. The fix isn't published, because the lab has no solution; only its gate output is kept.
- `gate-leak`, `gate-limit`, `gate-ticks`: the reference fix with one of its three fixes taken out each time: the `409` bodies left unclosed, the per-client limit removed, and `ELECTION_TICKS` put back to 2.

What the runs show:

- **The leak follows the elections.** The gateway's open files sat at 116 for a minute while the term stayed at 29, then jumped to 1,811, 3,693 and 4,096 as the term went to 60, 87 and 314 ([t10-watch.txt](triage/t10-watch.txt)). 4,040 of the 4,096 were Unix sockets, which the gateway opens only to peers ([t12-which-files.txt](triage/t12-which-files.txt)). From then on every command got `503`, the probe's included ([t11-after.txt](triage/t11-after.txt)), about three minutes after start.
- **Elections get worse as load drops.** The `elected` lines in the peers' logs went from 50 to 263 in the last 30 s of the run, once the gateway stopped passing commands on ([t10-watch.txt](triage/t10-watch.txt)). With no commands to replicate, the leader sends only heartbeats, every 3 ticks, and a 2-tick timeout campaigns before most of them arrive.
- **The importer takes the writers' latency.** A writer's p99 was 300 to 340 ms with the importer running and 20 to 24 ms with it paused, and it completed about 7 commands a second instead of about 135 ([t07-noisy.txt](triage/t07-noisy.txt)).
- **The handshake errors are the health check.** 64 in the first 40 seconds or so, each a TCP connection from the load balancer's check closed before TLS started ([t08-log-noise.txt](triage/t08-log-noise.txt)). They arrive at the same rate whether the system is healthy or not.
- **Each check catches its own problem and nothing else.** The reference fix passes all four checks; each partial fix fails exactly the check for the fix it lacks ([gate-fix.txt](triage/gate-fix.txt), [gate-leak.txt](triage/gate-leak.txt), [gate-limit.txt](triage/gate-limit.txt), [gate-ticks.txt](triage/gate-ticks.txt)). The inherited code fails all three, and the Core 08 gate passes on every one of them ([gate-inherited.txt](triage/gate-inherited.txt)). The Core 08 gate never changes the leader under load, never floods the gateway, and never stalls a peer.
- **Why the gate reads p90 and the highest term.** An earlier version used each client's p99, and the reference fix once failed it at 413 ms, when both the writer and the reader hit the same few slow commands: one disk stall in an 8 s window decides a p99 of about 200 commands. The same version read the term from whichever peer said it led and stalled only the first leader. On the inherited code, a deposed leader and a follower that had already lost the lead made 15 stalls look like 2 elections. The gate now re-finds the leader before each stall and compares the highest term any peer reports.
