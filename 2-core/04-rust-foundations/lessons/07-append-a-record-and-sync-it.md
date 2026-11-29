# 07 Append a record and sync it

> Module: Rust foundations · Time: ~5 h · Builds on: 06

## The problem

A log exists to keep a promise: when it says "appended", the record is there, even if the power goes out the next millisecond. Three things break that promise in real systems:

- **The write wasn't on disk yet.** `write` returning successfully means the kernel has your bytes in memory, not that they're on the disk. Pull the plug and they're gone, even though the program reported success. Databases have lost acknowledged data exactly like this.
- **Two writers at once.** Two processes append to the same file at the same moment, and their bytes interleave into frames that belong to neither.
- **A write that stopped halfway.** The process is killed in the middle of an append, and the file ends with half a frame. If the next append just carries on after it, that garbage is stuck in the middle of the log for ever.

This lesson turns lesson 06's frame format into a real log file: a reader that checks every frame, and a writer that holds a lock, syncs to disk before it says "appended", and refuses to carry on after a write it isn't sure about.

## The mental model

~~~text
 your process         write_all(header), write_all(payload)
      │
      ▼
 kernel page cache    the bytes are in RAM. A reader sees them, but a power cut loses them.
      │
      │  sync_all()   wait until the file's data and size are on the device
      ▼
 disk                 survives a power cut
      ▲
      │  a NEW file's name lives in its directory, so the directory must be synced too
 parent directory  ── File::open(parent).sync_all(), once per new file

 lock: one writer (exclusive) or many readers (shared), never both. Lesson 02's rule, for files.
~~~

Only after `sync_all` returns may `append` report success. That moment is the **acknowledgement**, and everything in this lesson is about not reporting it too early.

## The pattern

**Acknowledge only what is durable; stop after an uncertain write.** Take an exclusive lock to write and a shared lock to read. Write the frame, sync the file (and the directory, the first time), and only then report success. If anything fails once writing has started, don't trust the end of the file: refuse further writes until it has been reopened and checked.

## Build it

### Step 1: An error type for a file

Files fail in more ways than parsers do. Create `src/log.rs` with the error type and the reading half of the log:

<!-- file: src/log.rs -->
~~~rust
use std::fmt;
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

use crate::record::{self, HEADER_LEN, RecordError};

#[derive(Debug)]
pub enum LogError {
    Io(io::Error),
    BadInput(RecordError),
    Corrupt { offset: u64, cause: RecordError },
    Torn { offset: u64, bytes: u64 },
    WriterFailed,
}

impl fmt::Display for LogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "{err}"),
            Self::BadInput(err) => write!(f, "{err}"),
            Self::Corrupt { offset, cause } => {
                write!(f, "corrupt record at byte {offset}: {cause}")
            }
            Self::Torn { offset, bytes } => {
                write!(f, "incomplete record at byte {offset} ({bytes} bytes)")
            }
            Self::WriterFailed => write!(f, "writer had an I/O failure; reopen the log"),
        }
    }
}

impl std::error::Error for LogError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            Self::BadInput(err) => Some(err),
            Self::Corrupt { cause, .. } => Some(cause),
            Self::Torn { .. } | Self::WriterFailed => None,
        }
    }
}

impl From<io::Error> for LogError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

// EOF can arrive partway through a frame. Read::read is also allowed to
// return a short count when more data is available.
fn read_until_full(reader: &mut File, buf: &mut [u8]) -> io::Result<usize> {
    let mut used = 0;
    while used < buf.len() {
        match reader.read(&mut buf[used..]) {
            Ok(0) => break,
            Ok(n) => used += n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(used)
}

#[derive(Default)]
struct Scan {
    offset: u64,
    records: u64,
}

fn scan(file: &mut File, mut visit: impl FnMut(&[u8]) -> io::Result<()>) -> Result<Scan, LogError> {
    let mut progress = Scan::default();
    let mut bytes = [0; HEADER_LEN];
    let mut payload = Vec::new();
    loop {
        let n = read_until_full(file, &mut bytes)?;
        if n == 0 {
            return Ok(progress);
        }
        if n < HEADER_LEN {
            return Err(LogError::Torn {
                offset: progress.offset,
                bytes: n as u64,
            });
        }

        let at = |cause| LogError::Corrupt {
            offset: progress.offset,
            cause,
        };
        let header = record::parse_header(&bytes).map_err(at)?;
        payload.resize(header.len, 0);
        let n = read_until_full(file, &mut payload)?;
        if n < header.len {
            return Err(LogError::Torn {
                offset: progress.offset,
                bytes: (HEADER_LEN + n) as u64,
            });
        }
        record::verify(&header, &payload).map_err(at)?;
        visit(&payload)?;
        progress.offset += (HEADER_LEN + header.len) as u64;
        progress.records += 1;
    }
}

pub fn visit_records(
    path: &Path,
    visit: impl FnMut(&[u8]) -> io::Result<()>,
) -> Result<(), LogError> {
    let mut file = File::open(path)?;
    file.try_lock_shared().map_err(io::Error::from)?;
    scan(&mut file, visit)?;
    Ok(())
}
~~~

Add it to `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod log;
~~~

Start with `LogError`, which says what went wrong in terms a caller can act on:

| Variant | Meaning | What a caller does |
|---|---|---|
| `Io(io::Error)` | The operating system refused: missing file, no permission, disk full | Report it |
| `BadInput(RecordError)` | The caller's payload can't be a record (over 1 MiB) | Fix the input |
| `Corrupt { offset, cause }` | A **complete** frame failed its checksum | Stop. Keep the file for diagnosis |
| `Torn { offset, bytes }` | The file ends partway through a frame | Lesson 08 repairs this |
| `WriterFailed` | An earlier write through this handle failed partway | Reopen the log |

The traits below it are what make the type pleasant to use:

- `impl From<io::Error> for LogError` says how to turn an `io::Error` into a `LogError`. The `?` operator uses `From` automatically, so inside a function returning `Result<_, LogError>`, a failing file operation followed by `?` becomes `LogError::Io` without any `map_err`.
- `source()` returns the underlying error, if there is one, so tools that print a chain of causes can follow it. `dyn std::error::Error` means "some type that implements `Error`", decided at run time; the `'static` says it doesn't borrow anything short-lived.
- The `Display` messages include the byte offset, so an operator knows where in the file to look.

`std::fs::File` is an open file; `io::Read` is the trait that gives it a `read` method; `Path` is a borrowed file path, as `&str` is to `String`.

### Step 2: Read whole frames from a file

The rest of the file reads frames from disk. Three ideas carry it:

- **`read` may return fewer bytes than you asked for**, even when more are coming. Pipes and network files do this all the time. `read_until_full` keeps reading until the buffer is full or the file ends, and returns how many bytes it got. `Ok(0)` is end of file. An `Interrupted` error (a signal arrived mid-read) just means "try again". `Err(err) if ...` in a `match` arm is a **guard**: the arm only matches if the condition is also true.
- **`scan` is lesson 06's decoder, for a file.** It reads a 12-byte header, checks it, then reads exactly `header.len` payload bytes into one buffer that it reuses for every record. `payload.resize(header.len, 0)` grows the buffer only after the header CRC and the 1 MiB cap have passed, so a damaged length can never make it allocate 4 GiB. End of file exactly between frames is a clean finish; end of file inside a frame is `Torn`; a failed checksum on complete bytes is `Corrupt`.
- **The caller decides what to do with each record.** `visit: impl FnMut(&[u8]) -> io::Result<()>` is a closure parameter. `impl FnMut(...)` means "any closure taking a byte slice". `FnMut` allows the closure to change things it captured, like a line counter. Each payload is lent to the closure (`&[u8]`), and the buffer is reused straight afterwards. Lesson 02's borrow rules guarantee the closure can't keep the slice past that point.

`let at = |cause| LogError::Corrupt { offset: progress.offset, cause };` is a closure too: a small helper that builds the error for the current offset, so `map_err(at)` can be used twice. `#[derive(Default)]` on `Scan` gives `Scan::default()`, with every field zero.

`visit_records` opens the file read-only and takes a **shared lock** with `try_lock_shared`: other readers may read at the same time, but a writer holding the exclusive lock makes it fail instead of reading half a frame. `try_` means "don't wait": if the lock is taken, fail now.

### Step 3: Read a log you made by hand

A program to try it on: replace `src/main.rs`. Lesson 01's average-latency program has done its job, and from now on `klog` is the log tool.

<!-- file: src/main.rs -->
~~~rust
use std::error::Error;
use std::ffi::{OsStr, OsString};
use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;

use klog::log::visit_records;

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("klog: {err}");
            ExitCode::FAILURE
        }
    }
}

fn run(args: &[OsString]) -> Result<(), Box<dyn Error>> {
    match args {
        [command, path] if command == OsStr::new("cat") => {
            let mut line = 0;
            let mut out = io::stdout().lock();
            visit_records(Path::new(path), |payload| {
                writeln!(out, "{line}: {}", String::from_utf8_lossy(payload))?;
                line += 1;
                Ok(())
            })?;
        }
        _ => return Err("usage: klog cat FILE".into()),
    }
    Ok(())
}
~~~

- `std::env::args_os()` gives the arguments as `OsString`: a file name on Linux can be any bytes, not only valid UTF-8, and this keeps them exact. `.skip(1)` drops the program's own name.
- `match args { [command, path] if command == OsStr::new("cat") => ... }` matches the **shape** of the slice: exactly two elements, binding each to a name, plus a guard on the first.
- `Box<dyn Error>` is "any error at all, on the heap". It's the usual error type for a program's top level, where every error ends up as a message. `?` converts both `LogError` and `io::Error` into it, and `"usage: ...".into()` turns a string into one.
- `io::stdout().lock()` locks standard output once for the whole loop instead of once per line, and `writeln!` writes to it, returning an error if, say, the output pipe is closed. `String::from_utf8_lossy` shows the payload as text, replacing any bytes that aren't valid UTF-8.

`klog` can't write a log yet, but you can: lesson 06 printed the exact bytes of a `job` frame. Write them to a file with `printf`, look at it with `xxd` (Foundations 02), and read it back:

~~~bash
mkdir -p ~/scratch
printf '\x03\x00\x00\x00\x11\x78\x63\xd6\x38\x9d\x96\x4cjob' > ~/scratch/hand.log
xxd ~/scratch/hand.log
cargo run --quiet -- cat ~/scratch/hand.log
~~~

<!-- run: work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT && printf '\x03\x00\x00\x00\x11\x78\x63\xd6\x38\x9d\x96\x4cjob' > "$work/hand.log" && cargo run --quiet -- cat "$work/hand.log" | grep -qx '0: job' -->

~~~text
00000000: 0300 0000 1178 63d6 389d 964c 6a6f 62    .....xc.8..Ljob
0: job
~~~

A file you typed byte by byte is a valid log, because the format is exactly the drawing from lesson 06. Now damage it: overwrite the `j` at offset 12 with a `J`, then make a copy cut short after 13 bytes:

~~~bash
cp ~/scratch/hand.log ~/scratch/damaged.log
printf 'J' | dd of=$HOME/scratch/damaged.log bs=1 seek=12 conv=notrunc status=none
cargo run --quiet -- cat ~/scratch/damaged.log
head -c 13 ~/scratch/hand.log > ~/scratch/short.log
cargo run --quiet -- cat ~/scratch/short.log
cargo run --quiet -- cat ~/scratch/missing.log
~~~

<!-- run: work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT && printf '\x03\x00\x00\x00\x11\x78\x63\xd6\x38\x9d\x96\x4cJob' > "$work/d.log" && cargo run --quiet -- cat "$work/d.log" 2>&1 | grep -qx 'klog: corrupt record at byte 0: payload checksum mismatch' && printf '\x03\x00\x00\x00\x11\x78\x63\xd6\x38\x9d\x96\x4cj' > "$work/s.log" && cargo run --quiet -- cat "$work/s.log" 2>&1 | grep -qx 'klog: incomplete record at byte 0 (13 bytes)' -->

~~~text
klog: corrupt record at byte 0: payload checksum mismatch
klog: incomplete record at byte 0 (13 bytes)
klog: No such file or directory (os error 2)
~~~

Each failure gets a different message, and each exits with status 1. `dd ... seek=12 conv=notrunc` writes one byte at offset 12 without shortening the file. One changed letter is a corrupt record. Thirteen bytes is a header and one payload byte: a torn one. And the third is the operating system's own error, wrapped as `LogError::Io`.

### Step 4: Where a write goes

Now the writer. First the type that holds an open log. Add `OpenOptions` and `PathBuf` to the imports at the top of `src/log.rs`:

<!-- edit: src/log.rs -->
~~~rust
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
~~~

~~~rust
use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
~~~

Then add the `Log` struct and its constructors before `visit_records`:

<!-- edit: src/log.rs -->
~~~rust
pub fn visit_records(
~~~

~~~rust
pub struct Log {
    file: File,
    parent: PathBuf,
    parent_synced: bool,
    end: u64,
    records: u64,
    failed: bool,
}

impl Log {
    pub fn open(path: &Path) -> Result<Self, LogError> {
        Self::open_with(path, true)
    }

    pub fn open_existing(path: &Path) -> Result<Self, LogError> {
        Self::open_with(path, false)
    }

    fn open_with(path: &Path, create: bool) -> Result<Self, LogError> {
        let mut file = OpenOptions::new()
            .read(true)
            .append(true)
            .create(create)
            .open(path)?;
        file.try_lock().map_err(io::Error::from)?;
        let progress = scan(&mut file, |_| Ok(()))?;
        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        Ok(Self {
            file,
            parent: parent.to_path_buf(),
            parent_synced: false,
            end: progress.offset,
            records: progress.records,
            failed: false,
        })
    }

    pub fn records(&self) -> u64 {
        self.records
    }
}

pub fn visit_records(
~~~

- `OpenOptions` opens a file with exact settings: readable, **append** mode (every write goes to the end, whatever else happens), and created if missing when `create` is true. `open` creates; `open_existing` doesn't, so `check` on a typo'd name fails instead of making an empty log.
- `try_lock()` takes the **exclusive** lock. If another process has the file locked, it fails at once. `map_err(io::Error::from)` turns the lock error into an `io::Error`, which `?` then turns into a `LogError`.
- Opening scans the whole file. A writer must know that every existing frame is valid, and where the end is, before it adds anything after it.
- `path.parent()` is the directory holding the log, needed for the directory sync. `.filter(...)` handles a bare name like `jobs.log`, whose parent is the empty path: `.unwrap_or(Path::new("."))` uses the current directory instead. `to_path_buf()` makes an owned `PathBuf`, because the `Log` keeps it after `path` is gone.

~~~bash
cargo build
~~~

<!-- run: cargo build --quiet 2>&1 | grep -qF 'are never read' -->

~~~text
   Compiling klog v0.1.0 (/home/ada/blueprint/klog)
warning: fields `file`, `parent`, `parent_synced`, `end`, and `failed` are never read
   --> src/log.rs:108:5
    |
107 | pub struct Log {
    |            --- fields in this struct
108 |     file: File,
    |     ^^^^
109 |     parent: PathBuf,
    |     ^^^^^^
110 |     parent_synced: bool,
    |     ^^^^^^^^^^^^^
111 |     end: u64,
    |     ^^^
112 |     records: u64,
113 |     failed: bool,
    |     ^^^^^^
    |
    = note: `#[warn(dead_code)]` (part of `#[warn(unused)]`) on by default

warning: `klog` (lib) generated 1 warning
    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.44s
~~~

The warning is expected: the fields are for `append`, which you write next.

### Step 5: Append, then sync, then acknowledge

**Your turn.** Add `append` to `impl Log`, after `records`:

~~~rust
pub fn append(&mut self, payload: &[u8]) -> Result<u64, LogError>
~~~

It returns the byte offset where the new record starts. In order, it must:

1. refuse with `WriterFailed` if an earlier append through this handle failed;
2. encode the header, mapping a too-large payload to `BadInput`, **before** touching the file;
3. mark the handle as failed, write the header, write the payload, and `sync_all` the file;
4. the first time only, sync the parent directory;
5. only then update `end` and `records`, clear the failed mark, and return the starting offset.

You'll need `Write` for `write_all`: add it to the `std::io` import.

<details>
<summary>Hint 1</summary>

Why mark the handle failed **before** writing? Each `?` can return early. If `write_all(payload)` fails after the header went out, the file now ends with half a frame, and `self.end` no longer matches it. Setting `failed = true` first and clearing it only at the very end means any early return leaves the handle refusing further writes. It's correct without writing a single `if err`.

</details>

<details>
<summary>Hint 2</summary>

`self.file.write_all(&header)?` writes all the bytes or returns an error. `File::open(&self.parent)?.sync_all()?` opens the directory and syncs it. Directories can be opened like files on Linux and macOS. The lengths are `usize` and `end` is a `u64`, so convert with `as u64`.

</details>

<details>
<summary>The answer</summary>

<!-- edit: src/log.rs -->
~~~rust
use std::io::{self, Read};
~~~

~~~rust
use std::io::{self, Read, Write};
~~~

<!-- edit: src/log.rs -->
~~~rust
    pub fn records(&self) -> u64 {
        self.records
    }
~~~

~~~rust
    pub fn records(&self) -> u64 {
        self.records
    }

    pub fn append(&mut self, payload: &[u8]) -> Result<u64, LogError> {
        if self.failed {
            return Err(LogError::WriterFailed);
        }
        let header = record::encode_header(payload).map_err(LogError::BadInput)?;
        let start = self.end;
        // Once writing starts, an I/O failure leaves the tail uncertain.
        // Refuse further writes through this handle until it is reopened.
        self.failed = true;
        self.file.write_all(&header)?;
        self.file.write_all(payload)?;
        self.file.sync_all()?;
        if !self.parent_synced {
            File::open(&self.parent)?.sync_all()?;
            self.parent_synced = true;
        }
        self.end += (header.len() + payload.len()) as u64;
        self.records += 1;
        self.failed = false;
        Ok(start)
    }
~~~

</details>

<!-- run: cargo clippy --quiet --all-targets -- -D warnings -->

Read the order once more, because it's the whole lesson: **encode, mark failed, write, sync, sync the directory once, update the counters, clear the mark, acknowledge.** Swap any two of the middle steps and there's a crash at which the program would say "appended" for a record that isn't safely on disk, or carry on writing after a broken frame.

### Step 6: The finished tool

Replace `src/main.rs` with the full tool: `append`, `cat` and `check`:

<!-- file: src/main.rs -->
~~~rust
use std::error::Error;
use std::ffi::{OsStr, OsString};
use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;

use klog::log::{Log, visit_records};

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("klog: {err}");
            ExitCode::FAILURE
        }
    }
}

fn run(args: &[OsString]) -> Result<(), Box<dyn Error>> {
    match args {
        [command, path, text] if command == OsStr::new("append") => {
            let payload = text.to_str().ok_or("append requires UTF-8 text")?;
            let mut log = Log::open(Path::new(path))?;
            let offset = log.append(payload.as_bytes())?;
            println!("appended at byte {offset}");
        }
        [command, path] if command == OsStr::new("cat") => {
            let mut line = 0;
            let mut out = io::stdout().lock();
            visit_records(Path::new(path), |payload| {
                writeln!(out, "{line}: {}", String::from_utf8_lossy(payload))?;
                line += 1;
                Ok(())
            })?;
        }
        [command, path] if command == OsStr::new("check") => {
            let log = Log::open_existing(Path::new(path))?;
            println!("{} records, all checksums valid", log.records());
        }
        _ => return Err("usage: klog append FILE TEXT | klog cat FILE | klog check FILE".into()),
    }
    Ok(())
}
~~~

`append` needs its text as UTF-8 (`to_str` returns `None` otherwise, and `ok_or` makes that an error), and stores it as bytes. `check` opens an existing log, which scans it, and reports the count.

Append from two separate processes, one after the other, then read the log back and look at its bytes:

~~~bash
cargo run --quiet -- append ~/scratch/jobs.log "job queued"
cargo run --quiet -- append ~/scratch/jobs.log "job completed"
cargo run --quiet -- cat ~/scratch/jobs.log
cargo run --quiet -- check ~/scratch/jobs.log
xxd ~/scratch/jobs.log
~~~

<!-- run: work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT && cargo run --quiet -- append "$work/log" "job queued" && cargo run --quiet -- append "$work/log" "job completed" && cargo run --quiet -- cat "$work/log" && cargo run --quiet -- check "$work/log" -->

~~~text
appended at byte 0
appended at byte 22
0: job queued
1: job completed
2 records, all checksums valid
00000000: 0a00 0000 c041 79fa 6400 2a6e 6a6f 6220  .....Ay.d.*njob 
00000010: 7175 6575 6564 0d00 0000 032e 7885 becb  queued......x...
00000020: fe59 6a6f 6220 636f 6d70 6c65 7465 64    .Yjob completed
~~~

The second process found the first record by scanning, and appended after it: `job queued` is 10 bytes, so its frame is 12 + 10 = 22 bytes, and the next one starts at byte 22. In the dump, `0a00 0000` is the length 10 and `0d00 0000` (at offset `0x16`, which is 22) is 13, the length of `job completed`.

A log that ends mid-frame is refused, for now. Cut the log after 30 bytes, 8 bytes into the second frame, and try to append:

~~~bash
head -c 30 ~/scratch/jobs.log > ~/scratch/torn.log
cargo run --quiet -- append ~/scratch/torn.log "more"
~~~

<!-- run: work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT && cargo run --quiet -- append "$work/log" "job queued" && cargo run --quiet -- append "$work/log" "job completed" && head -c 30 "$work/log" > "$work/torn" && ! cargo run --quiet -- append "$work/torn" "more" -->

~~~text
klog: incomplete record at byte 22 (8 bytes)
~~~

That's the right answer for now, and lesson 08 decides when it's safe to repair.

Finally, the lock. `flock` (from util-linux) holds a file's lock while it runs a command. Hold the log for three seconds and try to use it meanwhile:

~~~bash
flock ~/scratch/jobs.log sleep 3 &
sleep 1
cargo run --quiet -- append ~/scratch/jobs.log "job retried"
cargo run --quiet -- cat ~/scratch/jobs.log
wait
cargo run --quiet -- append ~/scratch/jobs.log "job retried"
~~~

~~~text
klog: operation would block
klog: operation would block
appended at byte 47
~~~

While another process held the exclusive lock, both the writer and the reader failed at once instead of waiting or interleaving. After `wait` (the `flock` finished), the append went through at byte 47, the end of the second frame. These locks are **advisory**: they only stop programs that also ask for the lock. A plain `echo >> jobs.log` would ignore it. That's normal on Unix, and why only `klog` should touch its files.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. Before running it: you append `a`, `bb` and `ccc` to a new log. What offsets does `append` print, and what is the file's size? Check with `stat -c %s` (macOS: `stat -f %z`).
2. Suppose `write_all(payload)` fails with "disk full" after the header was written. What does the file now end with, and what happens on the next `append` through the same `Log`? Through a new process?

<details>
<summary>Answers</summary>

1. Offsets 0, 13 and 27 (each frame is 12 bytes plus its payload: 13, 14, 15), and a size of 42 bytes.
2. The file ends with a header and no payload: a torn frame. The same `Log` refuses with `WriterFailed`, because `failed` was never cleared. A new process scans the file on open and stops with `Torn`. Neither can append after the broken frame. Lesson 08 adds the safe way out.

</details>

This proves records survive across processes, that readers and writers don't interleave, and that a torn file isn't silently extended. It doesn't prove the records survive a power cut. `sync_all` asks the device to make them durable, but only pulling the plug on real hardware tests whether the device keeps that promise, and some consumer drives don't. Lesson 09 measures what the sync costs; the gate tests a killed process, not a power cut.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `klog: operation would block` | Another process holds the log's lock | Let it finish; check for a leftover `klog` or `flock` process |
| `klog: No such file or directory (os error 2)` | `cat` or `check` on a log that doesn't exist yet | `append` creates it; check the path |
| `klog: incomplete record at byte N` | The log ends partway through a frame | Expected after a cut or crash; lesson 08 repairs it |
| `klog: corrupt record at byte N: ...` | A complete frame failed its checksum | Keep the file; don't edit it. Lesson 08 refuses to repair this |
| `fields ... are never read` warning | `Log` exists but `append` isn't written yet | Write step 5 |
| `no method named write_all found` | `Write` isn't imported | `use std::io::{self, Read, Write};` |
| `append requires UTF-8 text` | The text argument isn't valid UTF-8 | Pass text; `klog` stores it as bytes |

Read more: [The Rust Programming Language](https://doc.rust-lang.org/book/), chapter [12 An I/O project](https://doc.rust-lang.org/book/ch12-00-an-io-project.html), and the [`File::sync_all`](https://doc.rust-lang.org/std/fs/struct.File.html#method.sync_all) and [`File::try_lock`](https://doc.rust-lang.org/std/fs/struct.File.html#method.try_lock) documentation.
