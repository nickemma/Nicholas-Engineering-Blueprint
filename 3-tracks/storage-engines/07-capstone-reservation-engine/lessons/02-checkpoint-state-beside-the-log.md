# 02 Checkpoint the state beside the log

> Reservation engine capstone · Week 1 · Builds on: lesson 01

## The problem

Lesson 01 ended with a peer that reported index 309 and held the seats of index 279. Here is how it got there. A Raft log can't grow forever, so every few entries each peer **compacts**: it saves a snapshot of its state and drops the log entries the snapshot covers. A follower that was cut off and comes back behind that point can't be sent the entries any more, so the leader sends the snapshot instead. Storage 02's snapshot holds the key-value store. The seats, orders and receipts live in the inventory child and the order service, and the snapshot doesn't carry them. The follower jumped forward, and its seats didn't.

The obvious fix is to put the reservation state in the snapshot. It doesn't fit. Storage 02 sends a snapshot as one peer message and saves it as one WAL record, and capped it at 128 KiB. You'll measure the state below: one day of bookings is over a megabyte, and three days are over twenty.

## The mental model

**The snapshot doesn't have to *contain* the state. It has to *name* it.** When a peer compacts at index N, it also writes its reservation state to files on its own disk, as of index N, and syncs them. The snapshot carries a **manifest**: N, and each file's name, size and SHA-256. That's a few hundred bytes, whatever the state's size.

A follower that receives the snapshot reads the manifest, fetches the files from the peer that sent it, in chunks small enough for any message, and checks every byte against the manifest. Only then does it let Raft install the snapshot, and load the files into its own child and order service.

Three properties make this safe:

| Property | Why it matters | How you'll check it |
|---|---|---|
| **Same index, same bytes** | The manifest came from the leader; the files may come from any peer. They match only if every peer writes identical files for the same index | Compare the files three peers wrote at the same index |
| **Files before the snapshot** | A snapshot that names files a crash lost is a peer that can't restart | Sync the files, then their directory, before the snapshot is saved |
| **Verify before load** | A truncated download or a flipped bit must be refused, not restored | Tamper with a file and try to restore it |

This is how etcd and TiKV ship large state: the consensus layer moves a small descriptor, and the bulk goes beside it.

## The pattern

**Checkpoint files beside the log, named by a manifest in the snapshot.** Write atomically: to a temporary name, sync, rename, sync the directory. Fetch into a partial directory and rename it into place only after it verifies. Keep the previous checkpoint as well as the current one, because a follower may still be fetching it.

## Build it

### Step 1: Teach the Rust inventory to save and load itself

The inventory derives `Serialize` and `Deserialize`. `Inventory::checkpoint(path)` writes JSON to `path.partial`, syncs it and renames it. `BTreeMap` iterates in key order, so two inventories with the same contents write the same bytes.

One field doesn't go in the file: `due`, Storage 06 lesson 05's expiry index, ordered by deadline. It's derived from `holds`, so `restore` rebuilds it. Leaving it out keeps the file smaller and means there's no second copy of the truth to disagree with the first.

The test that proves it works runs 100 random commands, checkpoints, restores, and then runs 100 more on both the original and the copy. A restored inventory has to be the same *from then on*, not just equal at the moment it was loaded: the expiry index decides which holds expire when.

<details>
<summary>Implementation</summary>

In `inventory/src/leg.rs`:

<!-- edit: inventory/src/leg.rs -->
~~~rust
use std::fmt;
~~~

Replace it with:

~~~rust
use std::fmt;

use serde::{Deserialize, Serialize};
~~~

<!-- edit: inventory/src/leg.rs -->
~~~rust
/// One flight on one date: the unit airlines sell.
#[derive(Clone, Debug)]
pub struct Leg {
~~~

Replace it with:

~~~rust
/// One flight on one date: the unit airlines sell.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Leg {
~~~

In `inventory/src/state.rs`:

<!-- edit: inventory/src/state.rs -->
~~~rust
use std::collections::{BTreeMap, BTreeSet};
~~~

Replace it with:

~~~rust
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::Path;
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
~~~

Replace it with:

~~~rust

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum Status {
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust

#[derive(Clone, Debug)]
struct Hold {
~~~

Replace it with:

~~~rust

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Hold {
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust

#[derive(Debug, Default)]
pub struct Inventory {
~~~

Replace it with:

~~~rust

#[derive(Debug, Default, Deserialize, Serialize)]
pub struct Inventory {
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
    next_hold: u64,
    /// Active holds by deadline, so expiry looks only at the ones due.
    due: BTreeSet<(Millis, u64)>,
~~~

Replace it with:

~~~rust
    next_hold: u64,
    /// Active holds by deadline, so expiry looks only at the ones due. It's
    /// derived from `holds`, so a checkpoint leaves it out.
    #[serde(skip)]
    due: BTreeSet<(Millis, u64)>,
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
        self.holds.get(&hold).map(|h| h.status)
    }
~~~

Replace it with:

~~~rust
        self.holds.get(&hold).map(|h| h.status)
    }

    /// Write the whole state to `path`. It goes to a temporary file first,
    /// synced, then renamed, so a crash never leaves half a checkpoint under
    /// the real name. Returns the bytes written.
    pub fn checkpoint(&self, path: &Path) -> io::Result<u64> {
        let partial = path.with_extension("partial");
        let mut out = BufWriter::new(File::create(&partial)?);
        serde_json::to_writer(&mut out, self)?;
        out.flush()?;
        let file = out.into_inner().map_err(|e| e.into_error())?;
        file.sync_all()?;
        let bytes = file.metadata()?.len();
        fs::rename(&partial, path)?;
        Ok(bytes)
    }

    /// Read a checkpoint written by `checkpoint`, and rebuild the expiry index.
    pub fn restore(path: &Path) -> io::Result<Inventory> {
        let mut inv: Inventory = serde_json::from_reader(io::BufReader::new(File::open(path)?))?;
        for (&id, hold) in &inv.holds {
            if hold.status == Status::Active {
                inv.due.insert((hold.deadline, id));
            }
        }
        Ok(inv)
    }
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
        assert_eq!(a, b, "replicas diverged");
    }
}
~~~

Replace it with:

~~~rust
        assert_eq!(a, b, "replicas diverged");
    }

    fn random_command(rng: &mut Rng, legs: &[&str]) -> Command {
        let leg = legs[rng.below(legs.len() as u32) as usize];
        match rng.below(4) {
            0 | 1 => hold(
                leg,
                "YMBQ".as_bytes()[rng.below(4) as usize] as char,
                1 + rng.below(3),
                100 + rng.below(900) as u64,
            ),
            2 => Command::Confirm {
                hold: 1 + rng.below(60) as u64,
            },
            _ => Command::Release {
                hold: 1 + rng.below(60) as u64,
            },
        }
    }

    /// A restored copy must behave exactly like the original from then on,
    /// including which holds expire when.
    #[test]
    fn a_restored_checkpoint_carries_on_identically() {
        let path = std::env::temp_dir().join(format!("inv-checkpoint-{}.json", std::process::id()));
        for seed in 1..=50 {
            let mut rng = Rng::new(seed);
            let legs = ["A", "B", "C"];
            let mut original = Inventory::default();
            for leg in legs {
                original.apply(0, &add(leg, 6 + rng.below(6)));
            }
            let mut now = 0;
            for _ in 0..100 {
                now += rng.below(200) as u64;
                original.apply(now, &random_command(&mut rng, &legs));
            }
            let bytes = original.checkpoint(&path).unwrap();
            let mut copy = Inventory::restore(&path).unwrap();
            assert_eq!(
                copy.digest(),
                original.digest(),
                "seed {seed}: restored state differs"
            );
            for _ in 0..100 {
                now += rng.below(200) as u64;
                let command = random_command(&mut rng, &legs);
                assert_eq!(
                    copy.apply(now, &command),
                    original.apply(now, &command),
                    "seed {seed}"
                );
            }
            assert_eq!(
                copy.digest(),
                original.digest(),
                "seed {seed}: diverged after restore"
            );
            if seed == 1 {
                println!(
                    "seed 1: checkpoint {bytes} bytes, {} holds, digest {:016x}",
                    original.holds.len(),
                    original.digest()
                );
            }
        }
        std::fs::remove_file(path).unwrap();
    }
}
~~~

</details>

~~~bash
cargo test --quiet --manifest-path inventory/Cargo.toml a_restored_checkpoint -- --nocapture
~~~

<!-- run: cargo test --quiet --manifest-path inventory/Cargo.toml a_restored_checkpoint -->

~~~text
running 1 test
seed 1: checkpoint 3637 bytes, 77 holds, digest a152312c1ea11817
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 5 filtered out; finished in 0.43s
running 0 tests
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

Now delete the loop in `restore` that rebuilds `due`, and run it again:

~~~text
thread 'state::tests::a_restored_checkpoint_carries_on_identically' (1416559) panicked at src/state.rs:446:13:
assertion `left == right` failed: seed 1: restored state differs
  left: 3816385259010980120
 right: 10733037230372223237
test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 5 filtered out; finished in 0.01s
~~~

Seed 1, straight away: the restored inventory has holds that nothing will ever expire. Put the loop back.

### Step 2: Give the child checkpoint and restore requests

The `inv` child gets two requests: `{"checkpoint": PATH}` returns the bytes written, and `{"restore": PATH}` replaces the whole state and returns its digest. With six kinds of request, matching every combination of fields gets unwieldy, so `Request` now counts the fields set: exactly one kind per request, except `now` and `cmd`, which go together. The Go client gets `Checkpoint` and `Restore`.

<details>
<summary>Implementation</summary>

Replace `inventory/src/bin/inv.rs`:

<!-- file: inventory/src/bin/inv.rs -->
~~~rust
//! Reads one JSON request per line on stdin and writes one JSON reply per
//! line on stdout, in order. A request applies a command at a time the
//! caller chose, reads availability or a digest, or writes or loads a
//! checkpoint file.

use std::io::{self, BufRead, Write};
use std::path::Path;

use inventory::{Command, Inventory, Millis, Outcome};
use serde::Deserialize;
use serde_json::{Value, json};

/// A request carries `now` and `cmd` together, or exactly one of the other
/// fields. Fields it doesn't use are left out.
#[derive(Deserialize)]
struct Request {
    now: Option<Millis>,
    cmd: Option<Command>,
    avail: Option<String>,
    avail_many: Option<Vec<String>>,
    digest: Option<bool>,
    checkpoint: Option<String>,
    restore: Option<String>,
}

impl Request {
    /// How many kinds of request this line asks for. `now` and `cmd` are one
    /// kind between them.
    fn kinds(&self) -> usize {
        [
            self.now.is_some() || self.cmd.is_some(),
            self.avail.is_some(),
            self.avail_many.is_some(),
            self.digest.is_some(),
            self.checkpoint.is_some(),
            self.restore.is_some(),
        ]
        .into_iter()
        .filter(|&set| set)
        .count()
    }
}

fn refused(reason: impl Into<String>) -> Value {
    json!(Outcome::Refused {
        reason: reason.into()
    })
}

fn handle(inv: &mut Inventory, request: Request) -> Value {
    if request.kinds() != 1 {
        return refused("send now and cmd, avail, avail_many, digest, checkpoint, or restore");
    }
    match request {
        Request {
            now: Some(now),
            cmd: Some(cmd),
            ..
        } => json!(inv.apply(now, &cmd)),
        Request { now: Some(_), .. } | Request { cmd: Some(_), .. } => {
            refused("now and cmd go together")
        }
        Request {
            avail: Some(leg), ..
        } => match inv.available(&leg) {
            Some(classes) => json!({"leg": leg, "available": classes}),
            None => refused(format!("no leg {leg}")),
        },
        // One round trip for every leg a search needs.
        Request {
            avail_many: Some(legs),
            ..
        } => {
            let found: serde_json::Map<String, Value> = legs
                .into_iter()
                .filter_map(|leg| Some((leg.clone(), json!(inv.available(&leg)?))))
                .collect();
            json!({ "legs": found })
        }
        // A fingerprint of the whole state, to compare replicas.
        Request {
            digest: Some(_), ..
        } => json!({ "digest": format!("{:016x}", inv.digest()) }),
        Request {
            checkpoint: Some(path),
            ..
        } => match inv.checkpoint(Path::new(&path)) {
            Ok(bytes) => json!({ "checkpoint": path, "bytes": bytes }),
            Err(e) => refused(format!("checkpoint {path}: {e}")),
        },
        // Replace the whole state. A failed restore leaves the old one.
        Request {
            restore: Some(path),
            ..
        } => match Inventory::restore(Path::new(&path)) {
            Ok(restored) => {
                *inv = restored;
                json!({ "restored": path, "digest": format!("{:016x}", inv.digest()) })
            }
            Err(e) => refused(format!("restore {path}: {e}")),
        },
        _ => unreachable!("kinds() counted exactly one"),
    }
}

fn main() -> io::Result<()> {
    let mut inv = Inventory::default();
    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let line = line?;
        let reply = match serde_json::from_str::<Request>(&line) {
            Ok(request) => handle(&mut inv, request),
            Err(e) => refused(format!("bad request: {e}")),
        };
        writeln!(out, "{reply}")?;
        // The caller waits for this reply before it sends the next request.
        out.flush()?;
    }
    Ok(())
}
~~~

In `internal/inv/client.go`:

<!-- edit: internal/inv/client.go -->
~~~go
	return reply.Legs, err
}
~~~

Replace it with:

~~~go
	return reply.Legs, err
}

// Checkpoint asks the child to write its whole state to path, and returns
// the bytes written.
func (c *Client) Checkpoint(path string) (int64, error) {
	var reply struct {
		Bytes  int64  `json:"bytes"`
		Reason string `json:"reason"`
	}
	if err := c.call(map[string]string{"checkpoint": path}, &reply); err != nil {
		return 0, err
	}
	if reply.Reason != "" {
		return 0, fmt.Errorf("%s", reply.Reason)
	}
	return reply.Bytes, nil
}

// Restore replaces the child's whole state with the checkpoint at path, and
// returns the restored state's digest. A failed restore leaves the old state.
func (c *Client) Restore(path string) (string, error) {
	var reply struct {
		Digest string `json:"digest"`
		Reason string `json:"reason"`
	}
	if err := c.call(map[string]string{"restore": path}, &reply); err != nil {
		return "", err
	}
	if reply.Reason != "" {
		return "", fmt.Errorf("%s", reply.Reason)
	}
	return reply.Digest, nil
}
~~~

</details>

### Step 3: Write the Go side's checkpoint

The order service exports everything it holds as an `Image`: orders, seat maps, the requests it has done, the next order number. Errors become text, since an `error` doesn't encode. `resv/checkpoint.go` puts it together:

- `Checkpoint(root, index)` writes `inventory.json` through the child and `orders.json` itself (the image, the receipts, the clock), syncs both and the directory, and returns a `Manifest`.
- `Verify(dir, manifest)` checks every file's size and SHA-256.
- `Restore(root, manifest)` verifies first, then loads both halves. On any error the old state stays.
- `Prune(root, keep...)` removes every other checkpoint.

`Digest` now covers both halves: the child's fingerprint, a dash, and the first 8 bytes of the SHA-256 of the Go image. Lesson 01's digest only saw the seats.

<details>
<summary>Implementation</summary>

Create `internal/orders/image.go`:

<!-- file: internal/orders/image.go -->
~~~go
package orders

import "errors"

// SeatCursor is one leg's seat map: its physical seats and the next free one.
type SeatCursor struct {
	Seats, Next int
}

// Image is everything the service holds, in a form a checkpoint can store.
// Answers to past requests are kept as text: "" means the request succeeded.
type Image struct {
	Orders map[string]*Order
	Seats  map[string]SeatCursor
	Done   map[string]string
	NextID int
}

// Image copies the service's state.
func (s *Service) Image() Image {
	s.mu.Lock()
	defer s.mu.Unlock()
	img := Image{Orders: map[string]*Order{}, Seats: map[string]SeatCursor{}, Done: map[string]string{}, NextID: s.nextID}
	for id, o := range s.orders {
		copied := *o
		img.Orders[id] = &copied
	}
	for leg, m := range s.seats {
		img.Seats[leg] = SeatCursor{Seats: m.seats, Next: m.next}
	}
	for request, err := range s.done {
		img.Done[request] = ""
		if err != nil {
			img.Done[request] = err.Error()
		}
	}
	return img
}

// Load replaces the service's state with img. A past error comes back as
// plain text: its message survives, its type doesn't.
func (s *Service) Load(img Image) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.orders, s.seats, s.done, s.nextID = map[string]*Order{}, map[string]*seatMap{}, map[string]error{}, img.NextID
	for id, o := range img.Orders {
		copied := *o
		s.orders[id] = &copied
	}
	for leg, c := range img.Seats {
		s.seats[leg] = &seatMap{seats: c.Seats, next: c.Next}
	}
	for request, text := range img.Done {
		s.done[request] = nil
		if text != "" {
			s.done[request] = errors.New(text)
		}
	}
}
~~~

Create `internal/resv/checkpoint.go`:

<!-- file: internal/resv/checkpoint.go -->
~~~go
package resv

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"

	"switchyard/metad/internal/orders"
)

// File is one file of a checkpoint, as the manifest records it.
type File struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// Manifest names a checkpoint and pins its bytes. It's small, so it rides in
// the Raft snapshot in place of the state, and a follower can check every
// byte it fetches against it.
type Manifest struct {
	Index int    `json:"index"`
	Files []File `json:"files"`
}

// Names are the files in every checkpoint: the child's, then Go's.
var Names = []string{"inventory.json", "orders.json"}

// image is the Go side of the state. Maps encode with sorted keys, so two
// peers at the same index write the same bytes.
type image struct {
	Now      int64
	Applied  int
	Receipts map[string]Reply
	Orders   orders.Image
}

// Dir is the directory holding the checkpoint taken at index.
func Dir(root string, index int) string { return filepath.Join(root, strconv.Itoa(index)) }

// Checkpoint writes this peer's state, as of Raft index, into Dir(root,
// index) and returns its manifest. The files are synced before it returns,
// so a snapshot that names them never outlives them.
func (m *Machine) Checkpoint(root string, index int) (Manifest, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	dir := Dir(root, index)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return Manifest{}, err
	}
	if _, err := m.child.Checkpoint(filepath.Join(dir, Names[0])); err != nil {
		return Manifest{}, err
	}
	data, err := json.Marshal(image{Now: m.now, Applied: m.applied, Receipts: m.receipts, Orders: m.svc.Image()})
	if err != nil {
		return Manifest{}, err
	}
	if err := writeSynced(filepath.Join(dir, Names[1]), data); err != nil {
		return Manifest{}, err
	}
	// A rename is durable only once its directory is synced.
	if err := SyncDir(dir); err != nil {
		return Manifest{}, err
	}
	if err := SyncDir(root); err != nil {
		return Manifest{}, err
	}
	return measure(dir, index)
}

func writeSynced(path string, data []byte) error {
	partial := path + ".partial"
	f, err := os.Create(partial)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(partial, path)
}

// SyncDir makes renames and new files in a directory durable.
func SyncDir(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func measure(dir string, index int) (Manifest, error) {
	man := Manifest{Index: index}
	for _, name := range Names {
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			return Manifest{}, err
		}
		h := sha256.New()
		size, err := io.Copy(h, f)
		f.Close()
		if err != nil {
			return Manifest{}, err
		}
		man.Files = append(man.Files, File{Name: name, Size: size, SHA256: hex.EncodeToString(h.Sum(nil))})
	}
	return man, nil
}

// Verify checks that dir holds exactly the bytes man pins.
func Verify(dir string, man Manifest) error {
	got, err := measure(dir, man.Index)
	if err != nil {
		return err
	}
	if !slices.Equal(got.Files, man.Files) {
		return fmt.Errorf("checkpoint %d doesn't match its manifest", man.Index)
	}
	return nil
}

// Restore replaces this peer's whole state with the checkpoint man pins,
// after checking every byte. On an error the old state is left in place.
func (m *Machine) Restore(root string, man Manifest) error {
	dir := Dir(root, man.Index)
	if err := Verify(dir, man); err != nil {
		return err
	}
	data, err := os.ReadFile(filepath.Join(dir, Names[1]))
	if err != nil {
		return err
	}
	var img image
	if err := json.Unmarshal(data, &img); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.child.Restore(filepath.Join(dir, Names[0])); err != nil {
		return err
	}
	m.svc.Load(img.Orders)
	m.now, m.applied, m.receipts = img.Now, img.Applied, img.Receipts
	if m.receipts == nil {
		m.receipts = map[string]Reply{}
	}
	return nil
}

// Prune removes every checkpoint under root except the indexes in keep.
func Prune(root string, keep ...int) error {
	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	for _, e := range entries {
		index, err := strconv.Atoi(e.Name())
		if err != nil || !e.IsDir() || slices.Contains(keep, index) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(root, e.Name())); err != nil {
			return err
		}
	}
	return nil
}
~~~

In `internal/resv/machine.go`, extend the digest:

<!-- edit: internal/resv/machine.go -->
~~~go
import (
	"errors"
~~~

Replace it with:

~~~go
import (
	"crypto/sha256"
	"encoding/json"
	"errors"
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
// entries must print the same digest.
func (m *Machine) Digest() (string, int, error) {
~~~

Replace it with:

~~~go
// entries must print the same digest.
// The first half is the child's inventory, the second the Go side's orders,
// seat maps and receipts.
func (m *Machine) Digest() (string, int, error) {
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
	d, err := m.child.Digest()
	return d, m.applied, err
}
~~~

Replace it with:

~~~go
	d, err := m.child.Digest()
	if err != nil {
		return "", m.applied, err
	}
	data, err := json.Marshal(image{Now: m.now, Receipts: m.receipts, Orders: m.svc.Image()})
	if err != nil {
		return "", m.applied, err
	}
	sum := sha256.Sum256(data)
	return fmt.Sprintf("%s-%x", d, sum[:8]), m.applied, nil
}
~~~

</details>

### Step 4: Test the three properties

Two machines apply the first half of lesson 01's history and checkpoint at the same index: their manifests must be identical. Then a copy of one checkpoint is tampered with, as valid JSON with one passenger count changed, so only the checksum can catch it, and a third machine must refuse it. Finally the third machine restores the real checkpoint, both apply the rest of the history, and they must agree.

<details>
<summary>Implementation</summary>

Create `internal/resv/checkpoint_test.go`:

<!-- file: internal/resv/checkpoint_test.go -->
~~~go
package resv

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func applyAll(t *testing.T, m *Machine, from, to int) {
	t.Helper()
	for i := from; i < to; i++ {
		if _, err := m.Apply(i+1, log[i].at, log[i].req); err != nil {
			t.Fatal(err)
		}
	}
}

func digest(t *testing.T, m *Machine) string {
	t.Helper()
	d, _, err := m.Digest()
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestCheckpointRestores(t *testing.T) {
	half := 6
	a, b, c := machine(t), machine(t), machine(t)
	rootA, rootB := t.TempDir(), t.TempDir()
	applyAll(t, a, 0, half)
	applyAll(t, b, 0, half)
	manA, err := a.Checkpoint(rootA, half)
	if err != nil {
		t.Fatal(err)
	}
	manB, err := b.Checkpoint(rootB, half)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range manA.Files {
		t.Logf("%-14s %5d bytes  sha256 %s…", f.Name, f.Size, f.SHA256[:16])
	}
	if !reflect.DeepEqual(manA, manB) {
		t.Fatal("two peers at the same index wrote different checkpoints")
	}

	// A copy changed on disk is refused, and c keeps the state it had. The
	// change keeps the JSON valid, so only the manifest can catch it.
	before := digest(t, c)
	bad := filepath.Join(rootB, "6", "orders.json")
	data, _ := os.ReadFile(bad)
	if !bytes.Contains(data, []byte(`"Pax":2`)) {
		t.Fatal("expected an order for 2 passengers in the checkpoint")
	}
	os.WriteFile(bad, bytes.Replace(data, []byte(`"Pax":2`), []byte(`"Pax":3`), 1), 0o600)
	err = c.Restore(rootB, manA)
	t.Logf("restore from the corrupted copy: %v", err)
	if err == nil || digest(t, c) != before {
		t.Fatal("a corrupted checkpoint was restored")
	}

	// c restores a's checkpoint and carries on exactly as a does.
	if err := c.Restore(rootA, manA); err != nil {
		t.Fatal(err)
	}
	applyAll(t, a, half, len(log))
	applyAll(t, c, half, len(log))
	t.Logf("after the rest of the log: a %s, c %s", digest(t, a), digest(t, c))
	if digest(t, a) != digest(t, c) {
		t.Fatal("the restored machine diverged")
	}
}
~~~

The new test reuses lesson 01's history from `machine_test.go`, and `go vet`, which `go test` runs, flags its unkeyed `Segment` literals now that a second file in the package uses them. Name the fields in `internal/resv/machine_test.go`:

<!-- edit: internal/resv/machine_test.go -->
~~~go
	{1_000, Request{Kind: "add_leg", ID: "l2", Leg: "LHR-JFK", Seats: 3, Allowance: 1, Lower: [3]uint32{4, 4, 4}}},
	{1_010, Request{Kind: "offer", ID: "r1", Segments: []orders.Segment{{"LOS-LHR", "M"}, {"LHR-JFK", "M"}}, Pax: 2}},
	{1_020, Request{Kind: "hold", ID: "r2", Order: "o1"}},
	{1_030, Request{Kind: "offer", ID: "r3", Segments: []orders.Segment{{"LHR-JFK", "Y"}}, Pax: 2}},
	{630, Request{Kind: "hold", ID: "r4", Order: "o2"}}, // new leader, clock behind
~~~

Replace it with:

~~~go
	{1_000, Request{Kind: "add_leg", ID: "l2", Leg: "LHR-JFK", Seats: 3, Allowance: 1, Lower: [3]uint32{4, 4, 4}}},
	{1_010, Request{Kind: "offer", ID: "r1", Segments: []orders.Segment{{Leg: "LOS-LHR", Class: "M"}, {Leg: "LHR-JFK", Class: "M"}}, Pax: 2}},
	{1_020, Request{Kind: "hold", ID: "r2", Order: "o1"}},
	{1_030, Request{Kind: "offer", ID: "r3", Segments: []orders.Segment{{Leg: "LHR-JFK", Class: "Y"}}, Pax: 2}},
	{630, Request{Kind: "hold", ID: "r4", Order: "o2"}}, // new leader, clock behind
~~~

</details>

~~~bash
cargo build --quiet --manifest-path inventory/Cargo.toml --bin inv
go test -race -count=1 -run TestCheckpointRestores -v ./internal/resv
~~~

<!-- run: cargo build --quiet --manifest-path inventory/Cargo.toml --bin inv && INV_BIN=$PWD/inventory/target/debug/inv go test -race -count=1 ./internal/resv -->

~~~text
=== RUN   TestCheckpointRestores
    checkpoint_test.go:44: inventory.json   436 bytes  sha256 ced7270dcffd3315…
    checkpoint_test.go:44: orders.json     1072 bytes  sha256 ecd7d975c577f750…
    checkpoint_test.go:60: restore from the corrupted copy: checkpoint 6 doesn't match its manifest
    checkpoint_test.go:71: after the rest of the log: a fcabbfb07b6da2ce-db335fa0ae4a49b1, c fcabbfb07b6da2ce-db335fa0ae4a49b1
--- PASS: TestCheckpointRestores (…)
PASS
ok  	switchyard/metad/internal/resv
~~~

Take the `Verify` call out of `Restore` and run it again:

~~~text
=== RUN   TestCheckpointRestores
    checkpoint_test.go:44: inventory.json   436 bytes  sha256 ced7270dcffd3315…
    checkpoint_test.go:44: orders.json     1072 bytes  sha256 ecd7d975c577f750…
    checkpoint_test.go:60: restore from the corrupted copy: <nil>
    checkpoint_test.go:62: a corrupted checkpoint was restored
--- FAIL: TestCheckpointRestores (…)
FAIL
FAIL	switchyard/metad/internal/resv
FAIL
~~~

`<nil>`: the tampered order went straight in. Size and checksum are the only thing between a bad download and a peer that sells seats wrongly. Put `Verify` back.

### Step 5: Put the manifest in the snapshot, and fetch before installing

Now the runtime. Four changes:

1. **The snapshot carries the manifest.** `snapshotState` gets a `Reservations` field; `encode` takes the manifest and `decodeState` returns it.
2. **Compaction writes a checkpoint first.** When it's time to snapshot, the runtime checkpoints the machine at the applied index, then encodes the snapshot with the manifest. After compacting it prunes everything but this checkpoint and the previous one.
3. **A follower fetches before Raft sees the snapshot.** `readyForInstall` looks at each incoming message. If it's an install with a manifest, it fetches the files from the sender, over a new `POST /checkpoint` route, 256 KiB at a time, into a partial directory, verifies them and renames them into place. If anything fails, it drops the message; the leader sends it again later. When Raft then installs the snapshot, the runtime restores the machine from the files.
4. **A restarting peer restores from its own files.** On start, if the saved snapshot has a manifest, the runtime restores from the local checkpoint, then replays the log after it.

Compacting every 8 entries, as Storage 02 did, would now mean writing a megabyte every 8 bookings. `-snapshot-every` sets the interval, 512 by default, and `-checkpoints` names the directory.

<details>
<summary>Implementation</summary>

In `internal/metad/snapshot_state.go`:

<!-- edit: internal/metad/snapshot_state.go -->
~~~go
	"errors"
)
~~~

Replace it with:

~~~go
	"errors"

	"switchyard/metad/internal/resv"
)
~~~

<!-- edit: internal/metad/snapshot_state.go -->
~~~go
	Range   rangeState
}

func (s *state) encode() (string, error) {
	snapshot := snapshotState{
		Version: 1, Values: s.values, Retries: s.retries, Now: s.now, Range: s.span,
		Leases: make(map[string]leaseRecord, len(s.leases)),
~~~

Replace it with:

~~~go
	Range   rangeState
	// Reservations names the checkpoint files that hold the reservation
	// state. The state itself is too big for a snapshot.
	Reservations *resv.Manifest `json:",omitempty"`
}

func (s *state) encode(res *resv.Manifest) (string, error) {
	snapshot := snapshotState{
		Version: 1, Values: s.values, Retries: s.retries, Now: s.now, Range: s.span, Reservations: res,
		Leases: make(map[string]leaseRecord, len(s.leases)),
~~~

<!-- edit: internal/metad/snapshot_state.go -->
~~~go

func decodeState(encoded string) (*state, error) {
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, err
	}
	var snapshot snapshotState
	if err := json.Unmarshal(data, &snapshot); err != nil {
		return nil, err
	}
	if snapshot.Version != 1 || snapshot.Values == nil || snapshot.Retries == nil || snapshot.Leases == nil {
		return nil, errors.New("invalid snapshot version or missing state")
	}
~~~

Replace it with:

~~~go

func decodeState(encoded string) (*state, *resv.Manifest, error) {
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, nil, err
	}
	var snapshot snapshotState
	if err := json.Unmarshal(data, &snapshot); err != nil {
		return nil, nil, err
	}
	if snapshot.Version != 1 || snapshot.Values == nil || snapshot.Retries == nil || snapshot.Leases == nil {
		return nil, nil, errors.New("invalid snapshot version or missing state")
	}
~~~

<!-- edit: internal/metad/snapshot_state.go -->
~~~go
	}
	return s, nil
}
~~~

Replace it with:

~~~go
	}
	return s, snapshot.Reservations, nil
}
~~~

Create `internal/metad/checkpoint.go`:

<!-- file: internal/metad/checkpoint.go -->
~~~go
package metad

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"time"

	"switchyard/metad/internal/raft"
	"switchyard/metad/internal/resv"
)

// chunkBytes keeps every reply well under what a peer accepts in one go.
const chunkBytes = 256 << 10

// chunkRequest asks a peer for one piece of one checkpoint file. From lets
// the lab's links drop it during a partition, like any Raft message.
type chunkRequest struct {
	From   int
	Index  int
	Name   string
	Offset int64
}

// serveCheckpoint sends up to chunkBytes of a checkpoint file, from Offset.
func (r *Runtime) serveCheckpoint(w http.ResponseWriter, req *http.Request) {
	var c chunkRequest
	if r.res == nil || !decode(w, req, 1<<10, &c) || c.From < 1 || c.From > r.members || c.From == r.id ||
		c.Index < 1 || c.Offset < 0 || !slices.Contains(resv.Names, c.Name) {
		http.Error(w, "invalid checkpoint request", http.StatusBadRequest)
		return
	}
	f, err := os.Open(filepath.Join(resv.Dir(r.ckptRoot, c.Index), c.Name))
	if err != nil {
		http.Error(w, "no such checkpoint", http.StatusNotFound) // pruned, or never taken here
		return
	}
	defer f.Close()
	if _, err := f.Seek(c.Offset, io.SeekStart); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	io.CopyN(w, f, chunkBytes)
}

// fetchCheckpoint copies the checkpoint man names from peer from, a chunk
// at a time, into a partial directory. It gets its real name only after
// every byte matches the manifest.
func (r *Runtime) fetchCheckpoint(route string, from int, man resv.Manifest) error {
	final := resv.Dir(r.ckptRoot, man.Index)
	if resv.Verify(final, man) == nil {
		return nil // already here
	}
	partial := final + ".partial"
	os.RemoveAll(partial)
	if err := os.MkdirAll(partial, 0o700); err != nil {
		return err
	}
	client := &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", route)
		},
	}}
	defer client.CloseIdleConnections()
	for _, file := range man.Files {
		if err := fetchFile(client, filepath.Join(partial, file.Name), chunkRequest{From: r.id, Index: man.Index, Name: file.Name}, file.Size); err != nil {
			return fmt.Errorf("fetch %s from peer %d: %w", file.Name, from, err)
		}
	}
	if err := resv.Verify(partial, man); err != nil {
		return err
	}
	os.RemoveAll(final)
	if err := os.Rename(partial, final); err != nil {
		return err
	}
	return resv.SyncDir(r.ckptRoot)
}

func fetchFile(client *http.Client, path string, c chunkRequest, size int64) error {
	out, err := os.Create(path)
	if err != nil {
		return err
	}
	defer out.Close()
	for c.Offset < size {
		body, _ := json.Marshal(c)
		resp, err := client.Post("http://peer/checkpoint", "application/json", bytes.NewReader(body))
		if err != nil {
			return err
		}
		n, err := io.Copy(out, io.LimitReader(resp.Body, chunkBytes))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return fmt.Errorf("peer answered %d", resp.StatusCode)
		}
		if err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("no bytes at offset %d of %d", c.Offset, size)
		}
		c.Offset += n
	}
	return out.Sync()
}

// readyForInstall fetches the checkpoint an incoming snapshot names, before
// Raft sees the snapshot. If it can't, the message is dropped, and the
// leader sends the snapshot again later.
func (r *Runtime) readyForInstall(message raft.Message, routes []string) bool {
	if r.res == nil || message.Kind != raft.Install || message.Snapshot == nil {
		return true
	}
	_, man, err := decodeState(message.Snapshot.Data)
	if err != nil || man == nil {
		return true // Raft or the install step will deal with it
	}
	start := time.Now()
	if err := r.fetchCheckpoint(routes[message.From-1], message.From, *man); err != nil {
		log.Printf("fetch failed peer=%d index=%d: %v", r.id, man.Index, err)
		return false
	}
	log.Printf("fetched peer=%d index=%d from=%d bytes=%d in=%s", r.id, man.Index, message.From,
		man.Files[0].Size+man.Files[1].Size, time.Since(start).Round(time.Millisecond))
	return true
}
~~~

In `internal/metad/runtime.go`:

<!-- edit: internal/metad/runtime.go -->
~~~go
	graph    *schedule.Graph // the timetable searches run over
}
~~~

Replace it with:

~~~go
	graph    *schedule.Graph // the timetable searches run over
	ckptRoot string          // where this peer keeps its checkpoints
	every    int             // entries between snapshots
}
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
		messages: make(chan raft.Message, 128), propose: make(chan proposal, 128),
		status: make(chan chan Status),
	}
~~~

Replace it with:

~~~go
		messages: make(chan raft.Message, 128), propose: make(chan proposal, 128),
		status: make(chan chan Status), every: compactEvery,
	}
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go

// EnableReservations applies "res" entries to m, and serves searches over g.
func (r *Runtime) EnableReservations(m *resv.Machine, g *schedule.Graph) {
	r.res, r.graph = m, g
}
~~~

Replace it with:

~~~go

// EnableReservations applies "res" entries to m and serves searches over g.
// Snapshots, every so many entries, name checkpoint files kept under root.
func (r *Runtime) EnableReservations(m *resv.Machine, g *schedule.Graph, root string, every int) {
	r.res, r.graph, r.ckptRoot, r.every = m, g, root, every
}
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
		var err error
		store, err = decodeState(snapshot.Data)
		if err != nil {
			return fmt.Errorf("restore state at index %d: %w", snapshot.Index, err)
		}
~~~

Replace it with:

~~~go
		var err error
		var man *resv.Manifest
		store, man, err = decodeState(snapshot.Data)
		if err != nil {
			return fmt.Errorf("restore state at index %d: %w", snapshot.Index, err)
		}
		if man != nil && r.res != nil {
			// The files were synced before the snapshot that names them.
			if err := r.res.Restore(r.ckptRoot, *man); err != nil {
				return fmt.Errorf("restore checkpoint %d: %w", man.Index, err)
			}
			log.Printf("restored peer=%d checkpoint=%d", r.id, man.Index)
		}
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
	}
	nextSnapshot := snapshot.Index + compactEvery
~~~

Replace it with:

~~~go
	}
	nextSnapshot := snapshot.Index + r.every
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
		case message := <-r.messages:
			r.node.Step(message)
		case answer := <-r.status:
~~~

Replace it with:

~~~go
		case message := <-r.messages:
			if r.readyForInstall(message, routes) {
				r.node.Step(message)
			}
		case answer := <-r.status:
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
		var installed *state
		if incoming := ready.Save.Snapshot; incoming != nil {
			var err error
			installed, err = decodeState(incoming.Data)
			if err != nil {
~~~

Replace it with:

~~~go
		var installed *state
		var manifest *resv.Manifest
		if incoming := ready.Save.Snapshot; incoming != nil {
			var err error
			installed, manifest, err = decodeState(incoming.Data)
			if err != nil {
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
			store = installed
			status.Applied = ready.Save.Snapshot.Index
			status.Snapshot = status.Applied
			nextSnapshot = status.Applied + compactEvery
			log.Printf("installed peer=%d index=%d", r.id, status.Applied)
~~~

Replace it with:

~~~go
			store = installed
			if manifest != nil && r.res != nil {
				if err := r.res.Restore(r.ckptRoot, *manifest); err != nil {
					return fmt.Errorf("install checkpoint %d: %w", manifest.Index, err)
				}
				resv.Prune(r.ckptRoot, manifest.Index)
			}
			status.Applied = ready.Save.Snapshot.Index
			status.Snapshot = status.Applied
			nextSnapshot = status.Applied + r.every
			log.Printf("installed peer=%d index=%d", r.id, status.Applied)
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
		if status.Applied >= nextSnapshot {
			nextSnapshot = status.Applied + compactEvery
			data, err := store.encode()
			if err != nil {
~~~

Replace it with:

~~~go
		if status.Applied >= nextSnapshot {
			nextSnapshot = status.Applied + r.every
			var manifest *resv.Manifest
			if r.res != nil {
				start := time.Now()
				m, err := r.res.Checkpoint(r.ckptRoot, status.Applied)
				if err != nil {
					return fmt.Errorf("checkpoint at %d: %w", status.Applied, err)
				}
				manifest = &m
				log.Printf("checkpoint peer=%d index=%d bytes=%d+%d in=%s", r.id, m.Index,
					m.Files[0].Size, m.Files[1].Size, time.Since(start).Round(time.Microsecond))
			}
			data, err := store.encode(manifest)
			if err != nil {
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
				}
				status.Snapshot = status.Applied
				log.Printf("compacted peer=%d index=%d", r.id, status.Snapshot)
			}
~~~

Replace it with:

~~~go
				}
				previous := status.Snapshot
				status.Snapshot = status.Applied
				log.Printf("compacted peer=%d index=%d", r.id, status.Snapshot)
				if r.res != nil {
					// Keep the one before too: a follower may be fetching it.
					resv.Prune(r.ckptRoot, previous, status.Snapshot)
				}
			}
~~~

In `internal/metad/http.go`:

<!-- edit: internal/metad/http.go -->
~~~go
	mux.HandleFunc("POST /raft", r.receive)
	mux.HandleFunc("POST /command", r.command)
~~~

Replace it with:

~~~go
	mux.HandleFunc("POST /raft", r.receive)
	mux.HandleFunc("POST /checkpoint", r.serveCheckpoint)
	mux.HandleFunc("POST /command", r.command)
~~~

In `cmd/metad/main.go`:

<!-- edit: cmd/metad/main.go -->
~~~go
	holdTTL := flag.Duration("hold-ttl", 15*time.Minute, "how long a hold lasts before it expires")
	flag.Parse()
~~~

Replace it with:

~~~go
	holdTTL := flag.Duration("hold-ttl", 15*time.Minute, "how long a hold lasts before it expires")
	checkpoints := flag.String("checkpoints", "", "directory for this peer's checkpoints, needed with -inv")
	every := flag.Int("snapshot-every", 512, "entries between snapshots when reservations are on")
	flag.Parse()
~~~

<!-- edit: cmd/metad/main.go -->
~~~go
		defer child.Close()
		node.EnableReservations(resv.New(child, holdTTL.Milliseconds()), graph)
	}
~~~

Replace it with:

~~~go
		defer child.Close()
		if *checkpoints == "" || *every < 1 {
			return errors.New("-inv needs -checkpoints and a positive -snapshot-every")
		}
		if err := os.MkdirAll(*checkpoints, 0o700); err != nil {
			return err
		}
		node.EnableReservations(resv.New(child, holdTTL.Milliseconds()), graph, *checkpoints, *every)
	}
~~~

</details>

### Step 6: Run it

The lab's links now relay `POST /checkpoint` too, and drop it during a partition like any Raft message: a cut-off follower can't fetch around the cut. Mode `checkpoints` replaces lesson 01's `gap` with three checks. **Install**: cut a follower off for 25 bookings, past the next snapshot, then let it back, and compare digests. **Same index**: hash the files each peer wrote at each index they share. **Restart**: kill a follower, book 5 more, start it again. The lab compacts every 64 entries, so all of this happens in a few hundred.

<details>
<summary>Implementation</summary>

In `lab/reservations.py`:

<!-- edit: lab/reservations.py -->
~~~python

import json
~~~

Replace it with:

~~~python

import hashlib
import json
~~~

<!-- edit: lab/reservations.py -->
~~~python
sys.path.insert(0, str(core_gate))
from verify import Cluster, until  # noqa: E402
~~~

Replace it with:

~~~python
sys.path.insert(0, str(core_gate))
import verify  # noqa: E402
from verify import Cluster, request, until  # noqa: E402


class ReservationLink(verify.LinkHandler):
    """Carries checkpoint chunks between peers too, and drops them during a
    partition like any Raft message."""

    def do_POST(self):
        if self.path != "/checkpoint":
            return super().do_POST()
        self.connection.settimeout(2)
        payload = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        cluster, target = self.server.cluster, self.server.peer
        with cluster.lock:
            blocked = (json.loads(payload)["From"], target) in cluster.blocked
        status, body = 503, b""
        if not blocked:
            try:
                status, body = request(cluster.sock(target), "POST", "/checkpoint", payload, 1)
            except OSError:
                pass
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


verify.LinkHandler = ReservationLink  # Cluster builds its links from this name
~~~

<!-- edit: lab/reservations.py -->
~~~python

    def __init__(self, root, metad, writer, inv, timetable, hold_ttl="15m"):
        super().__init__(root, metad, writer)
        self.inv, self.timetable, self.hold_ttl = inv, timetable, hold_ttl

    def args(self, peer, wal=None):
        return [*super().args(peer, wal), "-inv", str(self.inv),
                "-schedule", str(self.timetable), "-hold-ttl", self.hold_ttl]
~~~

Replace it with:

~~~python

    def __init__(self, root, metad, writer, inv, timetable, hold_ttl="15m", every=64):
        super().__init__(root, metad, writer)
        self.inv, self.timetable, self.hold_ttl, self.every = inv, timetable, hold_ttl, every

    def checkpoints(self, peer):
        return self.root / f"checkpoints-{peer}"

    def args(self, peer, wal=None):
        return [*super().args(peer, wal), "-inv", str(self.inv), "-schedule", str(self.timetable),
                "-hold-ttl", self.hold_ttl, "-checkpoints", str(self.checkpoints(peer)),
                "-snapshot-every", str(self.every)]
~~~

<!-- edit: lab/reservations.py -->
~~~python

def gap(cluster):
    """A follower cut off past a snapshot misses entries its child never sees."""
    leader = cluster.leader()["ID"]
    lagging = leader % 3 + 1
    cluster.isolate(lagging, True)
    for i in range(10):
        book(cluster, f"gap{i}", ["F0002/Y"])
~~~

Replace it with:

~~~python

def install(cluster):
    """A follower cut off past a snapshot fetches the checkpoint it names."""
    leader = cluster.leader()["ID"]
    lagging = leader % 3 + 1
    cluster.isolate(lagging, True)
    for i in range(25):  # 75 entries: past the next snapshot
        book(cluster, f"gap{i}", ["F0002/Y"])
~~~

<!-- edit: lab/reservations.py -->
~~~python
    until(lambda: f"installed peer={lagging}" in cluster.log(lagging), "snapshot installation")
    until(lambda: cluster.status(lagging)["Applied"] == cluster.status(leader)["Applied"], "catch up")
    d = cluster.digests()
    for peer in cluster.ids:
        print(f"peer {peer}: applied {d[peer]['applied']}, digest {d[peer]['digest']}")
    return snap, d
~~~

Replace it with:

~~~python
    until(lambda: f"installed peer={lagging}" in cluster.log(lagging), "snapshot installation")
    fetched = [line for line in cluster.log(lagging).splitlines() if line.startswith("fetched")]
    print(fetched[-1])
    d = agree(cluster)
    for peer in cluster.ids:
        print(f"peer {peer}: applied {d[peer]['applied']}, digest {d[peer]['digest']}")
    same_index(cluster)
    return lagging


def same_index(cluster):
    """Peers that checkpointed at the same index wrote the same bytes."""
    def manifests(peer):
        out = {}
        for d in cluster.checkpoints(peer).iterdir():
            if d.is_dir() and d.name.isdigit():
                out[int(d.name)] = {f.name: hashlib.sha256(f.read_bytes()).hexdigest()[:16] for f in sorted(d.iterdir())}
        return out
    found = {peer: manifests(peer) for peer in cluster.ids}
    shared = set.intersection(*(set(m) for m in found.values()))
    for index in sorted(shared):
        sums = {peer: found[peer][index] for peer in cluster.ids}
        assert len({json.dumps(v, sort_keys=True) for v in sums.values()}) == 1, sums
        print(f"checkpoint {index}: identical on all three peers {sums[1]}")


def restart(cluster):
    """A killed peer comes back from its own checkpoint plus the log after it."""
    leader = cluster.leader()["ID"]
    victim = leader % 3 + 1
    cluster.stop(victim, force=True)
    for i in range(5):
        book(cluster, f"down{i}", ["F0003/B"])
    cluster.start(victim)
    until(lambda: cluster.status(victim), "the restarted peer")
    restored = [line for line in cluster.log(victim).splitlines() if line.startswith("restored")]
    print(restored[-1])
    d = agree(cluster)
    print(f"after restart: all three at applied {d[1]['applied']}, digest {d[1]['digest']}")
~~~

<!-- edit: lab/reservations.py -->
~~~python
            replicate(cluster)
            if mode == "gap":
                gap(cluster)
~~~

Replace it with:

~~~python
            replicate(cluster)
            if mode == "checkpoints":
                install(cluster)
                restart(cluster)
~~~

</details>

~~~bash
go build -race -o bin/metad ./cmd/metad
python3 -B lab/reservations.py checkpoints bin/metad "$METAD_WAL_WRITER" "$INV_BIN" day.csv
~~~

<!-- run: go build -race -o bin/metad ./cmd/metad && RESCTL=$PWD/bin/resctl python3 -B lab/reservations.py checkpoints bin/metad $PWD/klog/target/debug/metad-wal $PWD/inventory/target/debug/inv day.csv -->

~~~text
loaded 274 legs
booked o1 through leader 2; the retried hold answered held
peer 1: applied 279, digest 5740652511767339-d4640d0846f3e3fb
peer 2: applied 279, digest 5740652511767339-d4640d0846f3e3fb
peer 3: applied 279, digest 5740652511767339-d4640d0846f3e3fb
peer 3: {"applied":279,"order":{"ID":"o1","Segments":[{"Leg":"F0001","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1],"Seats":null,"Deadline":1798135223987}}
fetched peer=3 index=320 from=2 bytes=45348 in=29ms
peer 1: applied 354, digest 00dcd8d526998fc6-8c72f02c8fa6236d
peer 2: applied 354, digest 00dcd8d526998fc6-8c72f02c8fa6236d
peer 3: applied 354, digest 00dcd8d526998fc6-8c72f02c8fa6236d
checkpoint 320: identical on all three peers {'inventory.json': 'afcae77d89b6c0d7', 'orders.json': 'f8087557e4209d36'}
restored peer=3 checkpoint=320
after restart: all three at applied 369, digest 40ef2827716942b1-ad99e8f8a5767e28
~~~

Read it top to bottom. The cut-off follower fetched 45 KB from the leader in tens of milliseconds, and afterwards all three peers have one digest, both halves of it. Checkpoint 320 is byte-identical on all three peers. The killed follower restored checkpoint 320 from its own disk, replayed the log after it, and caught up to 369.

### Step 7: Measure what a checkpoint costs

45 KB is a toy. `cmd/ckptcost` books a generated schedule through one machine, with no Raft, then times a checkpoint and a restore. It uses Storage 06's seeded booking generator, so the numbers are repeatable. Build the child in release mode for timings:

<details>
<summary>Implementation</summary>

Create `cmd/ckptcost/main.go`:

<!-- file: cmd/ckptcost/main.go -->
~~~go
// Command ckptcost books a generated schedule through one state machine,
// then times a checkpoint and a restore, to show what a snapshot would have
// to carry.
//
//	INV_BIN=path/to/inv ckptcost DAYS ORDERS [KEEP_DIR]
package main

import (
	"fmt"
	"os"
	"strconv"
	"time"

	"switchyard/metad/internal/inv"
	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/rebook"
	"switchyard/metad/internal/resv"
	"switchyard/metad/internal/schedule"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "ckptcost:", err)
		os.Exit(1)
	}
}

func machine() (*resv.Machine, *inv.Client, error) {
	child, err := inv.Start(os.Getenv("INV_BIN"))
	if err != nil {
		return nil, nil, err
	}
	return resv.New(child, 15*60*1000), child, nil
}

func run() error {
	if len(os.Args) != 3 && len(os.Args) != 4 {
		return fmt.Errorf("usage: ckptcost DAYS ORDERS [KEEP_DIR]")
	}
	days, err1 := strconv.Atoi(os.Args[1])
	want, err2 := strconv.Atoi(os.Args[2])
	if err1 != nil || err2 != nil {
		return fmt.Errorf("DAYS and ORDERS are numbers")
	}
	flights := schedule.Generate(7, days)
	bookings, _ := rebook.Book(flights, schedule.Build(flights, schedule.MCTs()), 7, want)
	m, child, err := machine()
	if err != nil {
		return err
	}
	defer child.Close()

	index, at := 0, int64(1_000_000)
	apply := func(r resv.Request) (resv.Reply, error) {
		index++
		at++
		return m.Apply(index, at, r)
	}
	for _, f := range flights {
		limit := uint32(rebook.Limit(f))
		if _, err := apply(resv.Request{Kind: "add_leg", ID: "leg-" + f.ID, Leg: f.ID, Seats: uint32(f.Seats),
			Allowance: limit - uint32(f.Seats), Lower: [3]uint32{limit * 80 / 100, limit * 50 / 100, limit * 20 / 100}}); err != nil {
			return err
		}
	}
	ticketed := 0
	for i, b := range bookings {
		var segs []orders.Segment
		for _, f := range b.Flights {
			segs = append(segs, orders.Segment{Leg: flights[f].ID, Class: "YMBQ"[b.Class : b.Class+1]})
		}
		offer, err := apply(resv.Request{Kind: "offer", ID: fmt.Sprintf("b%d-offer", i), Segments: segs, Pax: uint32(b.Pax)})
		if err != nil {
			return err
		}
		id := offer.Order.ID
		if held, err := apply(resv.Request{Kind: "hold", ID: fmt.Sprintf("b%d-hold", i), Order: id}); err != nil {
			return err
		} else if held.Error != "" {
			continue // that fare class is closed on one of the legs
		}
		if _, err := apply(resv.Request{Kind: "ticket", ID: fmt.Sprintf("b%d-ticket", i), Order: id}); err != nil {
			return err
		}
		ticketed++
	}
	fmt.Printf("%d days, %d flights, %d entries: %d of %d bookings ticketed\n",
		days, len(flights), index, ticketed, len(bookings))

	var root string
	if len(os.Args) == 4 {
		root = os.Args[3] // keep the checkpoint, to look inside it
		if err := os.MkdirAll(root, 0o700); err != nil {
			return err
		}
	} else {
		if root, err = os.MkdirTemp("", "ckptcost-"); err != nil {
			return err
		}
		defer os.RemoveAll(root)
	}
	start := time.Now()
	man, err := m.Checkpoint(root, index)
	if err != nil {
		return err
	}
	took := time.Since(start)
	total := man.Files[0].Size + man.Files[1].Size
	fmt.Printf("checkpoint: %s %d bytes + %s %d bytes = %.2f MB, %.0f bytes per entry, written and synced in %s\n",
		man.Files[0].Name, man.Files[0].Size, man.Files[1].Name, man.Files[1].Size,
		float64(total)/1e6, float64(total)/float64(index), took.Round(time.Millisecond))

	fresh, freshChild, err := machine()
	if err != nil {
		return err
	}
	defer freshChild.Close()
	start = time.Now()
	if err := fresh.Restore(root, man); err != nil {
		return err
	}
	took = time.Since(start)
	a, _, _ := m.Digest()
	b, _, _ := fresh.Digest()
	fmt.Printf("restore: verified and loaded in %s, digests match: %v\n", took.Round(time.Millisecond), a == b)
	fmt.Printf("the snapshot limit is %d bytes: this state is %.0f times that\n", 128<<10, float64(total)/float64(128<<10))
	return nil
}
~~~

</details>

~~~bash
cargo build --quiet --release --manifest-path inventory/Cargo.toml --bin inv
go build -o bin/ckptcost ./cmd/ckptcost
for a in "1 2000" "1 8000" "3 24000"; do INV_BIN=inventory/target/release/inv bin/ckptcost $a; echo; done
~~~

<!-- run: cargo build --quiet --release --manifest-path inventory/Cargo.toml --bin inv && go build -o bin/ckptcost ./cmd/ckptcost && INV_BIN=inventory/target/release/inv bin/ckptcost 1 2000 -->

~~~text
1 days, 274 flights, 6218 entries: 1944 of 2000 bookings ticketed
checkpoint: inventory.json 342040 bytes + orders.json 1487009 bytes = 1.83 MB, 294 bytes per entry, written and synced in 85ms
restore: verified and loaded in 61ms, digests match: true
the snapshot limit is 131072 bytes: this state is 14 times that

1 days, 274 flights, 19870 entries: 6242 of 6677 bookings ticketed
checkpoint: inventory.json 1063057 bytes + orders.json 4943994 bytes = 6.01 MB, 302 bytes per entry, written and synced in 210ms
restore: verified and loaded in 226ms, digests match: true
the snapshot limit is 131072 bytes: this state is 46 times that

3 days, 868 flights, 71478 entries: 22610 of 24000 bookings ticketed
checkpoint: inventory.json 3864611 bytes + orders.json 18039282 bytes = 21.90 MB, 306 bytes per entry, written and synced in 734ms
restore: verified and loaded in 703ms, digests match: true
the snapshot limit is 131072 bytes: this state is 167 times that
~~~

Three things to see. The state is 14 to 167 times the snapshot cap, so this lesson's design wasn't optional. Writing and restoring are fast enough, under a second even for three days. And it's about 300 bytes per log entry, which seems a lot for an entry that's mostly an ID. Your timings differ; the sizes shouldn't.

### Step 8: Look inside

Keep one checkpoint and measure each part of it:

~~~bash
INV_BIN=inventory/target/release/inv bin/ckptcost 1 8000 ck > /dev/null
python3 - ck/*/orders.json ck/*/inventory.json <<'PY'
import json, sys
def sizes(name, obj):
    for key, value in obj.items():
        print(f"{name} {key}: {len(json.dumps(value, separators=(',', ':'))):,} bytes")
for path in sys.argv[1:]:
    data = json.load(open(path))
    name = path.rsplit("/", 1)[-1]
    sizes(name, data)
    if isinstance(data.get("Orders"), dict):
        sizes(name + " Orders", data["Orders"])
PY
~~~

~~~text
orders.json Now: 7 bytes
orders.json Applied: 5 bytes
orders.json Receipts: 3,564,108 bytes
orders.json Orders: 1,379,833 bytes
orders.json Orders Orders: 1,136,046 bytes
orders.json Orders Seats: 8,495 bytes
orders.json Orders Done: 235,250 bytes
orders.json Orders NextID: 4 bytes
inventory.json clock: 7 bytes
inventory.json legs: 23,081 bytes
inventory.json holds: 1,039,924 bytes
inventory.json next_hold: 5 bytes
~~~

The receipts are 3.56 MB of 6.01: more than half the state, and two and a half times the orders themselves. Look at one:

~~~bash
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); k=sorted(d["Receipts"])[1]; print(k, json.dumps(d["Receipts"][k]))' ck/*/orders.json
~~~

~~~text
b0-offer {"order": {"ID": "o1", "Segments": [{"Leg": "F0249", "Class": "Q"}, {"Leg": "F0254", "Class": "Q"}], "Pax": 3, "State": "offered", "Holds": null, "Seats": null, "Deadline": 0}}
~~~

Every receipt holds a full copy of the order as it was when the request ran. An order that was offered, held and ticketed is stored four times: once as itself and three times in receipts. Remove `ck` when you're done.

### Step 9: Keep less in each receipt

What does a retry actually need? Whether the first attempt failed, and why. And the order, so the client can see what it now holds. It doesn't need the order *as it was then*. Lesson 01's lab showed the cost of that: the retried hold answered `held` for an order that was already ticketed, which is stale information, not a feature.

So a receipt becomes the order ID and the error, nothing else, and the reply is built when it's asked for: the first error, plus the order as it stands now. A retry still can't apply twice, because the receipt is still there; it just reports the present.

<details>
<summary>Implementation</summary>

In `internal/resv/machine.go`:

<!-- edit: internal/resv/machine.go -->
~~~go

// Reply is what the client is told. A retry gets the same Reply.
type Reply struct {
~~~

Replace it with:

~~~go

// Reply is what the client is told.
type Reply struct {
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
	svc      *orders.Service
	receipts map[string]Reply // request ID -> the first reply
	applied  int              // the last log index applied
}
~~~

Replace it with:

~~~go
	svc      *orders.Service
	receipts map[string]receipt // request ID -> how it went
	applied  int                // the last log index applied
}
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
func New(child *inv.Client, ttl int64) *Machine {
	m := &Machine{child: child, receipts: map[string]Reply{}}
	m.svc = orders.NewService(child, func() int64 { return m.now }, ttl)
~~~

Replace it with:

~~~go
func New(child *inv.Client, ttl int64) *Machine {
	m := &Machine{child: child, receipts: map[string]receipt{}}
	m.svc = orders.NewService(child, func() int64 { return m.now }, ttl)
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
	if previous, seen := m.receipts[r.ID]; seen {
		return previous, nil
	}
~~~

Replace it with:

~~~go
	if previous, seen := m.receipts[r.ID]; seen {
		return m.reply(previous), nil
	}
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
	}
	reply := Reply{}
	if err != nil {
		reply.Error = err.Error()
	}
	if id == "" {
		id = r.Order
	}
	if o, ok := m.svc.Lookup(id); ok {
		reply.Order = &o
	}
	m.receipts[r.ID] = reply
	return reply, nil
}
~~~

Replace it with:

~~~go
	}
	rc := receipt{Order: id}
	if id == "" {
		rc.Order = r.Order
	}
	if err != nil {
		rc.Error = err.Error()
	}
	m.receipts[r.ID] = rc
	return m.reply(rc), nil
}

// receipt remembers how a request went: its order and its error, if any.
// It doesn't copy the order: a retry learns the first outcome and where the
// order stands now.
type receipt struct {
	Order string `json:"o,omitempty"`
	Error string `json:"e,omitempty"`
}

func (m *Machine) reply(rc receipt) Reply {
	r := Reply{Error: rc.Error}
	if o, ok := m.svc.Lookup(rc.Order); ok {
		r.Order = &o
	}
	return r
}
~~~

In `internal/resv/checkpoint.go`:

<!-- edit: internal/resv/checkpoint.go -->
~~~go
	Applied  int
	Receipts map[string]Reply
	Orders   orders.Image
~~~

Replace it with:

~~~go
	Applied  int
	Receipts map[string]receipt
	Orders   orders.Image
~~~

<!-- edit: internal/resv/checkpoint.go -->
~~~go
	if m.receipts == nil {
		m.receipts = map[string]Reply{}
	}
~~~

Replace it with:

~~~go
	if m.receipts == nil {
		m.receipts = map[string]receipt{}
	}
~~~

The test can now check what a retry from before the checkpoint gets. In `internal/resv/checkpoint_test.go`:

<!-- edit: internal/resv/checkpoint_test.go -->
~~~go
		t.Fatal("the restored machine diverged")
	}
}
~~~

Replace it with:

~~~go
		t.Fatal("the restored machine diverged")
	}
	// r2 again, from before the checkpoint: it held then, and o1 has been
	// ticketed since.
	retry, _ := c.Apply(len(log)+1, 3_000, log[3].req)
	if retry.Error != "" || retry.Order == nil || retry.Order.State != "ticketed" {
		t.Fatalf("a retry from before the checkpoint got %+v", retry)
	}
}
~~~

</details>

~~~bash
go test -race -count=1 ./internal/resv
go build -o bin/ckptcost ./cmd/ckptcost
for a in "1 2000" "1 8000" "3 24000"; do INV_BIN=inventory/target/release/inv bin/ckptcost $a; echo; done
~~~

<!-- run: INV_BIN=$PWD/inventory/target/debug/inv go test -race -count=1 ./internal/resv && go build -o bin/ckptcost ./cmd/ckptcost && INV_BIN=inventory/target/release/inv bin/ckptcost 1 2000 -->

~~~text
1 days, 274 flights, 6218 entries: 1944 of 2000 bookings ticketed
checkpoint: inventory.json 342040 bytes + orders.json 580343 bytes = 0.92 MB, 148 bytes per entry, written and synced in 54ms
restore: verified and loaded in 36ms, digests match: true
the snapshot limit is 131072 bytes: this state is 7 times that

1 days, 274 flights, 19870 entries: 6242 of 6677 bookings ticketed
checkpoint: inventory.json 1063057 bytes + orders.json 1946936 bytes = 3.01 MB, 151 bytes per entry, written and synced in 131ms
restore: verified and loaded in 97ms, digests match: true
the snapshot limit is 131072 bytes: this state is 23 times that

3 days, 868 flights, 71478 entries: 22610 of 24000 bookings ticketed
checkpoint: inventory.json 3864611 bytes + orders.json 7180852 bytes = 11.05 MB, 155 bytes per entry, written and synced in 468ms
restore: verified and loaded in 385ms, digests match: true
the snapshot limit is 131072 bytes: this state is 84 times that
~~~

Half the size at every scale, about 150 bytes per entry, and writes and restores faster to match. The inventory file didn't change; `orders.json` went from 4.9 MB to 1.9 MB for one full day. Run the lab again and the retried hold now answers `ticketed`:

<!-- run: go build -race -o bin/metad ./cmd/metad && RESCTL=$PWD/bin/resctl python3 -B lab/reservations.py checkpoints bin/metad $PWD/klog/target/debug/metad-wal $PWD/inventory/target/debug/inv day.csv -->

~~~text
loaded 274 legs
booked o1 through leader 2; the retried hold answered ticketed
peer 1: applied 279, digest 7a70f4fcf873b40a-d0ea3c45de462ebc
peer 2: applied 279, digest 7a70f4fcf873b40a-d0ea3c45de462ebc
peer 3: applied 279, digest 7a70f4fcf873b40a-d0ea3c45de462ebc
peer 3: {"applied":279,"order":{"ID":"o1","Segments":[{"Leg":"F0001","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1],"Seats":null,"Deadline":1798135241800}}
fetched peer=3 index=320 from=2 bytes=39901 in=28ms
peer 1: applied 354, digest a436474d8b7fa03a-4488871b433f5b19
peer 2: applied 354, digest a436474d8b7fa03a-4488871b433f5b19
peer 3: applied 354, digest a436474d8b7fa03a-4488871b433f5b19
checkpoint 320: identical on all three peers {'inventory.json': 'a6cc5ce7f4a3d3fa', 'orders.json': 'bf410639c00cb078'}
restored peer=3 checkpoint=320
after restart: all three at applied 369, digest 8c9ca71f6ee2e178-e13b08c4d0b75368
~~~

### Step 10: Record the decision

You chose how the state gets to a follower that fell behind, and you changed what a retry is told. Both will surprise the next person to read this code. Write them down in an architecture decision record, `ADR.md`, in the workspace root: the context, the decision, and what follows from it.

<details>
<summary>Implementation</summary>

Create `ADR.md`:

<!-- file: ADR.md -->
~~~markdown
# Reservation state lives in checkpoint files, not in the Raft snapshot

## Context

The Raft snapshot travels as one peer message and is saved as one WAL record. Storage 02 capped it at 128 KiB (`raft.MaxSnapshotBytes`). The reservation state is far bigger: one day of 1,944 tickets checkpoints to 0.92 MB, and three days of 22,610 tickets to 11 MB. A follower that falls behind a compaction must still get all of it.

## Decision

Each peer writes its own reservation state to checkpoint files when it compacts: the inventory child's `inventory.json` and the Go side's `orders.json`, both synced before the snapshot that names them. The Raft snapshot carries only a manifest: the index, and each file's name, size and SHA-256. A follower that receives a snapshot fetches the named files from the sender in 256 KiB chunks, verifies every byte against the manifest, and only then lets Raft install the snapshot. A peer keeps its current checkpoint and the one before, which a follower may still be fetching.

Receipts store the order ID and the first error, not a copy of the order. A retry learns its first outcome and where the order stands now.

## Consequences

- The snapshot stays a few hundred bytes however many seats are sold. The state's size is bounded by disk, and its transfer by the chunk loop, not by a message cap.
- Two peers at the same index write byte-identical files, so the manifest from one peer verifies files from another.
- A corrupted or truncated checkpoint is refused, not restored. The follower drops the snapshot and the leader resends it.
- Writing a checkpoint blocks the peer's event loop: 54 ms for one day, 468 ms for three. A background checkpoint would need copy-on-write state.
~~~

</details>

## Check it

- [ ] The Rust round-trip test passes, and fails at seed 1 without the `due` rebuild
- [ ] `TestCheckpointRestores` passes, and fails without `Verify`
- [ ] `checkpoints` shows a fetch, three equal digests, identical files at the same index, and a restart from a local checkpoint
- [ ] You measured the checkpoint before and after compacting receipts, and can say what took the space
- [ ] `ADR.md` records the decision and its consequences

## If it goes wrong

| Symptom | Likely cause | Fix |
|---|---|---|
| `checkpoint N doesn't match its manifest` on a real install | Two peers wrote different bytes at the same index: something in the image depends on more than the log | Diff the two `orders.json` files; look for a map that isn't sorted, or a time that isn't the entry's |
| `fetch failed ... peer answered 404` in a follower's log | The sender pruned that checkpoint before the follower finished | It retries with the next snapshot; if it never succeeds, keep more than two checkpoints |
| The restarted peer exits with `restore checkpoint N` | The checkpoint directory was deleted or is from another run | Start the peer with an empty WAL and checkpoint directory, or put the files back |
| `the snapshot limit is ...` but the lab never installs | Too few entries for a snapshot past the cut-off follower | The lab compacts every 64 entries; check `-snapshot-every` reached the peers |
