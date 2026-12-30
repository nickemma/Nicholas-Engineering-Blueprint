# 05 A producer that retries

> Storage engines track: A log and its readers · Time: ~7 h · Builds on: 04

## The problem

Lesson 02 ended with a question. A producer sends a batch, and instead of an answer it gets an error, or nothing at all. Is the batch in the log?

It can't know. Three things could have happened, and from its side they look the same:

~~~text
 producer ──batch──✗                     the batch never arrived
 producer ──batch──▶ log ✗               it arrived, and the server died before the sync
 producer ──batch──▶ log ──answer──✗     it's safe, and only the answer got lost
~~~

If it doesn't send again, it loses data in the first two cases. If it does, the batch is in the log twice in the third. For a bill, both are wrong.

The producer can't solve this alone. But the log can: it has seen the first copy.

## The mental model

Every producer has a **name**, a random number. Every batch gets the next **number** from its producer. The log remembers the last number of each producer.

| The log has seen 7, and gets | It means | It does |
|---|---|---|
| 8 | The next one | Writes it |
| 7 | "I didn't hear you" | Writes nothing, and answers with the offset that 7 has already |
| 9 | 8 is missing | Refuses. Otherwise 8 would be lost for good, or come after 9 |
| 6 | A very late copy, or a confused producer | Refuses |

This is the same idea as the idempotency keys in [Core 01 lesson 14](../../../../2-core/01-go-runtime-and-reliable-services/lessons/14-timeouts-retries-and-idempotency.md), and as the retries in your Raft group. The word is **idempotent**: doing it twice is like doing it once.

## The pattern

**Remember it where the data is.** The log's memory of its producers has to survive exactly what the log survives. If it's only in the server's memory, it's gone after a crash, and that's the one moment when it's needed most: producers retry *because* the server crashed. So it's written into the log. Each batch carries the name and the number in its header, and the memory can always be built again from there.

A small file next to the log saves the time to do so. Like the index, it's only a help.

## Build it

### Step 1: Small files that may be lost

The index already knows how to be a help: with a checksum, and published by rename. Now a second file needs the same, so take it out into a module:

<!-- file: stream/src/checked.rs -->
~~~rust
//! Small files that are only a help: with a checksum, and either old or new, never half.

use std::{
    fs::{self, File},
    io::{self, Write},
    path::Path,
};

use klog::record;

/// Readers see the old file, or all of the new one.
pub fn save(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let header = record::encode_header(bytes).map_err(io::Error::other)?;
    let temporary = path.with_extension("tmp");
    let mut file = File::create(&temporary)?;
    file.write_all(&[&header, bytes].concat())?;
    file.sync_data()?;
    fs::rename(&temporary, path)
}

/// None if it's missing or damaged. Then what it says has to come from the log itself.
pub fn load(path: &Path) -> Option<Vec<u8>> {
    let bytes = fs::read(path).ok()?;
    let (bytes, _) = record::decode(&bytes).ok()?;
    Some(bytes.to_vec())
}

/// It's no error if there is no such file.
pub fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

pub fn numbers(numbers: impl IntoIterator<Item = u64>) -> Vec<u8> {
    numbers.into_iter().flat_map(u64::to_le_bytes).collect()
}

/// The numbers of such a file, in groups of `N`.
pub fn groups<const N: usize>(bytes: &[u8]) -> Vec<[u64; N]> {
    let (numbers, _) = bytes.as_chunks::<8>();
    let (groups, _) = numbers.as_chunks::<N>();
    groups
        .iter()
        .map(|group| group.map(u64::from_le_bytes))
        .collect()
}
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust

use crate::batch::Batch;
~~~

Replace it with:

~~~rust

use crate::{batch::Batch, checked};
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
            None => {
                segment.walk(spacing)?;
                if segment.next != next {
~~~

Replace it with:

~~~rust
            None => {
                segment.walk(spacing, |_| {})?;
                if segment.next != next {
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust

    /// Opens the last segment. Only here can a crash have left half a record.
    pub fn open_last(path: &Path, base: u64, spacing: u64) -> io::Result<Self> {
        let mut segment = Self::open(path, base)?;
        let whole = segment.walk(spacing)?;
        if whole < segment.size {
~~~

Replace it with:

~~~rust

    /// Opens the last segment. Only here can a crash have left half a record. Calls `each`
    /// for every batch.
    pub fn open_last(
        path: &Path,
        base: u64,
        spacing: u64,
        each: impl FnMut(&Batch),
    ) -> io::Result<Self> {
        let mut segment = Self::open(path, base)?;
        let whole = segment.walk(spacing, each)?;
        if whole < segment.size {
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
    /// Reads the whole file and indexes it. Returns where the last whole batch ends.
    fn walk(&mut self, spacing: u64) -> io::Result<u64> {
        let (mut next, mut index) = (self.base, Vec::new());
~~~

Replace it with:

~~~rust
    /// Reads the whole file and indexes it. Returns where the last whole batch ends.
    fn walk(&mut self, spacing: u64, mut each: impl FnMut(&Batch)) -> io::Result<u64> {
        let (mut next, mut index) = (self.base, Vec::new());
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
            next = found.batch.next();
            true
~~~

Replace it with:

~~~rust
            next = found.batch.next();
            each(&found.batch);
            true
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
        assert_eq!(self.safe, self.size, "not synced yet");
        remove(&self.index_path())?; // It speaks about the old file.
        fs::rename(self.path.with_extension("new"), &self.path)?;
~~~

Replace it with:

~~~rust
        assert_eq!(self.safe, self.size, "not synced yet");
        checked::remove(&self.index_path())?; // It speaks about the old file.
        fs::rename(self.path.with_extension("new"), &self.path)?;
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
    pub fn delete(&self) -> io::Result<()> {
        remove(&self.index_path())?;
        remove(&self.path)?;
        self.sync_directory()
~~~

Replace it with:

~~~rust
    pub fn delete(&self) -> io::Result<()> {
        checked::remove(&self.index_path())?;
        checked::remove(&self.path)?;
        self.sync_directory()
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust

    /// Writes the index into one checked frame. Readers see the old file, or all of the new.
    /// The last pair is not a record: it says where the segment ends.
    fn save_index(&self) -> io::Result<()> {
        let end = (self.next, self.size);
        let pairs = self.index.iter().chain([&end]);
        let bytes: Vec<u8> = pairs
            .flat_map(|&(offset, place)| [offset.to_le_bytes(), place.to_le_bytes()])
            .flatten()
            .collect();
        let header = record::encode_header(&bytes).map_err(io::Error::other)?;
        let temporary = self.path.with_extension("index.tmp");
        let mut file = File::create(&temporary)?;
        file.write_all(&[&header, bytes.as_slice()].concat())?;
        file.sync_data()?;
        fs::rename(&temporary, self.index_path())
    }
~~~

Replace it with:

~~~rust

    /// The last pair is not a place: it says where the segment ends.
    fn save_index(&self) -> io::Result<()> {
        let pairs = self.index.iter().copied().chain([(self.next, self.size)]);
        let numbers = checked::numbers(pairs.flat_map(|(offset, place)| [offset, place]));
        checked::save(&self.index_path(), &numbers)
    }
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
    fn load_index(&self, next: u64) -> Option<Vec<(u64, u64)>> {
        let bytes = fs::read(self.index_path()).ok()?;
        let (bytes, _) = record::decode(&bytes).ok()?;
        let number = |bytes: &[u8]| u64::from_le_bytes(bytes.try_into().expect("8 bytes"));
        let (pairs, _) = bytes.as_chunks::<16>();
        let pairs = pairs.iter();
        let mut index: Vec<_> = pairs.map(|p| (number(&p[..8]), number(&p[8..]))).collect();
        (index.pop()? == (next, self.size)).then_some(index)
    }
}

/// It's no error if there is no such file.
fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
~~~

Replace it with:

~~~rust
    fn load_index(&self, next: u64) -> Option<Vec<(u64, u64)>> {
        let mut groups = checked::groups(&checked::load(&self.index_path())?);
        let fits = groups.pop()? == [next, self.size];
        fits.then(|| {
            groups
                .into_iter()
                .map(|[offset, place]| (offset, place))
                .collect()
        })
    }
~~~

Besides using it, the segment now shows every batch to whoever opens it. The last segment is read from the front to the end after every start anyway, so the log can learn from it for free.

### Step 2: Remember the producers

<!-- file: stream/src/producers.rs -->
~~~rust
//! What the log remembers about those who write to it, so that it can tell a new batch from
//! one that it has already.

use std::{collections::HashMap, io, path::Path};

use crate::{batch::Batch, checked};

/// How many producers it remembers. The ones that have been quiet the longest go first.
const MOST: usize = 32_000;

#[derive(Clone, Copy, Debug)]
struct Last {
    sequence: u64,
    /// The offset that the batch got.
    first: u64,
    time: u64,
}

#[derive(Default, Debug)]
pub struct Producers(HashMap<u64, Last>);

impl Producers {
    /// None for a new batch, and the offset it has already for a repeated one.
    pub fn check(&self, batch: &Batch) -> Result<Option<u64>, String> {
        let (producer, sequence) = (batch.producer, batch.sequence);
        let Some(last) = self.0.get(&producer) else {
            return Ok(None); // Also for producer 0, which is everyone without a name.
        };
        if sequence == last.sequence {
            Ok(Some(last.first))
        } else if sequence == last.sequence + 1 {
            Ok(None)
        } else {
            let last = last.sequence;
            Err(format!(
                "producer {producer} sent batch {sequence} after {last}"
            ))
        }
    }

    /// The log has this batch now.
    pub fn note(&mut self, batch: &Batch) {
        if batch.producer != 0 {
            let last = Last {
                sequence: batch.sequence,
                first: batch.first,
                time: batch.time,
            };
            self.0.insert(batch.producer, last);
        }
    }

    pub fn save(&mut self, path: &Path) -> io::Result<()> {
        let mut all: Vec<_> = self.0.iter().map(|(id, last)| (*id, *last)).collect();
        all.sort_by_key(|(_, last)| last.time);
        for (id, _) in &all[..all.len().saturating_sub(MOST)] {
            self.0.remove(id);
        }
        let numbers = self.0.iter();
        let numbers = numbers.flat_map(|(id, l)| [*id, l.sequence, l.first, l.time]);
        checked::save(path, &checked::numbers(numbers))
    }

    pub fn load(path: &Path) -> Option<Self> {
        let groups = checked::groups(&checked::load(path)?);
        let last = |[id, sequence, first, time]: [u64; 4]| {
            let last = Last {
                sequence,
                first,
                time,
            };
            (id, last)
        };
        Some(Self(groups.into_iter().map(last).collect()))
    }
}
~~~

`check` compares, and changes nothing. `note` is called only after the batch was written.

The log can't remember everyone who ever wrote to it. At 32,000 it forgets those that were quiet the longest. What does that mean for a producer that comes back after a month, with a batch that it never heard about?

<details>
<summary>Answer</summary>

The log takes it for new. If the batch was there already, now it's there twice. There's no way around it with a memory of limited size, so you have to say how long the promise holds. Kafka's default is a day. A producer here gives up after some seconds, so 32,000 *newer* producers would have to come along within these seconds.

</details>

The log asks before it writes, and saves what it knows each time it starts a new segment:

<!-- edit: stream/src/log.rs -->
~~~rust
    batch::{self, Batch},
    segment::Segment,
~~~

Replace it with:

~~~rust
    batch::{self, Batch},
    checked,
    producers::Producers,
    segment::Segment,
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
    last: Segment,
    /// A write or a sync failed, so nobody knows how the last file ends.
~~~

Replace it with:

~~~rust
    last: Segment,
    producers: Producers,
    /// A write or a sync failed, so nobody knows how the last file ends.
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        }
        let last = match files.last() {
            Some((base, path)) => Segment::open_last(path, *base, config.spacing)?,
            None => Segment::create(&dir, 0)?,
~~~

Replace it with:

~~~rust
        }
        let mut producers = Producers::default();
        let last = match files.last() {
            Some((base, path)) => {
                producers = known_producers(&dir, *base, &sealed)?;
                Segment::open_last(path, *base, config.spacing, |batch| producers.note(batch))?
            }
            None => Segment::create(&dir, 0)?,
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
            last,
            failed: false,
~~~

Replace it with:

~~~rust
            last,
            producers,
            failed: false,
~~~

<!-- edit: stream/src/log.rs -->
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
~~~

Replace it with:

~~~rust
    /// Writes a batch and returns its first offset. It's safe only after the next `sync`.
    /// A batch that the log has already isn't written again: it gets the offset it has.
    /// A batch that makes no sense is refused, and the log is as good as before.
    pub fn append(&mut self, batch: &mut [u8], time: u64) -> io::Result<u64> {
        let new = Batch::parse(batch).map_err(refused)?;
        if let Some(first) = self.producers.check(&new).map_err(refused)? {
            return Ok(first);
        }
        let count = new.count;
        let first = self.end();
        batch::stamp(batch, first, time);
        let header = record::encode_header(batch).map_err(refused)?;
        let frame = [&header, &*batch].concat();
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
                log.last.seal()?;
                let next = Segment::create(&log.dir, log.end())?;
                log.sealed.push(Arc::new(mem::replace(&mut log.last, next)));
~~~

Replace it with:

~~~rust
                log.last.seal()?;
                let base = log.end();
                log.producers.save(&producers_path(&log.dir, base))?;
                let next = Segment::create(&log.dir, base)?;
                checked::remove(&producers_path(&log.dir, log.last.base))?;
                log.sealed.push(Arc::new(mem::replace(&mut log.last, next)));
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        })?;
        Ok(first)
~~~

Replace it with:

~~~rust
        })?;
        self.producers
            .note(&Batch::parse(batch).expect("checked above"));
        Ok(first)
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
            let why = format!("offset {offset} is gone, the log starts at {start}");
            return Err(io::Error::new(io::ErrorKind::InvalidInput, why));
        }
~~~

Replace it with:

~~~rust
            let why = format!("offset {offset} is gone, the log starts at {start}");
            return Err(refused(why));
        }
~~~

<!-- edit: stream/src/log.rs -->
~~~rust

/// The segments' first offsets and paths, in order.
~~~

Replace it with:

~~~rust

fn refused(why: impl ToString) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, why.to_string())
}

/// What the log knew about its producers when the segment with this offset began.
fn producers_path(dir: &Path, base: u64) -> PathBuf {
    dir.join(format!("{base:020}.producers"))
}

fn known_producers(dir: &Path, base: u64, sealed: &[Arc<Segment>]) -> io::Result<Producers> {
    let path = producers_path(dir, base);
    if let Some(producers) = Producers::load(&path) {
        return Ok(producers);
    }
    // The file is only a help. Everything in it is in the log as well.
    let mut producers = Producers::default();
    for segment in sealed {
        segment.read(segment.base, |found| {
            producers.note(&found.batch);
            true
        })?;
    }
    producers.save(&path)?;
    Ok(producers)
}

/// The segments' first offsets and paths, in order.
~~~

Follow a start through `open`. The file for the last segment says what was known when that segment began. Then the last segment is read, and each batch is noted. If the file is missing, `known_producers` reads all the segments before it, once, and saves the result.

And there's a trap in the cleaner. If all records of a batch are outdated, the batch goes, and its number with it. If it was the producer's *last* one, the log would have nothing left to remember it by:

<!-- edit: stream/src/cleaner.rs -->
~~~rust
) -> io::Result<()> {
    let newest = newest_offsets(sealed)?;
    // Oldest first, so that a value is gone before the tombstone that comes after it.
~~~

Replace it with:

~~~rust
) -> io::Result<()> {
    let newest = newest(sealed)?;
    // Oldest first, so that a value is gone before the tombstone that comes after it.
~~~

<!-- edit: stream/src/cleaner.rs -->
~~~rust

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
~~~

Replace it with:

~~~rust

#[derive(Default)]
struct Newest {
    /// The offset of the last record of each key.
    records: HashMap<Vec<u8>, u64>,
    /// The first offset of the last batch of each producer.
    batches: HashMap<u64, u64>,
}

/// Only from sealed segments, which are safe: an old record can't go because of a new one
/// that a crash may take back.
fn newest(sealed: &[Arc<Segment>]) -> io::Result<Newest> {
    let mut newest = Newest::default();
    for segment in sealed {
        segment.read(segment.base, |found| {
            newest
                .batches
                .insert(found.batch.producer, found.batch.first);
            for (offset, record) in found.batch.records() {
                match newest.records.get_mut(record.key) {
                    Some(known) => *known = offset,
                    None => _ = newest.records.insert(record.key.to_vec(), offset),
                }
~~~

<!-- edit: stream/src/cleaner.rs -->
~~~rust
/// Writes a segment with only the records that are still needed. None if all of them are.
fn compact(
    old: &Segment,
    newest: &HashMap<Vec<u8>, u64>,
    since: u64,
) -> io::Result<Option<Segment>> {
    let needed = |time: u64, offset: u64, record: &Record| {
        newest.get(record.key) == Some(&offset) && (record.value.is_some() || time >= since)
    };
~~~

Replace it with:

~~~rust
/// Writes a segment with only the records that are still needed. None if all of them are.
fn compact(old: &Segment, newest: &Newest, since: u64) -> io::Result<Option<Segment>> {
    let needed = |time: u64, offset: u64, record: &Record| {
        newest.records.get(record.key) == Some(&offset) && (record.value.is_some() || time >= since)
    };
~~~

<!-- edit: stream/src/cleaner.rs -->
~~~rust
        let empty = found.batch.records().all(|(at, r)| !needed(time, at, &r));
        match &mut last {
            // Nobody misses an empty batch, but its offsets have to belong to someone.
            Some(last) if empty => batch::stretch(last, found.batch.next()),
            _ => {
~~~

Replace it with:

~~~rust
        let empty = found.batch.records().all(|(at, r)| !needed(time, at, &r));
        let remembered = found.batch.producer != 0
            && newest.batches.get(&found.batch.producer) == Some(&found.batch.first);
        match &mut last {
            // Nobody misses an empty batch, unless a producer may send it again. But its
            // offsets have to belong to someone.
            Some(last) if empty && !remembered => batch::stretch(last, found.batch.next()),
            _ => {
~~~

So the last batch of each producer stays, empty if need be. 48 bytes hold the number.

### Step 3: Try again, with the same number

The client has to know if a second try makes sense. So far each error looked the same. Now the server says which kind it is:

<!-- edit: stream/src/protocol.rs -->
~~~rust
    Start(u64),
    Failed(String),
~~~

Replace it with:

~~~rust
    Start(u64),
    /// The request makes no sense, and won't make more sense later.
    Refused(String),
    /// It didn't work this time. A batch may be in the log or not.
    Failed(String),
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            Self::Start(offset) => [&[3], &offset.to_le_bytes()[..]].concat(),
            Self::Failed(why) => [&[0], why.as_bytes()].concat(),
~~~

Replace it with:

~~~rust
            Self::Start(offset) => [&[3], &offset.to_le_bytes()[..]].concat(),
            Self::Refused(why) => [&[4], why.as_bytes()].concat(),
            Self::Failed(why) => [&[0], why.as_bytes()].concat(),
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            3 if rest.len() == 8 => Some(Self::Start(number(rest))),
            _ => None,
~~~

Replace it with:

~~~rust
            3 if rest.len() == 8 => Some(Self::Start(number(rest))),
            4 => Some(Self::Refused(String::from_utf8_lossy(rest).into())),
            _ => None,
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
        };
        let response = result.unwrap_or_else(|error| Response::Failed(error.to_string()));
        protocol::send(stream, &response.encode())?;
~~~

Replace it with:

~~~rust
        };
        let response = result.unwrap_or_else(|error| match error.kind() {
            io::ErrorKind::InvalidInput => Response::Refused(error.to_string()),
            _ => Response::Failed(error.to_string()),
        });
        protocol::send(stream, &response.encode())?;
~~~

<!-- edit: stream/src/client.rs -->
~~~rust
        match Response::decode(&answer) {
            Some(Response::Failed(why)) => Err(io::Error::other(why)),
~~~

Replace it with:

~~~rust
        match Response::decode(&answer) {
            Some(Response::Refused(why)) => Err(io::Error::new(io::ErrorKind::InvalidInput, why)),
            Some(Response::Failed(why)) => Err(io::Error::other(why)),
~~~

*Refused* is an answer: it won't work next time either. *Failed*, a broken connection or a timeout are no answer at all, and that's what the retries are for:

<!-- file: stream/src/producer.rs -->
~~~rust
//! Sends batches until the log has them, and makes sure that it has them only once.

use std::{
    fs::File,
    io::{self, Read},
    net::SocketAddr,
    thread,
    time::{Duration, Instant},
};

use crate::{
    batch::{self, Record},
    client::Client,
};

/// How long to wait before the next try.
const PAUSE: Duration = Duration::from_millis(50);

pub struct Producer {
    address: SocketAddr,
    /// None before the first batch, and after an error.
    client: Option<Client>,
    id: u64,
    /// The number of the next batch.
    sequence: u64,
    /// How long to try before giving up.
    patience: Duration,
    gave_up: bool,
}

impl Producer {
    /// A producer with a name that nobody else has.
    pub fn new(address: SocketAddr, patience: Duration) -> io::Result<Self> {
        let mut id = [0; 8];
        File::open("/dev/urandom")?.read_exact(&mut id)?;
        Ok(Self::resume(
            address,
            patience,
            u64::from_le_bytes(id) | 1,
            0,
        ))
    }

    /// A producer that goes on where one with the same name has stopped.
    pub fn resume(address: SocketAddr, patience: Duration, id: u64, sequence: u64) -> Self {
        Self {
            address,
            client: None,
            id,
            sequence,
            patience,
            gave_up: false,
        }
    }

    /// Returns the first offset. An error means that the log refused the batch, or that
    /// nobody knows if it has it. After the second kind, this producer is of no use any more.
    pub fn send(&mut self, records: &[Record]) -> io::Result<u64> {
        if self.gave_up {
            return Err(io::Error::other("an earlier batch may be missing"));
        }
        // Every try sends the same bytes, with the same number.
        let batch = batch::pack(self.id, self.sequence, records);
        let until = Instant::now() + self.patience;
        loop {
            match self.attempt(&batch) {
                Ok(offset) => {
                    self.sequence += 1;
                    return Ok(offset);
                }
                Err(error) if error.kind() == io::ErrorKind::InvalidInput => return Err(error),
                Err(error) if Instant::now() > until => {
                    self.gave_up = true;
                    return Err(error);
                }
                Err(_) => {
                    self.client = None;
                    thread::sleep(PAUSE);
                }
            }
        }
    }

    fn attempt(&mut self, batch: &[u8]) -> io::Result<u64> {
        let client = match self.client.take() {
            Some(client) => client,
            None => Client::connect(self.address)?,
        };
        self.client.insert(client).append(batch)
    }
}
~~~

- The batch is packed **once**, before the loop. Every try sends the same number.
- The number goes up only after an answer.
- After giving up, the producer refuses to go on. The next batch would have to get a new number, and the log would refuse it if the old one is missing. Or it would get the old number, and the log would answer "I have that" and drop it. The second is worse: that's silent loss.

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod batch;
pub mod cleaner;
pub mod client;
pub mod log;
mod protocol;
~~~

Replace it with:

~~~rust
pub mod batch;
mod checked;
pub mod cleaner;
pub mod client;
pub mod log;
pub mod producer;
mod producers;
mod protocol;
~~~

### Step 4: Test it

<!-- file: stream/tests/retry.rs -->
~~~rust
use std::{
    fs, io,
    net::{Shutdown, SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use stream::{
    batch::{Record, pack},
    cleaner::sweep,
    log::{Config, Log},
    producer::Producer,
    server,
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

/// Batch `sequence` of a producer, about a single key, so that compaction empties most.
fn batch(producer: u64, sequence: u64) -> Vec<u8> {
    let value = format!("{producer}: {sequence}");
    let record = Record {
        key: b"key",
        value: Some(value.as_bytes()),
    };
    pack(producer, sequence, &[record; 2])
}

/// Everything in the directory that's only a help goes.
fn remove_helpers(dir: &Path) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path
            .extension()
            .is_some_and(|e| e == "producers" || e == "index")
        {
            fs::remove_file(path).unwrap();
        }
    }
}

#[test]
fn a_repeated_batch_gets_its_old_offset() {
    let dir = dir("repeat");
    let mut log = Log::open(&dir, SMALL).unwrap();
    let mut random = 1u64;
    let mut sent = [None; 5]; // the last batch of each producer: its number and offset
    for round in 0..250 {
        random = random
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        let producer = (random >> 33) % 5;
        let next = sent[producer as usize].map_or(0, |(sequence, _)| sequence + 1);
        let end = log.end();
        let offset = log.append(&mut batch(producer + 1, next), round).unwrap();
        assert_eq!(offset, end);
        sent[producer as usize] = Some((next, offset));

        // Now and then the log is closed, cleaned, or loses its small files.
        match random >> 60 {
            0 => {
                drop(log);
                log = Log::open(&dir, SMALL).unwrap();
            }
            1 => {
                let sealed = log.sealed().to_vec();
                sweep(&sealed, 0, |new| log.replace(new)).unwrap();
            }
            2 => {
                drop(log);
                remove_helpers(&dir);
                log = Log::open(&dir, SMALL).unwrap();
            }
            _ => {}
        }
        let end = log.end();
        for (producer, last) in (1..).zip(sent) {
            let Some((sequence, offset)) = last else {
                continue;
            };
            let again = log.append(&mut batch(producer, sequence), round).unwrap();
            assert_eq!(again, offset, "round {round}, producer {producer}");
            let skipped = log.append(&mut batch(producer, sequence + 2), round);
            assert!(skipped.is_err(), "a batch is missing");
        }
        assert_eq!(log.end(), end, "written twice");
    }
    fs::remove_dir_all(dir).unwrap();
}

/// Passes everything on to the server, but cuts the connection after some bytes of answers.
fn cutting_proxy(server: SocketAddr) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || {
        for (n, client) in (0..).zip(listener.incoming()) {
            let (client, server) = (client.unwrap(), TcpStream::connect(server).unwrap());
            let (mut up, mut down) = (client.try_clone().unwrap(), server.try_clone().unwrap());
            thread::spawn(move || io::copy(&mut up, &mut down));
            // An answer has 21 bytes. So the cut comes before, in, or between answers.
            let _ = io::copy(&mut io::Read::take(&server, n * 13 % 97), &mut &client);
            let _ = (
                client.shutdown(Shutdown::Both),
                server.shutdown(Shutdown::Both),
            );
        }
    });
    address
}

#[test]
fn lost_answers_make_no_doubles() {
    let dir = dir("lost");
    let (writer, _) = Writer::start(Log::open(&dir, SMALL).unwrap());
    let reader = writer.reader();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = cutting_proxy(listener.local_addr().unwrap());
    thread::spawn(move || server::serve(listener, writer));

    let mut producer = Producer::new(proxy, Duration::from_secs(5)).unwrap();
    for n in 0..60u64 {
        let value = n.to_string();
        let record = Record {
            key: b"n",
            value: Some(value.as_bytes()),
        };
        assert_eq!(producer.send(&[record]).unwrap(), n);
    }
    assert!(reader.fetch(60, 1000, Duration::ZERO).unwrap().is_none());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_producer_that_gave_up_does_not_go_on() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let nobody = listener.local_addr().unwrap();
    drop(listener);
    let mut producer = Producer::new(nobody, Duration::ZERO).unwrap();
    let record = Record {
        key: b"n",
        value: None,
    };
    let error = producer.send(&[record]).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::ConnectionRefused);
    let error = producer.send(&[record]).unwrap_err().to_string();
    assert_eq!(error, "an earlier batch may be missing");
}
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test retry
~~~

<!-- run: cargo test --manifest-path stream/Cargo.toml -->

~~~text
test a_producer_that_gave_up_does_not_go_on ... ok
test a_repeated_batch_gets_its_old_offset ... ok
test lost_answers_make_no_doubles ... ok
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.26s
~~~

- **The first test** sends every producer's last batch again after *every* step, and expects the old offset. In between, the log is closed and opened, it's compacted, and it loses all its small files. If any of these made it forget, the end of the log would move.
- **The second one** puts a proxy between producer and server, and cuts each connection after a different number of bytes. Some cuts come in the middle of an answer. The first connection doesn't get through a single byte.

### Step 5: Kill the server at the worst moment

`logc put` gets the new producer:

<!-- edit: stream/src/bin/logc.rs -->
~~~rust

use std::{env, io, time::Duration};

use stream::{
    batch::{Batch, Record, pack},
    client::Client,
};
~~~

Replace it with:

~~~rust

use std::{
    env, io,
    net::{SocketAddr, ToSocketAddrs},
    time::Duration,
};

use stream::{
    batch::{Batch, Record},
    client::Client,
    producer::Producer,
};
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
    match args[..] {
        [address, "put"] => put(Client::connect(address)?),
        [address, how @ ("get" | "follow"), offset] => {
~~~

Replace it with:

~~~rust
    match args[..] {
        [address, "put"] => {
            let address = address.to_socket_addrs()?.next();
            put(address.ok_or(io::Error::other("no such address"))?)
        }
        [address, how @ ("get" | "follow"), offset] => {
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust

fn put(mut client: Client) -> io::Result<()> {
    for line in io::stdin().lines() {
~~~

Replace it with:

~~~rust

fn put(address: SocketAddr) -> io::Result<()> {
    let mut producer = Producer::new(address, Duration::from_secs(10))?;
    for line in io::stdin().lines() {
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
        let key = key.as_bytes();
        let offset = client.append(&pack(0, 0, &[Record { key, value }]))?;
        println!("offset {offset} is safe");
~~~

Replace it with:

~~~rust
        let key = key.as_bytes();
        let offset = producer.send(&[Record { key, value }])?;
        println!("offset {offset} is safe");
~~~

The worst moment is after the sync and before the answer. You could kill the server a thousand times and miss it. `strace` hits it every time: it can send a signal at a certain system call. The answer is the only `sendto` that the server makes, so let it die at every fourth one:

<!-- file: lab/lost-answers.sh -->
~~~bash
#!/usr/bin/env bash
# A server that is killed again and again, each time after a batch is safe and before the
# producer hears about it. Then it's started again, on the same log.
set -eu
bin=stream/target/release; dir=$(mktemp -d); port=${1:-7700}; address=127.0.0.1:$port
# The log is free once the server has really ended. It isn't our own child, so `wait` can't tell.
stop() {
  kill "$server"; wait "$server"
  while pkill -f "logd $dir/log"; do sleep 0.05; done
} 2> /dev/null
trap 'stop || true; rm -r "$dir"' EXIT

while true; do
  echo >> "$dir/starts"
  # Without --seccomp-bpf, because with it strace doesn't deliver the signal.
  strace -f -o /dev/null -e trace=sendto -e inject=sendto:signal=KILL:when=4 \
    "$bin/logd" "$dir/log" "$address" segment=300 > /dev/null || true
done 2> /dev/null &
server=$!

seq 20 | sed 's/^/line=/' | "$bin/logc" "$address" put | tail -1
stop || true
"$bin/dump" "$dir/log" | awk '/line = /{print $NF}' > "$dir/found"
echo "sent 20, killed $(($(wc -l < "$dir/starts") - 1)) times, found $(wc -l < "$dir/found")," \
  "$(sort "$dir/found" | uniq -d | wc -l) of them twice"
~~~

~~~bash
cargo build --release --bins --manifest-path stream/Cargo.toml
bash lab/lost-answers.sh
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo build --release --bins --manifest-path stream/Cargo.toml && bash lab/lost-answers.sh | tee /dev/stderr | grep -q "found 20, 0 of them twice" -->

~~~text
offset 19 is safe
sent 20, killed 6 times, found 20, 0 of them twice
~~~

The server died six times with a safe batch and no answer, and was started again each time. Twenty lines were sent, and twenty are there.

## Break it

**Forget the name.** In `producer.rs`, pack the batch with `0` instead of `self.id`. That's an ordinary client that retries, like most HTTP clients:

~~~text
offset 25 is safe
sent 20, killed 6 times, found 26, 6 of them twice
~~~

Six kills, and six lines are there twice. Each lost answer has made one double. This is what *at least once* means, and why the consumers in [Event streams](../../../shared-units/event-streams/README.md) needed an inbox.

**Keep the memory only in memory.** Put the name back. In `Log::open`, replace the two lines that start with `producers =` and `Segment::open_last` by:

~~~rust
                Segment::open_last(path, *base, config.spacing, |_| {})?
~~~

~~~text
offset 25 is safe
sent 20, killed 6 times, found 26, 6 of them twice
~~~

Exactly as bad as no name at all. As long as the server lives, everything works, and the test with the proxy passes. The memory is complete, correct, and gone at the only moment that counts:

~~~text
test a_producer_that_gave_up_does_not_go_on ... ok
test a_repeated_batch_gets_its_old_offset ... FAILED
test lost_answers_make_no_doubles ... ok
thread 'a_repeated_batch_gets_its_old_offset' (2865922) panicked at tests/retry.rs:92:13:
assertion `left == right` failed: round 5, producer 1
  left: 12
 right: 8
test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.17s
~~~

Put it back. If you'd like a third one, remove `&& !remembered` in the cleaner. The same test finds it, but only after some 90 rounds: compaction has to hit a producer's last batch, and then the small files have to go as well.

## What it can't do yet

- **One batch at a time.** The producer waits for each answer. Kafka's sends up to five without waiting, and its brokers remember the last five numbers of each producer.
- **The name lives as long as the process.** If the producer itself crashes and starts again, it has a new name, and it doesn't know what it had sent. Only a program that saves its name and its number *together with its own state* can go on. That's what `resume` is for, and lesson 08 does exactly this.
- **Two with the same name.** If an old copy of a program is still running, both send number 8 with different contents. The first one wins, and the other is told that all is well. Lesson 06 brings a number that tells old from new.
- **It's per log.** With several partitions, each one has its own numbers.

## Check it

- Twenty-two tests pass.
- `lab/lost-answers.sh` finds 20 of 20, and none of them twice, however often you run it.
- You can say, for all three pictures at the top of this page, what the log answers to the second try.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `producer … sent batch 9 after 7` | The number went up without an answer. Look at where `sequence` changes |
| Doubles after a restart, but not before | The producers of the last segment aren't noted when the log is opened |
| Doubles only after the log was cleaned | The cleaner dropped a producer's last batch |
| The producer hangs for ten seconds, and then fails | There's no server on that port. That's `patience` at work |
| `lost-answers.sh` says it killed 0 times | strace was started with `--seccomp-bpf`. It doesn't deliver injected signals then |

Next: [Readers that share the work](06-readers-that-share-the-work.md).

Read more: [Kafka's design page](https://kafka.apache.org/41/design/design/#message-delivery-semantics) on delivery semantics, and [`strace(1)`](https://man7.org/linux/man-pages/man1/strace.1.html), the part about tampering, for everything else you can inject.
