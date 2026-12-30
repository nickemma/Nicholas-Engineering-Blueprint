# Proxy control-plane evidence

The fresh replay rebuilt both the proxy and management code in 84 steps. It ran the portable gate, which includes the Rust tests, Go integration tests under the race detector, and the deliberately changed retry acknowledgement. [Replay](replay.txt) · [Portable gate transcript](portable.txt)

| Check | Observed result |
|---|---|
| Route change | The unhealthy candidate left generation zero active. Once the candidate was healthy, the held request returned from origin A and the new request returned from origin B. Rollback published the original route as generation two. |
| Lost acknowledgement | Retrying generation one returned `unchanged`. The disposable build returned `duplicate` instead and failed the expected retry assertion. |
| Management identity and rotation | The observer identity was denied. Fresh connections observed controller/sidecar serial pairs 3/2, 3/5, and 6/5. Generation three was applied and read back on the rotated connection. |
| Webhook receipt | A valid retry left one stored receipt. Invalid signatures, expiration, conflicting duplicates, unregistered destinations, and redirects were rejected. |

## Live profiles

- **OpenBao 2.7.1.** The service ran as a disposable loopback-published dev container. The scoped token read the signing path and received HTTP 403 for another path. The receiver accepted deliveries with KV versions one and two and refused the retired version. [OpenBao transcript](openbao.txt)
- **XDP.** The replay-built Rust proxy ran in the isolated lab on Linux 6.18.58.1 under WSL2. The generic XDP program on `edge-lab` counted from 2 to 34, while the origin request count went from 1 to 6. All five responses matched the baseline bytes. Packets include TCP setup and acknowledgements, and the packet delta can vary across runs. [XDP transcript](xdp.txt)

Reproduce the runs from the assembled learner workspace. [Gate instructions](../gate/README.md)

## Review lab

[review/](review/) holds the runs behind the [review lab](../review-lab.md) and [its gate](../gate/review-lab.md), from [capture-review.sh](capture-review.sh). They were captured on 2026-12-21 on Linux 6.18.58.1 under WSL 2, with Go 1.27.4, Rust 1.100.1, Python 3.15.2 and procps-ng `top` 4.0.4. The workspace came from replaying lessons 01–08. The script commits it to a fresh Git repository and applies the pull request with `git apply`, as the lab does. Every proxy is a debug build, as the module's gate builds it.

- `r01`–`r02`: the pull request applies cleanly, and its checks pass: `cargo fmt`, `cargo clippy`, the four tenant tests, and the build.
- `r03`–`r08`: the reproductions in the worked review, run against the pull request as written with the lab's `tenants.py`, each against a fresh proxy on ports 7100–7102. `r06` keeps only the PID, CPU and thread-name columns of `top`.
- `gate-*.txt`: the lab's gate against the pull request as written (`gate-pr`), a reference fix (`gate-fixed`), and five partial fixes, each with every other fix in place. The lab publishes no solution, so the fixes themselves aren't kept here, only their gate output.

| Run | Fixed how | Fails |
|---|---|---|
| `gate-pr.txt` | Not fixed, no `REVIEW.md` | `REVIEW.md`; the bad route (500 of 1,000 sampled tenants with no route, 500 moved); the older table, applied; requests wait, p99 78.9 ms against 1.4 ms; memory, 22 MiB to 174 MiB. The module's gate passes |
| `gate-fixed.txt` | The table built and checked before the swap, older generations refused, the parse outside the lock and on a thread of its own, a channel of capacity 1 | Nothing |
| `gate-skip.txt` | A bad route skipped, and the rest of the table applied | The bad route: no rejection logged |
| `gate-stale.txt` | No generation check | The older table, applied over the newer one |
| `gate-lock.txt` | The parse under the write lock | Requests wait: p99 105.2 ms against 1.8 ms |
| `gate-runtime.txt` | The parse outside the lock, but in a Tokio task | Requests wait: p99 108.0 ms against 1.8 ms |
| `gate-queue.txt` | An unbounded channel | Memory: 21 MiB to 178 MiB |

### Findings while building the lab

- **One connection can't show the unbounded queue.** In a debug build, the proxy reads a 1.5 MiB table through an 8 KiB buffer about as slowly as it applies one, so a single control plane connection never gets ahead, and memory didn't move. Eight connections at once did it in under half a second: 9,516 kB to 165,676 kB ([r07-memory.txt](review/r07-memory.txt)). The gate's memory check uses eight connections for that reason.
- **Moving the parse out of the lock isn't enough.** With only that fix, p99 was 108.0 ms against 1.8 ms ([gate-runtime.txt](review/gate-runtime.txt)): the parse still runs on a runtime worker, and the requests queued on that worker wait for it. With no requests at all, `top -H` put two runtime workers at 56% and 17% of a CPU while tables arrived ([r06-threads.txt](review/r06-threads.txt)). It took a thread of its own to bring p99 back to 2.0 ms ([gate-fixed.txt](review/gate-fixed.txt)).
- **Out-of-order tables are common, not rare.** In the eight-connection burst, 43 of the 96 tables were applied after one with a higher generation ([r07-memory.txt](review/r07-memory.txt)). Which table was left serving varied from run to run, so the gate checks the older-table case directly, and checks the final table only after the burst is over.
- **A rejected table leaves a mixture, not an empty table.** After the bad route at `t-25000`, the sampled tenants before it followed the rejected table, and those after it had no route ([r03-bad.txt](review/r03-bad.txt)). The proxy still reported generation 1, so its own account didn't match what it served.
- **The module's gate can't see any of it.** It doesn't use `tenants.sock`, so the pull request passes it unchanged ([gate-pr.txt](review/gate-pr.txt)). That's the point of the lab, and why it has a gate of its own.

