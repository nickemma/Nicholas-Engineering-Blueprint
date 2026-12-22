# Core 07 evidence

These are reference captures from Linux with Go 1.26.6, Rust 1.94.1, and Python 3.14.7. The simulation seeds and hash key set are fixed. Test durations and actual election timing in the process runs depend on the host.

| Check | Capture |
|---|---|
| Directed link, seeded replay, heartbeat silence | [01-network](lessons/01-network.txt) |
| Split vote, higher-term election, 100 election seeds | [02-election](lessons/02-election.txt) |
| Repair of a divergent suffix | [03-repair](lessons/03-repair.txt) |
| Figure 8 and the current-term negative control | [04-commit](lessons/04-commit.txt), [04-broken](lessons/04-broken.txt) |
| Save/send ordering and 1,200 simulated restarts | [05-restart](lessons/05-restart.txt) |
| Go ↔ Rust replay, torn tail, complete corruption | [06-wal](lessons/06-wal.txt) |
| Three real peers and a killed leader | [07-smoke](lessons/07-smoke.txt) |
| Native crash-and-partition gate, including early-ack negative control | [08-gate](lessons/08-gate.txt) |
| Fencing, renewal and live lease API | [09-lease](lessons/09-lease.txt), [09-lease-api](lessons/09-lease-api.txt) |
| Consistent-hash movement, balance, hot-key traffic, and tests | [10-ring](lessons/10-ring.txt), [10-ring-tests](lessons/10-ring-tests.txt) |

## Review lab

[review/](review/) holds the runs behind the [review lab](../review-lab.md) and [its gate](../gate/review-lab.md), from [capture-review.sh](capture-review.sh). They were captured on 2026-12-21 on Linux (WSL 2, ext4), with Go 1.27.4, Rust 1.100.1, Python 3.15.2 and strace 6.8. The module came from replaying lessons 01–10. The script commits it to a fresh Git repository and applies the pull request with `git apply`, as the lab does.

- `r01`–`r02`: the pull request applies cleanly, and its checks pass: `cargo fmt`, `cargo clippy`, the five snapshot tests, `gofmt`, `go vet`, and `go test -race` with the Rust writer.
- `r03`–`r08`: the reproductions in the worked review, run against the pull request as written with the lab's `drive.py`, in `/tmp/snap`.
- `gate-*.txt`: the lab's gate against the pull request as written (`gate-pr`), a reference fix (`gate-fixed`), and four partial fixes. The lab publishes no solution, so the fixes themselves aren't kept here, only their gate output.

| Run | Fixed how | Fails |
|---|---|---|
| `gate-pr.txt` | Not fixed, no `REVIEW.md` | `REVIEW.md`; the crash before `rename`; the sync order (the remove, and the log truncated before the directory sync); bytes 4, 9067 and 18082 accepted; the newer log accepted as term 155, vote 2, 120 entries. The module's gate passes |
| `gate-fixed.txt` | No remove before the rename, a directory sync before the log is emptied, a checksum over the epoch, length and payload, a newer log refused, stale `.tmp` removed on open | Nothing |
| `gate-rename.txt` | Only the remove taken out | The sync order (log truncated first); bytes 4, 9067 and 18082; the newer log |
| `gate-dirsync.txt` | Only the directory sync added | The crash before `rename`; the sync order (the remove); bytes 4, 9067 and 18082; the newer log |
| `gate-checksum.txt` | Only the checksum widened to the whole payload | The crash before `rename`; both sync-order problems; byte 4, the epoch, in the unchecked header; the newer log |
| `gate-epoch.txt` | Only a newer log refused | The crash before `rename`, now a refusal to start; both sync-order problems; bytes 4, 9067 and 18082 |

### Findings while building the lab

- **Kills find one of the four bugs.** The writer was killed before each of the 14 file system calls a snapshot makes. 13 restarts replayed the full state, and only the kill before `rename` lost anything ([gate-pr.txt](review/gate-pr.txt), [r04-kill.txt](review/r04-kill.txt)). A missing directory sync can't show under a kill, because the kernel still has the change in memory. The lab models the power cut instead, by laying down the files that disk could hold ([r06-cut.txt](review/r06-cut.txt)).
- **The power cut is silent only when no entries follow the snapshot.** With five ordinary saves after the snapshot, replay stops on the gap: `a suffix from index 151 on a log of 120 entries` ([r08-cut-entries.txt](review/r08-cut-entries.txt)). With five elections, which save a term and a vote and no entries, the writer replays term 155, vote 2 and 120 entries as if nothing were missing ([r06-cut.txt](review/r06-cut.txt)). That's why the gate's power-cut check uses elections.
- **A half-covered checksum passes its own test.** `refuses_a_damaged_snapshot` flips byte 3 of a 19-byte payload, inside the first 4 KiB the checksum covers. In the 15,595-byte snapshot of the reproductions, a flipped letter at byte 9071 was accepted, and replay served a value no client wrote ([r07-flip.txt](review/r07-flip.txt)).
- **Refusing a newer log stops the silent loss, not the loss.** With only that fix, the power-cut files are refused instead of replayed as 120 entries. The kill before `rename` still loses the snapshot, and the writer now refuses to start with `log is newer than the snapshot` instead of replaying records that don't add up ([gate-epoch.txt](review/gate-epoch.txt)). Both fixes are needed: one keeps the data, the other notices when it's gone.
- **The module's gate can't see any of it.** `-snapshot-every` defaults to 1000, and the module's gate never saves that many batches, so the pull request passes it unchanged ([gate-pr.txt](review/gate-pr.txt)). That's the point of the lab, and why it has a gate of its own.

