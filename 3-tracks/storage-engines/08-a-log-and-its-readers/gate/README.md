# Log gate

Run from the learner workspace, the directory that holds `klog/`, `stream/` and `lab/`:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/08-a-log-and-its-readers/gate/run.sh" "$PWD"
~~~

It needs Rust 1.89+, Python 3.11+ and `strace` 5.3+. It doesn't need root, Docker or a network. The labs use the ports 7801 to 7832 on 127.0.0.1. It takes less than a minute, and about twice as long the first time.

| Check | Required result |
|---|---|
| Rust | `cargo fmt --check`, Clippy with `-D warnings`, and all 30 tests pass |
| Same bytes | 200 batches from Python are in the files as they were sent, and `fetch` returns the files byte for byte |
| Bad input | 400 damaged or senseless messages leave the log as it was, and a batch with a wrong count is refused |
| Repeats | A batch that's sent again keeps its offset, also after a restart, and one that skips a number is refused |
| Compaction | The files cover every offset without a gap, and hold the same table as before |
| Order | Whenever a new segment is made, the one before it has been synced since its last write |
| Failing disk | As many batches are promised as syncs have worked |
| Labs | A slow disk shows nothing early, lost answers make no doubles, a worker that slept can't move its group back, and the bill is right after 40 kills |
| Negative controls | Each of nine single-bug copies fails its named check with its named message |

[`wire.py`](wire.py) is the protocol and the file format, written a second time. [`battery.py`](battery.py) uses the server through it. Neither shares code with the crate. Compare the outcome with the [reference evidence](../evidence/README.md).
