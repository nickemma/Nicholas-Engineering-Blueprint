# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the snapshot pull request, reviewed and fixed in your own Core 07 directory. Run it from that directory:

~~~bash
bash "$blueprint/2-core/07-distributed-systems-fundamentals/gate/review-lab.sh" "$PWD"
~~~

It needs Go, Rust, Python 3.11+ and `strace`. It works in temporary directories and leaves your files alone. When its own checks are done, it runs the [module's gate](README.md) on the same code. The whole run took about 20 seconds on the machine the [evidence](../evidence/README.md#review-lab) comes from.

## What it checks

1. `REVIEW.md` at the top of your module has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line` that exists in your module, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right; the lab's worked review is for that.
2. `cargo fmt`, `cargo clippy`, `cargo test`, `gofmt`, `go vet` and `go test -race` (with your Rust writer) are clean.
3. It builds your `metad-wal` and talks to it over the same pipe protocol `internal/wal` uses. It saves 120 batches, takes a snapshot, and saves 30 more. A restart must replay term 150, vote 1 and all 150 entries.
4. **A crash at any point of a snapshot loses nothing.** It runs one snapshot under `strace` and lists every file system call the writer makes for it. Then, for each of those calls, it starts again from the same files and kills the writer just before that call, with `strace -e inject=NAME:signal=SIGKILL:when=N`. Every restart must replay the full state.
5. **The syncs are in the order a power cut needs.** From the same trace: the old snapshot isn't deleted before the new one is renamed over it; the new snapshot is synced after its last write and before the rename; and the directory is synced after the rename and before the log is truncated or written.
6. **A damaged snapshot is refused, wherever the damage is.** It flips one bit at six places: the epoch, the length, the checksum, the first byte of the payload, a letter in the middle of the file, and a letter near its end. The writer must refuse to start every time.
7. **A log newer than its snapshot is refused.** It takes a snapshot, saves five more terms with no entries, as elections do, then puts the previous snapshot back: the files a power cut leaves when the rename is lost and the emptied log survives. The writer must refuse to start.
8. The [module's gate](README.md) passes on the same code.

## A fail looks like

The pull request as written, before any fix, with no `REVIEW.md` yet (only the lines that fail are shown; the module's gate passes):

~~~text
FAIL  REVIEW.md: write your review in REVIEW.md at the top of your module, before you fix anything
FAIL  a crash at any point of a snapshot loses nothing
      1 of 14 crash points lost state; every restart should replay term 150, vote 1, 150 entries:
      killed before rename("peer.klog.snap.tmp", "peer.klog.snap"): the writer replayed records that don't add up to a state: a suffix from index 121 on a log of 0 entries; files: peer.klog, peer.klog.snap.tmp
FAIL  the snapshot's syncs are in the order a power cut needs
      the old snapshot is removed before the new one is renamed into place (unlink("peer.klog.snap")): a crash between the two leaves no snapshot
      the log is changed (ftruncate(3<peer.klog>, 0)) before the directory is synced: after a power cut the rename can be lost while the emptied log survives
FAIL  a damaged snapshot is refused, wherever the damage is
      byte 4 of 18135 (epoch) flipped: accepted, and replayed the same state
      byte 9067 of 18135 (a letter in a value, mid-file) flipped: accepted, and replayed a different state: entry 75's value "value-075-abcdefghabcdefghabcdefghabcdefghabcdegghabcdefgh" instead of "value-075-abcdefghabcdefghabcdefghabcdefghabcdefghabcdefgh"
      byte 18082 of 18135 (a letter in a value, near the end) flipped: accepted, and replayed a different state: entry 150's value "value-150-accdefghabcdefghabcdefghabcdefghabcdefghabcdefgh" instead of "value-150-abcdefghabcdefghabcdefghabcdefghabcdefghabcdefgh"
FAIL  a log newer than its snapshot is refused
      the previous snapshot with the log written after the next one: accepted, and replayed term 155, vote 2, 120 entries, as if nothing were missing. Saves 121 to 150 are in neither file.
~~~

Fixing one thing at a time shows that each check stands on its own:

| Fixed | Still fails |
|---|---|
| Only the remove before the rename | The sync order (the log is truncated before the directory is synced), all three damaged bytes, and the newer log |
| Only the directory sync, before the log is emptied | The crash before `rename`, the sync order (the remove), all three damaged bytes, and the newer log |
| Only the checksum, over the whole payload | The crash before `rename`, both sync-order problems, the newer log, and byte 4: the epoch is in the header, which the checksum still doesn't cover |
| Only replay, refusing a newer log | The crash before `rename`, now as a refusal to start ("log is newer than the snapshot"), both sync-order problems, and all three damaged bytes |

A pass is shown in the [review lab](../review-lab.md#step-4-fix-it).
