# 08 Recover a torn tail and refuse corruption

> Module: Rust foundations · Time: ~7 h · Builds on: 07

## The problem

At the end of lesson 07, a log that ended partway through a frame stopped `klog` cold: no append, no check, until a human stepped in. That's safe, but a crash in the middle of an append is the **normal** way a log gets damaged, and it will happen. A log that needs a person every time a process is killed isn't one you can run.

The tempting fix is dangerous. "If a frame doesn't check out, cut the file there and carry on" sounds like recovery. But suppose one bit flips in record 3 of a million-record log. That rule deletes records 3 to 1,000,000, every one of them acknowledged and synced, to "fix" a single damaged byte. Some real repair tools do work this way, and their documentation warns that everything from the damaged point to the end may be discarded.

So recovery needs a rule that can tell two situations apart:

- **Torn:** the file ends partway through a frame. That's an append that never finished, so it was never acknowledged (lesson 07 acknowledges only after the sync), and no one was told it was saved. Cutting it off loses nothing anyone was promised.
- **Corrupt:** a **complete** frame fails its checksum. Something damaged data that was acknowledged. Cutting it would destroy evidence and maybe good records after it. Refuse, and leave every byte as it is for a person to investigate.

## The mental model

~~~text
 the scan walks frames from byte 0; "offset" = the end of the last frame that checked out

 healthy:  [frame][frame][frame]|EOF                     → offset = file size, nothing to do

 torn:     [frame][frame][fra|EOF                        → the file ENDS inside a frame
                         ▲   └ torn_bytes: never acknowledged
                       offset                            → truncate to offset, sync, carry on

 corrupt:  [frame][fXame][frame][frame]|EOF              → a COMPLETE frame fails its CRC
                  ▲
                offset                                   → refuse. Change nothing.
~~~

The difference is what comes after the bad spot: the end of the file (torn), or complete bytes that don't check out (corrupt). Lesson 06's header CRC is what makes this safe. A damaged **length** fails the header check, so it reads as corrupt, never as "a short frame at the end".

## The pattern

**Repair only an unacknowledged suffix, only under the writer's lock.** Opening for writing may cut a torn tail: truncate to the last good offset, sync the truncation, and report how many bytes were removed. Readers never repair: they report and change nothing. A checksum failure is never repaired by anyone.

## Build it

### Step 1: Let the scanner report a torn tail

Today, `scan` returns `Err(Torn)` the moment the file ends inside a frame. Instead, make it stop cleanly and report how many bytes were left over, so its caller can decide what to do. Add a field to `Scan`:

<!-- edit: src/log.rs -->
~~~rust
struct Scan {
    offset: u64,
    records: u64,
}

fn scan(file: &mut File, mut visit: impl FnMut(&[u8]) -> io::Result<()>) -> Result<Scan, LogError> {
~~~

~~~rust
struct Scan {
    offset: u64,
    records: u64,
    torn_bytes: u64,
}

fn scan(file: &mut File, mut visit: impl FnMut(&[u8]) -> io::Result<()>) -> Result<Scan, LogError> {
~~~

Then, where a short header or a short payload used to be an error, record the leftover bytes and return what was verified so far:

<!-- edit: src/log.rs -->
~~~rust
            return Ok(progress);
        }
        if n < HEADER_LEN {
            return Err(LogError::Torn {
                offset: progress.offset,
                bytes: n as u64,
            });
        }

        let at = |cause| LogError::Corrupt {
~~~

~~~rust
            return Ok(progress);
        }
        if n < HEADER_LEN {
            progress.torn_bytes = n as u64;
            return Ok(progress);
        }

        let at = |cause| LogError::Corrupt {
~~~

<!-- edit: src/log.rs -->
~~~rust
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
~~~

~~~rust
        payload.resize(header.len, 0);
        let n = read_until_full(file, &mut payload)?;
        if n < header.len {
            progress.torn_bytes = (HEADER_LEN + n) as u64;
            return Ok(progress);
        }
        record::verify(&header, &payload).map_err(at)?;
        visit(&payload)?;
~~~

`Corrupt` is still an error, returned by the `?` after `parse_header` and `verify`. Only "the file ended" became a normal result. `scan` doesn't decide anything now: it reports what it found, and its callers decide.

### Step 2: Repair under the writer's lock

A `Log` is only opened by a writer (`append`) or `check`, both under the exclusive lock, so this is the one safe place to repair. Add a field to remember what was removed:

<!-- edit: src/log.rs -->
~~~rust
    parent_synced: bool,
    end: u64,
    records: u64,
    failed: bool,
}
~~~

~~~rust
    parent_synced: bool,
    end: u64,
    records: u64,
    recovered_bytes: u64,
    failed: bool,
}
~~~

Repair right after the scan, still holding the lock:

<!-- edit: src/log.rs -->
~~~rust
            .open(path)?;
        file.try_lock().map_err(io::Error::from)?;
        let progress = scan(&mut file, |_| Ok(()))?;
        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
~~~

~~~rust
            .open(path)?;
        file.try_lock().map_err(io::Error::from)?;
        let progress = scan(&mut file, |_| Ok(()))?;
        if progress.torn_bytes != 0 {
            file.set_len(progress.offset)?;
            file.sync_all()?;
        }
        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
~~~

- `file.set_len(progress.offset)` **truncates** the file: everything after the last good frame goes. Because the scan only stops cleanly at a torn tail, `offset` is always the end of a frame that checked out.
- `file.sync_all()` makes the truncation itself durable. Otherwise a power cut right after it could bring the torn bytes back, and the next append would land after them.
- It all happens under the exclusive lock from `try_lock`, so no reader can see the file mid-repair, and no other writer can repair it at the same time.

Store the count, and let callers ask for it:

<!-- edit: src/log.rs -->
~~~rust
            parent_synced: false,
            end: progress.offset,
            records: progress.records,
            failed: false,
        })
    }

    pub fn records(&self) -> u64 {
        self.records
    }

    pub fn append(&mut self, payload: &[u8]) -> Result<u64, LogError> {
~~~

~~~rust
            parent_synced: false,
            end: progress.offset,
            records: progress.records,
            recovered_bytes: progress.torn_bytes,
            failed: false,
        })
    }

    pub fn records(&self) -> u64 {
        self.records
    }

    pub fn recovered_bytes(&self) -> u64 {
        self.recovered_bytes
    }

    pub fn append(&mut self, payload: &[u8]) -> Result<u64, LogError> {
~~~

### Step 3: Readers never repair

**Your turn.** `visit_records` uses `scan` too, and it now gets `Ok` for a torn file. But `cat` holds only a shared lock, and other readers may be reading. Change `visit_records` so that it still returns `LogError::Torn` (with the offset and the number of torn bytes) after visiting every good record, and never changes the file.

<details>
<summary>Hint</summary>

Keep the `Scan` that `scan` returns, `let progress = scan(&mut file, visit)?;`, and check `progress.torn_bytes` before returning `Ok(())`.

</details>

<details>
<summary>The answer</summary>

<!-- edit: src/log.rs -->
~~~rust
) -> Result<(), LogError> {
    let mut file = File::open(path)?;
    file.try_lock_shared().map_err(io::Error::from)?;
    scan(&mut file, visit)?;
    Ok(())
}
~~~

~~~rust
) -> Result<(), LogError> {
    let mut file = File::open(path)?;
    file.try_lock_shared().map_err(io::Error::from)?;
    let progress = scan(&mut file, visit)?;
    if progress.torn_bytes != 0 {
        return Err(LogError::Torn {
            offset: progress.offset,
            bytes: progress.torn_bytes,
        });
    }
    Ok(())
}
~~~

</details>

### Step 4: Report every repair

A repair changes the file, so it should never be silent: an operator who sees "removed 23 torn bytes" knows a crash happened and roughly where. In `src/main.rs`, report after opening for `append`:

<!-- edit: src/main.rs -->
~~~rust
        [command, path, text] if command == OsStr::new("append") => {
            let payload = text.to_str().ok_or("append requires UTF-8 text")?;
            let mut log = Log::open(Path::new(path))?;
            let offset = log.append(payload.as_bytes())?;
            println!("appended at byte {offset}");
        }
~~~

~~~rust
        [command, path, text] if command == OsStr::new("append") => {
            let payload = text.to_str().ok_or("append requires UTF-8 text")?;
            let mut log = Log::open(Path::new(path))?;
            report_recovery(&log);
            let offset = log.append(payload.as_bytes())?;
            println!("appended at byte {offset}");
        }
~~~

and for `check`:

<!-- edit: src/main.rs -->
~~~rust
        }
        [command, path] if command == OsStr::new("check") => {
            let log = Log::open_existing(Path::new(path))?;
            println!("{} records, all checksums valid", log.records());
        }
        _ => return Err("usage: klog append FILE TEXT | klog cat FILE | klog check FILE".into()),
~~~

~~~rust
        }
        [command, path] if command == OsStr::new("check") => {
            let log = Log::open_existing(Path::new(path))?;
            report_recovery(&log);
            println!("{} records, all checksums valid", log.records());
        }
        _ => return Err("usage: klog append FILE TEXT | klog cat FILE | klog check FILE".into()),
~~~

Add the function they call at the end of `src/main.rs`:

<!-- append: src/main.rs -->
~~~rust
fn report_recovery(log: &Log) {
    if log.recovered_bytes() != 0 {
        println!("recovered: removed {} torn bytes", log.recovered_bytes());
    }
}
~~~

~~~bash
cargo build --quiet
~~~

<!-- run: cargo build --quiet -->

### Step 5: Recover a torn tail

Make the torn file from lesson 07 again: two records, then cut off the last two bytes, as if the second append was killed just before finishing. This time `bin=` points at the built program, so the commands run it directly:

~~~bash
mkdir -p ~/scratch/l08 && cd ~/scratch/l08
bin=~/blueprint/klog/target/debug/klog
"$bin" append torn "job queued"
"$bin" append torn "job completed"
truncate -s -2 torn
"$bin" cat torn
stat -c %s torn
"$bin" check torn
stat -c %s torn
"$bin" cat torn
cd ~/blueprint/klog
~~~

(On macOS, use `stat -f %z` for the size, and install `truncate` with `brew install coreutils`.)

<!-- run: work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT && bin=./target/debug/klog && "$bin" append "$work/torn" "job queued" && "$bin" append "$work/torn" "job completed" && truncate -s -2 "$work/torn" && ! "$bin" cat "$work/torn" && [ "$(wc -c < "$work/torn")" -eq 45 ] && "$bin" check "$work/torn" | grep -qx 'recovered: removed 23 torn bytes' && [ "$(wc -c < "$work/torn")" -eq 22 ] && "$bin" cat "$work/torn" | grep -qx '0: job queued' -->

~~~text
appended at byte 0
appended at byte 22
0: job queued
klog: incomplete record at byte 22 (23 bytes)
45
recovered: removed 23 torn bytes
1 records, all checksums valid
22
0: job queued
~~~

Follow the size. `cat` showed the good record, reported the torn tail, and left the file at 45 bytes. `check` took the writer's lock, cut the 23 torn bytes (the second frame's 25, minus the 2 removed), and left 22 bytes: exactly one complete frame. After that, `cat` is clean.

Now try every kind of cut. Build a two-record log, then check copies of it cut at different lengths:

~~~bash
cd ~/scratch/l08
"$bin" append full "job queued" > /dev/null
"$bin" append full "job completed" > /dev/null
for cut in 22 23 33 34 35 46 47; do
  head -c $cut full > c
  printf 'cut at %2d: ' $cut; "$bin" check c 2>&1 | tr '\n' ' '; echo
done
cd ~/blueprint/klog
~~~

~~~text
cut at 22: 1 records, all checksums valid 
cut at 23: recovered: removed 1 torn bytes 1 records, all checksums valid 
cut at 33: recovered: removed 11 torn bytes 1 records, all checksums valid 
cut at 34: recovered: removed 12 torn bytes 1 records, all checksums valid 
cut at 35: recovered: removed 13 torn bytes 1 records, all checksums valid 
cut at 46: recovered: removed 24 torn bytes 1 records, all checksums valid 
cut at 47: 2 records, all checksums valid 
~~~

The second frame runs from byte 22 to 47: a 12-byte header (22–33), then 13 payload bytes. A cut at 22 or 47 falls between frames, so there's nothing to repair. A cut at 23 leaves one byte of header. At 34, the header is whole and the payload is short. Every cut in between is recovered back to byte 22, and the first record always survives. The module's gate tries **every** cut position, not just these.

### Step 6: Refuse corruption, and change nothing

Damage the payload of a complete last record, keep a copy, and try both a check and an append:

~~~bash
cd ~/scratch/l08
"$bin" append corrupt "last job"
printf X | dd of=corrupt bs=1 seek=12 conv=notrunc status=none
cp corrupt before
"$bin" check corrupt
"$bin" append corrupt "next job"
cmp before corrupt && echo unchanged
cd ~/blueprint/klog
~~~

<!-- run: work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT && bin=./target/debug/klog && "$bin" append "$work/corrupt" "last job" && printf X | dd of="$work/corrupt" bs=1 seek=12 conv=notrunc status=none && cp "$work/corrupt" "$work/before" && ! "$bin" check "$work/corrupt" && ! "$bin" append "$work/corrupt" "next job" && cmp "$work/before" "$work/corrupt" -->

~~~text
appended at byte 0
klog: corrupt record at byte 0: payload checksum mismatch
klog: corrupt record at byte 0: payload checksum mismatch
unchanged
~~~

Even though the damaged record is the **last** one, and cutting it would make the log "work" again, `klog` refuses, and `cmp` confirms not one byte changed. The frame is complete (all its bytes are there), so it was acknowledged, and some caller was told it was saved.

Corruption in the middle is the case that matters most. Write three records, then damage byte 29, which is inside the second frame's header (bytes 19 to 30, because `job one` makes a 19-byte frame):

~~~bash
cd ~/scratch/l08
for j in one two three; do "$bin" append mid "job $j" > /dev/null; done
printf X | dd of=mid bs=1 seek=29 conv=notrunc status=none
"$bin" cat mid
"$bin" check mid
stat -c %s mid
cd ~/blueprint/klog
~~~

~~~text
0: job one
klog: corrupt record at byte 19: header checksum mismatch
klog: corrupt record at byte 19: header checksum mismatch
59
~~~

`cat` shows the good record before the damage and stops there. `check` refuses. The file stays 59 bytes, so `job three`, a perfectly good record **after** the damage, is still on disk for whoever investigates. A "cut at the first bad frame" rule would have deleted it.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. A damaged length field in the **last** frame says the payload is 4,000 bytes, but only 13 follow. Why does `klog` call that corrupt rather than torn?
2. Someone runs `truncate -s 40 jobs.log` on a healthy log by mistake, cutting a record that **was** acknowledged. What does `klog check` do, and why can't the file format tell this apart from a crash?
3. Why doesn't `cat` repair a torn tail, when the repair is safe?

<details>
<summary>Answers</summary>

1. The header CRC covers the length. A damaged length fails the header check while the header is still complete, so the decoder reports `Corrupt` before it ever believes the length. Only a header or payload that is **cut short** by the end of the file is torn.
2. It removes the cut frame as a torn tail and reports how many bytes. To the format, "the process died mid-append" and "someone cut an acknowledged record" leave identical bytes. Telling them apart needs a record of the committed end kept somewhere else. Storage track 04 adds exactly that: an independent witness of the log's head.
3. Repair changes the file, so it needs the exclusive lock. `cat` holds only a shared lock, and other readers may be reading at the same moment. Readers report; writers repair.

</details>

This proves a crash at any point in an append leaves a log that `klog` can reopen without losing an acknowledged record, and that damaged acknowledged data is never changed. It doesn't prove what happens when the **disk** loses a sync it promised. Some drives acknowledge a flush they haven't done, and only power-cut testing on real hardware finds that.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `check` reports `corrupt` where you expected a repair | The damage is inside a complete frame: correct behaviour | Keep the file. Damage is never repaired |
| `recovered: removed N torn bytes`, but you didn't crash anything | Someone or something cut the file | Find out what cut it. The format can't tell a cut from a crash |
| `cat` fails with `incomplete record` on a file that `check` repairs | Readers don't repair | Run `klog check` (or an append) to repair under the writer's lock |
| The log grows a second torn frame after a crash | The truncation wasn't synced, or an append ran before repair | Keep `set_len` then `sync_all` inside `open_with`, before any append |
| `truncate: command not found` (macOS) | `truncate` isn't in macOS's base tools | `brew install coreutils`, or use `head -c` to make a shorter copy |
| A test changes the bytes of a corrupt file | A repair path runs before the checksum check finishes | Only `torn_bytes != 0`, which `scan` sets after a clean stop, may lead to `set_len` |

Read more: the [`File::set_len`](https://doc.rust-lang.org/std/fs/struct.File.html#method.set_len) documentation, and [The Rust Programming Language](https://doc.rust-lang.org/book/), chapter [9.3 To panic or not to panic](https://doc.rust-lang.org/book/ch09-03-to-panic-or-not-to-panic.html), on choosing which failures to recover from.
