# 02 Write many records at once

> Storage engines track: A log and its readers · Time: ~7 h · Builds on: 01, [Core 04 lesson 09](../../../../2-core/04-rust-foundations/lessons/09-measure-syncs-and-prove-recovery.md)

## The problem

A disk takes about 3 ms to say "this is safe". If every record gets its own sync, one log can take 300 records a second, on a disk that could write several hundred megabytes in that time. The disk isn't busy with your data. It's busy with being asked.

In Core 04 you measured this, and saw that one sync for a hundred records costs about the same as one sync for one. Now you'll use it, without telling anybody "safe" before it's true.

## The mental model

There are two ways to share, and they multiply:

~~~text
 producer A:  r r r r  ──▶ [batch]─┐
 producer B:  r r      ──▶ [batch]─┤   one      write write write
 producer C:  r r r    ──▶ [batch]─┴▶ writer ─▶ ─────────────────▶ one sync ─▶ answer A, B and C
                                       thread
      records share a batch                batches share a sync
~~~

| Term | Meaning here |
|---|---|
| **Batch** | Records that one producer sends together. One frame in the log, with one checksum: it's there completely, or not at all |
| **Group** | Batches of different producers that wait for the same sync |
| **Acknowledge** | Tell a producer the offset. It's a promise that a power cut won't take the records back |
| **Key** | What a record is about, like a tenant. Lesson 04 needs it to find the newest record for each key |
| **Tombstone** | A record with a key but without a value: "this one is gone" |

## The pattern

**Let the slow thing set the pace.** While a sync runs, new batches queue up. When it's done, take everything that's waiting, write it, and sync once. Nobody has to choose a waiting time. With one producer, each batch gets its own sync and no delay. With a thousand, a thousand share. The busier it gets, the better it works, and databases do the same with their commits.

## Build it

### Step 1: Pack a batch

The producer packs its records. The log adds the only two things that the producer can't know: the offset and the time.

<!-- file: stream/src/batch.rs -->
~~~rust
//! Many records in one frame. The producer packs it, the log only writes its offset and time.

/// first offset, time, producer, sequence: 8 bytes each. Then the count, 4 bytes.
const HEADER: usize = 36;
/// In place of a value's length: there is no value.
const NO_VALUE: u32 = u32::MAX;

/// A record says something about its key. Without a value it says: this key is gone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Record<'a> {
    pub key: &'a [u8],
    pub value: Option<&'a [u8]>,
}

/// A batch that was checked: all its records are whole.
#[derive(Clone, Copy, Debug)]
pub struct Batch<'a> {
    pub first: u64,
    /// When the log got it, in milliseconds since 1970.
    pub time: u64,
    pub producer: u64,
    pub sequence: u64,
    /// How many offsets it takes. The records in it can be fewer.
    pub count: u32,
    records: &'a [u8],
}

/// Packs records into a batch. The log fills in `first` and `time`.
pub fn pack(producer: u64, sequence: u64, records: &[Record]) -> Vec<u8> {
    let mut bytes = vec![0; HEADER];
    bytes[16..24].copy_from_slice(&producer.to_le_bytes());
    bytes[24..32].copy_from_slice(&sequence.to_le_bytes());
    bytes[32..36].copy_from_slice(&(records.len() as u32).to_le_bytes());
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

/// Writes the two numbers that only the log knows.
pub(crate) fn stamp(batch: &mut [u8], first: u64, time: u64) {
    batch[..8].copy_from_slice(&first.to_le_bytes());
    batch[8..16].copy_from_slice(&time.to_le_bytes());
}

impl<'a> Batch<'a> {
    /// Checks everything once, so that nobody who reads the records later has to.
    pub fn parse(bytes: &'a [u8]) -> Result<Self, &'static str> {
        let batch = Self::header(bytes).ok_or("a batch without a whole header")?;
        let (mut rest, mut least) = (batch.records, 0);
        while !rest.is_empty() {
            let (delta, _, after) = take(rest).ok_or("a batch with half a record")?;
            if delta < least || delta >= batch.count {
                return Err("a batch with its records out of order");
            }
            (rest, least) = (after, delta + 1);
        }
        if batch.count == 0 {
            return Err("a batch for no records");
        }
        Ok(batch)
    }

    /// Only the numbers at the front. For batches that the log has checked before.
    pub(crate) fn header(bytes: &'a [u8]) -> Option<Self> {
        let (header, records) = bytes.split_at_checked(HEADER)?;
        let number = |at: usize| u64::from_le_bytes(header[at..at + 8].try_into().unwrap());
        Some(Self {
            first: number(0),
            time: number(8),
            producer: number(16),
            sequence: number(24),
            count: u32::from_le_bytes(header[32..].try_into().unwrap()),
            records,
        })
    }

    /// The offset after this batch.
    pub fn next(&self) -> u64 {
        self.first + u64::from(self.count)
    }

    /// Every record with its offset.
    pub fn records(&self) -> impl Iterator<Item = (u64, Record<'a>)> {
        let (first, mut rest) = (self.first, self.records);
        std::iter::from_fn(move || {
            let (delta, record, after) = take(rest)?;
            rest = after;
            Some((first + u64::from(delta), record))
        })
    }
}

/// The first record of `bytes`, and what comes after it.
fn take(bytes: &[u8]) -> Option<(u32, Record<'_>, &[u8])> {
    let (numbers, rest) = bytes.split_at_checked(12)?;
    let number = |at: usize| u32::from_le_bytes(numbers[at..at + 4].try_into().unwrap());
    let (key, rest) = rest.split_at_checked(number(4) as usize)?;
    let (value, rest) = match number(8) {
        NO_VALUE => (None, rest),
        length => {
            let (value, rest) = rest.split_at_checked(length as usize)?;
            (Some(value), rest)
        }
    };
    Some((number(0), Record { key, value }, rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECORDS: [Record; 3] = [
        Record {
            key: b"ada",
            value: Some(b"17"),
        },
        Record {
            key: b"",
            value: Some(b""),
        },
        Record {
            key: b"ben",
            value: None,
        },
    ];

    #[test]
    fn what_goes_in_comes_out() {
        let mut bytes = pack(7, 8, &RECORDS);
        stamp(&mut bytes, 100, 5);
        let batch = Batch::parse(&bytes).unwrap();
        assert_eq!((batch.first, batch.next(), batch.time), (100, 103, 5));
        assert_eq!((batch.producer, batch.sequence), (7, 8));
        let found: Vec<_> = batch.records().collect();
        assert_eq!(
            found,
            [(100, RECORDS[0]), (101, RECORDS[1]), (102, RECORDS[2])]
        );
    }

    #[test]
    fn strange_batches_are_refused() {
        let bytes = pack(0, 0, &RECORDS);
        // A cut between two records leaves whole records, but fewer than the count says.
        // That's allowed: some can be missing. Every other cut is an error.
        let whole: Vec<_> = (0..=3).map(|n| pack(0, 0, &RECORDS[..n]).len()).collect();
        for cut in 0..bytes.len() {
            assert_eq!(
                Batch::parse(&bytes[..cut]).is_ok(),
                whole.contains(&cut),
                "{cut}"
            );
        }
        assert!(Batch::parse(&pack(0, 0, &[])).is_err());
        let mut twice = bytes.clone();
        twice[HEADER + 12 + 5] = 0; // the second record says it's the first
        assert!(Batch::parse(&twice).is_err());
    }
}
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust

pub mod log;
~~~

Replace it with:

~~~rust

pub mod batch;
pub mod log;
~~~

~~~text
 first    time     producer sequence count │ delta key-len value-len key value │ delta …
 8 bytes  8        8        8        4     │ 4     4       4                   │
~~~

- **`delta`** is the record's distance from the first offset. It looks unnecessary, since you could count. But lesson 04 takes records out of the middle, and the others must keep their numbers.
- **`producer` and `sequence`** stay zero until lesson 05. They're here already because changing a file format later means that old logs can't be read.
- **`parse`** checks everything, down to the last record. The log calls it before it writes. A bad batch that gets into the log would break *every* reader, forever, so the door is the right place for a check.
- **`header`** checks almost nothing. It's for reading batches back, when the frame's checksum says that these are the bytes that were checked before.

How much smaller is a batch of 100 records of 100 bytes than 100 frames of one record?

<details>
<summary>Answer</summary>

Hardly at all. A frame per record needs 12 bytes for each. A batch needs 12 per record too, plus 48 once. Batching here saves system calls and syncs, not bytes. Kafka gets the bytes down as well, by storing small numbers in one byte instead of four and by compressing the whole batch. Compression needs batches: one record has little that repeats, a hundred similar ones have a lot.

</details>

### Step 2: Put batches into the log

A frame used to be a record, and now it's a batch. The programs from lesson 01 don't fit any more. They've done their job:

~~~bash
rm stream/examples/one.rs stream/examples/find.rs
~~~

<!-- run: rm stream/examples/one.rs stream/examples/find.rs -->

In the segment, an offset no longer comes from counting frames. It's in the batch, and it must be the one that belongs there:

<!-- edit: stream/src/segment.rs -->
~~~rust
//! One file of the log: records in order, and an index of some of their places.
~~~

Replace it with:

~~~rust
//! One file of the log: batches in order, and an index of some of their places.
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
use klog::record::{self, HEADER_LEN, MAX_PAYLOAD, RecordError};
~~~

Replace it with:

~~~rust
use klog::record::{self, HEADER_LEN, MAX_PAYLOAD, RecordError};

use crate::batch::Batch;
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
pub struct Found<'a> {
    pub offset: u64,
    pub place: u64,
    pub record: &'a [u8],
}
~~~

Replace it with:

~~~rust
pub struct Found<'a> {
    pub place: u64,
    pub batch: Batch<'a>,
    pub bytes: &'a [u8],
}
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust

    /// Reads the whole file, counts its records and indexes them. Returns where they end.
    fn walk(&mut self, spacing: u64) -> io::Result<u64> {
        let (mut next, mut index) = (self.base, Vec::new());
        let end = self.scan(self.base, 0, |found| {
            note(&mut index, spacing, found.offset, found.place);
            next = found.offset + 1;
            true
~~~

Replace it with:

~~~rust

    /// Reads the whole file and indexes it. Returns where the last whole batch ends.
    fn walk(&mut self, spacing: u64) -> io::Result<u64> {
        let (mut next, mut index) = (self.base, Vec::new());
        let end = self.scan(self.base, 0, |found| {
            note(&mut index, spacing, found.batch.first, found.place);
            next = found.batch.next();
            true
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust

    pub fn append(&mut self, record: &[u8], spacing: u64) -> io::Result<u64> {
        let header = record::encode_header(record).map_err(io::Error::other)?;
        let frame = [&header, record].concat();
        self.file.write_all(&frame)?;
        let offset = self.next;
        note(&mut self.index, spacing, offset, self.size);
        self.size += frame.len() as u64;
        self.next += 1;
        Ok(offset)
    }
~~~

Replace it with:

~~~rust

    /// Writes a frame with a batch that takes the offsets from `self.next` up to `next`.
    pub fn append(&mut self, frame: &[u8], next: u64, spacing: u64) -> io::Result<()> {
        self.file.write_all(frame)?;
        note(&mut self.index, spacing, self.next, self.size);
        self.size += frame.len() as u64;
        self.next = next;
        Ok(())
    }
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust

    /// Calls `each` for every record from `offset` on, until it says false.
    pub fn read(&self, offset: u64, mut each: impl FnMut(Found) -> bool) -> io::Result<()> {
~~~

Replace it with:

~~~rust

    /// Calls `each` for every batch from the one with `offset` on, until it says false.
    pub fn read(&self, offset: u64, mut each: impl FnMut(Found) -> bool) -> io::Result<()> {
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
        };
        self.scan(known, place, |found| found.offset < offset || each(found))?;
        Ok(())
    }

    /// Walks from record to record, starting with `offset` at `place`. Returns where it
    /// stopped: at the end, before half a record, or where `each` said false.
    fn scan(
~~~

Replace it with:

~~~rust
        };
        self.scan(known, place, |found| {
            found.batch.next() <= offset || each(found)
        })?;
        Ok(())
    }

    /// Walks from batch to batch. The one at `place` starts with `offset`. Returns where it
    /// stopped: at the end, before half a batch, or where `each` said false.
    fn scan(
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
                match record::decode(&chunk[used..]) {
                    Ok((record, length)) => {
                        let found = Found {
                            offset,
                            place: place + used as u64,
                            record,
                        };
                        if !each(found) {
                            return Ok(place + used as u64);
                        }
                        used += length;
                        offset += 1;
                    }
~~~

Replace it with:

~~~rust
                match record::decode(&chunk[used..]) {
                    Ok((bytes, length)) => {
                        let place = place + used as u64;
                        let batch = Batch::header(bytes)
                            .filter(|batch| batch.first == offset)
                            .ok_or_else(|| {
                                self.damaged(place, "not the batch that belongs here")
                            })?;
                        offset = batch.next();
                        let found = Found {
                            place,
                            batch,
                            bytes,
                        };
                        if !each(found) {
                            return Ok(place);
                        }
                        used += length;
                    }
~~~

And in the log:

<!-- edit: stream/src/log.rs -->
~~~rust

use crate::segment::Segment;
~~~

Replace it with:

~~~rust

use klog::record;

use crate::{
    batch::{self, Batch},
    segment::Segment,
};
~~~

<!-- edit: stream/src/log.rs -->
~~~rust

    /// Writes a record and returns its offset. It's safe only after the next `sync`.
    pub fn append(&mut self, record: &[u8]) -> io::Result<u64> {
        self.guarded(|log| {
~~~

Replace it with:

~~~rust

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
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
            let last = log.segments.last_mut().expect("always one segment");
            last.append(record, log.config.spacing)
        })
    }
~~~

Replace it with:

~~~rust
            let last = log.segments.last_mut().expect("always one segment");
            last.append(&frame, first + u64::from(count), log.config.spacing)
        })?;
        Ok(first)
    }
~~~

<!-- edit: stream/src/log.rs -->
~~~rust

    /// Up to `count` records from `offset` on. None means there are no more yet.
    pub fn read(&self, offset: u64, count: usize) -> io::Result<Vec<Vec<u8>>> {
        let after = self
            .segments
            .partition_point(|segment| segment.base <= offset);
        let mut records = Vec::new();
        for segment in &self.segments[after.saturating_sub(1)..] {
            if records.len() == count {
                break;
            }
            segment.read(offset, |found| {
                records.push(found.record.to_vec());
                records.len() < count
            })?;
        }
        Ok(records)
    }
~~~

Replace it with:

~~~rust

    /// Whole batches, from the one with `offset` on: at least one if there is one, and then
    /// as many as fit into `most` bytes. The first can start before `offset`.
    pub fn read(&self, offset: u64, most: usize) -> io::Result<Vec<Vec<u8>>> {
        let after = self
            .segments
            .partition_point(|segment| segment.base <= offset);
        let (mut batches, mut size, mut full) = (Vec::new(), 0, false);
        for segment in &self.segments[after.saturating_sub(1)..] {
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
~~~

Look at the order in `append`. Everything that can be wrong with a *batch* is found before `guarded`. So a bad batch is one producer's problem, and the log goes on. After `guarded` begins, every error is the *log's* problem, and it stops.

`read` returns whole batches. If you ask for offset 5 and it's in a batch that starts with 3, you get 3 and 4 as well, and drop them yourself. Lesson 03 shows why that's a good deal.

The tests change with it. The file is long, but most of it you know:

<!-- file: stream/tests/log.rs -->
~~~rust
use std::{
    fs::{self, OpenOptions},
    path::PathBuf,
};

use stream::{
    batch::{Batch, Record, pack},
    log::{Config, Log},
};

/// Small enough to roll often.
const SMALL: Config = Config {
    segment: 1000,
    spacing: 200,
};

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("stream-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        Self(path)
    }

    fn files(&self, kind: &str) -> Vec<PathBuf> {
        let entries = fs::read_dir(&self.0).unwrap().map(|e| e.unwrap().path());
        let mut files: Vec<_> = entries
            .filter(|path| path.extension().is_some_and(|e| e == kind))
            .collect();
        files.sort();
        files
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A batch whose records are numbers, starting with this one.
fn batch(first: u64, count: u64) -> Vec<u8> {
    let values: Vec<_> = (first..first + count)
        .map(|n| format!("record {n} {}", "x".repeat(n as usize % 40)))
        .collect();
    let records: Vec<_> = values
        .iter()
        .map(|value| Record {
            key: b"key",
            value: Some(value.as_bytes()),
        })
        .collect();
    pack(0, 0, &records)
}

/// Batches of one to four records, until there are `count` records.
fn fill(dir: &Dir, count: u64) -> Log {
    let mut log = Log::open(&dir.0, SMALL).unwrap();
    while log.end() < count {
        let (first, size) = (log.end(), (log.end() % 4 + 1).min(count - log.end()));
        assert_eq!(log.append(&mut batch(first, size), 1).unwrap(), first);
    }
    log.sync().unwrap();
    log
}

/// Reads from every offset, a little at a time, and expects every record once.
fn check(log: &Log, count: u64) {
    assert_eq!(log.end(), count);
    for start in 0..count {
        let mut next = start;
        for bytes in log.read(start, 300).unwrap() {
            let found = Batch::parse(&bytes).unwrap();
            assert!(found.first <= next && next < found.next());
            for (offset, record) in found.records() {
                let text = String::from_utf8_lossy(record.value.unwrap());
                assert!(text.starts_with(&format!("record {offset} ")), "{text}");
            }
            next = found.next();
        }
        assert!(next > start, "nothing from {start}");
    }
    assert!(log.read(count, 300).unwrap().is_empty());
}

#[test]
fn every_offset_is_found_before_and_after_a_restart() {
    let dir = Dir::new("offsets");
    let log = fill(&dir, 200);
    assert!(log.segments() > 5);
    check(&log, 200);
    drop(log);
    let mut log = Log::open(&dir.0, SMALL).unwrap();
    check(&log, 200);
    assert_eq!(log.append(&mut batch(200, 1), 1).unwrap(), 200);
    check(&log, 201);
}

#[test]
fn a_cut_in_the_last_file_costs_only_what_was_cut() {
    let dir = Dir::new("cut");
    drop(fill(&dir, 86));
    let last = dir.files("log").pop().unwrap();
    let whole = fs::read(&last).unwrap();
    let base: u64 = last.file_stem().unwrap().to_str().unwrap().parse().unwrap();
    for cut in 0..whole.len() {
        fs::write(&last, &whole[..cut]).unwrap();
        // Which whole batches are left?
        let (mut end, mut at) = (base, 0);
        while let Ok((bytes, length)) = klog::record::decode(&whole[at..cut]) {
            (end, at) = (Batch::parse(bytes).unwrap().next(), at + length);
        }
        let log = Log::open(&dir.0, SMALL).unwrap();
        assert_eq!(log.end(), end, "cut at byte {cut}");
        assert_eq!(fs::metadata(&last).unwrap().len(), at as u64);
    }
}

#[test]
fn a_missing_or_damaged_index_is_built_again() {
    let dir = Dir::new("index");
    drop(fill(&dir, 100));
    let indexes = dir.files("index");
    let good = fs::read(&indexes[0]).unwrap();
    fs::remove_file(&indexes[1]).unwrap();
    let mut bad = good.clone();
    *bad.last_mut().unwrap() ^= 1;
    fs::write(&indexes[0], bad).unwrap();
    check(&Log::open(&dir.0, SMALL).unwrap(), 100);
    assert_eq!(fs::read(&indexes[0]).unwrap(), good);
}

#[test]
fn damage_is_refused_wherever_it_is_read() {
    let dir = Dir::new("damage");
    drop(fill(&dir, 100));
    let files = dir.files("log");
    let flip = |path: &PathBuf| {
        let mut bytes = fs::read(path).unwrap();
        bytes[20] ^= 1;
        fs::write(path, bytes).unwrap();
    };
    // In a sealed file, it shows when somebody reads there.
    flip(&files[1]);
    let log = Log::open(&dir.0, SMALL).unwrap();
    let base: u64 = files[1]
        .file_stem()
        .unwrap()
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    let error = log.read(base, 1).unwrap_err().to_string();
    assert!(error.contains("at byte 0"), "{error}");
    drop(log);
    // In the last one, already when the log is opened.
    flip(files.last().unwrap());
    assert!(Log::open(&dir.0, SMALL).is_err());
}

#[test]
fn a_sealed_file_that_lost_its_end_is_refused() {
    let dir = Dir::new("short");
    drop(fill(&dir, 100));
    let first = &dir.files("log")[0];
    let size = fs::metadata(first).unwrap().len();
    let file = OpenOptions::new().write(true).open(first).unwrap();
    file.set_len(size - 5).unwrap();
    let opened = Log::open(&dir.0, SMALL);
    assert!(opened.is_err(), "opened a log with a hole");
}

#[test]
fn a_batch_may_be_larger_than_one_read() {
    let dir = Dir::new("large");
    let mut log = Log::open(&dir.0, SMALL).unwrap();
    let sizes = [10, 50_000, 0, 1_000_000, 16_000, 16_384, 30];
    for size in sizes {
        let value = vec![7; size];
        let record = Record {
            key: b"",
            value: Some(&value),
        };
        log.append(&mut pack(0, 0, &[record]), 1).unwrap();
    }
    log.sync().unwrap();
    drop(log);
    let log = Log::open(&dir.0, SMALL).unwrap();
    let found = log.read(0, usize::MAX).unwrap();
    let size = |bytes: &Vec<u8>| {
        let (_, record) = Batch::parse(bytes).unwrap().records().next().unwrap();
        record.value.unwrap().len()
    };
    assert_eq!(found.iter().map(size).collect::<Vec<_>>(), sizes);
}

#[test]
fn a_bad_batch_is_refused_and_changes_nothing() {
    let dir = Dir::new("refused");
    let mut log = fill(&dir, 10);
    let mut cut = batch(10, 2);
    cut.pop();
    let value = vec![7; 1 << 20];
    let record = Record {
        key: b"",
        value: Some(&value),
    };
    for mut bad in [cut, pack(0, 0, &[]), pack(0, 0, &[record])] {
        let error = log.append(&mut bad, 1).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput, "{error}");
    }
    assert_eq!(log.append(&mut batch(10, 1), 1).unwrap(), 10);
    check(&log, 11);
}

#[test]
fn only_one_may_write() {
    let dir = Dir::new("lock");
    let _log = fill(&dir, 1);
    let second = Log::open(&dir.0, SMALL).err().expect("two writers");
    assert!(second.to_string().contains("in use"));
}
~~~

One more tool, for looking into any log:

<!-- file: stream/src/bin/dump.rs -->
~~~rust
//! Prints what is in a log: one line for each batch, from an offset on.

use std::{env, io, path::Path};

use stream::{
    batch::Batch,
    log::{Config, Log},
};

fn main() -> io::Result<()> {
    let mut args = env::args().skip(1);
    let dir = args
        .next()
        .ok_or(io::Error::other("usage: dump DIR [OFFSET]"))?;
    let mut offset = args.next().map_or(0, |n| n.parse().expect("a number"));
    if !Path::new(&dir).is_dir() {
        return Err(io::Error::other(format!("there is no directory {dir}")));
    }
    let log = Log::open(dir, Config::default())?;
    println!("   offset  records  producer  sequence   bytes  first record");
    while offset < log.end() {
        for bytes in log.read(offset, 1 << 20)? {
            let batch = Batch::parse(&bytes).map_err(io::Error::other)?;
            let (first, count) = (batch.first, batch.count);
            let (producer, sequence) = (batch.producer, batch.sequence);
            let size = bytes.len();
            print!("{first:>9}  {count:>7}  {producer:>8}  {sequence:>8}  {size:>6}  ");
            if let Some((_, record)) = batch.records().next() {
                let text = |bytes: &[u8]| bytes[..bytes.len().min(24)].escape_ascii().to_string();
                let value = record.value.map_or("(gone)".into(), text);
                print!("{} = {value}", text(record.key));
            }
            println!();
            offset = batch.next();
        }
    }
    println!("next offset {}, {} segments", log.end(), log.segments());
    Ok(())
}
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path stream/Cargo.toml -->

~~~text
test batch::tests::strange_batches_are_refused ... ok
test batch::tests::what_goes_in_comes_out ... ok
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
test a_bad_batch_is_refused_and_changes_nothing ... ok
test only_one_may_write ... ok
test a_sealed_file_that_lost_its_end_is_refused ... ok
test damage_is_refused_wherever_it_is_read ... ok
test a_missing_or_damaged_index_is_built_again ... ok
test a_batch_may_be_larger_than_one_read ... ok
test every_offset_is_found_before_and_after_a_restart ... ok
test a_cut_in_the_last_file_costs_only_what_was_cut ... ok
test result: ok. 8 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.38s
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

### Step 3: One thread writes

<!-- edit: stream/src/lib.rs -->
~~~rust
mod segment;
~~~

Replace it with:

~~~rust
mod segment;
pub mod writer;
~~~

<!-- file: stream/src/writer.rs -->
~~~rust
//! One thread owns the log. Everyone who waits for a sync shares the next one.

use std::{
    io,
    sync::mpsc::{Receiver, SyncSender, sync_channel},
    thread::{self, JoinHandle},
    time::{SystemTime, UNIX_EPOCH},
};

use crate::log::Log;

/// How many batches can wait. After that, whoever wants to add one waits before the door.
const WAITING: usize = 1024;

struct Request {
    batch: Vec<u8>,
    answer: SyncSender<io::Result<u64>>,
}

/// Hands batches to the thread that writes. Clones all lead to the same thread.
#[derive(Clone)]
pub struct Writer(SyncSender<Request>);

impl Writer {
    /// The thread ends when the last `Writer` is gone, and gives the log back.
    pub fn start(log: Log) -> (Self, JoinHandle<Log>) {
        let (sender, requests) = sync_channel(WAITING);
        (Self(sender), thread::spawn(move || run(log, requests)))
    }

    /// Returns the first offset, once the batch is safe on disk.
    pub fn append(&self, batch: Vec<u8>) -> io::Result<u64> {
        let (answer, answered) = sync_channel(1);
        let gone = || io::Error::other("the writer has ended");
        self.0.send(Request { batch, answer }).map_err(|_| gone())?;
        answered.recv().map_err(|_| gone())?
    }
}

fn run(mut log: Log, requests: Receiver<Request>) -> Log {
    while let Ok(first) = requests.recv() {
        // Whatever arrived during the last sync is here by now. Nobody waits for more.
        let group = [first].into_iter().chain(requests.try_iter().take(WAITING));
        let written: Vec<_> = group
            .map(|mut request| {
                let result = log.append(&mut request.batch, now());
                (request.answer, result)
            })
            .collect();
        let synced = log.sync();
        for (answer, result) in written {
            let result = match (&synced, result) {
                (Err(error), Ok(_)) => Err(io::Error::new(error.kind(), error.to_string())),
                (_, result) => result,
            };
            let _ = answer.send(result); // It's no problem if nobody waits for it anymore.
        }
    }
    log
}

fn now() -> u64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |time| time.as_millis() as u64)
}
~~~

The whole pattern is in `run`:

- `recv` waits for the first batch. `try_iter` then takes what's already there, and doesn't wait for more.
- Every batch is appended, and each one keeps its own result. A bad one gets its error, and the rest go on.
- One `sync`, and only then the answers. If the sync fails, every batch in the group gets the error, also those whose write went well.

`append` blocks until the answer comes, so a producer thread always knows where it stands. And the channel holds 1,024 batches at most. If the disk can't keep up, producers wait, and memory doesn't fill.

The test lets 16 producers write at the same time. Then it opens the log again, and compares what's there with what each producer was told:

<!-- file: stream/tests/writer.rs -->
~~~rust
use std::{collections::BTreeSet, fs, thread};

use stream::{
    batch::{Batch, Record, pack},
    log::{Config, Log},
    writer::Writer,
};

#[test]
fn every_answer_is_true() {
    let dir = std::env::temp_dir().join(format!("stream-writer-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let config = Config {
        segment: 20_000,
        spacing: 1000,
    };
    let (writer, thread) = Writer::start(Log::open(&dir, config).unwrap());
    let producers: Vec<_> = (0..16)
        .map(|producer: u64| {
            let writer = writer.clone();
            thread::spawn(move || {
                let send = |n: u64| {
                    let (key, value) = (producer.to_string(), n.to_string());
                    let record = Record {
                        key: key.as_bytes(),
                        value: Some(value.as_bytes()),
                    };
                    let first = writer.append(pack(producer, n, &[record; 3])).unwrap();
                    (first, producer, n)
                };
                (0..50).map(send).collect::<Vec<_>>()
            })
        })
        .collect();
    let answers: BTreeSet<_> = producers
        .into_iter()
        .flat_map(|producer| producer.join().unwrap())
        .collect();
    drop(writer);
    drop(thread.join().unwrap());

    let log = Log::open(&dir, config).unwrap();
    let found: BTreeSet<_> = log
        .read(0, usize::MAX)
        .unwrap()
        .iter()
        .map(|bytes| Batch::parse(bytes).unwrap())
        .map(|batch| (batch.first, batch.producer, batch.sequence))
        .collect();
    assert_eq!(log.end(), 16 * 50 * 3);
    assert_eq!(found, answers);
    drop(log);
    fs::remove_dir_all(&dir).unwrap();
}
~~~

And a small program to watch:

<!-- file: stream/examples/acks.rs -->
~~~rust
//! Writes eight batches, one after the other, and says which of them are safe.

use std::{env, fs, io};

use stream::{
    batch::{Record, pack},
    log::{Config, Log},
    writer::Writer,
};

fn main() -> io::Result<()> {
    let dir = env::temp_dir().join("stream-acks");
    let _ = fs::remove_dir_all(&dir);
    let (writer, _) = Writer::start(Log::open(&dir, Config::default())?);
    for n in 0..8 {
        let value = format!("batch {n}");
        let record = Record {
            key: b"k",
            value: Some(value.as_bytes()),
        };
        match writer.append(pack(0, 0, &[record])) {
            Ok(offset) => println!("offset {offset} is safe"),
            Err(error) => println!("batch {n}: {error}"),
        }
    }
    Ok(())
}
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test writer
cargo build --release --examples --bins --manifest-path stream/Cargo.toml
cd stream/target/release
examples/acks; ./dump /tmp/stream-acks
~~~

<!-- run: cargo test --manifest-path stream/Cargo.toml --test writer -->

~~~text
test every_answer_is_true ... ok
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.48s
offset 0 is safe
offset 1 is safe
offset 2 is safe
offset 3 is safe
offset 4 is safe
offset 5 is safe
offset 6 is safe
offset 7 is safe
   offset  records  producer  sequence   bytes  first record
        0        1         0         0      56  k = batch 0
        1        1         0         0      56  k = batch 1
        2        1         0         0      56  k = batch 2
        3        1         0         0      56  k = batch 3
        4        1         0         0      56  k = batch 4
        5        1         0         0      56  k = batch 5
        6        1         0         0      56  k = batch 6
        7        1         0         0      56  k = batch 7
next offset 8, 1 segments
~~~

Stay in this directory for the rest of the lesson. Is "safe" true? Watch the calls:

~~~bash
strace -f --seccomp-bpf -s 20 -o trace.txt -e trace=write,fdatasync examples/acks > /dev/null
grep -A3 'write(4' trace.txt | head -6 | cut -d' ' -f2- | cut -c1-110
~~~

~~~text
write(4, "8\0\0\0R\225\0066\340\324W\5\0\0\0\0\0\0\0\0"..., 68) = 68
fdatasync(4)                    = 0
write(1, "offset 0 is safe\n", 17) = 17
write(4, "8\0\0\0\205\4\24\237}|\210\220\1\0\0\0\0\0\0\0"..., 68) = 68
fdatasync(4)                    = 0
write(1, "offset 1 is safe\n", 17) = 17
~~~

Write the batch, sync it, and only then print the offset. For each batch, in this order.

### Step 4: Measure both ways to share

This one compares the writer with the obvious alternative, a log behind a `Mutex` where each producer syncs for itself:

<!-- file: stream/examples/group.rs -->
~~~rust
//! How many records per second become safe, and how long does each batch wait for it?

use std::{
    env, fs, io,
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use stream::{
    batch::{Record, pack},
    log::{Config, Log},
    writer::Writer,
};

const TIME: Duration = Duration::from_millis(1500);

fn main() -> io::Result<()> {
    println!("producers  records/batch  sync       records/s   wait p50   wait p99");
    let all = [
        (1, 1, false),
        (1, 100, false),
        (1, 5000, false),
        (64, 1, false),
        (64, 1, true),
        (64, 100, true),
    ];
    for (producers, size, shared) in all {
        let (count, mut waits) = measure(producers, size, shared)?;
        waits.sort();
        let at = |share: f64| waits[(waits.len() as f64 * share) as usize];
        println!(
            "{producers:>9}  {size:>13}  {:<6}  {:>12.0}  {:>7.1?}  {:>9.1?}",
            if shared { "shared" } else { "own" },
            count as f64 / TIME.as_secs_f64(),
            at(0.5),
            at(0.99),
        );
    }
    Ok(())
}

fn measure(producers: u64, size: usize, shared: bool) -> io::Result<(usize, Vec<Duration>)> {
    let dir = env::temp_dir().join("stream-group");
    let _ = fs::remove_dir_all(&dir);
    let log = Log::open(&dir, Config::default())?;
    let waits = if shared {
        let (writer, thread) = Writer::start(log);
        let waits = run(producers, size, |batch| writer.append(batch));
        drop(writer);
        thread.join().expect("the writer's thread");
        waits
    } else {
        let log = Mutex::new(log);
        run(producers, size, |mut batch| {
            let mut log = log.lock().unwrap();
            let first = log.append(&mut batch, 0)?;
            log.sync()?;
            Ok(first)
        })
    }?;
    fs::remove_dir_all(&dir)?;
    Ok((waits.len() * size, waits))
}

/// Every producer sends a batch, waits for the answer, and sends the next.
fn run(
    producers: u64,
    size: usize,
    append: impl Fn(Vec<u8>) -> io::Result<u64> + Sync,
) -> io::Result<Vec<Duration>> {
    let record = Record {
        key: b"tenant-7",
        value: Some(&[b'x'; 92]),
    };
    let records = vec![record; size];
    let started = Instant::now();
    let produce = &|producer| -> io::Result<_> {
        let mut waits = Vec::new();
        while started.elapsed() < TIME {
            let batch = pack(producer, 0, &records);
            let sent = Instant::now();
            append(batch)?;
            waits.push(sent.elapsed());
        }
        Ok(waits)
    };
    thread::scope(|scope| {
        let threads: Vec<_> = (0..producers)
            .map(|producer| scope.spawn(move || produce(producer)))
            .collect();
        let mut all = Vec::new();
        for thread in threads {
            all.extend(thread.join().expect("a producer")?);
        }
        Ok(all)
    })
}
~~~

~~~bash
cargo build --release --examples --manifest-path ../../Cargo.toml && examples/group
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo run --quiet --release --example group --manifest-path stream/Cargo.toml -->

~~~text
producers  records/batch  sync       records/s   wait p50   wait p99
        1              1  own              260    3.7ms      7.1ms
        1            100  own            24333    4.1ms      7.7ms
        1           5000  own           570000    9.0ms     13.1ms
       64              1  own              305    3.7ms       1.7s
       64              1  shared         10375    6.0ms      9.4ms
       64            100  shared        535267   11.6ms     19.7ms
~~~

Read it in pairs:

- **Rows 1 and 2.** A hundred records instead of one: a hundred times as many records per second, for nearly the same wait. That's free.
- **Rows 2 and 3.** Fifty times bigger again, but only 23 times as many records, and the wait doubles. Now you're paying for writing the bytes. Bigger isn't free forever.
- **Rows 4 and 5.** 64 producers with a sync each are no faster than one. When they share, the same 64 get 34 times as much done.
- **The wait in row 5.** 6 ms, not 3.7. A batch that arrives during a sync has to wait for that one to end, and then for its own.

And row 4 hides something. Half of all batches waited only 3.7 ms, as if nobody else were there. How can that be, with 64 threads in line for one lock? And what does the last column say about it?

<details>
<summary>Answer</summary>

The lock isn't fair. The thread that gives it back is running, and asks for it again at once. The ones that sleep have to be woken first, and come too late. So one thread does batch after batch, and the median counts *its* batches. The others wait for more than a second. This is why you never look at a median alone: the unlucky ones produce few measurements, exactly because they're waiting. In the writer's queue, first come is first served, and the last column stays close to the median.

</details>

## Break it

**Answer too early.** In `writer.rs`, send the answers first and sync afterwards. Replace everything from `let synced` to the end of the `for` loop with:

~~~rust
        for (answer, result) in written {
            let _ = answer.send(result);
        }
        let _ = log.sync();
~~~

Run all the tests:

~~~text
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
test result: ok. 8 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.38s
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.28s
~~~

Green, as in lesson 01. This time don't wait for a power cut. strace can also *change* what a system call returns. Let every `fdatasync` from the fifth on fail, as it would on a dying disk:

~~~bash
cargo build --release --examples --manifest-path ../../Cargo.toml
strace -f --seccomp-bpf -o /dev/null -e trace=fdatasync -e inject=fdatasync:error=EIO:when=5+ examples/acks
~~~

~~~text
offset 0 is safe
offset 1 is safe
offset 2 is safe
offset 3 is safe
offset 4 is safe
batch 5: an earlier write failed: open the log again
batch 6: an earlier write failed: open the log again
batch 7: an earlier write failed: open the log again
~~~

Four syncs worked, and five batches are "safe". Offset 4 is a lie. Put the code back, build, and run the same command again:

~~~text
offset 0 is safe
offset 1 is safe
offset 2 is safe
offset 3 is safe
batch 4: Input/output error (os error 5)
batch 5: an earlier write failed: open the log again
batch 6: an earlier write failed: open the log again
batch 7: an earlier write failed: open the log again
~~~

Four and four. Now look into the log that the *correct* version left behind:

~~~bash
./dump /tmp/stream-acks | tail -2
~~~

~~~text
        4        1         0         0      56  k = batch 4
next offset 5, 1 segments
~~~

Batch 4 is there! The producer got an error, and still the batch is in the file. Both are right. The write worked and the sync didn't, so nobody can *promise* anything. An error means "I don't know", never "it didn't happen". What should the producer do now? If it sends the batch again, the log may have it twice. If it doesn't, perhaps not at all. Keep this question for lesson 05.

And why doesn't the writer just call `fdatasync` once more? Because on Linux the second call may say that all is well. After a failed sync, the kernel can mark the pages as clean, although they never reached the disk. PostgreSQL found that out in 2018, and since then it crashes on purpose and recovers from its log. `guarded` has the same reason.

## What it can't do yet

- **Producers have to be threads in this process.** Lesson 03 lets them connect.
- **Nobody can read while the writer has the log.** Lesson 03 changes that too.
- **Sealing stops everyone.** When a segment is full, `append` syncs it right there, and the group waits for two syncs. With 64 MB segments that's rare.
- **A slow producer gets small batches.** The writer never waits for more records, but a producer could: hold them for 5 ms, and send them together. Kafka calls that `linger.ms`. You would trade a wait that you can see for fewer syncs. Look at rows 1 and 2 again, and say when that's worth it.

## Check it

- Eleven tests pass.
- `group` shows your numbers. The fifth row is many times faster than the fourth, and its p99 is far smaller.
- With injected errors, the number of offsets called safe is the number of syncs that worked.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `not the batch that belongs here` | `next` or `note` got the wrong offset. Or this is a log from lesson 01: its frames aren't batches. Remove the directory |
| `the writer has ended` | The writer's thread panicked. Its message is further up |
| A program doesn't end | A clone of `Writer` is still alive, so the thread waits for more. Drop it before you `join` |
| Row 1 shows tens of thousands of records per second | The sync isn't reaching a disk. `/tmp` may be in memory: check with `df /tmp`, and set `TMPDIR` to a directory on a disk |
| Fewer offsets are safe than you expect with injection | The directory's `fsync` isn't counted, only `fdatasync`. Did a segment roll as well? |

Next: [Serve it without touching the bytes](03-serve-it-without-touching-the-bytes.md).

Read more: [PostgreSQL's page on fsync errors](https://wiki.postgresql.org/wiki/Fsync_Errors), and [Kafka's message format](https://kafka.apache.org/41/implementation/message-format/), to compare with your batch.
