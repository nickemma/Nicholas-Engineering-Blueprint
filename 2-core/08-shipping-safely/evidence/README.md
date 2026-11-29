# Core 08 evidence

Unless a file says otherwise, these ran as user `ada` in an Ubuntu 24.04 container, with Go 1.26.6, Rust 1.100.0 and OpenSSL 3.0.13.

| Lesson | Capture |
|---|---|
| 01 Process views and limits | [Namespaces, a delegated cgroup, a refused fork, PID 1 and SIGTERM, an image's configuration](01-linux.txt). Captured in a privileged lab container with `/sys/fs/cgroup/lab` delegated to the lab user |
| 02 Identity and operation policy | [Go tests, a reader-may-put mutation caught by the table, and default versus strict JSON decoding](02-policy.txt) |
| 03 Certificates and mTLS | [The lab PKI, certificate fields, purpose checks, and four handshakes against `openssl s_server`](03-pki.txt): no client certificate, a foreign CA, the trusted reader, and an untrusting client |
| 04 The request boundary | [Go tests, then the built gateway in front of a stand-in metad](04-boundary.txt): 200, 403 with nothing forwarded, 400s, a log without the canary, 503 with metad gone, and refused unsafe startups |
| 05 The client-side SLI | [Window and probe tests, then the probe through an outage](05-sli.txt): the alert fires at 2 of 4 good and clears at 3 of 4, plus `response` and `deadline` outcomes |
| 06 Reviewing drafts | [Fuzz run and review experiments](06-fuzz.txt): a positive-only test passing on an allow-all policy, a panic-only fuzzer passing on a broken decoder, and the oracle catching it once seeded. [C/Rust comparison](06-ffi.txt), with the `len + 1` proposal failing |
| 07 Game day | [This module's latest run](07-game-day-rerun.txt) and the [reference run](07-game-day.txt), with the [reference postmortem](postmortem.md) written from it: boundaries, fault, alert, diagnosis, rollback, recovery, a privacy scan, and the dropped-failure probe failing the drill as required |

Timestamps, process IDs and fuzz counts differ between runs. The two game-day runs, a week apart, detected the fault in 1.13 s and 1.14 s and recovered in 2.58 s and 2.63 s.
