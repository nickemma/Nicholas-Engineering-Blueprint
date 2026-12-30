# 04 Forget on purpose

> Storage engines track: A log and its readers · Time: ~8 h · Builds on: 03, [Storage 03](../../03-rust-storage-engine/README.md)

## The problem

A log that only grows fills every disk. So it has to forget, and there are two honest ways to do it.

If the records are **events**, like "tenant 7 used 3 GPU seconds", old ones stop being interesting. After a week, everybody who wanted them has read them. Delete from the front.

If the records are **facts about a key**, like "tenant 7 has a limit of 40", age says nothing. The limit was set a year ago, and it's still true. But all the limits before it are not. Here you delete what has been said again since. A log cleaned like this is a table that you can replay, and lesson 06 keeps its own data in one.

Both are easy to do. It's hard to do them *while others are reading*, and to be right about a reader who comes back late.

## The mental model

~~~text
 delete:   [ 0 … ][ 150 … ][ 300 … ][ 450 … ]      whole files, from the front
             ✗       ✗                              offset 0 is gone, for everyone

 compact:  0 ada=17   1 ada   2 ben=4   3 ben=5   4 cat=1   5 cat=2
              ✗        ?         ✗         ✓         ✗         ✓
                     tombstone: "ada is gone"
~~~

| Term | Meaning here |
|---|---|
| **Retention** | How long, or how much, a log keeps |
| **Compaction** | Keeping only the last record of every key |
| **Start** | The offset of the oldest record that's still there. It moves to the right, like the end does |
| **Cleaner** | The thread that does either one |

Offsets don't change. After compaction, record 5 is still record 5, and there's no 4. A reader that asks for 4 gets the next one that exists.

## The pattern

**Write the new one beside the old one, then swap the name.** You know it from the storage engine. A sealed segment never changes, so the cleaner can read it without a lock for as long as it likes. The result goes into a new file, and one `rename` puts it in place.

And a file that's deleted isn't gone while somebody has it open. The *name* goes, and the contents follow when the last one closes it. That answers the question from lesson 03: a `Chunk` holds the file open, so `sendfile` can finish from a file that no directory knows any more.

## Build it

### Step 1: Segments that can go

<!-- edit: stream/src/segment.rs -->
~~~rust

    /// Calls `each` for every batch from the one with `offset` on, until it says false.
~~~

Replace it with:

~~~rust

    /// When the log got its last batch. Zero if it has none.
    pub fn newest(&self) -> io::Result<u64> {
        let (mut time, near) = (0, self.index.last().map_or(self.base, |&(known, _)| known));
        self.read(near, |found| {
            time = found.batch.time;
            true
        })?;
        Ok(time)
    }

    /// An empty segment that can take the place of this one, once it's filled.
    pub fn successor(&self) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        let options = options.read(true).write(true).create(true).truncate(true);
        Ok(Self {
            base: self.base,
            next: self.base,
            size: 0,
            safe: 0,
            file: Arc::new(options.open(self.path.with_extension("new"))?),
            path: self.path.clone(),
            index: Vec::new(),
        })
    }

    /// Puts a synced successor in its place. Whoever still reads the old file can finish.
    pub fn take_place(&mut self) -> io::Result<()> {
        assert_eq!(self.safe, self.size, "not synced yet");
        remove(&self.index_path())?; // It speaks about the old file.
        fs::rename(self.path.with_extension("new"), &self.path)?;
        self.sync_directory()?;
        self.save_index()
    }

    pub fn delete(&self) -> io::Result<()> {
        remove(&self.index_path())?;
        remove(&self.path)?;
        self.sync_directory()
    }

    fn sync_directory(&self) -> io::Result<()> {
        File::open(self.path.parent().expect("a directory"))?.sync_all()
    }

    /// Calls `each` for every batch from the one with `offset` on, until it says false.
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust

/// Remembers this place if it's far enough from the last one.
~~~

Replace it with:

~~~rust

/// It's no error if there is no such file.
fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Remembers this place if it's far enough from the last one.
~~~

- **`delete`** removes the index first, and then syncs the directory. The sync isn't about the space. If two files are deleted and only the second deletion reaches the disk before a crash, the log has a hole in it.
- **`successor`** and **`take_place`** are the two halves of the swap. The index goes before the rename, because it speaks about the old file. If a crash comes in between, `open` finds a segment without an index and builds a new one. That's the case from lesson 01.
- **`newest`** needs the time of the last batch. The index leads close to it, so it reads 4 KB and not 64 MB.

### Step 2: Know the start

The sealed segments and the last one now have different lives: the cleaner shares the former, and only the writer touches the latter. The types should say so. Replace `log.rs`:

<!-- file: stream/src/log.rs -->
~~~rust
//! A log in a directory. Every record has a number, its offset, and keeps it forever.

use std::{
    fs::{self, File},
    io, mem,
    path::{Path, PathBuf},
    sync::Arc,
};

use klog::record;

use crate::{
    batch::{self, Batch},
    segment::Segment,
};

#[derive(Clone, Copy)]
pub struct Config {
    /// Start a new file when this one has reached so many bytes.
    pub segment: u64,
    /// Put a place into the index every so many bytes.
    pub spacing: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            segment: 64 << 20,
            spacing: 4096,
        }
    }
}

/// A piece of a file with batches in it. The last one can be cut off.
pub struct Chunk {
    pub file: Arc<File>,
    pub place: u64,
    pub length: u64,
}

pub struct Log {
    dir: PathBuf,
    config: Config,
    /// In order. Shared, because the cleaner reads them without holding the log.
    sealed: Vec<Arc<Segment>>,
    /// The only one that grows.
    last: Segment,
    /// A write or a sync failed, so nobody knows how the last file ends.
    failed: bool,
    /// Locked as long as the log is open, so that nobody else writes.
    _lock: File,
}

impl Log {
    pub fn open(dir: impl Into<PathBuf>, config: Config) -> io::Result<Self> {
        let dir = dir.into();
        fs::create_dir_all(&dir)?;
        let lock = File::create(dir.join("lock"))?;
        lock.try_lock()
            .map_err(|_| io::Error::other(format!("{} is in use", dir.display())))?;

        let files = segment_files(&dir)?;
        let mut sealed = Vec::new();
        for pair in files.windows(2) {
            let ((base, path), (next, _)) = (&pair[0], &pair[1]);
            let segment = Segment::open_sealed(path, *base, *next, config.spacing)?;
            sealed.push(Arc::new(segment));
        }
        let last = match files.last() {
            Some((base, path)) => Segment::open_last(path, *base, config.spacing)?,
            None => Segment::create(&dir, 0)?,
        };
        Ok(Self {
            dir,
            config,
            sealed,
            last,
            failed: false,
            _lock: lock,
        })
    }

    /// Writes a batch and returns its first offset. It's safe only after the next `sync`.
    /// A batch that makes no sense is refused, and the log is as good as before.
    pub fn append(&mut self, batch: &mut [u8], time: u64) -> io::Result<u64> {
        let refused = |why| io::Error::new(io::ErrorKind::InvalidInput, why);
        let count = Batch::parse(batch).map_err(refused)?.count;
        let first = self.end();
        batch::stamp(batch, first, time);
        let header = record::encode_header(batch).map_err(|_| refused("a batch over 1 MB"))?;
        let frame = [&header, &*batch].concat();
        self.guarded(|log| {
            if log.last.size >= log.config.segment {
                log.last.seal()?;
                let next = Segment::create(&log.dir, log.end())?;
                log.sealed.push(Arc::new(mem::replace(&mut log.last, next)));
            }
            let next = first + u64::from(count);
            log.last.append(&frame, next, log.config.spacing)
        })?;
        Ok(first)
    }

    pub fn sync(&mut self) -> io::Result<()> {
        self.guarded(|log| log.last.sync())
    }

    /// The file that needs a sync, and its size. With these, somebody can sync it while
    /// others read the log, and then report with `synced`.
    pub fn tail(&self) -> (Arc<File>, u64) {
        (self.last.file.clone(), self.last.size)
    }

    pub fn synced(&mut self, size: u64, result: io::Result<()>) -> io::Result<()> {
        self.guarded(|log| {
            result?;
            log.last.safe = size;
            Ok(())
        })
    }

    /// After one failure every later call is refused, until the log is opened again and
    /// recovery has looked at what is really in the file.
    fn guarded<T>(&mut self, work: impl FnOnce(&mut Self) -> io::Result<T>) -> io::Result<T> {
        if self.failed {
            return Err(io::Error::other(
                "an earlier write failed: open the log again",
            ));
        }
        let result = work(self);
        self.failed = result.is_err();
        result
    }

    /// Whole batches, from the one with `offset` on: at least one if there is one, and then
    /// as many as fit into `most` bytes. The first can start before `offset`.
    pub fn read(&self, offset: u64, most: usize) -> io::Result<Vec<Vec<u8>>> {
        self.exists(offset)?;
        let after = self.sealed.partition_point(|s| s.next <= offset);
        let sealed = self.sealed[after..].iter().map(|segment| &**segment);
        let (mut batches, mut size, mut full) = (Vec::new(), 0, false);
        for segment in sealed.chain([&self.last]) {
            segment.read(offset, |found| {
                size += found.bytes.len();
                full = size > most && !batches.is_empty();
                if !full {
                    batches.push(found.bytes.to_vec());
                }
                !full
            })?;
            if full {
                break;
            }
        }
        Ok(batches)
    }

    /// Where readers find the batch with `offset`, and about `most` bytes from there on.
    /// None if it isn't safe yet.
    pub fn locate(&self, offset: u64, most: u64) -> io::Result<Option<Chunk>> {
        self.exists(offset)?;
        let after = self.sealed.partition_point(|s| s.next <= offset);
        let segment = self.sealed.get(after).map_or(&self.last, |s| &**s);
        let Some((place, first)) = segment.find(offset)? else {
            return Ok(None);
        };
        if place + first > segment.safe {
            return Ok(None);
        }
        // Even if the first batch is larger than `most`: half of it helps nobody.
        let length = most.max(first).min(segment.safe - place);
        Ok(Some(Chunk {
            file: segment.file.clone(),
            place,
            length,
        }))
    }

    /// Deletes the oldest segments: those that got nothing since `time`, and those that make
    /// the log larger than `most` bytes. The last segment stays in any case.
    pub fn forget(&mut self, time: u64, most: u64) -> io::Result<()> {
        self.guarded(|log| {
            while let Some(oldest) = log.sealed.first()
                && (oldest.newest()? < time || log.size() > most)
            {
                // One at a time, and from the front. A crash must not leave a hole.
                oldest.delete()?;
                log.sealed.remove(0);
            }
            Ok(())
        })
    }

    pub fn sealed(&self) -> &[Arc<Segment>] {
        &self.sealed
    }

    /// Puts a rewritten segment in the place of the one with the same first offset.
    pub fn replace(&mut self, mut new: Segment) -> io::Result<()> {
        self.guarded(|log| {
            let old = log.sealed.iter_mut().find(|old| old.base == new.base);
            let old = old.ok_or(io::Error::other("the segment to replace is gone"))?;
            new.take_place()?;
            *old = Arc::new(new);
            Ok(())
        })
    }

    fn exists(&self, offset: u64) -> io::Result<()> {
        let start = self.start();
        if offset < start {
            let why = format!("offset {offset} is gone, the log starts at {start}");
            return Err(io::Error::new(io::ErrorKind::InvalidInput, why));
        }
        Ok(())
    }

    /// The offset of the oldest record that's still there.
    pub fn start(&self) -> u64 {
        self.sealed.first().map_or(self.last.base, |s| s.base)
    }

    /// The offset the next record will get.
    pub fn end(&self) -> u64 {
        self.last.next
    }

    pub fn segments(&self) -> usize {
        self.sealed.len() + 1
    }

    pub fn size(&self) -> u64 {
        self.sealed.iter().map(|s| s.size).sum::<u64>() + self.last.size
    }
}

/// The segments' first offsets and paths, in order.
fn segment_files(dir: &Path) -> io::Result<Vec<(u64, PathBuf)>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        let base = path
            .file_stem()
            .and_then(|name| name.to_str()?.parse().ok());
        if let (Some(base), Some("log")) = (base, path.extension().and_then(|e| e.to_str())) {
            files.push((base, path));
        }
    }
    files.sort();
    Ok(files)
}
~~~

New are `forget`, `replace`, `start` and `exists`. The last one matters most to users. A reader that asks for something deleted could just get the oldest record that's left, and nobody would notice that a part is missing. So it's an *error*, and it says where the log starts. Whoever wants to go on from there has to decide it.

### Step 3: Compact

A batch can lose some of its records, or all of them:

<!-- edit: stream/src/batch.rs -->
~~~rust
    for (delta, record) in records.iter().enumerate() {
        let length = record.value.map_or(NO_VALUE, |value| value.len() as u32);
        for number in [delta as u32, record.key.len() as u32, length] {
            bytes.extend_from_slice(&number.to_le_bytes());
        }
        bytes.extend_from_slice(record.key);
        bytes.extend_from_slice(record.value.unwrap_or_default());
    }
    bytes
}
~~~

Replace it with:

~~~rust
    for (delta, record) in records.iter().enumerate() {
        push(&mut bytes, delta as u32, record);
    }
    bytes
}

fn push(bytes: &mut Vec<u8>, delta: u32, record: &Record) {
    let length = record.value.map_or(NO_VALUE, |value| value.len() as u32);
    for number in [delta, record.key.len() as u32, length] {
        bytes.extend_from_slice(&number.to_le_bytes());
    }
    bytes.extend_from_slice(record.key);
    bytes.extend_from_slice(record.value.unwrap_or_default());
}
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust
    batch[8..16].copy_from_slice(&time.to_le_bytes());
}
~~~

Replace it with:

~~~rust
    batch[8..16].copy_from_slice(&time.to_le_bytes());
}

/// The same batch with only the records that `keep` wants. They keep their offsets.
pub(crate) fn thin(batch: &Batch, keep: impl Fn(u64, &Record) -> bool) -> Vec<u8> {
    let mut bytes = pack(batch.producer, batch.sequence, &[]);
    for (offset, record) in batch.records().filter(|(offset, r)| keep(*offset, r)) {
        push(&mut bytes, (offset - batch.first) as u32, &record);
    }
    stamp(&mut bytes, batch.first, batch.time);
    stretch(&mut bytes, batch.next());
    bytes
}

/// Lets a batch take all the offsets up to `next`.
pub(crate) fn stretch(batch: &mut [u8], next: u64) {
    let first = u64::from_le_bytes(batch[..8].try_into().unwrap());
    batch[32..36].copy_from_slice(&((next - first) as u32).to_le_bytes());
}
~~~

What becomes of an empty batch? If it disappears, its offsets are missing in the file, and the check "this is the batch that belongs here" would have to go. That check has caught real mistakes. So the batch *before* it takes its offsets over: `stretch`. There's never a gap, and recovery and the client stay exactly as strict as they were.

<!-- file: stream/src/cleaner.rs -->
~~~rust
//! Keeps a log from growing forever: deletes what is old, or what has been said again since.

use std::{collections::HashMap, io, sync::Arc};

use klog::record;

use crate::{
    batch::{self, Batch, Record},
    reader::{Reader, Shared},
    segment::Segment,
};

#[derive(Clone, Copy, Debug)]
pub enum Rules {
    /// Delete segments after `age` milliseconds, or when the log is over `size` bytes.
    Delete { age: u64, size: u64 },
    /// Keep the last record of every key. Forget tombstones after `tombstones` milliseconds.
    Compact { tombstones: u64 },
}

pub struct Cleaner {
    shared: Arc<Shared>,
    rules: Rules,
    /// How large the sealed segments were after the last compaction.
    compacted: u64,
}

impl Cleaner {
    pub fn new(reader: &Reader, rules: Rules) -> Self {
        Self {
            shared: reader.0.clone(),
            rules,
            compacted: 0,
        }
    }

    /// Does what the rules say. Returns the log's size before and after.
    pub fn pass(&mut self, now: u64) -> io::Result<(u64, u64)> {
        let mut log = self.shared.lock();
        let before = log.size();
        match self.rules {
            Rules::Delete { age, size } => log.forget(now.saturating_sub(age), size)?,
            Rules::Compact { tombstones } => {
                let sealed = log.sealed().to_vec();
                drop(log);
                // If we did it each time a segment is sealed, a long log would be read again
                // and again for a little gain. So we wait until it has doubled.
                if size(&sealed) > 2 * self.compacted {
                    let since = now.saturating_sub(tombstones);
                    sweep(&sealed, since, |new| self.shared.lock().replace(new))?;
                    self.compacted = size(self.shared.lock().sealed());
                }
                log = self.shared.lock();
            }
        }
        Ok((before, log.size()))
    }
}

fn size(segments: &[Arc<Segment>]) -> u64 {
    segments.iter().map(|segment| segment.size).sum()
}

/// Compacts segment after segment. `replace` gets each new one that differs from the old.
/// Tombstones from before `since` go as well.
pub fn sweep(
    sealed: &[Arc<Segment>],
    since: u64,
    mut replace: impl FnMut(Segment) -> io::Result<()>,
) -> io::Result<()> {
    let newest = newest_offsets(sealed)?;
    // Oldest first, so that a value is gone before the tombstone that comes after it.
    for segment in sealed {
        if let Some(new) = compact(segment, &newest, since)? {
            replace(new)?;
        }
    }
    Ok(())
}

/// The offset of the last record of each key. Only from sealed segments, which are safe:
/// an old record can't go because of a new one that a crash may take back.
fn newest_offsets(sealed: &[Arc<Segment>]) -> io::Result<HashMap<Vec<u8>, u64>> {
    let mut newest = HashMap::new();
    for segment in sealed {
        segment.read(segment.base, |found| {
            for (offset, record) in found.batch.records() {
                match newest.get_mut(record.key) {
                    Some(known) => *known = offset,
                    None => _ = newest.insert(record.key.to_vec(), offset),
                }
            }
            true
        })?;
    }
    Ok(newest)
}

/// Writes a segment with only the records that are still needed. None if all of them are.
fn compact(
    old: &Segment,
    newest: &HashMap<Vec<u8>, u64>,
    since: u64,
) -> io::Result<Option<Segment>> {
    let needed = |time: u64, offset: u64, record: &Record| {
        newest.get(record.key) == Some(&offset) && (record.value.is_some() || time >= since)
    };
    let mut all = true;
    old.read(old.base, |found| {
        let time = found.batch.time;
        all = found.batch.records().all(|(at, r)| needed(time, at, &r));
        all
    })?;
    if all {
        return Ok(None);
    }

    let mut new = old.successor()?;
    let mut result = Ok(());
    // The last batch isn't written yet, because it may have to stretch.
    let mut last: Option<Vec<u8>> = None;
    old.read(old.base, |found| {
        let time = found.batch.time;
        let bytes = batch::thin(&found.batch, |at, r| needed(time, at, r));
        let empty = found.batch.records().all(|(at, r)| !needed(time, at, &r));
        match &mut last {
            // Nobody misses an empty batch, but its offsets have to belong to someone.
            Some(last) if empty => batch::stretch(last, found.batch.next()),
            _ => {
                if let Some(last) = last.replace(bytes) {
                    result = write(&mut new, &last);
                }
            }
        }
        result.is_ok()
    })?;
    result?;
    if let Some(last) = last {
        write(&mut new, &last)?;
    }
    new.sync()?; // Here it holds up nobody.
    Ok(Some(new))
}

fn write(segment: &mut Segment, bytes: &[u8]) -> io::Result<()> {
    let header = record::encode_header(bytes).map_err(io::Error::other)?;
    let next = Batch::header(bytes).expect("we packed it").next();
    segment.append(&[&header, bytes].concat(), next, 4096)
}
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod batch;
pub mod client;
~~~

Replace it with:

~~~rust
pub mod batch;
pub mod cleaner;
pub mod client;
~~~

Four decisions are hidden in there:

- **Only sealed segments count.** Say the last segment has a newer record for `ada`, and it isn't synced yet. If the old one goes because of it and then the power fails, both are lost.
- **Oldest first.** You'll break this one.
- **Tombstones stay for a while**, even if they're the last word on their key. You'll break this one too.
- **Not every time.** Each pass reads all sealed segments. With one pass per new segment, a log of a hundred segments would be read a hundred times over. `pass` waits until the log has doubled, as a `Vec` does before it moves. The cost for each record then stays the same, however long the log gets.

The map needs memory for every key. Kafka stores a 16-byte hash instead of the key, and accepts that it has to work in portions if even those don't fit.

### Step 4: Test it

<!-- file: stream/tests/clean.rs -->
~~~rust
use std::{collections::BTreeMap, fs, io, os::unix::fs::FileExt, path::PathBuf};

use stream::{
    batch::{Batch, Record, pack},
    cleaner::{Cleaner, Rules, sweep},
    log::{Config, Log},
    writer::Writer,
};

const SMALL: Config = Config {
    segment: 1000,
    spacing: 200,
};

fn dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("stream-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

/// Batches of one to four records about forty keys. Every fourth record is a tombstone.
/// Batch `n` arrives at time `n`.
fn fill(log: &mut Log, batches: u64) {
    let mut random = 7u64;
    for n in 0..batches {
        let mut parts = Vec::new();
        for _ in 0..=n % 4 {
            random = random
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            let (key, gone) = (random >> 32, random >> 60 < 4);
            parts.push((format!("key {}", key % 40), gone, format!("value {n}")));
        }
        let records: Vec<_> = parts
            .iter()
            .map(|(key, gone, value)| Record {
                key: key.as_bytes(),
                value: (!gone).then_some(value.as_bytes()),
            })
            .collect();
        log.append(&mut pack(0, 0, &records), n).unwrap();
    }
    log.sync().unwrap();
}

type Table = BTreeMap<String, String>;

fn check(found: &Table, expected: &Table, when: &str) {
    for key in expected.keys().chain(found.keys()) {
        assert_eq!(found.get(key), expected.get(key), "{key}, {when}");
    }
}

/// Goes on reading at `offset`, up to `end`, and does what the records say.
fn follow(log: &Log, mut offset: u64, end: u64, table: &mut Table) {
    while offset < end {
        for bytes in log.read(offset, 500).unwrap() {
            let batch = Batch::parse(&bytes).unwrap();
            let new = |&(at, _): &(u64, Record)| offset <= at && at < end;
            for (_, record) in batch.records().filter(new) {
                let text = |bytes| String::from_utf8_lossy(bytes).into_owned();
                match record.value {
                    Some(value) => table.insert(text(record.key), text(value)),
                    None => table.remove(&text(record.key)),
                };
            }
            offset = batch.next();
        }
    }
}

fn table(log: &Log) -> Table {
    let mut table = Table::new();
    follow(log, log.start(), log.end(), &mut table);
    // Without keys that are gone, these tests couldn't tell what a tombstone is good for.
    assert!((20..36).contains(&table.len()), "{} keys", table.len());
    table
}

#[test]
fn the_oldest_segments_go_first() {
    let dir = dir("forget");
    let mut log = Log::open(&dir, SMALL).unwrap();
    fill(&mut log, 100);
    let (size, end) = (log.size(), log.end());
    let chunk = log.locate(0, 1000).unwrap().unwrap();

    log.forget(0, size / 2).unwrap(); // by size
    assert!(log.size() <= size / 2);
    let start = log.start();
    assert!(start > 0);
    let error = log.read(start - 1, 1).unwrap_err().to_string();
    assert_eq!(
        error,
        format!("offset {} is gone, the log starts at {start}", start - 1)
    );

    log.forget(80, u64::MAX).unwrap(); // by time
    assert!(log.start() > start);
    let bytes = &log.read(log.start(), 1).unwrap()[0];
    let time = Batch::parse(bytes).unwrap().time;
    assert!((70..=80).contains(&time), "{time}");
    log.forget(u64::MAX, 0).unwrap();
    assert_eq!((log.segments(), log.end()), (1, end));

    // Somebody was still sending the first chunk. Its file has no name any more, but it's there.
    let mut bytes = vec![0; chunk.length as usize];
    chunk.file.read_exact_at(&mut bytes, chunk.place).unwrap();
    let (first, _) = klog::record::decode(&bytes).unwrap();
    assert_eq!(Batch::parse(first).unwrap().first, 0);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_crash_between_any_two_files_changes_no_answer() {
    let dir = dir("crash");
    let mut log = Log::open(&dir, SMALL).unwrap();
    fill(&mut log, 120);
    let (expected, end, size) = (table(&log), log.end(), log.size());
    let count = log.sealed().len();
    assert!(count > 6);
    drop(log);
    for swaps in 0..=count {
        let mut log = Log::open(&dir, SMALL).unwrap();
        let (sealed, mut left) = (log.sealed().to_vec(), swaps);
        // Tombstones go at once, which is the hardest case.
        let _ = sweep(&sealed, u64::MAX, |new| {
            if left == 0 {
                return Err(io::Error::other("crash")); // The new file stays where it is.
            }
            left -= 1;
            log.replace(new)
        });
        drop(log);
        let log = Log::open(&dir, SMALL).unwrap();
        check(
            &table(&log),
            &expected,
            &format!("after a crash at {swaps}"),
        );
        assert_eq!((log.start(), log.end()), (0, end));
    }
    let log = Log::open(&dir, SMALL).unwrap();
    assert!(log.size() < size / 2, "{} of {size} bytes", log.size());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_reader_that_was_away_hears_what_is_gone() {
    let dir = dir("away");
    let mut log = Log::open(&dir, SMALL).unwrap();
    fill(&mut log, 120);
    let (expected, end) = (table(&log), log.end());
    // What every possible reader knew when it went away.
    let known = |offset| {
        let mut table = Table::new();
        follow(&log, 0, offset, &mut table);
        table
    };
    let readers: Vec<_> = (0..end).map(|offset| (offset, known(offset))).collect();

    let (writer, thread) = Writer::start(log);
    let mut cleaner = Cleaner::new(&writer.reader(), Rules::Compact { tombstones: 1000 });
    let (before, after) = cleaner.pass(120).unwrap();
    assert!(after < before);
    drop((writer, cleaner));
    thread.join().unwrap();

    let log = Log::open(&dir, SMALL).unwrap();
    for (offset, mut table) in readers {
        follow(&log, offset, end, &mut table);
        check(&table, &expected, &format!("away since offset {offset}"));
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn cleaning_twice_changes_nothing() {
    let dir = dir("twice");
    let mut log = Log::open(&dir, SMALL).unwrap();
    fill(&mut log, 60);
    for round in 0..2 {
        let (sealed, mut changed) = (log.sealed().to_vec(), 0);
        sweep(&sealed, 0, |new| {
            changed += 1;
            log.replace(new)
        })
        .unwrap();
        assert_eq!(changed == 0, round == 1, "round {round}: {changed} files");
    }
    fs::remove_dir_all(dir).unwrap();
}
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test clean
~~~

<!-- run: cargo test --manifest-path stream/Cargo.toml -->

~~~text
test cleaning_twice_changes_nothing ... ok
test the_oldest_segments_go_first ... ok
test a_crash_between_any_two_files_changes_no_answer ... ok
test a_reader_that_was_away_hears_what_is_gone ... ok
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.79s
~~~

- **The crash test** stops the cleaner after 0 files, then after one, and so on. After each stop it opens the log again and builds the table from it. The table must always be the same, because compaction must not change any answer.
- **The other one** imagines a reader for *every* offset, who knew everything up to there and then went away. It comes back after the cleaning, reads the rest, and must end with the right table.

Look at the assertion in `table`. The first version of these tests used 12 keys, and passed. It also passed with both of the bugs that you'll put in below. By chance, every key had a value at the end, so no tombstone mattered. A test needs a check that its data contains the hard case. And you only find that out if you break the code and look at whether the test notices.

### Step 5: Put it to work

The protocol gets a question, "where do you start?":

<!-- file: stream/src/protocol.rs -->
~~~rust
//! What client and server say to each other. Every message is one of klog's frames.

use std::io::{self, Read, Write};

use klog::record::{self, HEADER_LEN, MAX_PAYLOAD};

pub enum Request<'a> {
    /// Add this batch.
    Append(&'a [u8]),
    /// Send batches from this offset on, about `most` bytes. If there are none, wait for
    /// some, up to `wait` milliseconds.
    Fetch { offset: u64, most: u32, wait: u32 },
    /// Where does the log start?
    Start,
}

pub enum Response {
    /// The batch is safe, and this is its first offset.
    Appended(u64),
    /// After this message come so many bytes from the log, just as they are in the file.
    Data(u64),
    Start(u64),
    Failed(String),
}

impl<'a> Request<'a> {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Self::Append(batch) => [&[1], *batch].concat(),
            Self::Fetch { offset, most, wait } => {
                let mut bytes = vec![2];
                bytes.extend(offset.to_le_bytes());
                bytes.extend(most.to_le_bytes());
                bytes.extend(wait.to_le_bytes());
                bytes
            }
            Self::Start => vec![3],
        }
    }

    pub fn decode(bytes: &'a [u8]) -> Option<Self> {
        let (kind, rest) = bytes.split_first()?;
        match kind {
            1 => Some(Self::Append(rest)),
            2 if rest.len() == 16 => Some(Self::Fetch {
                offset: number(&rest[..8]),
                most: number(&rest[8..12]) as u32,
                wait: number(&rest[12..]) as u32,
            }),
            3 if rest.is_empty() => Some(Self::Start),
            _ => None,
        }
    }
}

impl Response {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Self::Appended(offset) => [&[1], &offset.to_le_bytes()[..]].concat(),
            Self::Data(length) => [&[2], &length.to_le_bytes()[..]].concat(),
            Self::Start(offset) => [&[3], &offset.to_le_bytes()[..]].concat(),
            Self::Failed(why) => [&[0], why.as_bytes()].concat(),
        }
    }

    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let (kind, rest) = bytes.split_first()?;
        match kind {
            0 => Some(Self::Failed(String::from_utf8_lossy(rest).into())),
            1 if rest.len() == 8 => Some(Self::Appended(number(rest))),
            2 if rest.len() == 8 => Some(Self::Data(number(rest))),
            3 if rest.len() == 8 => Some(Self::Start(number(rest))),
            _ => None,
        }
    }
}

fn number(bytes: &[u8]) -> u64 {
    bytes
        .iter()
        .rev()
        .fold(0, |n, byte| n << 8 | u64::from(*byte))
}

pub fn send(mut stream: impl Write, message: &[u8]) -> io::Result<()> {
    let header = record::encode_header(message).map_err(io::Error::other)?;
    stream.write_all(&[&header, message].concat())
}

/// The next message, or None if the other side has hung up between two messages.
pub fn receive(mut stream: impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut frame = vec![0; HEADER_LEN];
    if stream.read(&mut frame[..1])? == 0 {
        return Ok(None);
    }
    stream.read_exact(&mut frame[1..])?;
    let length = number(&frame[..4]) as usize;
    if length > MAX_PAYLOAD {
        return Err(wrong("a message over 1 MB"));
    }
    frame.resize(HEADER_LEN + length, 0);
    stream.read_exact(&mut frame[HEADER_LEN..])?;
    let (message, _) = record::decode(&frame).map_err(|error| wrong(&error.to_string()))?;
    Ok(Some(message.to_vec()))
}

pub fn wrong(why: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, why)
}
~~~

<!-- edit: stream/src/reader.rs -->
~~~rust
impl Reader {
    /// Where the batch with `offset` is, and what follows it, about `most` bytes. If there's
~~~

Replace it with:

~~~rust
impl Reader {
    /// The offset of the oldest record that's still there.
    pub fn start(&self) -> u64 {
        self.0.lock().start()
    }

    /// Where the batch with `offset` is, and what follows it, about `most` bytes. If there's
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
            Request::Append(batch) => writer.append(batch.to_vec()).map(Response::Appended),
            Request::Fetch { offset, most, wait } => {
~~~

Replace it with:

~~~rust
            Request::Append(batch) => writer.append(batch.to_vec()).map(Response::Appended),
            Request::Start => Ok(Response::Start(reader.start())),
            Request::Fetch { offset, most, wait } => {
~~~

<!-- edit: stream/src/client.rs -->
~~~rust
            Response::Appended(offset) => Ok(offset),
            _ => Err(protocol::wrong("an answer to another question")),
~~~

Replace it with:

~~~rust
            Response::Appended(offset) => Ok(offset),
            _ => Err(protocol::wrong("an answer to another question")),
        }
    }

    /// The offset of the oldest record that's still there.
    pub fn start(&mut self) -> io::Result<u64> {
        match self.ask(Request::Start)? {
            Response::Start(offset) => Ok(offset),
            _ => Err(protocol::wrong("an answer to another question")),
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust

fn now() -> u64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
~~~

Replace it with:

~~~rust

/// Milliseconds since 1970.
pub fn now() -> u64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
~~~

And the programs use it. `logc` understands `start` as an offset, `dump` begins there, and `logd` takes options:

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
//! logc ADDRESS follow OFFSET  and then waits for more
~~~

Replace it with:

~~~rust
//! logc ADDRESS follow OFFSET  and then waits for more
//!
//! OFFSET can be the word `start`: the oldest record that's still there.
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
        [address, how @ ("get" | "follow"), offset] => {
            let offset = offset.parse().map_err(io::Error::other)?;
            print(Client::connect(address)?, offset, how == "follow")
        }
~~~

Replace it with:

~~~rust
        [address, how @ ("get" | "follow"), offset] => {
            let mut client = Client::connect(address)?;
            let offset = match offset {
                "start" => client.start()?,
                number => number.parse().map_err(io::Error::other)?,
            };
            print(client, offset, how == "follow")
        }
~~~

<!-- edit: stream/src/bin/dump.rs -->
~~~rust
        .ok_or(io::Error::other("usage: dump DIR [OFFSET]"))?;
    let mut offset = args.next().map_or(0, |n| n.parse().expect("a number"));
    if !Path::new(&dir).is_dir() {
~~~

Replace it with:

~~~rust
        .ok_or(io::Error::other("usage: dump DIR [OFFSET]"))?;
    let offset = args.next().map(|n| n.parse().expect("a number"));
    if !Path::new(&dir).is_dir() {
~~~

<!-- edit: stream/src/bin/dump.rs -->
~~~rust
    let log = Log::open(dir, Config::default())?;
    println!("   offset  records  producer  sequence   bytes  first record");
~~~

Replace it with:

~~~rust
    let log = Log::open(dir, Config::default())?;
    let mut offset = offset.unwrap_or(log.start());
    println!("   offset  records  producer  sequence   bytes  first record");
~~~

<!-- file: stream/src/bin/logd.rs -->
~~~rust
//! logd DIR ADDRESS [NAME=NUMBER ...]: serves one log.
//!
//! segment=BYTES    start a new file at this size
//! age=MS size=BYTES    delete old segments by age, by size, or both
//! compact=MS       or keep the last record of each key, and tombstones for this long

use std::{collections::HashMap, env, io, net::TcpListener, thread, time::Duration};

use stream::{
    cleaner::{Cleaner, Rules},
    log::{Config, Log},
    server,
    writer::{Writer, now},
};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [dir, address, options @ ..] = &args[..] else {
        return Err(io::Error::other(
            "usage: logd DIR ADDRESS [NAME=NUMBER ...]",
        ));
    };
    let mut numbers = HashMap::new();
    for option in options {
        let (name, number) = option.split_once('=').unwrap_or((option, ""));
        if !["segment", "age", "size", "compact"].contains(&name) {
            return Err(io::Error::other(format!("no option {name}")));
        }
        numbers.insert(name, number.parse::<u64>().map_err(io::Error::other)?);
    }
    let mut config = Config::default();
    config.segment = *numbers.get("segment").unwrap_or(&config.segment);
    let number = |name| numbers.get(name).copied();
    let rules = match (number("compact"), number("age"), number("size")) {
        (Some(tombstones), None, None) => Some(Rules::Compact { tombstones }),
        (Some(_), ..) => return Err(io::Error::other("compact, or age and size, but not both")),
        (None, None, None) => None,
        (None, age, size) => Some(Rules::Delete {
            age: age.unwrap_or(u64::MAX),
            size: size.unwrap_or(u64::MAX),
        }),
    };
    let log = Log::open(dir, config)?;
    let listener = TcpListener::bind(address)?;
    println!("{dir} up to offset {}, on {address}", log.end());
    let (writer, _) = Writer::start(log);
    if let Some(rules) = rules {
        let mut cleaner = Cleaner::new(&writer.reader(), rules);
        thread::spawn(move || {
            loop {
                match cleaner.pass(now()) {
                    Ok((before, after)) if after < before => println!("{before} -> {after} bytes"),
                    Ok(_) => {}
                    Err(error) => eprintln!("the cleaner failed: {error}"),
                }
                thread::sleep(Duration::from_secs(1));
            }
        });
    }
    server::serve(listener, writer)
}
~~~

~~~bash
cargo build --release --bins --examples --manifest-path stream/Cargo.toml && cd stream/target/release
./logd /tmp/stream-l4 127.0.0.1:7700 segment=100 > /dev/null &
printf 'ada=17\nada\nben=4\nben=5\ncat=1\ncat=2\ndan=1\n' | ./logc 127.0.0.1:7700 put > /dev/null
./logc 127.0.0.1:7700 get start
ls -l /tmp/stream-l4 | awk '/log$/{print $5, $9}' | column -t -R1
~~~

~~~text
0: ada = 17
1: ada = (gone)
2: ben = 4
3: ben = 5
4: cat = 1
5: cat = 2
6: dan = 1
128  00000000000000000000.log
128  00000000000000000002.log
128  00000000000000000004.log
 64  00000000000000000006.log
~~~

Segments of 100 bytes are silly, but now there are four. Before you go on: which records will be left, if tombstones may stay for an hour?

Start the server again, with a cleaner:

~~~bash
kill %1; wait
./logd /tmp/stream-l4 127.0.0.1:7700 segment=100 compact=3600000 &
sleep 1; ./logc 127.0.0.1:7700 get start
~~~

~~~text
/tmp/stream-l4 up to offset 7, on 127.0.0.1:7700
448 -> 399 bytes
1: ada = (gone)
3: ben = 5
5: cat = 2
6: dan = 1
~~~

Four records, with their old numbers. `ada = (gone)` is still there, for everyone who might not know yet.

### Step 6: Measure it

Two million updates for a thousand keys. How long does a new reader need until it knows every key's value?

<!-- file: stream/examples/compact.rs -->
~~~rust
//! What a new reader has to go through to learn the last value of every key.

use std::{collections::HashMap, env, fs, io, time::Instant};

use stream::{
    batch::{Batch, Record, pack},
    cleaner::{Cleaner, Rules},
    log::{Config, Log},
    writer::Writer,
};

const RECORDS: u64 = 2_000_000;
const KEYS: u64 = 1000;

fn main() -> io::Result<()> {
    let dir = env::temp_dir().join("stream-compact");
    let _ = fs::remove_dir_all(&dir);
    let config = Config {
        segment: 16 << 20,
        ..Config::default()
    };
    let mut log = Log::open(&dir, config)?;
    for first in (0..RECORDS).step_by(100) {
        let pairs: Vec<_> = (first..first + 100)
            .map(|n| (format!("tenant-{}", n * 7919 % KEYS), format!("{n:080}")))
            .collect();
        let records = pairs.iter().map(|(key, value)| Record {
            key: key.as_bytes(),
            value: Some(value.as_bytes()),
        });
        log.append(&mut pack(0, 0, &records.collect::<Vec<_>>()), first)?;
    }
    log.sync()?;
    report("before", &log)?;

    let (writer, thread) = Writer::start(log);
    let started = Instant::now();
    Cleaner::new(&writer.reader(), Rules::Compact { tombstones: 0 }).pass(RECORDS)?;
    println!("compacted in {:.1?}", started.elapsed());
    drop(writer);
    thread.join().expect("the writer's thread");

    report("after", &Log::open(&dir, config)?)?;
    fs::remove_dir_all(&dir)
}

fn report(when: &str, log: &Log) -> io::Result<()> {
    let started = Instant::now();
    let (mut table, mut records, mut offset) = (HashMap::new(), 0, log.start());
    while offset < log.end() {
        for bytes in log.read(offset, 1 << 20)? {
            let batch = Batch::parse(&bytes).map_err(io::Error::other)?;
            for (_, record) in batch.records() {
                table.insert(record.key.to_vec(), record.value.map(<[u8]>::to_vec));
                records += 1;
            }
            offset = batch.next();
        }
    }
    println!(
        "{when:<7} {:>4} MB in {} files, {records:>7} records, {} keys, read in {:.1?}",
        log.size() >> 20,
        log.segments(),
        table.len(),
        started.elapsed(),
    );
    Ok(())
}
~~~

~~~bash
kill %1; wait; rm -r /tmp/stream-l4
cargo run --quiet --release --example compact --manifest-path ../../Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo run --quiet --release --example compact --manifest-path stream/Cargo.toml -->

~~~text
before   195 MB in 13 files, 2000000 records, 1000 keys, read in 1.0s
compacted in 1.9s
after      3 MB in 13 files,   34200 records, 1000 keys, read in 17.8ms
~~~

From 195 MB to 3, and from a second to 18 milliseconds. The cleaner itself needed about as long as two readers.

There are only 1,000 keys. Why are 34,200 records left?

<details>
<summary>Answer</summary>

The last segment isn't sealed, and nobody touches it. It has 33,200 records, and the twelve sealed ones together have the last 1,000. That's the usual picture: a compacted log has a clean part, and a tail that's still dirty. A reader can't rely on seeing each key only once. It can only rely on the last record being the right one.

</details>

## Break it

**Drop tombstones at once.** This isn't a change in the code but a careless setting: `compact=0`. Do Step 5 again with it, and look at two readers. The first one is new and reads from the start. The second one read offset 0 before, and now goes on at 1:

~~~bash
./logc 127.0.0.1:7700 get start
./logc 127.0.0.1:7700 get 1
~~~

~~~text
3: ben = 5
5: cat = 2
6: dan = 1

3: ben = 5
5: cat = 2
6: dan = 1
~~~

Both get the same three records. The new reader is right: there's no Ada. But the second one knows `ada = 17` from before. Nothing will ever tell it that she's gone. If this is a list of who may log in, Ada still can.

The test finds it as well, if you change `tombstones: 1000` to `0` in `a_reader_that_was_away_hears_what_is_gone`:

~~~text
test cleaning_twice_changes_nothing ... ok
test the_oldest_segments_go_first ... ok
test a_crash_between_any_two_files_changes_no_answer ... ok
test a_reader_that_was_away_hears_what_is_gone ... FAILED
thread 'a_reader_that_was_away_hears_what_is_gone' (2859537) panicked at tests/clean.rs:50:9:
assertion `left == right` failed: key 38, away since offset 10
  left: Some("value 3")
 right: None
test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.63s
~~~

No setting makes this safe for a reader that's away *longer* than the tombstones stay. It has to throw its table away and start over. In Kafka the setting is `delete.retention.ms`, and it's a day by default. Now you know what it promises: come back within a day, or begin again.

**Clean the newest first.** Put the tests back. In `sweep`, change the loop to `for segment in sealed.iter().rev()`:

~~~text
test cleaning_twice_changes_nothing ... ok
test the_oldest_segments_go_first ... ok
test a_crash_between_any_two_files_changes_no_answer ... FAILED
test a_reader_that_was_away_hears_what_is_gone ... ok
thread 'a_crash_between_any_two_files_changes_no_answer' (2859510) panicked at tests/clean.rs:50:9:
assertion `left == right` failed: key 20, after a crash at 1
  left: Some("value 103")
 right: None
test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.77s
~~~

After the crash, the tombstone's file was cleaned already, and the file with the old value wasn't. The value has come back from the dead, for everyone. In the right order, the worst that a crash can leave is a tombstone for something that's already gone, and that hurts nobody.

Put the loop back.

## What it can't do yet

- **It leaves small files behind.** Twelve segments of 16 MB shrank to a hundred kilobytes or less, and they're still twelve files. Kafka merges neighbours. If you want to do that, think about the crash between two renames first.
- **The last segment never goes.** A quiet log with `age=1000` keeps its last records forever, because it never rolls. Kafka also rolls by time.
- **Deleting and compacting exclude each other here.** Kafka can do both to one topic.
- **It doesn't know who's still reading.** Retention deletes what a slow reader hasn't read. The reader gets an error, but it's too late. From lesson 06 on, you can see how far behind each reader is.

## Check it

- Nineteen tests pass.
- After compaction, `get start` shows the last record of each key, with its old offset.
- You can say why a tombstone must stay, and why it can't stay forever.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `offset … is gone, the log starts at …` | That's right if the cleaner deleted it. Use `start`, and be aware of what you miss |
| `records are missing at its end` after compaction | The empty batches at the end of a segment were dropped, and nobody took their offsets. See `stretch` |
| `not the batch that belongs here` after compaction | A batch was written with its old `count`, although the one after it went |
| The log doesn't shrink | Nothing is sealed yet, or it hasn't doubled since the last pass. In the example, `segment=100` seals quickly |
| `kill: %1: no such job` | The server ended by itself. Its message is further up, probably `Address already in use` |

Next: [A producer that retries](05-a-producer-that-retries.md).

Read more: [Kafka's design page](https://kafka.apache.org/41/design/design/#log-compaction) on log compaction, which has the same guarantees in the same words, and [`unlink(2)`](https://man7.org/linux/man-pages/man2/unlink.2.html), on files without a name.
