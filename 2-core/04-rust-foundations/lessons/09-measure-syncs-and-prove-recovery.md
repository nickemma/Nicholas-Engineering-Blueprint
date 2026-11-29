# 09 Measure syncs and prove recovery

> Module: Rust foundations · Time: ~5 h · Builds on: 08

## The problem

`klog` is now correct: it syncs every record before saying "appended", repairs torn tails, and refuses corruption. Correct and slow can still be useless, though. If each `sync_all` takes a few milliseconds, a log that syncs every record tops out at a few hundred appends a second, however fast the CPU is. Every database meets this wall, and most get past it the same way: **group commit**. Write many records, sync once, and acknowledge all of them together.

Before changing anything, you need two habits this lesson builds. **Measure the one thing you'd change**, honestly, on the storage you'd really use: it's easy to "prove" syncs are free by benchmarking somewhere they don't do anything. And **prove the correctness** you have with a test that attacks it, so that a later speed-up can't quietly break it.

## The mental model

~~~text
 sync every record (what klog does)          group commit, 25 per sync
 ───────────────────────────────────         ─────────────────────────────────
 write r1, SYNC ─wait─ ack r1                write r1..r25, SYNC ─wait─ ack r1..r25
 write r2, SYNC ─wait─ ack r2                write r26..r50, SYNC ─wait─ ack r26..r50
 ...  250 syncs                              ...  10 syncs

 write_all:  copies bytes into the page cache        microseconds
 sync_all:   waits for the device to confirm         milliseconds on a real disk
~~~

Grouping doesn't make anything less durable, **as long as no record in a group is acknowledged before the group's sync returns**. What it costs is latency: the first record in a group waits for the last one before anyone hears back.

## The pattern

**Change one thing, keep everything else the same, and keep every raw number.** Compare two sync policies on identical work, alternate which runs first so a warming disk or a busy machine doesn't favour one, report the median of several runs, and keep all the individual timings. Then keep correctness in a gate that attacks the code with byte cuts, damage, a competing writer and a killed process, and never depends on how fast anything was.

## Build it

### Step 1: A benchmark that changes one thing

Create `src/bin/log-bench.rs`:

<!-- file: src/bin/log-bench.rs -->
~~~rust
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use klog::record::encode_header;

const RECORDS: usize = 250;

fn measure(path: &Path, batch: usize) -> io::Result<Duration> {
    let payload = [b'x'; 256];
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let start = Instant::now();
    for number in 1..=RECORDS {
        let header = encode_header(&payload).expect("fixed payload fits");
        file.write_all(&header)?;
        file.write_all(&payload)?;
        if number.is_multiple_of(batch) || number == RECORDS {
            file.sync_all()?;
        }
    }
    Ok(start.elapsed())
}

fn millis(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

fn main() -> io::Result<()> {
    let directory = std::env::args_os().nth(1).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "usage: log-bench EMPTY_DIRECTORY",
        )
    })?;
    let directory = Path::new(&directory);
    let mut each = Vec::new();
    let mut batches = Vec::new();
    println!("{RECORDS} records per run, 256 payload bytes per record");
    for run in 1..=5 {
        let order = if run % 2 == 0 { [25, 1] } else { [1, 25] };
        for batch in order {
            let path = directory.join(format!("run-{run}-batch-{batch}"));
            let elapsed = measure(&path, batch)?;
            println!("run {run}, sync every {batch:2}: {:.3} ms", millis(elapsed));
            match batch {
                1 => each.push(elapsed),
                _ => batches.push(elapsed),
            }
        }
    }
    each.sort_unstable();
    batches.sort_unstable();
    println!("median, sync each: {:.3} ms", millis(each[2]));
    println!("median, groups of 25: {:.3} ms", millis(batches[2]));
    Ok(())
}
~~~

It writes 250 frames of 256 bytes each, with lesson 06's header, and syncs either after every record (`batch` 1) or after every 25. Everything else is identical, including the last sync, so both runs end with every record durable:

- `Instant::now()` and `start.elapsed()` use the **monotonic** clock, which only moves forward. The wall clock (`SystemTime`) can jump when the time is corrected, which would turn a 40 ms run into a negative one. The clock starts after the file is created, so only writing and syncing are measured.
- `create_new(true)` fails if the file exists, so every run starts from an empty, fresh file and no run can inherit another's state.
- `number.is_multiple_of(batch)` is true every `batch` records. `|| number == RECORDS` makes sure the final records are synced too.
- Odd runs go `[1, 25]` and even runs `[25, 1]`, so neither policy always runs first.
- Each list of five timings is sorted, and `[2]` is the middle one: the **median**, which one unusually slow run can't drag around the way it would an average. Every individual run is printed as well.
- `?` on `ok_or_else(...)` turns a missing argument into an `io::Error`, since `main` returns `io::Result<()>`.

### Step 2: Measure on a real disk

Benchmarks need optimised code: `--release` builds with optimisations, as lesson 03's overflow drill did. Make an empty directory on the disk you care about, and run:

~~~bash
mkdir -p ~/scratch/bench-disk
stat -f -c %T ~/scratch/bench-disk
cargo run --quiet --release --bin log-bench -- ~/scratch/bench-disk
~~~

(`stat -f -c %T` names the filesystem. On macOS, use `df -T` or `mount` to see it.)

<!-- run: cargo build --quiet --release --bin log-bench -->

~~~text
ext2/ext3
250 records per run, 256 payload bytes per record
run 1, sync every  1: 1009.097 ms
run 1, sync every 25: 47.242 ms
run 2, sync every 25: 48.817 ms
run 2, sync every  1: 1068.032 ms
run 3, sync every  1: 1026.725 ms
run 3, sync every 25: 45.944 ms
run 4, sync every 25: 46.691 ms
run 4, sync every  1: 998.749 ms
run 5, sync every  1: 1039.116 ms
run 5, sync every 25: 39.757 ms
median, sync each: 1026.725 ms
median, groups of 25: 46.691 ms
~~~

Your numbers will differ, maybe by a lot: they depend on the disk, the filesystem and the machine. This run was on ext4 (which `stat` reports as `ext2/ext3`) inside WSL 2, on a laptop SSD. Work out what one sync costs from the two medians. The runs differ only by 240 syncs (250 against 10):

~~~text
(1026.725 − 46.691) ms ÷ 240 syncs ≈ 4.1 ms per sync
~~~

So with a sync per record, this machine manages about 250 appends a second. With groups of 25 it does 250 records in under 50 ms: about twenty times the throughput for the same durability, as long as the grouped writer keeps its promise.

### Step 3: Measure somewhere syncs are free, and see why that's wrong

Now run the same benchmark on `/dev/shm`, a **tmpfs**: a filesystem that lives entirely in RAM. (macOS has no `/dev/shm`; read along.)

~~~bash
mkdir -p /dev/shm/bench && stat -f -c %T /dev/shm/bench
cargo run --quiet --release --bin log-bench -- /dev/shm/bench
rm -rf /dev/shm/bench
~~~

~~~text
tmpfs
250 records per run, 256 payload bytes per record
run 1, sync every  1: 1.198 ms
run 1, sync every 25: 1.140 ms
run 2, sync every 25: 1.034 ms
run 2, sync every  1: 1.180 ms
run 3, sync every  1: 1.266 ms
run 3, sync every 25: 1.054 ms
run 4, sync every 25: 1.263 ms
run 4, sync every  1: 1.474 ms
run 5, sync every  1: 1.312 ms
run 5, sync every 25: 0.996 ms
median, sync each: 1.266 ms
median, groups of 25: 1.054 ms
~~~

Nearly no difference, and the whole run is 800 times faster. That's not a fast disk. A tmpfs has no disk, so `sync_all` has nothing to wait for and returns at once, and nothing written there survives a reboot. A benchmark run in `/tmp` on a machine where `/tmp` is a tmpfs, or in a CI container, can "show" that syncing costs nothing. Always record what filesystem a durability measurement ran on, and measure on the storage you'll deploy to.

### Step 4: When may a grouped writer say "saved"?

`klog` doesn't group commits, and you won't add it in this module. But you should be able to say what a correct one does, because it's the most common durability bug in real systems:

~~~text
 caller A: append("a") ──┐
 caller B: append("b") ──┼─▶ write a, b, c ─▶ sync_all ─▶ ack A, B, C
 caller C: append("c") ──┘                       ▲
                                     no one hears "saved" before this returns
~~~

The bug is acknowledging each record as soon as it's **written**, then syncing later "for efficiency". A crash between the write and the sync loses records whose callers were told they were saved. In a correct group commit, every caller waits for the sync that covers its record. Core 07 uses exactly this shape: Raft saves a whole batch of state as one `klog` record, and the Go side waits for the Rust writer's acknowledgement, which is sent only after the sync.

### Step 5: The module gate

The gate is a separate program that attacks your `klog` and checks it survives. Read what it does before you run it:

| Check | What it does | What must hold |
|---|---|---|
| Incomplete cuts | Builds a two-record log, then cuts it after every byte position inside the second frame (18 cuts) | `check` repairs each one, reports the bytes removed, and the first record survives byte for byte |
| Damage | Flips bytes in complete headers and payloads, including the last frame | `check`, `cat` and `append` all fail, and the file is unchanged |
| Locking | Holds the lock from another process and tries to append | The append fails, and the log is unchanged |
| Killed writer | Starts a writer that writes part of a frame, then kills it with `SIGKILL` | Reopening removes the partial frame, keeps the first record, and accepts a new one |

Before any of that, it runs your formatter, Clippy and tests. Run it from the Blueprint repository against your package:

~~~bash
cd ~/Nicholas-Engineering-Blueprint
bash 2-core/04-rust-foundations/gate/run.sh ~/blueprint/klog
cd ~/blueprint/klog
~~~

<!-- run: bash "$BLUEPRINT_ROOT/2-core/04-rust-foundations/gate/run.sh" "$PWD" -->

~~~text
running 18 tests
..................
test result: ok. 18 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

all 18 incomplete cuts preserved the committed prefix
complete header and payload damage was refused without changing any bytes
a competing writer could not append while the file was locked
SIGKILL left a torn append; reopening recovered it and accepted new data
~~~

(The empty `running 0 tests` blocks for each program are left out.) Note what the killed-writer check does and doesn't show. `SIGKILL` stops the process instantly, mid-append, but the operating system and the disk keep running, so the page cache still gets written out. It proves recovery from a **process** crash. A **power** cut, where the page cache is lost, can only be tested by cutting power to real hardware. `sync_all` is the code's side of that promise; the drive has to keep its side.

### Step 6: Prove the gate can fail

A check that has never failed might not be checking anything. Make a scratch copy of your package and break it on purpose: make `verify` in `src/record.rs` skip the payload comparison.

~~~bash
cp -r ~/blueprint/klog ~/scratch/klog-broken
cd ~/scratch/klog-broken
~~~

In the copy, change the body of `verify` to:

~~~rust
    let _ = (header, payload);
    Ok(())
~~~

Then run the checks one layer at a time:

~~~bash
cargo clippy --quiet --all-targets -- -D warnings
cargo test --quiet --lib
cargo build --quiet --bin klog
python3 ~/Nicholas-Engineering-Blueprint/2-core/04-rust-foundations/gate/verify.py target/debug/klog
cd ~/blueprint/klog
~~~

~~~text
error: field `checksum` is never read
  --> src/record.rs:45:5
   |
43 | pub(crate) struct Header {
   |                   ------ field in this struct
44 |     pub len: usize,
45 |     checksum: u32,
   |     ^^^^^^^^
...
record::tests::damage_in_header_and_payload_is_detected --- FAILED
...
thread 'record::tests::damage_in_header_and_payload_is_detected' (160) panicked at src/record.rs:110:9:
assertion `left == right` failed
  left: Ok(([105, 101, 108, 108, 111], 17))
 right: Err(PayloadChecksum)
...
RuntimeError: ('check', PosixPath('/tmp/klog-gate-mb67_ay0/corrupt.log')): exit 0, out='2 records, all checksums valid\n', err=''
~~~

Three layers, and each catches it on its own:

1. **Clippy** notices the stored checksum is now never read. Dead data is often a sign of a missing check.
2. **The unit test** shows the damage being accepted: `[105, 101, 108, 108, 111]` is `iello`, the payload `hello` with one bit flipped, returned as if it were fine.
3. **The gate's CLI check** finds `klog check` saying "2 records, all checksums valid" about a file it deliberately damaged.

The full gate stops at the first layer, Clippy. Running `verify.py` on its own shows the outermost check works too. When you've seen all three fail, delete the copy: `rm -rf ~/scratch/klog-broken`.

## Check it

1. A grouped writer collects records for up to 10 ms, then syncs. A caller's record was written at 3 ms into a group. When may that caller be told "saved", and what's the worst-case extra wait compared with syncing alone?
2. Using your own two medians, how many appends per second could `klog` sustain with one sync per record? With groups of 25?
3. A teammate reports "syncing costs nothing, I benchmarked it" from a CI job. What's the first thing you ask?

<details>
<summary>Answers</summary>

1. Only after the group's `sync_all` returns, at 10 ms plus the sync time. Compared with syncing alone, it waits up to the rest of the collection window, 7 ms here, as well as sharing one sync with everyone else.
2. From the run above: 250 records in about 1,027 ms is about 240 appends a second with a sync each, and 250 in about 47 ms is about 5,300 a second in groups of 25. Your numbers will differ.
3. What filesystem the benchmark wrote to. If it was a tmpfs, or a container layer without durable storage, `sync_all` had nothing to wait for.

</details>

This proves `klog` keeps its promises against process crashes, cuts, damage and a competing writer, and shows what those promises cost on one machine. It doesn't prove anything about power loss or about other disks: only measurement on the target hardware does that.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Both policies take about the same time | The directory is on a tmpfs or another filesystem without real syncs | Run on a real disk, and record `stat -f -c %T` with the results |
| Timings swing a lot between runs | Other disk activity, power saving, or a virtual disk | Keep all the raw runs, close other work, and compare medians from several runs |
| `File exists (os error 17)` from `log-bench` | The directory has files from an earlier run | Give it a new empty directory each time |
| The gate fails at `cargo fmt --check` or Clippy | Formatting or lint problems, not the log | Run `cargo fmt` and fix what Clippy reports, then rerun |
| `incomplete cuts` fails | A torn tail isn't repaired, or the first record changed | Recheck lesson 08: `scan` must stop cleanly at a torn tail, and `open_with` must `set_len` to `offset` |
| The damage check reports changed bytes | Something truncated or rewrote a corrupt file | Only `torn_bytes != 0` may lead to `set_len`. `Corrupt` must return before any repair |
| `python3: command not found` | The gate's checks are a Python script | Install Python 3 (Foundations 04 used `uv`, which can provide one) |

Read more: the [`std::time::Instant`](https://doc.rust-lang.org/std/time/struct.Instant.html) documentation on monotonic time, and [The Cargo Book](https://doc.rust-lang.org/cargo/reference/profiles.html) on the `dev` and `release` profiles.
