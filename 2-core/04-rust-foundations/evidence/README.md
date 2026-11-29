# Core 04 evidence

These are captures from the Rust drills, the `klog` command-line sessions, the sync benchmark and the gate. The drills, sessions and gate ran as user `ada` in an Ubuntu 24.04 container with Rust 1.100.0. The benchmark ran directly on the reference machine, WSL 2 on a laptop SSD.

| Evidence | Run |
|---|---|
| [Drills](lessons/drills/) | The full output of every program in `drills/`, compiler errors included, regenerated with [capture-drills.sh](capture-drills.sh) from a replayed package |
| [Lesson 01 program](lessons/01-run.txt) · [tests](lessons/01-tests.txt) | The mean of five samples, and the two tests |
| [Lesson 03 parser](lessons/03-parse.txt) · [Lesson 04 summary](lessons/04-summary.txt) · [Lesson 06 frame](lessons/06-frame.txt) | Typed errors, sorted buckets, and the bytes of one header |
| [A log written by hand](lessons/07-hand-made.txt) · [CLI session](lessons/07-session.txt) | Lesson 06's header bytes, written with `printf`, read back by `klog cat`, then damaged and cut short. Two appends, the bytes on disk, a torn log refused, and both a writer and a reader refused while `flock` held the lock |
| [Torn suffix](lessons/08-recover.txt) · [Every kind of cut](lessons/08-sweep.txt) · [Corrupt final frame](lessons/08-corrupt.txt) · [Corruption in the middle](lessons/08-middle.txt) | Torn tails are cut back to the last good frame. Damage to complete frames is refused, and the file is unchanged, including a good record after the damage |
| [Benchmark on disk](lessons/09-benchmark.txt) · [on tmpfs](lessons/09-benchmark-tmpfs.txt) | On ext4, the median for 250 records was 1026.725 ms syncing each record and 46.691 ms syncing groups of 25, about 4.1 ms per sync. On tmpfs the two were 1.266 ms and 1.054 ms, because a sync there has nothing to wait for |
| [Gate pass](gate/pass.txt) · [Payload verification disabled](gate/checksum-disabled.txt) | The reference passed the 18 cut positions, corruption refusal, locking and SIGKILL recovery. With `verify` changed to skip the payload comparison, Clippy, the unit tests and the gate's CLI check each failed on their own |
| [Clean replay](gate/replay.txt) | All 135 lesson actions replayed from a fresh working directory, including the gate |

The benchmark timed encoding, file writes and file syncs, and the filesystem determines the result. The process-crash drill kept the operating system running, so it tests recovery from a killed process, not from a power cut.
