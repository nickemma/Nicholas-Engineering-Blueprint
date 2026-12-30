# 01 Copy a partition

> Stream processor capstone · Time: ~7 h · Builds on: 00, [Storage 08 lesson 03](../../08-a-log-and-its-readers/lessons/03-serve-it-without-touching-the-bytes.md)

## The problem

"Safe" has meant one thing so far: it's on *the* disk. If the disk dies, that promise is worth nothing. So each partition gets three copies on three machines, and "safe" has to mean that enough of them have it.

You could write a protocol for that: send the batch to everyone, collect answers, repeat what got lost, sort out what arrived twice. But look at what you've already built. A follower wants everything from an offset on, in order, and wants to wait for more when it's at the end. That's a reader.

## The mental model

~~~text
 leader     0 1 2 3 4 5 6 7 8 9        its own disk: up to 9
 copy 2     0 1 2 3 4 5 6 7            asks for 8  =  "I have everything before 8"
 copy 3     0 1 2 3 4 5                asks for 6
                        ▲
                        high = 6: the slowest copy decides
~~~

| Term | Meaning here |
|---|---|
| **Leader** | The one copy that takes batches, and gives them their offsets |
| **Follower** | A copy that writes down what the leader has, byte for byte |
| **In sync** | The list of copies that must have a batch before it counts. In this lesson it's fixed |
| **High mark** | Up to here, all copies in sync have the log on disk. Kafka says *high watermark*. It has nothing to do with the watermark from lesson 07 of Storage 08 |
| **Epoch** | A number for each period with one leader. In this lesson it's always 1 |

## The pattern

**A follower is a reader that writes.** It pulls, so the leader needn't keep a list of what it has sent to whom. A follower that was away asks for the next offset that it doesn't have, like any other reader.

**The question is the confirmation.** When a follower asks for offset 8, it says that it has everything before 8 *on its disk*. There's no second message for that. The rule only holds if the follower syncs before it asks again.

And readers now see the log only up to the high mark. You built this line in Storage 08, between what's written and what's shown. It just moves to the left.

## Build it

### Step 1: A batch says who took it

Lesson 02 will need to know in which epoch each batch was written. A second new field, `fence`, waits for lesson 04. Both go into the header, so it grows from 36 to 52 bytes:

<!-- edit: stream/src/batch.rs -->
~~~rust

/// first offset, time, producer, sequence: 8 bytes each. Then the count, 4 bytes.
const HEADER: usize = 36;
/// In place of a value's length: there is no value.
~~~

Replace it with:

~~~rust

/// first offset, time, epoch, producer, fence, sequence: 8 bytes each. Then the count, 4.
const HEADER: usize = 52;
/// In place of a value's length: there is no value.
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust
    pub time: u64,
    pub producer: u64,
    pub sequence: u64,
~~~

Replace it with:

~~~rust
    pub time: u64,
    /// The epoch of the leader that took it.
    pub epoch: u64,
    pub producer: u64,
    /// Tells an old owner of the producer's name from a new one. Zero until lesson 04.
    pub fence: u64,
    pub sequence: u64,
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust

/// Packs records into a batch. The log fills in `first` and `time`.
pub fn pack(producer: u64, sequence: u64, records: &[Record]) -> Vec<u8> {
    let mut bytes = vec![0; HEADER];
    bytes[16..24].copy_from_slice(&producer.to_le_bytes());
    bytes[24..32].copy_from_slice(&sequence.to_le_bytes());
    bytes[32..36].copy_from_slice(&(records.len() as u32).to_le_bytes());
    for (delta, record) in records.iter().enumerate() {
~~~

Replace it with:

~~~rust

/// Packs records into a batch. The log fills in `first`, `time` and `epoch`.
pub fn pack(producer: u64, sequence: u64, records: &[Record]) -> Vec<u8> {
    let mut bytes = vec![0; HEADER];
    bytes[24..32].copy_from_slice(&producer.to_le_bytes());
    bytes[40..48].copy_from_slice(&sequence.to_le_bytes());
    bytes[48..52].copy_from_slice(&(records.len() as u32).to_le_bytes());
    for (delta, record) in records.iter().enumerate() {
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust

/// Writes the two numbers that only the log knows.
pub(crate) fn stamp(batch: &mut [u8], first: u64, time: u64) {
    batch[..8].copy_from_slice(&first.to_le_bytes());
    batch[8..16].copy_from_slice(&time.to_le_bytes());
}
~~~

Replace it with:

~~~rust

/// Writes the three numbers that only the leader knows.
pub(crate) fn stamp(batch: &mut [u8], first: u64, time: u64, epoch: u64) {
    batch[..8].copy_from_slice(&first.to_le_bytes());
    batch[8..16].copy_from_slice(&time.to_le_bytes());
    batch[16..24].copy_from_slice(&epoch.to_le_bytes());
}
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust
    }
    stamp(&mut bytes, batch.first, batch.time);
    stretch(&mut bytes, batch.next());
~~~

Replace it with:

~~~rust
    }
    stamp(&mut bytes, batch.first, batch.time, batch.epoch);
    bytes[32..40].copy_from_slice(&batch.fence.to_le_bytes());
    stretch(&mut bytes, batch.next());
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust
    let count = u32::try_from(next - first).expect("a segment has fewer records");
    batch[32..36].copy_from_slice(&count.to_le_bytes());
}
~~~

Replace it with:

~~~rust
    let count = u32::try_from(next - first).expect("a segment has fewer records");
    batch[48..52].copy_from_slice(&count.to_le_bytes());
}
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust
            time: number(8),
            producer: number(16),
            sequence: number(24),
            count: u32::from_le_bytes(header[32..].try_into().unwrap()),
            records,
~~~

Replace it with:

~~~rust
            time: number(8),
            epoch: number(16),
            producer: number(24),
            fence: number(32),
            sequence: number(40),
            count: u32::from_le_bytes(header[48..].try_into().unwrap()),
            records,
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust
        let mut bytes = pack(7, 8, &RECORDS);
        stamp(&mut bytes, 100, 5);
        let batch = Batch::parse(&bytes).unwrap();
        assert_eq!((batch.first, batch.next(), batch.time), (100, 103, 5));
        assert_eq!((batch.producer, batch.sequence), (7, 8));
        let found: Vec<_> = batch.records().collect();
~~~

Replace it with:

~~~rust
        let mut bytes = pack(7, 8, &RECORDS);
        stamp(&mut bytes, 100, 5, 3);
        let batch = Batch::parse(&bytes).unwrap();
        assert_eq!((batch.first, batch.next(), batch.time), (100, 103, 5));
        assert_eq!((batch.epoch, batch.producer, batch.sequence), (3, 7, 8));
        let found: Vec<_> = batch.records().collect();
~~~

A changed format means that old logs can't be read. For a real system that would be a migration: a version number in front, and code for both. Here you start with empty directories. Still, notice what it would have cost if you hadn't put `producer` and `sequence` into the header back in Storage 08, before you needed them.

### Step 2: Write a copy

A leader gives offset, time and epoch to a batch. A follower must not. It writes what it gets, and only checks that it's the next one:

<!-- edit: stream/src/log.rs -->
~~~rust
    /// A batch that makes no sense is refused, and the log is as good as before.
    pub fn append(&mut self, batch: &mut [u8], time: u64) -> io::Result<u64> {
        let new = Batch::parse(batch).map_err(refused)?;
~~~

Replace it with:

~~~rust
    /// A batch that makes no sense is refused, and the log is as good as before.
    pub fn append(&mut self, batch: &mut [u8], time: u64, epoch: u64) -> io::Result<u64> {
        let new = Batch::parse(batch).map_err(refused)?;
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        }
        let count = new.count;
        let first = self.end();
        batch::stamp(batch, first, time);
        let header = record::encode_header(batch).map_err(refused)?;
        let frame = [&header, &*batch].concat();
        self.guarded(|log| {
~~~

Replace it with:

~~~rust
        }
        let first = self.end();
        batch::stamp(batch, first, time, epoch);
        self.write(batch)?;
        Ok(first)
    }

    /// Writes a batch that a leader has stamped, just as it is.
    pub fn append_copy(&mut self, batch: &[u8]) -> io::Result<()> {
        let first = Batch::parse(batch).map_err(refused)?.first;
        if first != self.end() {
            let why = format!("a batch from {first}, but the log ends at {}", self.end());
            return Err(refused(why));
        }
        self.write(batch)
    }

    fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        let header = record::encode_header(bytes).map_err(refused)?;
        let frame = [&header, bytes].concat();
        let batch = Batch::parse(bytes).map_err(refused)?;
        self.guarded(|log| {
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
            }
            let next = first + u64::from(count);
            log.last.append(&frame, next, log.config.spacing)
        })?;
        self.producers
            .note(&Batch::parse(batch).expect("checked above"));
        Ok(first)
    }
~~~

Replace it with:

~~~rust
            }
            log.last.append(&frame, batch.next(), log.config.spacing)
        })?;
        self.producers.note(&batch);
        Ok(())
    }
~~~

<!-- edit: stream/src/log.rs -->
~~~rust

    /// Where readers find the batch with `offset`, and about `most` bytes from there on.
    /// None if it isn't safe yet.
    pub fn locate(&self, offset: u64, most: u64) -> io::Result<Option<Chunk>> {
        self.exists(offset)?;
        let after = self.sealed.partition_point(|s| s.next <= offset);
~~~

Replace it with:

~~~rust

    /// Where the batch with `offset` is, and about `most` bytes from there on. None if it
    /// isn't safe yet.
    pub fn locate(&self, offset: u64, most: u64) -> io::Result<Option<Chunk>> {
        self.locate_below(offset, most, u64::MAX)
    }

    /// The same, but nothing from the offset `limit` on. A batch has to end before it.
    pub fn locate_below(&self, offset: u64, most: u64, limit: u64) -> io::Result<Option<Chunk>> {
        self.exists(offset)?;
        if offset >= limit {
            return Ok(None);
        }
        let after = self.sealed.partition_point(|s| s.next <= offset);
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        };
        if place + first > segment.safe {
            return Ok(None);
        }
        // Even if the first batch is larger than `most`: half of it helps nobody.
        let length = most.max(first).min(segment.safe - place);
        Ok(Some(Chunk {
~~~

Replace it with:

~~~rust
        };
        let mut end = segment.safe;
        if limit < segment.next
            && let Some((place, _)) = segment.find(limit)?
        {
            end = end.min(place);
        }
        if place + first > end {
            return Ok(None);
        }
        // Even if the first batch is larger than `most`: half of it helps nobody.
        let length = most.max(first).min(end - place);
        Ok(Some(Chunk {
~~~

`write` is the part that both have in common. It also notes the producer. So each follower knows the last batch of every producer, without anybody telling it. When it becomes the leader one day, it'll recognize a repeated batch that its predecessor took.

`locate_below` is for readers: nothing from the high mark on.

### Step 3: Roles, and the high mark

<!-- file: stream/src/replica.rs -->
~~~rust
//! One copy of a partition: its log, its role, and how far the other copies are.

use std::{collections::HashMap, fs::File, io, ops::Deref, ops::DerefMut, sync::Arc};

use crate::log::Log;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Role {
    /// Takes batches. The list has every copy that counts, this one included.
    Leader { in_sync: Vec<u64> },
    /// Copies what the leader at this address has.
    Follower { leader: String },
}

/// The end of a log that isn't synced yet.
pub struct Tail {
    pub file: Arc<File>,
    size: u64,
    end: u64,
    epoch: u64,
}

pub struct Replica {
    log: Log,
    /// Goes up with every new leader.
    epoch: u64,
    role: Role,
    /// Who we are among the copies.
    me: u64,
    /// Up to here, our own log is on disk.
    safe: u64,
    /// Up to here, every copy in sync has it on disk.
    high: u64,
    /// How far the others are, as they've told us in this epoch.
    others: HashMap<u64, u64>,
}

impl Replica {
    /// Alone, until somebody says otherwise.
    pub fn new(log: Log) -> Self {
        let end = log.end();
        Self {
            log,
            epoch: 1,
            role: Role::Leader { in_sync: vec![0] },
            me: 0,
            safe: end,
            high: end,
            others: HashMap::new(),
        }
    }

    pub fn become_role(&mut self, me: u64, epoch: u64, role: Role) -> io::Result<()> {
        // A sync that's still running belongs to the old epoch, and won't count.
        self.log.sync()?;
        self.safe = self.log.end();
        (self.me, self.epoch, self.role) = (me, epoch, role);
        // Nobody has said anything in this epoch, so we know nothing about the others.
        self.others.clear();
        self.high = self.log.start();
        self.settle();
        Ok(())
    }

    /// Takes a batch from a producer.
    pub fn take(&mut self, batch: &mut [u8], time: u64) -> io::Result<u64> {
        match self.role {
            Role::Leader { .. } => self.log.append(batch, time, self.epoch),
            Role::Follower { .. } => Err(not_leader()),
        }
    }

    pub fn unsynced(&self) -> Tail {
        let (file, size) = self.log.tail();
        let (end, epoch) = (self.log.end(), self.epoch);
        Tail {
            file,
            size,
            end,
            epoch,
        }
    }

    pub fn synced(&mut self, tail: &Tail, result: io::Result<()>) -> io::Result<()> {
        if tail.epoch != self.epoch {
            return Err(not_leader()); // The log may have changed under us in the meantime.
        }
        self.log.synced(tail.size, result)?;
        self.safe = self.safe.max(tail.end);
        self.settle();
        Ok(())
    }

    /// A copy says that it has everything before `offset`.
    pub fn heard(&mut self, replica: u64, epoch: u64, offset: u64) -> io::Result<()> {
        if epoch != self.epoch || !matches!(self.role, Role::Leader { .. }) {
            return Err(not_leader());
        }
        if offset > self.log.end() {
            return Err(io::Error::other(format!(
                "copy {replica} is ahead of its leader"
            )));
        }
        self.others.insert(replica, offset);
        self.settle();
        Ok(())
    }

    /// The slowest copy in sync decides.
    fn settle(&mut self) {
        let Role::Leader { in_sync } = &self.role else {
            return;
        };
        let position = |copy: &u64| match *copy {
            me if me == self.me => self.safe,
            other => self.others.get(&other).copied().unwrap_or(0),
        };
        let slowest = in_sync.iter().map(position).min().unwrap_or(0);
        self.high = self.high.max(slowest);
    }

    pub fn high(&self) -> u64 {
        self.high
    }

    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    pub fn role(&self) -> &Role {
        &self.role
    }
}

pub fn not_leader() -> io::Error {
    io::Error::other("not the leader of this partition")
}

impl Deref for Replica {
    type Target = Log;

    fn deref(&self) -> &Log {
        &self.log
    }
}

impl DerefMut for Replica {
    fn deref_mut(&mut self) -> &mut Log {
        &mut self.log
    }
}
~~~

- **`settle`** is the picture from above in code. The leader itself is in the list, with what *it* has on disk.
- **`high` never goes back** within an epoch.
- **`synced` compares epochs.** A sync takes milliseconds, and in the meantime the role may have changed. Then its result says nothing about the log as it is now.
- **`become_role`** forgets what the others have said. A new leader knows nothing about them, and starts from the beginning. For a moment, its high mark is lower than its predecessor's. That's fine: readers wait, and nobody sees something disappear.

The reader and the writer use a `Replica` where they had a `Log`:

<!-- edit: stream/src/reader.rs -->
~~~rust

use crate::log::{Chunk, Log};

/// The log, between the one thread that writes and all those that read.
pub(crate) struct Shared {
    log: Mutex<Log>,
    pub grew: Condvar,
~~~

Replace it with:

~~~rust

use crate::{
    log::{Chunk, Log},
    replica::Replica,
};

/// The log, between the one thread that writes and all those that read.
pub(crate) struct Shared {
    replica: Mutex<Replica>,
    /// Something has changed: the end, the high mark or the role.
    pub grew: Condvar,
~~~

<!-- edit: stream/src/reader.rs -->
~~~rust
        Self {
            log: Mutex::new(log),
            grew: Condvar::new(),
~~~

Replace it with:

~~~rust
        Self {
            replica: Mutex::new(Replica::new(log)),
            grew: Condvar::new(),
~~~

<!-- edit: stream/src/reader.rs -->
~~~rust

    pub fn lock(&self) -> MutexGuard<'_, Log> {
        self.log
            .lock()
~~~

Replace it with:

~~~rust

    pub fn lock(&self) -> MutexGuard<'_, Replica> {
        self.replica
            .lock()
~~~

<!-- edit: stream/src/reader.rs -->
~~~rust

    /// The offset that the next record will get.
    pub fn end(&self) -> u64 {
        self.0.lock().end()
    }
~~~

Replace it with:

~~~rust

    /// Up to here, every copy in sync has the log. Readers get nothing beyond.
    pub fn high(&self) -> u64 {
        self.0.lock().high()
    }
~~~

<!-- edit: stream/src/reader.rs -->
~~~rust
            let left = until.saturating_duration_since(Instant::now());
            let found = log.locate(offset, most)?;
            if found.is_some() || left.is_zero() {
~~~

Replace it with:

~~~rust
            let left = until.saturating_duration_since(Instant::now());
            let found = log.locate_below(offset, most, log.high())?;
            if found.is_some() || left.is_zero() {
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust
            .map(|mut request| {
                let result = log.append(&mut request.batch, now());
                (request.answer, result)
~~~

Replace it with:

~~~rust
            .map(|mut request| {
                let result = log.take(&mut request.batch, now());
                (request.answer, result)
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust
        // The sync is the slow part. Readers can have the log in the meantime.
        let (file, size) = log.tail();
        drop(log);
        let result = file.sync_data();
        let synced = shared.lock().synced(size, result);
        shared.grew.notify_all();
~~~

Replace it with:

~~~rust
        // The sync is the slow part. Readers can have the log in the meantime.
        let tail = log.unsynced();
        drop(log);
        let result = tail.file.sync_data();
        let synced = shared.lock().synced(&tail, result);
        shared.grew.notify_all();
~~~

### Step 4: Lead and follow

<!-- file: stream/src/partition.rs -->
~~~rust
//! A partition as the server sees it: takes batches if we lead it, and copies if we don't.

use std::{
    io,
    net::ToSocketAddrs,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use crate::{
    batch::Batch,
    client::Client,
    log::{Chunk, Log},
    reader::{Reader, Shared},
    replica::{Role, not_leader},
    writer::Writer,
};

/// How long a producer waits until enough copies have its batch.
const PATIENCE: Duration = Duration::from_secs(3);
/// How long a follower waits for news, and how long it rests after an error.
const NEWS: Duration = Duration::from_millis(500);
const REST: Duration = Duration::from_millis(50);

#[derive(Clone)]
pub struct Partition {
    pub number: u32,
    writer: Writer,
    shared: Arc<Shared>,
    /// So many copies must be in sync, or no batch is taken.
    needed: usize,
}

impl Partition {
    pub fn new(number: u32, log: Log, needed: usize) -> Self {
        let (writer, _) = Writer::start(log);
        let shared = writer.reader().0;
        Self {
            number,
            writer,
            shared,
            needed,
        }
    }

    pub fn reader(&self) -> Reader {
        Reader(self.shared.clone())
    }

    /// Returns the first offset, once every copy in sync has the batch on its disk.
    pub fn append(&self, batch: Vec<u8>) -> io::Result<u64> {
        let replica = self.shared.lock();
        let epoch = replica.epoch();
        match replica.role() {
            Role::Leader { in_sync } if in_sync.len() >= self.needed => {}
            Role::Leader { in_sync } => {
                let why = format!("{} copies in sync, {} needed", in_sync.len(), self.needed);
                return Err(io::Error::other(why));
            }
            Role::Follower { .. } => return Err(not_leader()),
        }
        drop(replica);
        let count = Batch::parse(&batch).map_or(0, |batch| u64::from(batch.count));
        let first = self.writer.append(batch)?;

        let until = Instant::now() + PATIENCE;
        let mut replica = self.shared.lock();
        while replica.high() < first + count {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(io::Error::other("the other copies don't have it yet"));
            }
            let waited = self.shared.grew.wait_timeout(replica, left);
            replica = waited.expect("nobody panics while holding the log").0;
            if replica.epoch() != epoch {
                return Err(not_leader()); // The new one may have the batch, or not.
            }
        }
        Ok(first)
    }

    /// For followers. Whoever asks for `offset` has everything before it.
    pub fn copy(
        &self,
        replica: u64,
        epoch: u64,
        offset: u64,
        most: u64,
        wait: Duration,
    ) -> io::Result<Option<Chunk>> {
        let until = Instant::now() + wait;
        let mut log = self.shared.lock();
        log.heard(replica, epoch, offset)?;
        self.shared.grew.notify_all();
        loop {
            let left = until.saturating_duration_since(Instant::now());
            let found = log.locate(offset, most)?;
            if found.is_some() || left.is_zero() {
                return Ok(found);
            }
            let waited = self.shared.grew.wait_timeout(log, left);
            log = waited.expect("nobody panics while holding the log").0;
            if log.epoch() != epoch {
                return Err(not_leader());
            }
        }
    }

    /// Takes a role. A follower gets a thread that copies until the next epoch.
    pub fn assume(&self, me: u64, epoch: u64, role: Role) -> io::Result<()> {
        self.shared.lock().become_role(me, epoch, role.clone())?;
        self.shared.grew.notify_all();
        if let Role::Follower { leader } = role {
            let partition = self.clone();
            thread::spawn(move || {
                while partition.shared.lock().epoch() == epoch {
                    // The leader may be starting, or gone. In both cases: ask again.
                    let _ = partition.follow(me, epoch, &leader);
                    thread::sleep(REST);
                }
            });
        }
        Ok(())
    }

    fn follow(&self, me: u64, epoch: u64, leader: &str) -> io::Result<()> {
        let address = leader.to_socket_addrs()?.next();
        let mut client = Client::connect(address.ok_or(io::ErrorKind::NotFound)?)?;
        client.partition = self.number;
        loop {
            let end = self.shared.lock().end();
            let batches = client.copy(me, epoch, end, NEWS)?;
            let mut replica = self.shared.lock();
            if replica.epoch() != epoch {
                return Ok(());
            }
            for batch in &batches {
                replica.append_copy(batch)?;
            }
            let tail = replica.unsynced();
            drop(replica);
            if !batches.is_empty() {
                // Before we ask for more: the next question says that we have all this.
                let result = tail.file.sync_data();
                self.shared.lock().synced(&tail, result)?;
            }
        }
    }
}
~~~

`append` first refuses if too few copies are in sync. Then it writes and syncs as before. New is the wait at the end, until the high mark has passed the batch. If that takes too long, the answer is an error. You know what that means: not "it isn't there", but "I don't know". The producer sends it again, and the log recognizes it.

`follow` is the whole replication: ask, write, sync, ask again. Find the line that makes the promise true.

<details>
<summary>Answer</summary>

`tail.file.sync_data()`, before the loop starts over. The next `copy` asks for the new end, and with that says "I have it". If the sync came later, or not at all, the leader would count on something that's only in the follower's memory.

</details>

The broker keeps partitions now, and knows how many copies are needed:

<!-- edit: stream/src/broker.rs -->
~~~rust
    log::{Config, Log},
    reader::Reader,
    writer::Writer,
};

pub struct Broker {
    partitions: Vec<Writer>,
    pub(crate) groups: Mutex<Groups>,
~~~

Replace it with:

~~~rust
    log::{Config, Log},
    partition::Partition,
    reader::Reader,
};

pub struct Broker {
    partitions: Vec<Partition>,
    pub(crate) groups: Mutex<Groups>,
~~~

<!-- edit: stream/src/broker.rs -->
~~~rust
    ) -> io::Result<Self> {
        let open = |partition: u32| Log::open(dir.join(partition.to_string()), config);
        let logs: Vec<_> = (0..partitions).map(open).collect::<io::Result<_>>()?;
        let partitions: Vec<_> = logs.into_iter().map(|log| Writer::start(log).0).collect();
        let readers = partitions.iter().map(Writer::reader).collect();
        // Small segments, because only sealed ones get cleaned, and this log is read at start.
~~~

Replace it with:

~~~rust
    ) -> io::Result<Self> {
        Self::with_copies(dir, partitions, config, session, 1)
    }

    /// Takes no batch unless so many copies are in sync.
    pub fn with_copies(
        dir: &Path,
        partitions: u32,
        config: Config,
        session: Duration,
        needed: usize,
    ) -> io::Result<Self> {
        let open = |number: u32| {
            let log = Log::open(dir.join(number.to_string()), config)?;
            Ok(Partition::new(number, log, needed))
        };
        let partitions: Vec<_> = (0..partitions).map(open).collect::<io::Result<_>>()?;
        let readers = partitions.iter().map(Partition::reader).collect();
        // Small segments, because only sealed ones get cleaned, and this log is read at start.
~~~

<!-- edit: stream/src/broker.rs -->
~~~rust

    pub fn partitions(&self) -> &[Writer] {
        &self.partitions
    }

    pub(crate) fn partition(&self, number: u32) -> io::Result<&Writer> {
        let refused = || {
~~~

Replace it with:

~~~rust

    pub fn partitions(&self) -> &[Partition] {
        &self.partitions
    }

    pub(crate) fn partition(&self, number: u32) -> io::Result<&Partition> {
        let refused = || {
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod meter;
pub mod producer;
~~~

Replace it with:

~~~rust
pub mod meter;
pub mod partition;
pub mod producer;
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod reader;
mod segment;
~~~

Replace it with:

~~~rust
pub mod reader;
pub mod replica;
mod segment;
~~~

And the protocol gets one more question:

<!-- edit: stream/src/protocol.rs -->
~~~rust
        partition: u32,
        offset: u64,
~~~

Replace it with:

~~~rust
        partition: u32,
        offset: u64,
        most: u32,
        wait: u32,
    },
    /// I have a copy of everything before this offset, safe on my disk. What comes next?
    Copy {
        partition: u32,
        replica: u64,
        epoch: u64,
        offset: u64,
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            ),
            Self::Start { partition } => with(3, &[partition.into()], b""),
~~~

Replace it with:

~~~rust
            ),
            Self::Copy {
                partition,
                replica,
                epoch,
                offset,
                most,
                wait,
            } => {
                let fields = [
                    partition.into(),
                    replica,
                    epoch,
                    offset,
                    most.into(),
                    wait.into(),
                ];
                with(10, &fields, b"")
            }
            Self::Start { partition } => with(3, &[partition.into()], b""),
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            5 => Self::Partitions,
            6 => {
~~~

Replace it with:

~~~rust
            5 => Self::Partitions,
            10 => Self::Copy {
                partition: small(number()?)?,
                replica: number()?,
                epoch: number()?,
                offset: number()?,
                most: small(number()?)?,
                wait: small(number()?)?,
            },
            6 => {
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
        }
        Request::Fetch {
~~~

Replace it with:

~~~rust
        }
        Request::Copy {
            partition,
            replica,
            epoch,
            offset,
            most,
            wait,
        } => {
            let wait = Duration::from_millis(wait.min(LONGEST_WAIT).into());
            let most = most.min(LARGEST_ANSWER).into();
            let partition = broker.partition(partition)?;
            let chunk = partition.copy(replica, epoch, offset, most, wait)?;
            let length = chunk.as_ref().map_or(0, |chunk| chunk.length);
            return Ok((Response::Data(length), chunk));
        }
        Request::Fetch {
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
        }
        Request::End { partition } => Response::Number(broker.partition(partition)?.reader().end()),
        Request::Partitions => Response::Number(broker.partitions().len() as u64),
~~~

Replace it with:

~~~rust
        }
        Request::End { partition } => {
            Response::Number(broker.partition(partition)?.reader().high())
        }
        Request::Partitions => Response::Number(broker.partitions().len() as u64),
~~~

<!-- edit: stream/src/client.rs -->
~~~rust
        };
        let mut data = Vec::new();
~~~

Replace it with:

~~~rust
        };
        self.batches(length, offset)
    }

    /// What a leader has after `offset`, for a follower that has everything before it.
    pub fn copy(
        &mut self,
        replica: u64,
        epoch: u64,
        offset: u64,
        wait: Duration,
    ) -> io::Result<Vec<Vec<u8>>> {
        let request = Request::Copy {
            partition: self.partition,
            replica,
            epoch,
            offset,
            most: 1 << 20,
            wait: wait.as_millis() as u32,
        };
        let Response::Data(length) = self.ask(request)? else {
            return Err(another());
        };
        self.batches(length, offset)
    }

    fn batches(&mut self, length: u64, offset: u64) -> io::Result<Vec<Vec<u8>>> {
        let mut data = Vec::new();
~~~

### Step 5: Bring the tests along

`append` wants an epoch, `end` is called `high` now, and the count has moved in the header. These are small changes in many places:

<!-- edit: stream/tests/log.rs -->
~~~rust
        let (first, size) = (log.end(), (log.end() % 4 + 1).min(count - log.end()));
        assert_eq!(log.append(&mut batch(first, size), 1).unwrap(), first);
    }
~~~

Replace it with:

~~~rust
        let (first, size) = (log.end(), (log.end() % 4 + 1).min(count - log.end()));
        assert_eq!(log.append(&mut batch(first, size), 1, 1).unwrap(), first);
    }
~~~

<!-- edit: stream/tests/log.rs -->
~~~rust
    check(&log, 200);
    assert_eq!(log.append(&mut batch(200, 1), 1).unwrap(), 200);
    check(&log, 201);
~~~

Replace it with:

~~~rust
    check(&log, 200);
    assert_eq!(log.append(&mut batch(200, 1), 1, 1).unwrap(), 200);
    check(&log, 201);
~~~

<!-- edit: stream/tests/log.rs -->
~~~rust
        };
        log.append(&mut pack(0, 0, &[record]), 1).unwrap();
    }
~~~

Replace it with:

~~~rust
        };
        log.append(&mut pack(0, 0, &[record]), 1, 1).unwrap();
    }
~~~

<!-- edit: stream/tests/log.rs -->
~~~rust
    let mut greedy = batch(10, 2);
    greedy[32..36].copy_from_slice(&3_000_000_000u32.to_le_bytes());
    for mut bad in [cut, pack(0, 0, &[]), pack(0, 0, &[record]), greedy] {
        let error = log.append(&mut bad, 1).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput, "{error}");
    }
    assert_eq!(log.append(&mut batch(10, 1), 1).unwrap(), 10);
    check(&log, 11);
~~~

Replace it with:

~~~rust
    let mut greedy = batch(10, 2);
    greedy[48..52].copy_from_slice(&3_000_000_000u32.to_le_bytes());
    for mut bad in [cut, pack(0, 0, &[]), pack(0, 0, &[record]), greedy] {
        let error = log.append(&mut bad, 1, 1).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput, "{error}");
    }
    assert_eq!(log.append(&mut batch(10, 1), 1, 1).unwrap(), 10);
    check(&log, 11);
~~~

<!-- edit: stream/tests/clean.rs -->
~~~rust
            .collect();
        log.append(&mut pack(0, 0, &records), n).unwrap();
    }
~~~

Replace it with:

~~~rust
            .collect();
        log.append(&mut pack(0, 0, &records), n, 1).unwrap();
    }
~~~

<!-- edit: stream/tests/serve.rs -->
~~~rust
    let mut log = Log::open(&dir, Config::default()).unwrap();
    log.append(&mut batch(0, 3), 1).unwrap();
    assert!(
~~~

Replace it with:

~~~rust
    let mut log = Log::open(&dir, Config::default()).unwrap();
    log.append(&mut batch(0, 3), 1, 1).unwrap();
    assert!(
~~~

<!-- edit: stream/tests/serve.rs -->
~~~rust
    let safe = log.locate(0, 1000).unwrap().unwrap().length;
    log.append(&mut batch(3, 3), 1).unwrap();
    assert_eq!(log.locate(0, 1000).unwrap().unwrap().length, safe);
~~~

Replace it with:

~~~rust
    let safe = log.locate(0, 1000).unwrap().unwrap().length;
    log.append(&mut batch(3, 3), 1, 1).unwrap();
    assert_eq!(log.locate(0, 1000).unwrap().unwrap().length, safe);
~~~

<!-- edit: stream/tests/retry.rs -->
~~~rust
        let end = log.end();
        let offset = log.append(&mut batch(producer + 1, next), round).unwrap();
        assert_eq!(offset, end);
~~~

Replace it with:

~~~rust
        let end = log.end();
        let offset = log
            .append(&mut batch(producer + 1, next), round, 1)
            .unwrap();
        assert_eq!(offset, end);
~~~

<!-- edit: stream/tests/retry.rs -->
~~~rust
            };
            let again = log.append(&mut batch(producer, sequence), round).unwrap();
            assert_eq!(again, offset, "round {round}, producer {producer}");
            let skipped = log.append(&mut batch(producer, sequence + 2), round);
            assert!(skipped.is_err(), "a batch is missing");
~~~

Replace it with:

~~~rust
            };
            let again = log
                .append(&mut batch(producer, sequence), round, 1)
                .unwrap();
            assert_eq!(again, offset, "round {round}, producer {producer}");
            let skipped = log.append(&mut batch(producer, sequence + 2), round, 1);
            assert!(skipped.is_err(), "a batch is missing");
~~~

<!-- edit: stream/examples/compact.rs -->
~~~rust
        });
        log.append(&mut pack(0, 0, &records.collect::<Vec<_>>()), first)?;
    }
~~~

Replace it with:

~~~rust
        });
        log.append(&mut pack(0, 0, &records.collect::<Vec<_>>()), first, 1)?;
    }
~~~

<!-- edit: stream/examples/group.rs -->
~~~rust
            let mut log = log.lock().unwrap();
            let first = log.append(&mut batch, 0)?;
            log.sync()?;
~~~

Replace it with:

~~~rust
            let mut log = log.lock().unwrap();
            let first = log.append(&mut batch, 0, 1)?;
            log.sync()?;
~~~

<!-- edit: stream/examples/serve.rs -->
~~~rust
    while log.tail().1 < SIZE {
        log.append(&mut pack(0, 0, &[record; 100]), 0)?;
    }
~~~

Replace it with:

~~~rust
    while log.tail().1 < SIZE {
        log.append(&mut pack(0, 0, &[record; 100]), 0, 1)?;
    }
~~~

New tests, with three brokers in one process:

<!-- file: stream/tests/copy.rs -->
~~~rust
use std::{
    fs,
    net::TcpListener,
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use stream::{
    batch::{Record, pack},
    broker::Broker,
    log::Config,
    replica::Role,
    server,
};

const SMALL: Config = Config {
    segment: 2000,
    spacing: 500,
};

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("stream-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        Self(path)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A broker with one partition, and the address where it's served.
fn broker(dir: &Path, needed: usize) -> (Arc<Broker>, String) {
    let broker = Broker::with_copies(dir, 1, SMALL, Duration::ZERO, needed).unwrap();
    let broker = Arc::new(broker);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let served = broker.clone();
    thread::spawn(move || server::serve(listener, served));
    (broker, address)
}

fn follow(broker: &Broker, me: u64, leader: &str) {
    let leader = leader.to_string();
    broker.partitions()[0]
        .assume(me, 1, Role::Follower { leader })
        .unwrap();
}

fn batch(n: u64) -> Vec<u8> {
    let value = n.to_string();
    let record = Record {
        key: b"n",
        value: Some(value.as_bytes()),
    };
    pack(7, n, &vec![record; n as usize % 3 + 1])
}

/// The contents of all segments, one after the other.
fn files(dir: &Path) -> Vec<(String, Vec<u8>)> {
    let entries = fs::read_dir(dir.join("0"))
        .unwrap()
        .map(|e| e.unwrap().path());
    let logs = entries.filter(|path| path.extension().is_some_and(|e| e == "log"));
    let name = |path: &PathBuf| path.file_name().unwrap().to_string_lossy().into_owned();
    let mut files: Vec<_> = logs.map(|p| (name(&p), fs::read(&p).unwrap())).collect();
    files.sort();
    files
}

fn until(what: &str, mut done: impl FnMut() -> bool) {
    let started = Instant::now();
    while !done() {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "waited too long: {what}"
        );
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn the_copies_are_the_same_to_the_last_byte() {
    let dir = Dir::new("copies");
    let at = |n: u64| dir.0.join(n.to_string());
    let (leader, address) = broker(&at(1), 2);
    let in_sync = vec![1, 2, 3];
    leader.partitions()[0]
        .assume(1, 1, Role::Leader { in_sync })
        .unwrap();
    let (second, _) = broker(&at(2), 2);
    let (third, _) = broker(&at(3), 2);
    follow(&second, 2, &address);
    follow(&third, 3, &address);
    let mut next = 0;
    for n in 0..200 {
        let bytes = batch(n);
        assert_eq!(leader.partitions()[0].append(bytes).unwrap(), next);
        next += n % 3 + 1;
        // An answer means that it's on three disks. So the files have it, right now.
        if n % 20 == 0 {
            let expected = files(&at(1));
            assert_eq!(files(&at(2)), expected, "copy 2 after batch {n}");
            assert_eq!(files(&at(3)), expected, "copy 3 after batch {n}");
        }
    }
    assert!(files(&at(1)).len() > 5);
    // Followers don't take batches.
    assert!(second.partitions()[0].append(batch(200)).is_err());
}

#[test]
fn nothing_is_promised_or_shown_before_all_copies_have_it() {
    let dir = Dir::new("promise");
    let (leader, address) = broker(&dir.0.join("1"), 2);
    let partition = leader.partitions()[0].clone();
    let role = Role::Leader {
        in_sync: vec![1, 2],
    };
    partition.assume(1, 1, role).unwrap();

    let error = partition.append(batch(0)).unwrap_err().to_string();
    assert_eq!(error, "the other copies don't have it yet");
    let reader = partition.reader();
    assert!(
        reader.fetch(0, 1000, Duration::ZERO).unwrap().is_none(),
        "shown too early"
    );

    // A copy that says "I have nothing yet" gets the batch. That doesn't mean that it has it.
    assert!(
        partition
            .copy(2, 1, 0, 1000, Duration::ZERO)
            .unwrap()
            .is_some()
    );
    assert!(
        reader.fetch(0, 1000, Duration::ZERO).unwrap().is_none(),
        "sent isn't saved"
    );

    // With a real one, both follow. And the producer can ask again, and gets its offset.
    let (second, _) = broker(&dir.0.join("2"), 2);
    follow(&second, 2, &address);
    assert_eq!(partition.append(batch(0)).unwrap(), 0);
    assert!(reader.fetch(0, 1000, Duration::ZERO).unwrap().is_some());

    // Alone, a leader takes nothing at all.
    partition
        .assume(1, 2, Role::Leader { in_sync: vec![1] })
        .unwrap();
    let error = partition.append(batch(1)).unwrap_err().to_string();
    assert_eq!(error, "1 copies in sync, 2 needed");
}

#[test]
fn a_copy_that_was_away_catches_up() {
    let dir = Dir::new("catch");
    let (leader, address) = broker(&dir.0.join("1"), 1);
    let partition = leader.partitions()[0].clone();
    for round in 0..4 {
        let (second, _) = broker(&dir.0.join("2").join(round.to_string()), 1);
        follow(&second, 2, &address);
        for n in round * 50..round * 50 + 50 {
            partition.append(batch(n)).unwrap();
        }
        // It begins with nothing each time, and gets all of it, old and new.
        let (from, to) = (dir.0.join("1"), dir.0.join("2").join(round.to_string()));
        until("the copy to catch up", || files(&to) == files(&from));
    }
}
~~~

And the programs. `dump` shows the epoch, and `logd` can be told its role:

<!-- edit: stream/src/bin/dump.rs -->
~~~rust
    let mut offset = offset.unwrap_or(log.start());
    println!("   offset  records  producer  sequence   bytes  first record");
    while offset < log.end() {
~~~

Replace it with:

~~~rust
    let mut offset = offset.unwrap_or(log.start());
    println!("   offset  records  epoch  sequence   bytes  first record");
    while offset < log.end() {
~~~

<!-- edit: stream/src/bin/dump.rs -->
~~~rust
            let (first, count) = (batch.first, batch.count);
            let (producer, sequence) = (batch.producer, batch.sequence);
            let size = bytes.len();
            print!("{first:>9}  {count:>7}  {producer:>8}  {sequence:>8}  {size:>6}  ");
            if let Some((_, record)) = batch.records().next() {
~~~

Replace it with:

~~~rust
            let (first, count) = (batch.first, batch.count);
            let (epoch, sequence) = (batch.epoch, batch.sequence);
            let size = bytes.len();
            print!("{first:>9}  {count:>7}  {epoch:>5}  {sequence:>8}  {size:>6}  ");
            if let Some((_, record)) = batch.records().next() {
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
//! session=MS       a group member that's quiet for longer loses its partitions
~~~

Replace it with:

~~~rust
//! session=MS       a group member that's quiet for longer loses its partitions
//!
//! For three copies of each partition, start one with id=1 copies=3, and two others with
//! id=2 leader=PORT and id=3 leader=PORT, where PORT is that of the first.
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
    log::Config,
    server,
~~~

Replace it with:

~~~rust
    log::Config,
    replica::Role,
    server,
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust

const OPTIONS: [&str; 6] = ["partitions", "segment", "age", "size", "compact", "session"];
~~~

Replace it with:

~~~rust

const OPTIONS: [&str; 9] = [
    "partitions",
    "segment",
    "age",
    "size",
    "compact",
    "session",
    "id",
    "copies",
    "leader",
];
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
    let partitions = number("partitions").unwrap_or(1) as u32;
    let broker = Arc::new(Broker::open(Path::new(dir), partitions, config, session)?);
    let readers = broker.partitions().iter().map(|writer| writer.reader());
    let ends: Vec<_> = readers
        .clone()
        .map(|reader| reader.end().to_string())
        .collect();
~~~

Replace it with:

~~~rust
    let partitions = number("partitions").unwrap_or(1) as u32;
    let copies = number("copies").unwrap_or(1);
    let needed = if copies > 1 { 2 } else { 1 };
    let broker = Broker::with_copies(Path::new(dir), partitions, config, session, needed)?;
    let broker = Arc::new(broker);
    if let Some(id) = number("id") {
        let role = match number("leader") {
            Some(port) => Role::Follower {
                leader: format!("127.0.0.1:{port}"),
            },
            None => Role::Leader {
                in_sync: (1..=copies).collect(),
            },
        };
        for partition in broker.partitions() {
            partition.assume(id, 1, role.clone())?;
        }
    }
    let readers = broker
        .partitions()
        .iter()
        .map(|partition| partition.reader());
    let ends: Vec<_> = readers
        .clone()
        .map(|reader| reader.high().to_string())
        .collect();
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path stream/Cargo.toml -->

The 30 old tests pass. A broker that nobody has given a role leads alone, with one copy, and then everything is as it was. The new ones:

~~~text
test a_copy_that_was_away_catches_up ... ok
test the_copies_are_the_same_to_the_last_byte ... ok
test nothing_is_promised_or_shown_before_all_copies_have_it ... ok
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.04s
~~~

The first one compares the *files* of all three, right after an answer. That's stronger than comparing records. It says that you could take any of the three disks, put it into another machine, and go on.

### Step 6: Three processes

From now on, a harness in Python starts the brokers and treats them badly. It grows with each lesson:

<!-- file: lab/streams.py -->
~~~python
"""Starts brokers as processes and does bad things to them.

streams.py MODE [PORT]"""

import hashlib
import os
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

BIN = Path("stream/target/release")


class Broker:
    """One logd with its directory. It can be frozen, killed and started again."""

    def __init__(self, work, number, port, *options):
        self.number, self.address = number, f"127.0.0.1:{port}"
        self.dir = work / f"broker-{number}"
        self.command = [BIN / "logd", self.dir, self.address, f"id={number}", *options]
        self.start()

    def start(self):
        log = open(f"{self.dir}.txt", "a")
        self.process = subprocess.Popen(self.command, stdout=subprocess.PIPE, stderr=log, text=True)
        assert self.process.stdout.readline(), f"broker {self.number} didn't start: see {log.name}"

    def signal(self, number):
        self.process.send_signal(number)

    def kill(self):
        self.signal(signal.SIGKILL)
        self.process.wait()

    def digest(self, partition=0):
        """One checksum over all the files of a partition."""
        files = sorted((self.dir / str(partition)).glob("*.log"))
        return hashlib.sha256(b"".join(path.read_bytes() for path in files)).hexdigest()[:16]


def logc(broker, *words, lines=()):
    text = "".join(f"{line}\n" for line in lines)
    return subprocess.Popen(
        [BIN / "logc", broker.address, *words], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
    ), text


def ask(broker, *words, lines=()):
    process, text = logc(broker, *words, lines=lines)
    return process.communicate(text, timeout=30)[0].strip()


def copies(work, port):
    leader = Broker(work, 1, port, "copies=3")
    others = [Broker(work, n, port + n - 1, f"leader={port}") for n in (2, 3)]
    brokers = [leader, *others]
    print(ask(leader, "put", lines=["ada=1", "ben=2", "cat=3"]))
    for broker in brokers:
        print(f"broker {broker.number}: {broker.digest()}")
    same = len({broker.digest() for broker in brokers}) == 1

    print("== broker 3 is frozen")
    others[1].signal(signal.SIGSTOP)
    started = time.monotonic()
    producer, text = logc(leader, "put", lines=["dan=4"])
    producer.stdin.write(text)
    producer.stdin.close()
    time.sleep(2)
    print(f"after 2 s the producer has {'an answer' if producer.poll() is not None else 'no answer'}")
    print(f"a reader sees {len(ask(leader, 'get', '0').splitlines())} records")
    others[1].signal(signal.SIGCONT)
    print(producer.stdout.read().strip(), f"after {time.monotonic() - started:.1f} s")
    print(f"a reader sees {len(ask(leader, 'get', '0').splitlines())} records")

    print("== broker 1 dies, and its disk is lost")
    for broker in brokers:
        broker.kill()
    leader.dir.rename(work / "lost")
    found = subprocess.run([BIN / "dump", others[0].dir / "0"], capture_output=True, text=True).stdout
    print(found.rstrip())
    assert same and "dan = 4" in found


def main():
    mode, port = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 7700
    with tempfile.TemporaryDirectory(prefix="streams-") as work:
        started = []
        start = Broker.start

        def remember(broker):
            start(broker)
            started.append(broker.process)

        Broker.start = remember
        try:
            {"copies": copies}[mode](Path(work), port)
        finally:
            for process in started:
                if process.poll() is None:
                    process.kill()
                    process.wait()


if __name__ == "__main__":
    os.environ["PYTHONUNBUFFERED"] = "1"
    main()
~~~

~~~bash
cargo build --release --bins --examples --manifest-path stream/Cargo.toml
python3 -B lab/streams.py copies
~~~

<!-- run: cargo build --release --bins --examples --manifest-path stream/Cargo.toml && python3 -B lab/streams.py copies | tee /dev/stderr | grep -q "dan = 4" -->

~~~text
offset 0 is safe
offset 1 is safe
offset 2 is safe
broker 1: 879d1136b87f90b2
broker 2: 879d1136b87f90b2
broker 3: 879d1136b87f90b2
== broker 3 is frozen
after 2 s the producer has no answer
a reader sees 3 records
offset 3 is safe after 2.0 s
a reader sees 4 records
== broker 1 dies, and its disk is lost
   offset  records  epoch  sequence   bytes  first record
        0        1      1         0      68  ada = 1
        1        1      1         1      68  ben = 2
        2        1      1         2      68  cat = 3
        3        1      1         0      68  dan = 4
next offset 4, 1 segments
~~~

Three acts:

1. Three records, and one checksum for all three directories.
2. Broker 3 is frozen. The producer gets no answer, although two of three copies have the record. A reader sees nothing of it. Two seconds later the broker wakes up, and both happen at once.
3. The leader dies, *and its disk is gone*. Broker 2 has all four records.

Compare the second act with your Raft group. There, two of three would have been enough, and nobody would have noticed the frozen one. Why not here?

<details>
<summary>Answer</summary>

Raft decides anew for each entry which majority has it. That's why it needs an election in which every candidate's log is compared. Here the *list* decides, and it's the same for each batch. The advantage: whoever is on the list has everything that was ever promised, so any of them can take over, without comparing. With three copies you can lose two, where Raft can lose only one. The price is that one slow copy holds everyone up, until somebody takes it off the list. That's the next lesson, and Raft will decide about the list.

</details>

## Break it

**Count what was sent.** It would be quicker to count a batch as soon as the leader has sent it, and not to wait for the next question. In `copy`, just before `return Ok(found);`, add:

~~~rust
                if found.is_some() {
                    let end = log.end();
                    log.heard(replica, epoch, end)?;
                    self.shared.grew.notify_all();
                }
~~~

~~~text
test the_copies_are_the_same_to_the_last_byte ... FAILED
test a_copy_that_was_away_catches_up ... ok
test nothing_is_promised_or_shown_before_all_copies_have_it ... FAILED
thread 'the_copies_are_the_same_to_the_last_byte' (2998194) panicked at tests/copy.rs:110:13:
assertion `left == right` failed: copy 2 after batch 0
thread 'nothing_is_promised_or_shown_before_all_copies_have_it' (2998193) panicked at tests/copy.rs:144:5:
sent isn't saved
test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.03s
~~~

"Copy 2 after batch 0": the producer had its answer, and the follower's file didn't have the batch. Usually it arrives a moment later, and nobody ever notices. If the leader dies in that moment, the record is gone, although it was promised. The faster version isn't faster at the same thing. It promises less.

Take it out again.

## What it can't do yet

- **Nobody replaces a dead leader.** The records are safe on two other disks, and nobody serves them.
- **One dead follower stops everything.** The list is fixed.
- **Two syncs, one after the other.** Followers get only what the leader has synced itself. So each batch waits for the leader's disk and then for the follower's. Lesson 06 measures that.
- **Replicated partitions can only be deleted from the front.** If you start `logd` with `compact=` on three brokers, each one compacts on its own, at another time. The files aren't the same any more. Think about what that means for lesson 02, where a follower compares its past with the leader's.

## Check it

- 33 Rust tests pass.
- `lab/streams.py copies` shows three equal checksums, no answer while a copy is frozen, and all records on broker 2 at the end.
- You can say why asking for offset 8 is a promise.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `the other copies don't have it yet` | A copy on the list isn't running, or can't reach the leader. Look at `broker-N.txt` in the lab's directory |
| `a batch from 5, but the log ends at 3` | The follower asked for the wrong offset, or appended a batch that came before its own end |
| The checksums differ, but the records are the same | The follower stamped the batches itself, so the times differ |
| `not the batch that belongs here` with an old directory | The format has changed. Start with an empty directory |
| An old test hangs | A broker without a role must lead alone. Look at `Replica::new` |

Next: [Decide who leads](02-decide-who-leads.md).

Read more: [Kafka's design page](https://kafka.apache.org/41/design/design/#replication) on replication, which also compares in-sync lists with majorities.
