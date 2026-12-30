# Review lab: a snapshot that passes its tests

> Module: Distributed-systems fundamentals · Time: ~5 h · Builds on: lessons 05, 06 and 07, and [Core 04 lesson 07](../04-rust-foundations/lessons/07-append-a-record-and-sync-it.md) · **Required:** the module isn't done until this lab's gate passes

<!-- continue: . -->

## The situation

A teammate has opened a pull request against your `metad`. It fixes a real problem: each peer's log grows forever, and every restart replays all of it. The change adds snapshots. It's careful in the ways people usually are: a temporary file, a checksum, an epoch to tell old files from new. It comes with tests, and they pass. So does the module's gate.

Your job is to decide whether it can merge. This change writes the files a peer trusts after a crash, so the question is what's on disk if the writer dies, or the power goes, at each point of the new code. Tests rarely ask that, because a test that finishes never sees a half-done write.

You'll work in this order, and the order matters:

1. Apply the pull request to your own code and check that its tests pass.
2. **Review it.** Read the diff, run it, reproduce every problem you suspect, and write `REVIEW.md`.
3. Run the lab's gate. It crashes the writer at every point of a snapshot and measures what survives. Compare what it found with what you found.
4. Fix the code until the gate passes.
5. Compare your review with a worked one.

Read [How to review a change](../../review-labs/README.md) first, including [Replacing a file safely](../../review-labs/README.md#replacing-a-file-safely). It explains blocking findings versus nits, why each finding needs a reproduction, and the format the gate checks.

**Don't read the lab's gate, its code or [its page](gate/review-lab.md), before you've written your review.** Each check is named after the problem it looks for, so reading them first gives the answers away.

## The pull request

> **#17 Snapshot the saved state**
>
> A peer's log keeps every term, vote and entry since the cluster started, and a restart replays all of it. This adds snapshots. After every `-snapshot-every` saves (default 1000), `internal/wal` sends the whole saved state to the Rust writer as one packet. The writer keeps it in `peer.klog.snap`, next to the log, and empties the log. A restart replays the snapshot and then the saves since.
>
> - The snapshot is written and synced under a temporary name before it replaces the old one, so a reader never sees half a snapshot.
> - The file has a header: a magic number, an epoch, the payload's length, and a CRC32C, so a damaged or stray file is refused.
> - Each snapshot starts a new epoch, and the log after it starts with a record naming that epoch. If the writer stops after replacing the snapshot but before emptying the log, replay skips the old log instead of applying it twice.
>
> **Testing:** five unit tests for the snapshot file (round trip, replace, missing, damaged, short), and `TestSnapshotReplaysTheSameState`, which saves seven batches with a snapshot every three, restarts the writer, and compares the state. Ran the module gate locally: passes.

The diff, against the code lessons 01–10 leave you with:

<!-- file: pr-17.patch -->
~~~diff
diff --git a/cmd/metad/main.go b/cmd/metad/main.go
index 2e1d227..18e3a1d 100644
--- a/cmd/metad/main.go
+++ b/cmd/metad/main.go
@@ -25,6 +25,7 @@ func run() error {
 	routes := flag.String("peers", "", "comma-separated Unix socket paths in ID order")
 	path := flag.String("wal", "", "path to this peer's klog")
 	writer := flag.String("writer", "", "path to the metad-wal executable")
+	snapshotEvery := flag.Int("snapshot-every", 1000, "replace the log with a snapshot after this many saves; 0 never does")
 	flag.Parse()
 
 	peers := strings.Split(*routes, ",")
@@ -40,6 +41,7 @@ func run() error {
 		return err
 	}
 	defer disk.Close()
+	disk.SnapshotEvery = *snapshotEvery
 	log.Printf("recovered peer=%d bytes=%d", *id, recovered)
 	listener, err := net.Listen("unix", *listen)
 	if err != nil {
diff --git a/internal/wal/wal.go b/internal/wal/wal.go
index 11fef3d..147120f 100644
--- a/internal/wal/wal.go
+++ b/internal/wal/wal.go
@@ -9,6 +9,7 @@ import (
 	"io"
 	"os"
 	"os/exec"
+	"slices"
 	"time"
 
 	"switchyard/metad/internal/raft"
@@ -25,6 +26,13 @@ type Writer struct {
 	child *exec.Cmd
 	in    *os.File
 	out   *os.File
+
+	// SnapshotEvery asks the writer to replace its log with one snapshot
+	// of the saved state after this many saves. Zero never does.
+	SnapshotEvery int
+	stable        raft.Stable
+	members       int
+	saves         int
 }
 
 func Open(binary, path string, members int) (*Writer, raft.Stable, uint64, error) {
@@ -47,12 +55,13 @@ func Open(binary, path string, members int) (*Writer, raft.Stable, uint64, error
 		return nil, raft.Stable{}, 0, err
 	}
 	childOut.Close() // Let read observe EOF if the child exits during startup.
-	w := &Writer{child: cmd, in: in, out: out}
+	w := &Writer{child: cmd, in: in, out: out, members: members}
 	stable, recovered, err := w.replay(members)
 	if err != nil {
 		w.Close()
 		return nil, raft.Stable{}, 0, fmt.Errorf("replay WAL %s: %w", path, err)
 	}
+	w.stable = raft.Stable{Hard: stable.Hard, Entries: slices.Clone(stable.Entries)}
 	return w, stable, recovered, nil
 }
 
@@ -99,6 +108,40 @@ func (w *Writer) Save(batch raft.Batch) error {
 	if err != nil {
 		return err
 	}
+	if err := w.send(raw); err != nil {
+		return err
+	}
+	if err := w.stable.Apply(batch, w.members); err != nil {
+		return err
+	}
+	w.saves++
+	if w.SnapshotEvery > 0 && w.saves%w.SnapshotEvery == 0 {
+		return w.snapshot()
+	}
+	return nil
+}
+
+// snapshot sends the whole saved state as one batch, which replays like
+// any other: the term and vote, and every entry from index 1.
+func (w *Writer) snapshot() error {
+	if w.stable.Hard.Term == 0 {
+		return nil // nothing saved yet
+	}
+	hard := w.stable.Hard
+	batch := raft.Batch{Hard: &hard}
+	if len(w.stable.Entries) > 0 {
+		batch.From, batch.Entries = 1, w.stable.Entries
+	}
+	raw, err := json.Marshal(record{Version: 1, Batch: batch})
+	if err != nil {
+		return err
+	}
+	return w.send(append([]byte{'S'}, raw...))
+}
+
+// send writes one packet to the Rust writer and waits for its
+// acknowledgment, which comes after the data is synced.
+func (w *Writer) send(raw []byte) error {
 	if len(raw) > maxPayload {
 		return fmt.Errorf("WAL batch exceeds %d bytes", maxPayload)
 	}
diff --git a/internal/wal/wal_test.go b/internal/wal/wal_test.go
index 513a3cd..df9fe0b 100644
--- a/internal/wal/wal_test.go
+++ b/internal/wal/wal_test.go
@@ -83,3 +83,42 @@ func TestKlogRoundTrip(t *testing.T) {
 	}
 	t.Log("refused a complete damaged frame and preserved its bytes")
 }
+
+func TestSnapshotReplaysTheSameState(t *testing.T) {
+	binary := os.Getenv("METAD_WAL_WRITER")
+	if binary == "" {
+		t.Skip("build the Rust writer and set METAD_WAL_WRITER")
+	}
+	path := filepath.Join(t.TempDir(), "peer.klog")
+	w, _, _, err := Open(binary, path, 3)
+	if err != nil {
+		t.Fatal(err)
+	}
+	w.SnapshotEvery = 3
+	var want raft.Stable
+	for i := 1; i <= 7; i++ {
+		term := uint64(i)
+		batch := raft.Batch{Hard: &raft.HardState{Term: term, Vote: 1}, From: i,
+			Entries: []raft.Entry{{Term: term, Command: raft.Command{Op: "set", Key: "k", Value: "v"}}}}
+		if err := w.Save(batch); err != nil {
+			w.Close()
+			t.Fatal(err)
+		}
+		if err := want.Apply(batch, 3); err != nil {
+			t.Fatal(err)
+		}
+	}
+	w.Close()
+	if _, err := os.Stat(path + ".snap"); err != nil {
+		t.Fatal("no snapshot was written:", err)
+	}
+	w, got, _, err := Open(binary, path, 3)
+	if err != nil {
+		t.Fatal(err)
+	}
+	w.Close()
+	if got.Hard != want.Hard || len(got.Entries) != len(want.Entries) {
+		t.Fatalf("replayed %+v, want %+v", got, want)
+	}
+	t.Logf("7 saves, 2 snapshots: replayed term %d and %d entries", got.Hard.Term, len(got.Entries))
+}
diff --git a/klog/src/bin/metad-wal.rs b/klog/src/bin/metad-wal.rs
index ee7d2e1..c707552 100644
--- a/klog/src/bin/metad-wal.rs
+++ b/klog/src/bin/metad-wal.rs
@@ -4,6 +4,20 @@ use std::path::Path;
 
 use klog::log::Log;
 use klog::record::MAX_PAYLOAD;
+use klog::snapshot;
+
+/// A packet starting with this byte carries the whole saved state, to be
+/// kept as a snapshot. Batches are JSON, so they never start with it.
+const SNAPSHOT: u8 = b'S';
+/// The first record of a log that follows a snapshot: this byte, then the
+/// snapshot's epoch as a little-endian u64.
+const EPOCH: u8 = b'E';
+
+fn epoch_record(epoch: u64) -> Vec<u8> {
+    let mut record = vec![EPOCH];
+    record.extend_from_slice(&epoch.to_le_bytes());
+    record
+}
 
 fn write_record(out: &mut impl Write, record: &[u8]) -> io::Result<()> {
     out.write_all(&(record.len() as u32).to_le_bytes())?;
@@ -35,13 +49,29 @@ fn main() -> Result<(), Box<dyn Error>> {
     let [_, path] = args.as_slice() else {
         return Err("usage: metad-wal WAL_FILE".into());
     };
+    let snap_path = snapshot::path_for(Path::new(path));
+    let saved = snapshot::read(&snap_path)?;
+    let mut epoch = saved.as_ref().map_or(0, |snapshot| snapshot.epoch);
     let mut log = Log::open(Path::new(path))?;
     let mut input = io::stdin().lock();
     let mut out = io::stdout().lock();
+    if let Some(snapshot) = &saved {
+        write_record(&mut out, &snapshot.payload)?;
+    }
+    // A log from an earlier epoch is already part of the snapshot: the
+    // writer stopped after replacing the snapshot and before emptying it.
+    let mut log_epoch = 0;
     log.visit(|record| {
         if record.is_empty() {
             return Err(io::Error::new(ErrorKind::InvalidData, "empty WAL record"));
         }
+        if record[0] == EPOCH && record.len() == 9 {
+            log_epoch = u64::from_le_bytes(record[1..].try_into().unwrap());
+            return Ok(());
+        }
+        if log_epoch < epoch {
+            return Ok(());
+        }
         write_record(&mut out, record)
     })?;
     write_record(&mut out, &[])?; // Zero marks the end of replay.
@@ -49,7 +79,14 @@ fn main() -> Result<(), Box<dyn Error>> {
     out.flush()?;
 
     while let Some(payload) = read_record(&mut input)? {
-        append(&mut log, &payload)?;
+        if payload[0] == SNAPSHOT {
+            epoch += 1;
+            snapshot::write(&snap_path, epoch, &payload[1..])?;
+            log.reset()?;
+            log.append(&epoch_record(epoch))?;
+        } else {
+            append(&mut log, &payload)?;
+        }
         out.write_all(&[1])?;
         out.flush()?;
     }
diff --git a/klog/src/lib.rs b/klog/src/lib.rs
index 3e81726..190d1a4 100644
--- a/klog/src/lib.rs
+++ b/klog/src/lib.rs
@@ -11,3 +11,5 @@ pub mod crc;
 pub mod record;
 
 pub mod log;
+
+pub mod snapshot;
diff --git a/klog/src/log.rs b/klog/src/log.rs
index 1eb4fbf..0ea3c8e 100644
--- a/klog/src/log.rs
+++ b/klog/src/log.rs
@@ -168,6 +168,19 @@ impl Log {
         Ok(())
     }
 
+    /// Empty the log, keeping the writer lock. The truncation is synced
+    /// before this returns.
+    pub fn reset(&mut self) -> Result<(), LogError> {
+        if self.failed {
+            return Err(LogError::WriterFailed);
+        }
+        self.file.set_len(0)?;
+        self.file.sync_all()?;
+        self.end = 0;
+        self.records = 0;
+        Ok(())
+    }
+
     pub fn append(&mut self, payload: &[u8]) -> Result<u64, LogError> {
         self.append_inner(payload, || Ok(()))
     }
diff --git a/klog/src/snapshot.rs b/klog/src/snapshot.rs
new file mode 100644
index 0000000..c770cbe
--- /dev/null
+++ b/klog/src/snapshot.rs
@@ -0,0 +1,148 @@
+//! A snapshot holds a peer's whole saved state in one file, so a restart
+//! replays one record instead of every batch since the beginning. Each
+//! snapshot starts a new epoch, and the log that follows it begins with a
+//! record naming that epoch.
+
+use std::fs::{self, File};
+use std::io::{self, ErrorKind, Write};
+use std::path::{Path, PathBuf};
+
+use crate::crc::crc32c;
+
+const MAGIC: &[u8; 4] = b"KSNP";
+/// Magic, epoch (u64), payload length (u32) and checksum (u32).
+const HEADER_LEN: usize = 20;
+/// The checksum covers the start of the payload: enough to tell a snapshot
+/// from a stray or half-written file without reading a large one twice.
+const CHECKED: usize = 4096;
+
+#[derive(Debug, PartialEq)]
+pub struct Snapshot {
+    pub epoch: u64,
+    pub payload: Vec<u8>,
+}
+
+/// Where the snapshot for the log at `log` lives: next to it, with
+/// `.snap` added to its name.
+pub fn path_for(log: &Path) -> PathBuf {
+    let mut name = log.as_os_str().to_owned();
+    name.push(".snap");
+    PathBuf::from(name)
+}
+
+fn checksum(payload: &[u8]) -> u32 {
+    crc32c(&payload[..payload.len().min(CHECKED)])
+}
+
+pub fn encode(epoch: u64, payload: &[u8]) -> Vec<u8> {
+    let mut out = Vec::with_capacity(HEADER_LEN + payload.len());
+    out.extend_from_slice(MAGIC);
+    out.extend_from_slice(&epoch.to_le_bytes());
+    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
+    out.extend_from_slice(&checksum(payload).to_le_bytes());
+    out.extend_from_slice(payload);
+    out
+}
+
+pub fn decode(bytes: &[u8]) -> io::Result<Snapshot> {
+    let bad = |what: &str| io::Error::new(ErrorKind::InvalidData, format!("snapshot: {what}"));
+    if bytes.len() < HEADER_LEN || &bytes[..4] != MAGIC {
+        return Err(bad("not a snapshot"));
+    }
+    let epoch = u64::from_le_bytes(bytes[4..12].try_into().unwrap());
+    let len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
+    let sum = u32::from_le_bytes(bytes[16..20].try_into().unwrap());
+    let payload = &bytes[HEADER_LEN..];
+    if payload.len() != len {
+        return Err(bad("wrong length"));
+    }
+    if checksum(payload) != sum {
+        return Err(bad("checksum mismatch"));
+    }
+    Ok(Snapshot {
+        epoch,
+        payload: payload.to_vec(),
+    })
+}
+
+/// Read the snapshot at `path`, if there is one.
+pub fn read(path: &Path) -> io::Result<Option<Snapshot>> {
+    match fs::read(path) {
+        Ok(bytes) => decode(&bytes).map(Some),
+        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
+        Err(err) => Err(err),
+    }
+}
+
+/// Replace the snapshot at `path`. The new one is written and synced under
+/// a temporary name first, so a reader never sees half of it.
+pub fn write(path: &Path, epoch: u64, payload: &[u8]) -> io::Result<()> {
+    let mut tmp = path.as_os_str().to_owned();
+    tmp.push(".tmp");
+    let tmp = PathBuf::from(tmp);
+    let mut file = File::create(&tmp)?;
+    file.write_all(&encode(epoch, payload))?;
+    file.sync_all()?;
+    drop(file);
+    // rename() doesn't replace an existing file on every platform, so
+    // make room first.
+    match fs::remove_file(path) {
+        Ok(()) => {}
+        Err(err) if err.kind() == ErrorKind::NotFound => {}
+        Err(err) => return Err(err),
+    }
+    fs::rename(&tmp, path)
+}
+
+#[cfg(test)]
+mod tests {
+    use super::*;
+
+    fn scratch(name: &str) -> PathBuf {
+        let dir = std::env::temp_dir().join(format!("klog-snapshot-{}-{name}", std::process::id()));
+        let _ = fs::remove_dir_all(&dir);
+        fs::create_dir_all(&dir).unwrap();
+        dir.join("peer.klog.snap")
+    }
+
+    #[test]
+    fn round_trip() {
+        let path = scratch("round-trip");
+        write(&path, 1, b"{\"Term\":3}").unwrap();
+        let got = read(&path).unwrap().unwrap();
+        assert_eq!(
+            got,
+            Snapshot {
+                epoch: 1,
+                payload: b"{\"Term\":3}".to_vec()
+            }
+        );
+    }
+
+    #[test]
+    fn a_new_snapshot_replaces_the_old_one() {
+        let path = scratch("replace");
+        write(&path, 1, b"first").unwrap();
+        write(&path, 2, b"second").unwrap();
+        assert_eq!(read(&path).unwrap().unwrap().payload, b"second");
+    }
+
+    #[test]
+    fn no_snapshot_yet() {
+        let path = scratch("missing");
+        assert_eq!(read(&path).unwrap(), None);
+    }
+
+    #[test]
+    fn refuses_a_damaged_snapshot() {
+        let mut bytes = encode(1, b"{\"Term\":3,\"Vote\":1}");
+        bytes[HEADER_LEN + 3] ^= 1;
+        assert!(decode(&bytes).is_err());
+    }
+
+    #[test]
+    fn refuses_a_short_snapshot() {
+        let bytes = encode(1, b"{\"Term\":3,\"Vote\":1}");
+        assert!(decode(&bytes[..bytes.len() - 1]).is_err());
+    }
+}
~~~

## Step 1: Apply it

Make your Core 07 directory a Git repository, if it isn't one yet, and commit the finished module, so the pull request and your fixes each show up as their own diff. Check first that it has the `.gitignore` from [Before you start](lessons/00-before-you-start.md), which keeps build output, logs and sockets out of the commit:

~~~bash
cd ~/switchyard-metad
git init -b main && git add -A && git commit -m "Core 07 finished"
~~~

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Core 07 finished" -->

Then work on a branch. Save the diff above as `pr-17.patch` at the top of the directory (the code block's copy button keeps the tabs and trailing spaces a patch needs), check that it applies, and apply it:

~~~bash
git switch -c pr-17
git apply --check pr-17.patch && git apply pr-17.patch && rm pr-17.patch
git status --short
~~~

<!-- run: git switch -q -c pr-17 && git apply pr-17.patch && rm pr-17.patch -->

~~~text
Switched to a new branch 'pr-17'
 M cmd/metad/main.go
 M internal/wal/wal.go
 M internal/wal/wal_test.go
 M klog/src/bin/metad-wal.rs
 M klog/src/lib.rs
 M klog/src/log.rs
?? klog/src/snapshot.rs
~~~

If `git apply --check` fails, your code differs from the lessons somewhere the patch touches. Run `git apply --reject pr-17.patch`, which applies every part that fits and leaves each part that doesn't in a `.rej` file next to its target. Make those few changes by hand.

Run the checks the author ran. This also builds the writer into `klog/target`, where step 2 uses it:

<!-- run: cargo fmt --manifest-path klog/Cargo.toml --check && cargo clippy --quiet --manifest-path klog/Cargo.toml --all-targets -- -D warnings && cargo test --quiet --manifest-path klog/Cargo.toml --lib snapshot && cargo build --quiet --manifest-path klog/Cargo.toml --target-dir klog/target --bin metad-wal && test -z "$(gofmt -l .)" && go vet ./... && METAD_WAL_WRITER="$PWD/klog/target/debug/metad-wal" go test -race -count=1 ./internal/wal -->

~~~bash
cargo fmt --manifest-path klog/Cargo.toml --check
cargo clippy --quiet --manifest-path klog/Cargo.toml --all-targets -- -D warnings
cargo test --quiet --manifest-path klog/Cargo.toml --lib snapshot
cargo build --quiet --manifest-path klog/Cargo.toml --target-dir klog/target --bin metad-wal
test -z "$(gofmt -l .)" && go vet ./...
METAD_WAL_WRITER="$PWD/klog/target/debug/metad-wal" go test -race -count=1 ./internal/wal
~~~

~~~text

running 5 tests
.....
test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 18 filtered out; finished in 0.03s

ok  	switchyard/metad/internal/wal	1.158s
~~~

Green. Commit it as the author's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Snapshot the saved state (PR #17)"
~~~

## Step 2: Review it

Read the description, then every line of the diff. Note what the change promises and what it depends on. Then ask, for each new thing it does to the disk:

- **Each file it writes or replaces:** if the writer is killed between any two calls, what's on disk, and what does the next start make of it?
- **Each rename, create or delete:** that's a change to the directory, not to a file. When does the directory reach the disk, and what else has reached it by then?
- **Each checksum:** which bytes does it cover, and which doesn't it?
- **Each decision replay makes:** which combinations of files can a crash or a power cut leave? Does replay accept one it should refuse?
- **Each claim in the description and the comments:** "a reader never sees half a snapshot", "rename() doesn't replace an existing file on every platform". Is each one true, and true for the right reason?

Then **run it**. You don't need a cluster: the Rust writer is one process that reads packets on its standard input, as lesson 06 built it. Save this script as `drive.py` at the top of the module. It talks to the writer the way `internal/wal` does, prints what the writer replays when it starts, and saves, elects or snapshots on command:

<!-- file: drive.py -->
~~~python
"""Talk to metad-wal the way internal/wal does, from the command line.

    python3 drive.py WRITER LOG [save A B | elect A B | snapshot] ...

It starts the writer on LOG and prints what it replays, folded into one
state, with a digest that changes if any byte of the state does. Then it
carries out each action: `save A B` saves batches A to B (save n is term n
with entry n); `elect A B` saves a new term and vote for each of A to B,
with no entries; `snapshot` sends the whole state as one snapshot packet.
"""

import hashlib
import json
import struct
import subprocess
import sys


def batch(n):
    value = f"value-{n:03d}-" + "abcdefgh" * 6
    entry = {"Term": n, "Command": {"Op": "set", "Key": f"key-{n:03d}", "Value": value}}
    return {"Hard": {"Term": n, "Vote": 1}, "From": n, "Entries": [entry]}


def apply(state, b):
    """Fold one batch into the state, with the checks Stable.Apply makes."""
    hard = b.get("Hard") or state["Hard"]
    if hard["Term"] == 0 or hard["Term"] < state["Hard"]["Term"]:
        raise ValueError(f"term {hard['Term']} after term {state['Hard']['Term']}")
    start, entries = b.get("From", 0), b.get("Entries") or []
    if (start == 0) != (not entries) or start - 1 > len(state["Entries"]):
        raise ValueError(f"a suffix from index {start} on a log of {len(state['Entries'])} entries")
    if start:
        state["Entries"] = state["Entries"][: start - 1] + entries
    state["Hard"] = hard


def describe(state):
    """The term, vote and entry count, and a short digest of everything."""
    h = state["Hard"]
    digest = hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()[:12]
    return f"term {h['Term']}, vote {h['Vote']}, {len(state['Entries'])} entries, digest {digest}"


def main(writer, log, actions):
    proc = subprocess.Popen([writer, log], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    state, records = {"Hard": {"Term": 0, "Vote": 0}, "Entries": []}, 0
    while True:
        head = proc.stdout.read(4)
        if len(head) < 4:
            print(f"the writer refused to start (exit status {proc.wait()})")
            return 1
        size = struct.unpack("<I", head)[0]
        if size == 0:
            proc.stdout.read(8)
            break
        records += 1
        try:
            apply(state, json.loads(proc.stdout.read(size))["Batch"])
        except ValueError as err:
            print(f"record {records} of the replay doesn't fit the ones before it: {err}")
            proc.kill()
            return 1
    print(f"replayed {records} records: {describe(state)}")

    def send(packet):
        try:
            proc.stdin.write(struct.pack("<I", len(packet)) + packet)
            proc.stdin.flush()
        except BrokenPipeError:
            return False
        return proc.stdout.read(1) == b"\x01"

    i = 0
    while i < len(actions):
        if actions[i] in ("save", "elect"):
            first, last = int(actions[i + 1]), int(actions[i + 2])
            for n in range(first, last + 1):
                b = batch(n) if actions[i] == "save" else {"Hard": {"Term": n, "Vote": 2}}
                if not send(json.dumps({"Version": 1, "Batch": b}).encode()):
                    print(
                        f"no acknowledgment for save {n}: the writer exited (status {proc.wait()})"
                    )
                    return 1
                apply(state, b)
            print(f"{actions[i]} {first} to {last} acknowledged: {describe(state)}")
            i += 3
        elif actions[i] == "snapshot":
            whole = {"Hard": state["Hard"], "From": 1, "Entries": state["Entries"]}
            if not send(b"S" + json.dumps({"Version": 1, "Batch": whole}).encode()):
                print(
                    f"no acknowledgment for the snapshot: the writer exited (status {proc.wait()})"
                )
                return 1
            print(f"snapshot acknowledged: {describe(state)}")
            i += 1
        else:
            sys.exit(f"unknown action {actions[i]!r}")
    proc.stdin.close()
    return proc.wait()


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1], sys.argv[2], sys.argv[3:]))
~~~

It's a tool for the lab, not part of the pull request, so keep it out of your commits:

~~~bash
echo drive.py >> .git/info/exclude
~~~

Build up a state with a snapshot in the middle, in a scratch directory outside the module, and keep a copy of the files so you can start each experiment from the same place:

~~~bash
w=$PWD/klog/target/debug/metad-wal; d=$PWD/drive.py
mkdir -p /tmp/snap && cd /tmp/snap && rm -rf peer.klog* saved
python3 $d $w peer.klog save 1 120 snapshot save 121 150
mkdir saved && cp peer.klog peer.klog.snap saved/ && wc -c peer.klog*
~~~

<!-- run: w=$PWD/klog/target/debug/metad-wal; d=$PWD/drive.py; s=$(mktemp -d); (cd "$s" && python3 $d $w peer.klog save 1 120 snapshot save 121 150) > drive.out; status=$?; rm -rf "$s"; { test $status = 0 && grep -q "term 150, vote 1, 150 entries, digest e867968a1a47" drive.out; } || { cat drive.out; exit 1; }; rm drive.out -->

~~~text
replayed 0 records: term 0, vote 0, 0 entries, digest 9640ae51c240
save 1 to 120 acknowledged: term 120, vote 1, 120 entries, digest 4f167d14a86f
snapshot acknowledged: term 120, vote 1, 120 entries, digest 4f167d14a86f
save 121 to 150 acknowledged: term 150, vote 1, 150 entries, digest e867968a1a47
 6831 peer.klog
15595 peer.klog.snap
22426 total
~~~

Saves 1 to 120 are in the snapshot, and saves 121 to 150 in the log after it. `rm -f peer.klog* && cp saved/* .` puts this state back. Running `python3 $d $w peer.klog` with no actions restarts the writer and prints what it replays: the term, the vote, the number of entries, and a digest that changes if any byte of the state does. A restart that doesn't print `term 150, vote 1, 150 entries, digest e867968a1a47` has lost or changed something.

Four ways to stop the writer, or the disk, at a point of your choosing:

- `strace -f -o /dev/null -e trace=rename -e inject=rename:signal=SIGKILL python3 $d $w peer.klog snapshot` kills the writer as it calls `rename`, before the call runs. Any system call works in place of `rename`. Add `:when=2` after `SIGKILL` to pick the second such call. `-f` follows the writer, which `drive.py` starts as a child process, and `-o /dev/null` keeps strace's own trace out of the way. You met strace in [Core 06 lesson 05](../06-linux-networking-and-profiling/lessons/05-strace-what-is-it-asking-the-kernel.md).
- `strace -f -yy -o trace.txt -e trace=openat,fsync,rename,unlink,ftruncate python3 $d $w peer.klog snapshot` records every file call a snapshot makes, in order. `-yy` prints the path behind each file descriptor, so `fsync(4</tmp/snap>)` is a sync of the directory, not of a file.
- `printf g | dd of=peer.klog.snap bs=1 seek=N conv=notrunc status=none` overwrites the byte at offset `N` and leaves the rest of the file alone. `dd if=peer.klog.snap bs=1 skip=N count=24 status=none` shows what's there first.
- A kill can't show you a power cut. The kernel keeps every change in memory, synced or not, and the next reader sees all of them. To model a power cut, read the trace, work out which changes had reached the disk at a given moment and which hadn't, and lay down the files that disk could hold by hand, from `saved/`.

Write what you find in `REVIEW.md` at the top of the module, in the format from [How to review a change](../../review-labs/README.md#write-each-finding-so-it-can-be-checked). The gate checks that it has at least three findings, and that each has a severity, a `file:line` from the diff, and a reproduction in a code block. It can't check that you're right. Step 5 is for that.

Write the review **before** you change any code. You'll come back to it in step 5, so commit it as written:

~~~bash
cd ~/switchyard-metad
git add REVIEW.md && git commit -m "Review of PR #17"
~~~

## Step 3: Run the gate on the pull request as written

The gate builds your writer and drives it the way `drive.py` does. It kills the writer before each file call of a snapshot, reads the order of the calls, damages a snapshot one bit at a time in each part of the file, and lays down the files a power cut can leave. At the end it runs the module's own gate, because a fix mustn't break what you built. It needs `strace`, as step 2 did.

~~~bash
bash "$blueprint/2-core/07-distributed-systems-fundamentals/gate/review-lab.sh" "$PWD"
~~~

On the pull request as written, the review lab's own checks print:

~~~text
FAIL  REVIEW.md: write your review in REVIEW.md at the top of your module, before you fix anything
PASS  cargo fmt and cargo clippy are clean
PASS  cargo test
PASS  gofmt -l . lists nothing
PASS  go vet and go test -race, with the Rust writer
PASS  120 saves, a snapshot and 30 more saves replay as term 150, vote 1, 150 entries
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

<!-- run: bash "$BLUEPRINT_ROOT/2-core/07-distributed-systems-fundamentals/gate/review-lab.sh" "$PWD" > review-gate.out 2>&1; status=$?; { test $status = 1 && test "$(grep -c '^FAIL  ' review-gate.out)" = 5 && grep -q '^FAIL  REVIEW.md' review-gate.out && grep -q '^FAIL  a crash at any point' review-gate.out && grep -q "^FAIL  the snapshot's syncs" review-gate.out && grep -q '^FAIL  a damaged snapshot' review-gate.out && grep -q '^FAIL  a log newer than its snapshot' review-gate.out; } || { cat review-gate.out; exit 1; }; rm review-gate.out -->

After those comes the module's gate, which passes on this code, and then `review lab failed`. The pull request breaks nothing the module's gate measures: that gate never takes a snapshot.

[The gate's page](gate/review-lab.md) says what each check does. Put the gate's failures next to your review. For each failure, did you have a finding, with a reproduction? For each of your findings, does the gate measure it? A finding the gate doesn't measure isn't wrong. The gate checks a few measurable things, and a review covers more.

## Step 4: Fix it

What fixed means here:

- **A crash at any point of a snapshot loses nothing.** Killed before any file call, the writer restarts with the full state. The new snapshot replaces the old one in one step.
- **The new snapshot is durable before the log changes.** After a power cut at any point, the disk holds either the old snapshot with the old log, or the new snapshot. Sync what has to be synced, in that order.
- **The checksum covers every byte it protects:** the epoch, the length and the whole payload.
- **Replay refuses a combination it can't explain.** A log from a newer epoch than its snapshot means the snapshot it followed is missing. Refuse to start, and say which epochs you found. A log from an older epoch is still skipped: that's a crash between replacing the snapshot and emptying the log.
- **The tests would have caught it.** For each blocking finding, add a test that fails on the pull request and passes on your fix. Check it by running the test against the author's commit: `git stash`, `cargo test --manifest-path klog/Cargo.toml`, `git stash pop`.

Then run the gate again. A pass looks like:

~~~text
PASS  REVIEW.md: 3 findings (3 blocking, 0 nit), each with a location and a reproduction
PASS  cargo fmt and cargo clippy are clean
PASS  cargo test
PASS  gofmt -l . lists nothing
PASS  go vet and go test -race, with the Rust writer
PASS  120 saves, a snapshot and 30 more saves replay as term 150, vote 1, 150 entries
PASS  killed before each of the snapshot's 16 file system calls, the writer restarted with the full state every time
PASS  the new snapshot is synced before it's renamed into place, and the directory after, before the log is emptied
PASS  a snapshot with one flipped bit was refused, at each of 6 places from its header to its last byte
PASS  the previous snapshot with a log emptied after the next one is refused (refused to start: Error: Io(Custom { kind: InvalidData, error: "log is from epoch 2, but the snapshot is from epoch 1" }))
~~~

That's followed by the module's gate, which must pass too:

~~~text
isolation: local append completed, but the client timed out without success
SIGKILL: interrupted append left a 12-byte header and no client success
partition: the connected pair elected a higher-term leader and committed a write
heal: trimmed the torn header, preserved the prefix, and agreed on elections and applied entries
client reads: both acknowledged writes survived and the interrupted key is absent
disk: all three peer logs passed the Rust integrity check
corruption: startup refused a complete damaged frame and preserved its bytes
FAIL isolated leader acknowledged after local append
negative control: caught acknowledgment before quorum commit
review lab passed
~~~

The `FAIL isolated leader` line is the module gate's negative control: a deliberately broken build it expects to fail. [The module's gate page](gate/README.md) explains it.

`git diff main` now shows the pull request with your fixes. Commit them on the branch. Your `REVIEW.md` stays as you wrote it in step 2.

### If it goes wrong

| Symptom | Likely cause | What to check |
|---|---|---|
| `strace: command not found` | strace isn't installed | `sudo apt install strace`, or your distribution's package |
| `a crash at any point` fails at `rename`, with `refused to start` | Replay now refuses a newer log, but the old snapshot is still removed before the rename | Which files are on disk between the remove and the rename? Does `rename` need the remove at all? |
| `a crash at any point` fails at the calls after `rename`, up to `ftruncate`, with `refused to start` | Replay refuses every log whose epoch differs from the snapshot's | A log from an older epoch is the normal state after a crash between the rename and emptying the log. Skip it |
| `the snapshot's syncs` still says the log is changed before the directory is synced | The directory sync is there, but after `log.reset()`, or it syncs the wrong directory | Read your own trace. Which `fsync` has the directory's path in `-yy`'s brackets, and where is it? |
| `a damaged snapshot` still accepts byte 4 | The checksum covers the whole payload, but not the header | Which header fields does `decode` check some other way, and which only the checksum can? |
| `a log newer than its snapshot` is still accepted | Replay skips older logs and replays everything else | There are three cases: older, equal, newer. Each needs its own answer |

## Step 5: Compare with a worked review

Compare only after your own `REVIEW.md` is committed. Note what you missed and what you found that this review doesn't have. Both are normal: two good reviewers rarely write the same list.

<details>
<summary>A worked review</summary>

In a `REVIEW.md`, each finding's heading starts with `##`. They're smaller here to fit inside this page.

**Review: #17 Snapshot the saved state**

**Request changes: four blocking findings and a nit.** A snapshot is the right idea, and the format has the right parts: a magic number, an epoch, a length and a checksum. But replacing the snapshot isn't crash-safe. A kill at the wrong moment leaves a peer that can't start, and a power cut at the wrong moment leaves one that starts with acknowledged saves missing and doesn't notice. The checksum also misses most of the file. None of this shows in the tests, because they never stop the writer partway through, and they only damage bytes near the start.

Every reproduction below starts from one saved state, in a scratch directory outside the module:

```bash
cd ~/switchyard-metad
cargo build --quiet --manifest-path klog/Cargo.toml --target-dir klog/target --bin metad-wal
w=$PWD/klog/target/debug/metad-wal; d=$PWD/drive.py
mkdir -p /tmp/snap && cd /tmp/snap && rm -rf peer.klog* saved
python3 $d $w peer.klog save 1 120 snapshot save 121 150
mkdir saved && cp peer.klog peer.klog.snap saved/ && wc -c peer.klog*
```

```text
replayed 0 records: term 0, vote 0, 0 entries, digest 9640ae51c240
save 1 to 120 acknowledged: term 120, vote 1, 120 entries, digest 4f167d14a86f
snapshot acknowledged: term 120, vote 1, 120 entries, digest 4f167d14a86f
save 121 to 150 acknowledged: term 150, vote 1, 150 entries, digest e867968a1a47
 6831 peer.klog
15595 peer.klog.snap
22426 total
```

Saves 1 to 120 are in the snapshot. Saves 121 to 150 are in the log after it. Each reproduction starts with `rm -f peer.klog* && cp saved/* .` to put this state back.

#### 1. [blocking] klog/src/snapshot.rs:89 The old snapshot is removed before the new one is renamed into place

`write` syncs the new snapshot under a temporary name, which is right. Then it deletes the old snapshot, and only then renames the new one over it. Between those two calls there's no snapshot at all. If the writer dies there, the restart has the log but not the snapshot the log builds on: saves 121 to 150 on top of nothing. The peer refuses to start, and putting it right takes someone who knows which file is which.

The comment says the remove is needed because "rename() doesn't replace an existing file on every platform". On Linux and every POSIX system, `rename` replaces the target in one step, and that's the whole reason the pattern exists. The remove takes away the one guarantee the temporary file was there for.

Why the tests pass: `a_new_snapshot_replaces_the_old_one` checks the files after `write` returns. No test stops the writer partway through.

Reproduce: `strace -e inject=rename:signal=SIGKILL` kills the writer as it calls `rename`, before the call runs. `-f` follows the writer, which `drive.py` starts as a child process.

```bash
rm -f peer.klog* && cp saved/* .
strace -f -o /dev/null -e trace=rename -e inject=rename:signal=SIGKILL python3 $d $w peer.klog snapshot
ls peer.klog*
python3 $d $w peer.klog
```

```text
replayed 31 records: term 150, vote 1, 150 entries, digest e867968a1a47
no acknowledgment for the snapshot: the writer exited (status -9)
peer.klog
peer.klog.snap.tmp
record 1 of the replay doesn't fit the ones before it: a suffix from index 121 on a log of 0 entries
```

Fix: delete the `remove_file`. `rename` over the old snapshot is the atomic step.

#### 2. [blocking] klog/src/bin/metad-wal.rs:85 The log is emptied before the new snapshot's name is durable

`rename` changes the directory, not the file. The new name reaches the disk when the directory is synced, and until then a power cut can bring back the old name. Here, `log.reset()` empties the log and syncs it straight after the rename. The directory is synced only after that, by `klog` itself, at its first append since the log was opened (Core 04, lesson 07). If the power goes between the two, the disk can come back with the **old** snapshot and the **emptied** log. Saves 121 to 150 were in the log, the old snapshot never had them, and the client was told each of them was saved.

Why the tests pass: a power cut can't be tested by killing a process. The kernel still has every change in memory, and the next reader sees it.

Reproduce: `strace -yy` prints the path behind each file descriptor, so the order of the calls is visible.

```bash
rm -f peer.klog* && cp saved/* .
strace -f -yy -o trace.txt -e trace=openat,fsync,rename,unlink,ftruncate python3 $d $w peer.klog snapshot
grep -E "peer\.klog|fsync\([0-9]+</tmp/snap>" trace.txt | sed -E "s/^[0-9]+ +//"
```

```text
replayed 31 records: term 150, vote 1, 150 entries, digest e867968a1a47
snapshot acknowledged: term 150, vote 1, 150 entries, digest e867968a1a47
openat(AT_FDCWD</tmp/snap>, "peer.klog.snap", O_RDONLY|O_CLOEXEC) = 3</tmp/snap/peer.klog.snap>
openat(AT_FDCWD</tmp/snap>, "peer.klog", O_RDWR|O_CREAT|O_APPEND|O_CLOEXEC, 0666) = 3</tmp/snap/peer.klog>
openat(AT_FDCWD</tmp/snap>, "peer.klog.snap.tmp", O_WRONLY|O_CREAT|O_TRUNC|O_CLOEXEC, 0666) = 4</tmp/snap/peer.klog.snap.tmp>
fsync(4</tmp/snap/peer.klog.snap.tmp>) = 0
unlink("peer.klog.snap")         = 0
rename("peer.klog.snap.tmp", "peer.klog.snap") = 0
ftruncate(3</tmp/snap/peer.klog>, 0) = 0
fsync(3</tmp/snap/peer.klog>)    = 0
fsync(3</tmp/snap/peer.klog>)    = 0
fsync(4</tmp/snap>)              = 0
```

`ftruncate` and its `fsync` come before `fsync(4</tmp/snap>)`, the only sync of the directory. Finding 3 shows what the disk holds if the power goes in between.

Fix: after the rename, open the directory and `sync_all` it, inside `snapshot::write`, so the function doesn't return until the new snapshot is the durable one. Only then empty the log.

#### 3. [blocking] klog/src/bin/metad-wal.rs:72 Replay accepts a log that is newer than its snapshot

Each snapshot starts a new epoch, and the log after it starts with a record naming that epoch. Replay skips a log from an **older** epoch, which is right: the snapshot already has it. A log from a **newer** epoch can only mean the snapshot it followed is missing, as after the power cut in finding 2. Replay doesn't check for that. It replays the newer log on top of the older snapshot and reports a state with entries missing.

Why the tests pass: `TestSnapshotReplaysTheSameState` restarts from files the writer finished. It never puts an old file back.

Reproduce: take a snapshot, save five more terms with no entries, as elections do, then put the old snapshot back. That's the disk after a power cut that loses the rename but keeps the emptied log.

```bash
rm -f peer.klog* && cp saved/* .
python3 $d $w peer.klog snapshot elect 151 155 && cp saved/peer.klog.snap . && python3 $d $w peer.klog
```

```text
replayed 31 records: term 150, vote 1, 150 entries, digest e867968a1a47
snapshot acknowledged: term 150, vote 1, 150 entries, digest e867968a1a47
elect 151 to 155 acknowledged: term 155, vote 2, 150 entries, digest 3f0bd0801362
replayed 6 records: term 155, vote 2, 120 entries, digest 07d9f8d7d5f1
```

Term 155 and vote 2 survive, and entries 121 to 150 don't. If the saves after the snapshot had carried entries, replay would have failed on the gap (`python3 $d $w peer.klog snapshot save 151 155` in place of `elect` stops with `a suffix from index 151 on a log of 120 entries`). Elections save a term and a vote with no entries, and those leave no gap to notice. The peer starts, joins the cluster, and votes, with acknowledged entries missing. This is worse than refusing to start. Lesson 04's argument that a committed entry survives rests on every peer in its quorum still holding it. This peer will now vote for a candidate whose log ends at entry 120, and with its vote that candidate can win and overwrite entries 121 to 150 on the one peer that still has them. It's lesson 05's forgotten vote, with entries instead.

Fix: refuse to start when the log's epoch is newer than the snapshot's, and name both epochs in the error. A peer that refuses to start can be rebuilt from the others. A peer that starts with a hole can't be trusted.

#### 4. [blocking] klog/src/snapshot.rs:17 The checksum covers only the first 4 KiB of the payload, and none of the header

`checksum` hashes `payload[..4096]`. The snapshot in this reproduction is 15,595 bytes, so nearly three quarters of it isn't checked, and the share grows with the cluster's state. The header isn't covered at all. The length is compared with the file's size, so a damaged length is caught, but a damaged epoch isn't. The comment says this saves reading a large file twice, but `read` already has the whole file in memory, and a CRC over a few megabytes takes milliseconds.

Why the tests pass: `refuses_a_damaged_snapshot` flips byte 3 of a 19-byte payload, inside the part that's checked.

Reproduce: flip one letter in the middle of the file, then restart.

```bash
rm -f peer.klog* && cp saved/* .
python3 $d $w peer.klog && wc -c peer.klog.snap
dd if=peer.klog.snap bs=1 skip=9056 count=24 status=none; echo
printf g | dd of=peer.klog.snap bs=1 seek=9071 conv=notrunc status=none
dd if=peer.klog.snap bs=1 skip=9056 count=24 status=none; echo
python3 $d $w peer.klog
```

```text
replayed 31 records: term 150, vote 1, 150 entries, digest e867968a1a47
15595 peer.klog.snap
": "value-070-abcdefghab
": "value-070-agcdefghab
replayed 31 records: term 150, vote 1, 150 entries, digest 71ad0b68af08
```

The same term, vote and entry count, and a different digest: entry 70 now holds a value no client wrote, and the peer serves it. The gate shows the same for byte 4, the first byte of the epoch.

Fix: one checksum over everything after it in the file, epoch and length included, or over the whole file with the checksum field zeroed. Add a test that flips a byte in every part of the file.

#### 5. [nit] klog/src/snapshot.rs:83 A crash leaves the temporary file behind

After a crash mid-snapshot, `peer.klog.snap.tmp` stays on disk until the next snapshot overwrites it. With `-snapshot-every 1000` that could be a long time. It's harmless to the writer, but anyone looking at the directory during an incident has to work out whether it matters.

Reproduce: the `ls` in finding 1.

```bash
ls peer.klog*
```

Fix: remove a leftover `.tmp` when the writer opens the log, before replay.

</details>

## What you practised

- Reading a change for what it does to the disk: each write, rename and delete, and what a crash between any two of them leaves.
- Telling a crash from a power cut: what a killed process leaves, and what the disk keeps of changes nobody synced.
- Reproducing a suspicion with tools every Linux machine has: `strace` to kill a process at an exact call and to read the order of its calls, `dd` to damage one byte, and the files a power cut can leave, laid down by hand.
- Fixing to a measurable bar, then proving the tests would now catch a regression.

Next: back to [the module](README.md) for the checkpoint, or on to [Core 08](../08-shipping-safely/README.md).
