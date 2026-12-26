# 04 A meter without a disk

> Stream processor capstone · Time: ~8 h · Builds on: 03, [Storage 08 lesson 08](../../08-a-log-and-its-readers/lessons/08-state-that-survives.md)

## The problem

The meter from Storage 08 survives any crash, as long as it's started again *on the same machine*. Its checkpoint is a file there, and a lock on that file keeps a second meter away. If the machine is gone, so are both.

Now three meters should share the partitions, on three machines, and each of them should be able to take over from any other. So the checkpoint has to live somewhere that all of them can reach. And the lock has to work between machines, where no kernel can tell you who's still alive.

You have a place that's copied three times and never forgets: a log.

## The mental model

~~~text
 state partition:
   … │ checkpoint │ checkpoint │ CLAIM   │ ← nothing from owner 1 can come after this
     │ by owner 1 │ by owner 1 │ owner 2 │
              ▲
              └── the last one before the claim: that's where owner 2 goes on
~~~

| Term | Meaning here |
|---|---|
| **Fence** | A number for each owner of a producer's name. The log refuses batches from an owner with a lower number than one it has seen |
| **Claim** | The first batch of a new owner. It says nothing but "from now on it's me" |
| **Zombie** | An owner that has been replaced and doesn't know it |

## The pattern

**Claim first, then read.** It feels natural to do it the other way round: look up the state, then take over. But between the two, the old owner may write one more checkpoint. The new one would go on from the state before it, and what the old one did last would be lost, or done twice.

After the claim, nothing from the old owner is accepted any more. So whatever you read up to there is final. Your Raft leaders do the same: a new one first commits an entry in its own term, and only then trusts what it reads.

## Build it

### Step 1: A name with owners

The field `fence` has been in every batch since lesson 01, and it was always zero. Now the log looks at it:

<!-- edit: stream/src/producers.rs -->
~~~rust
struct Last {
    sequence: u64,
~~~

Replace it with:

~~~rust
struct Last {
    /// Which owner of the name sent it.
    fence: u64,
    sequence: u64,
~~~

<!-- edit: stream/src/producers.rs -->
~~~rust
    pub fn check(&self, batch: &Batch) -> Result<Option<u64>, String> {
        let (producer, sequence) = (batch.producer, batch.sequence);
        let Some(last) = self.0.get(&producer) else {
            return Ok(None); // Also for producer 0, which is everyone without a name.
        };
        if sequence == last.sequence {
            Ok(Some(last.first))
~~~

Replace it with:

~~~rust
    pub fn check(&self, batch: &Batch) -> Result<Option<u64>, String> {
        let (producer, fence, sequence) = (batch.producer, batch.fence, batch.sequence);
        let Some(last) = self.0.get(&producer) else {
            return Ok(None); // Also for producer 0, which is everyone without a name.
        };
        if fence < last.fence {
            let new = last.fence;
            Err(format!(
                "producer {producer} belongs to owner {new} now, not {fence}"
            ))
        } else if fence > last.fence {
            // A new owner starts to count from zero.
            match sequence {
                0 => Ok(None),
                _ => Err(format!("the first batch of owner {fence} is {sequence}")),
            }
        } else if sequence == last.sequence {
            Ok(Some(last.first))
~~~

<!-- edit: stream/src/producers.rs -->
~~~rust
            let last = Last {
                sequence: batch.sequence,
~~~

Replace it with:

~~~rust
            let last = Last {
                fence: batch.fence,
                sequence: batch.sequence,
~~~

<!-- edit: stream/src/producers.rs -->
~~~rust
        let numbers = self.0.iter();
        let numbers = numbers.flat_map(|(id, l)| [*id, l.sequence, l.first, l.time]);
        checked::save(path, &checked::numbers(numbers))
~~~

Replace it with:

~~~rust
        let numbers = self.0.iter();
        let numbers = numbers.flat_map(|(id, l)| [*id, l.fence, l.sequence, l.first, l.time]);
        checked::save(path, &checked::numbers(numbers))
~~~

<!-- edit: stream/src/producers.rs -->
~~~rust
        let groups = checked::groups(&checked::load(path).ok()??);
        let last = |[id, sequence, first, time]: [u64; 4]| {
            let last = Last {
                sequence,
~~~

Replace it with:

~~~rust
        let groups = checked::groups(&checked::load(path).ok()??);
        let last = |[id, fence, sequence, first, time]: [u64; 5]| {
            let last = Last {
                fence,
                sequence,
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust
    pub producer: u64,
    /// Tells an old owner of the producer's name from a new one. Zero until lesson 04.
    pub fence: u64,
~~~

Replace it with:

~~~rust
    pub producer: u64,
    /// Tells an old owner of the producer's name from a new one. Zero if it has only one.
    pub fence: u64,
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust

/// Writes the three numbers that only the leader knows.
~~~

Replace it with:

~~~rust

/// Says which owner of the producer's name sends it.
pub fn fence(batch: &mut [u8], fence: u64) {
    batch[32..40].copy_from_slice(&fence.to_le_bytes());
}

/// Writes the three numbers that only the leader knows.
~~~

<!-- edit: stream/src/batch.rs -->
~~~rust
    stamp(&mut bytes, batch.first, batch.time, batch.epoch);
    bytes[32..40].copy_from_slice(&batch.fence.to_le_bytes());
    stretch(&mut bytes, batch.next());
~~~

Replace it with:

~~~rust
    stamp(&mut bytes, batch.first, batch.time, batch.epoch);
    fence(&mut bytes, batch.fence);
    stretch(&mut bytes, batch.next());
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
    id: u64,
    /// The number of the next batch.
~~~

Replace it with:

~~~rust
    id: u64,
    /// Which owner of this name I am. A log refuses everyone with a lower number than one
    /// that it has seen.
    pub fence: u64,
    /// The number of the next batch.
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
            id,
            sequence,
~~~

Replace it with:

~~~rust
            id,
            fence: 0,
            sequence,
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
        // Every try sends the same bytes, with the same number.
        let batch = batch::pack(self.id, self.sequence, records);
        let until = Instant::now() + self.patience;
~~~

Replace it with:

~~~rust
        // Every try sends the same bytes, with the same number.
        let mut batch = batch::pack(self.id, self.sequence, records);
        batch::fence(&mut batch, self.fence);
        let until = Instant::now() + self.patience;
~~~

This happens where it can't be avoided: in the log, on the leader, in the same step in which a batch is accepted or not. A check in the meter ("am I still the owner?") would be worth nothing. The meter could fall asleep right after it.

### Step 2: A group for some of the partitions

The cluster has partitions for the reports, one for the bills, and one for the meters' state. A group of meters must share only the first ones. If it shared all of them, a meter might get the bills and the state, and have nothing to do while another one does all the work. So a heartbeat now says how many partitions the group reads:

<!-- edit: stream/src/groups.rs -->
~~~rust
    places: Vec<Place>,
}
~~~

Replace it with:

~~~rust
    places: Vec<Place>,
    /// It reads only so many of the partitions, the first ones.
    reads: usize,
}
~~~

<!-- edit: stream/src/groups.rs -->
~~~rust
                members: BTreeMap::new(),
                places: (0..)
~~~

Replace it with:

~~~rust
                members: BTreeMap::new(),
                reads: self.partitions.len(),
                places: (0..)
~~~

<!-- edit: stream/src/groups.rs -->
~~~rust
    /// The member is alive, and a member from now on if it wasn't one yet. Returns what's its.
    pub fn beat(&mut self, name: &str, member: u64, now: Instant) -> io::Result<Vec<Place>> {
        self.group(name).members.insert(member, now);
        self.share(name, now)?;
~~~

Replace it with:

~~~rust
    /// The member is alive, and a member from now on if it wasn't one yet. Returns what's its.
    /// If `reads` isn't zero, the group wants only so many partitions.
    pub fn beat(
        &mut self,
        name: &str,
        member: u64,
        reads: u32,
        now: Instant,
    ) -> io::Result<Vec<Place>> {
        let group = self.group(name);
        group.members.insert(member, now);
        if reads > 0 {
            group.reads = group.places.len().min(reads as usize);
        }
        self.share(name, now)?;
~~~

<!-- edit: stream/src/groups.rs -->
~~~rust
        }
        let (each, mut extra) = (
            group.places.len() / load.len(),
            group.places.len() % load.len(),
        );
        let mut free = Vec::new();
        for (i, place) in group.places.iter().enumerate() {
            match load.get_mut(&place.owner) {
~~~

Replace it with:

~~~rust
        }
        let (each, mut extra) = (group.reads / load.len(), group.reads % load.len());
        let mut free = Vec::new();
        for (i, place) in group.places[..group.reads].iter().enumerate() {
            match load.get_mut(&place.owner) {
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
    Partitions,
    /// I'm in this group, and I'm alive. What's mine?
    Beat { member: u64, group: &'a str },
    /// I'm not in this group any more.
~~~

Replace it with:

~~~rust
    Partitions,
    /// I'm in this group, and I'm alive. What's mine? If `reads` isn't zero, the group reads
    /// only so many of the partitions.
    Beat {
        member: u64,
        reads: u32,
        group: &'a str,
    },
    /// I'm not in this group any more.
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            Self::Where { partition } => with(12, &[partition.into()], b""),
            Self::Beat { member, group } => with(6, &[member], group.as_bytes()),
            Self::Leave { member, group } => with(7, &[member], group.as_bytes()),
~~~

Replace it with:

~~~rust
            Self::Where { partition } => with(12, &[partition.into()], b""),
            Self::Beat {
                member,
                reads,
                group,
            } => with(6, &[member, reads.into()], group.as_bytes()),
            Self::Leave { member, group } => with(7, &[member], group.as_bytes()),
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            6 => {
                let member = number()?;
                return Some(Self::Beat {
                    member,
                    group: str::from_utf8(rest).ok()?,
~~~

Replace it with:

~~~rust
            6 => {
                let (member, reads) = (number()?, small(number()?)?);
                return Some(Self::Beat {
                    member,
                    reads,
                    group: str::from_utf8(rest).ok()?,
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
        Request::Partitions => Response::Number(broker.partitions().len() as u64),
        Request::Beat { member, group } => {
            Response::Places(broker.groups(|groups| groups.beat(group, member, Instant::now()))?)
        }
        Request::Leave { member, group } => {
~~~

Replace it with:

~~~rust
        Request::Partitions => Response::Number(broker.partitions().len() as u64),
        Request::Beat {
            member,
            reads,
            group,
        } => Response::Places(
            broker.groups(|groups| groups.beat(group, member, reads, Instant::now()))?,
        ),
        Request::Leave { member, group } => {
~~~

<!-- edit: stream/src/client.rs -->
~~~rust

    pub fn beat(&mut self, group: &str, member: u64) -> io::Result<Vec<Place>> {
        self.list(Request::Beat { member, group })
    }
~~~

Replace it with:

~~~rust

    /// If `reads` isn't zero, the group wants only so many of the partitions.
    pub fn beat(&mut self, group: &str, member: u64, reads: u32) -> io::Result<Vec<Place>> {
        self.list(Request::Beat {
            member,
            reads,
            group,
        })
    }
~~~

<!-- edit: stream/src/consumer.rs -->
~~~rust
    pub most: u32,
}
~~~

Replace it with:

~~~rust
    pub most: u32,
    /// The group reads only so many of the partitions, the first ones. Zero means all.
    pub reads: u32,
}
~~~

<!-- edit: stream/src/consumer.rs -->
~~~rust
            most: 64 << 10,
        })
~~~

Replace it with:

~~~rust
            most: 64 << 10,
            reads: 0,
        })
~~~

<!-- edit: stream/src/consumer.rs -->
~~~rust

    /// New batches from my partitions, if there are any. The heartbeat is in here and not in
    /// a thread of its own. So it stops when the work gets stuck, and not only when the
    /// process dies.
    pub fn poll(&mut self) -> io::Result<Vec<(u32, Vec<u8>)>> {
        if self.beat.is_none_or(|beat| beat.elapsed() >= self.every) {
            self.beat = Some(Instant::now());
            let (group, member) = (self.group.clone(), self.member);
            match self.coordinate(|client| client.beat(&group, member)) {
                Ok(mine) => self.accept(mine),
~~~

Replace it with:

~~~rust

    /// Says that I'm alive, if it's time for that, and finds out what's mine.
    pub fn beat(&mut self) -> io::Result<()> {
        if self.beat.is_none_or(|beat| beat.elapsed() >= self.every) {
            self.beat = Some(Instant::now());
            let (group, member, reads) = (self.group.clone(), self.member, self.reads);
            match self.coordinate(|client| client.beat(&group, member, reads)) {
                Ok(mine) => self.accept(mine),
~~~

<!-- edit: stream/src/consumer.rs -->
~~~rust
        }
        let mut found = Vec::new();
~~~

Replace it with:

~~~rust
        }
        Ok(())
    }

    /// Somebody says that a partition isn't mine any more. So ask again right away.
    pub fn doubt(&mut self) {
        self.beat = None;
    }

    /// New batches from my partitions, if there are any. The heartbeat is in here and not in
    /// a thread of its own. So it stops when the work gets stuck, and not only when the
    /// process dies.
    pub fn poll(&mut self) -> io::Result<Vec<(u32, Vec<u8>)>> {
        self.beat()?;
        let mut found = Vec::new();
~~~

<!-- edit: stream/src/consumer.rs -->
~~~rust
        if !late.is_empty() {
            self.beat = None; // Ask at once what's still mine.
        }
~~~

Replace it with:

~~~rust
        if !late.is_empty() {
            self.doubt();
        }
~~~

### Step 3: The meter

<!-- file: stream/src/meter.rs -->
~~~rust
//! Reads what machines report, adds it up for each tenant and hour, and writes the totals
//! into another partition. It has no disk: what it must remember is in a third partition. So
//! any other process, on any machine, can go on where this one stops.

use std::{io, time::Duration};

use crate::{
    batch::{Batch, Record},
    checked::{self, numbers},
    client::Client,
    cluster::Cluster,
    producer::Producer,
    windows::{Event, Rules, Total, Windows},
};

/// Take a new checkpoint at the latest after so many bytes of input.
const ENOUGH: usize = 1 << 20;

/// The text of a report: the machine, the time in milliseconds, and the amount.
pub fn report(source: u64, time: u64, amount: u64) -> String {
    format!("{source} {time} {amount}")
}

fn parse<'a>(record: &Record<'a>) -> Option<Event<'a>> {
    let text = str::from_utf8(record.value?).ok()?;
    let mut numbers = text.split(' ').map(|number| number.parse().ok());
    let event = Event {
        key: record.key,
        source: numbers.next()??,
        time: numbers.next()??,
        amount: numbers.next()??,
    };
    numbers.next().is_none().then_some(event)
}

/// How the partitions are used: the first ones for reports, then one for the bills, and one
/// for the meters' own state.
#[derive(Clone, Copy, Debug)]
pub struct Layout {
    pub reports: u32,
    pub bills: u32,
    pub state: u32,
}

impl Layout {
    pub fn of(cluster: &Cluster) -> io::Result<Self> {
        let count = cluster.partitions()?;
        let reports = count.checked_sub(2).filter(|reports| *reports > 0);
        let reports = reports.ok_or(io::Error::other("a meter needs at least 3 partitions"))?;
        Ok(Self {
            reports,
            bills: reports,
            state: reports + 1,
        })
    }
}

/// Everything that has to survive, for one partition with reports. All of it is in one
/// record, because all of it belongs to the same moment.
struct State {
    windows: Windows,
    /// The first offset of the input that isn't in the windows yet.
    position: u64,
    /// The number of the next batch of output.
    sequence: u64,
    /// Output that may have been sent or not. It has the number `sequence`.
    pending: Vec<Total>,
    /// Records that weren't reports.
    strange: u64,
}

impl State {
    fn save(&self) -> Vec<u8> {
        let count = self.pending.len() as u64;
        let mut bytes = numbers([self.position, self.sequence, self.strange, count]);
        for total in &self.pending {
            let length = total.key.len() as u64;
            bytes.extend(numbers([total.start, total.amount, total.revision, length]));
            bytes.extend(&total.key);
        }
        bytes.extend(self.windows.save());
        bytes
    }

    fn load(rules: Rules, mut bytes: &[u8]) -> Option<Self> {
        let mut take = |length: usize| {
            let (taken, rest) = bytes.split_at_checked(length)?;
            bytes = rest;
            Some(taken)
        };
        let [position, sequence, strange, count] = *checked::groups(take(32)?).first()?;
        let mut pending = Vec::new();
        for _ in 0..count {
            let [start, amount, revision, length] = *checked::groups(take(32)?).first()?;
            let key = take(length as usize)?.to_vec();
            pending.push(Total {
                key,
                start,
                amount,
                revision,
            });
        }
        let windows = Windows::load(rules, bytes)?;
        Some(Self {
            windows,
            position,
            sequence,
            pending,
            strange,
        })
    }
}

/// A moment between two steps, for tests that want to do something bad there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Moment {
    Claimed,
    Read,
    Saved,
    Sent,
}

pub type Hook = Box<dyn FnMut(Moment) -> io::Result<()> + Send>;

pub struct Meter {
    partition: u32,
    cluster: Cluster,
    /// The leader of the reports. None before the first question, and after an error.
    input: Option<Client>,
    output: Producer,
    /// Writes checkpoints. Only the newest owner of the partition can.
    checkpoints: Producer,
    state: State,
    /// Bytes of input since the last checkpoint.
    unsaved: usize,
    /// Called at every `Moment`. An error stops everything, like a crash.
    hook: Hook,
}

impl Meter {
    /// Takes over a partition. `fence` must be higher than that of every owner before.
    pub fn open(
        cluster: &Cluster,
        rules: Rules,
        partition: u32,
        fence: u64,
        mut hook: Hook,
    ) -> io::Result<Self> {
        let layout = Layout::of(cluster)?;
        let (name, patience) = (u64::from(partition) + 1, Duration::from_secs(10));
        let mut checkpoints = Producer::resume(cluster.clone(), patience, name, 0);
        (checkpoints.partition, checkpoints.fence) = (layout.state, fence);
        // First we make sure that nobody else can write a checkpoint any more. Only then we
        // read the last one. The other way round, there could be a newer one in between.
        let claimed = checkpoints.send(&[Record {
            key: &partition.to_le_bytes(),
            value: None,
        }])?;
        hook(Moment::Claimed)?;
        let state = match last_checkpoint(cluster, layout.state, partition, claimed)? {
            Some(bytes) => State::load(rules, &bytes)
                .ok_or_else(|| io::Error::other("a checkpoint of another version"))?,
            None => State {
                windows: Windows::new(rules),
                position: cluster.leader(partition)?.start()?,
                sequence: 0,
                pending: Vec::new(),
                strange: 0,
            },
        };
        let mut output = Producer::resume(cluster.clone(), patience, name, state.sequence);
        output.partition = layout.bills;
        let mut meter = Self {
            partition,
            cluster: cluster.clone(),
            input: None,
            output,
            checkpoints,
            state,
            unsaved: 0,
            hook,
        };
        // Perhaps the bills have it already. Then the log says so, and nothing happens.
        meter.send()?;
        Ok(meter)
    }

    /// Reads some input, and writes what follows from it. Returns false if there was nothing
    /// to do. After an error, this meter is of no use any more: open another one.
    pub fn step(&mut self, now: u64) -> io::Result<bool> {
        let mut input = match self.input.take() {
            Some(input) => input,
            None => self.cluster.leader(self.partition)?,
        };
        let batches = input.fetch(self.state.position, 256 << 10, Duration::ZERO)?;
        self.input = Some(input);
        for bytes in &batches {
            let batch = Batch::parse(bytes).map_err(io::Error::other)?;
            for (offset, record) in batch.records() {
                if offset < self.state.position {
                    continue; // The checkpoint was in the middle of this batch.
                }
                match parse(&record) {
                    Some(event) => self.state.windows.add(event, now),
                    None => self.state.strange += 1,
                }
            }
            self.state.position = batch.next();
            self.unsaved += bytes.len();
        }
        (self.hook)(Moment::Read)?;

        self.state.pending = self.state.windows.advance(now);
        let idle = batches.is_empty() && self.state.pending.is_empty();
        if !self.state.pending.is_empty() || self.unsaved >= ENOUGH {
            // First the promise, then the deed: whoever starts after a crash finds out from
            // the checkpoint what was about to be sent, and under which number.
            self.checkpoints.send(&[Record {
                key: &self.partition.to_le_bytes(),
                value: Some(&self.state.save()),
            }])?;
            self.unsaved = 0;
            (self.hook)(Moment::Saved)?;
            self.send()?;
            (self.hook)(Moment::Sent)?;
        }
        Ok(!idle)
    }

    fn send(&mut self) -> io::Result<()> {
        if self.state.pending.is_empty() {
            return Ok(());
        }
        let text = |total: &Total| {
            let key = format!("{}@{}", total.key.escape_ascii(), total.start);
            (key, format!("{} {}", total.amount, total.revision))
        };
        let texts: Vec<_> = self.state.pending.iter().map(text).collect();
        let records = texts.iter().map(|(key, value)| Record {
            key: key.as_bytes(),
            value: Some(value.as_bytes()),
        });
        self.output.send(&records.collect::<Vec<_>>())?;
        self.state.pending.clear();
        self.state.sequence += 1;
        Ok(())
    }

    /// The next offset to read, reports that came too late with their sum, and records that
    /// weren't reports.
    pub fn report(&self) -> (u64, (u64, u64), u64) {
        let state = &self.state;
        (state.position, state.windows.too_late, state.strange)
    }
}

/// The last checkpoint of this partition before the offset `until`.
fn last_checkpoint(
    cluster: &Cluster,
    log: u32,
    partition: u32,
    until: u64,
) -> io::Result<Option<Vec<u8>>> {
    let mut client = cluster.leader(log)?;
    let (mut offset, mut found) = (client.start()?, None);
    while offset < until {
        for bytes in client.fetch(offset, 1 << 20, Duration::from_secs(1))? {
            let batch = Batch::parse(&bytes).map_err(io::Error::other)?;
            for (at, record) in batch.records() {
                // A claim has no value. The checkpoint before it still counts.
                if at < until && record.key == partition.to_le_bytes() && record.value.is_some() {
                    found = record.value.map(<[u8]>::to_vec);
                }
            }
            offset = batch.next();
        }
    }
    Ok(found)
}
~~~

`step` is nearly the same as in Storage 08: read, add up, save, send. Only `save` has become `send` to another partition. The new part is in `open`: claim, read up to the claim, send again what was pending.

The bills aren't fenced. A zombie could send a batch of totals there. Why is that no problem?

<details>
<summary>Answer</summary>

It sends totals only after its checkpoint was accepted, and that one has the totals in it. So there are two cases. If the checkpoint came before the claim, the new owner has read it, and sends the same totals under the same number. Whoever comes second hears "I have that". If the checkpoint came after the claim, it was refused, and the zombie never gets as far as sending.

One fence is enough, if everything else has to go through it.

</details>

### Step 4: Many meters

<!-- file: stream/src/bin/meter.rs -->
~~~rust
//! meter ADDRESSES [stop]: turns reports into totals for each tenant and hour.
//!
//! Start as many as you like. They share the partitions as a group. With `stop`, it ends when
//! there is nothing left to do.

use std::{collections::BTreeMap, env, io, process, thread, time::Duration};

use stream::{
    cluster::Cluster,
    consumer::Consumer,
    meter::{Layout, Meter},
    windows::Rules,
    writer::now,
};

const MINUTE: u64 = 60_000;
const RULES: Rules = Rules {
    size: 60 * MINUTE,
    disorder: 5 * MINUTE,
    lateness: 60 * MINUTE,
    idle: 10 * MINUTE,
};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let (addresses, stop) = match &args[..] {
        [addresses] => (addresses, false),
        [addresses, word] if word == "stop" => (addresses, true),
        _ => return Err(io::Error::other("usage: meter ADDRESSES [stop]")),
    };
    let cluster = Cluster::parse(addresses)?;
    let mut group = Consumer::new(cluster.clone(), "meters", Duration::from_millis(300))?;
    group.reads = Layout::of(&cluster)?.reports;

    // For each partition that's ours, the epoch in which we got it, and a meter.
    let mut meters: BTreeMap<u32, (u64, Meter)> = BTreeMap::new();
    let (me, mut quiet, mut attempts) = (process::id(), 0, 0);
    loop {
        group.beat()?;
        let places: BTreeMap<_, _> = group.places().map(|p| (p.partition, p.epoch)).collect();
        meters.retain(|partition, (epoch, _)| places.get(partition) == Some(epoch));
        let mut busy = false;
        for (&partition, &epoch) in &places {
            let opened = match meters.remove(&partition) {
                Some((_, meter)) => Ok(meter),
                None => {
                    println!("[{me}] takes partition {partition} in epoch {epoch}");
                    // The epoch goes up with every owner. And if we open it again ourselves,
                    // after an error, that has to be a new owner too.
                    attempts += 1;
                    let fence = epoch << 20 | attempts;
                    Meter::open(&cluster, RULES, partition, fence, Box::new(|_| Ok(())))
                }
            };
            let worked = opened.and_then(|mut meter| {
                let worked = meter.step(now())?;
                meters.insert(partition, (epoch, meter));
                Ok(worked)
            });
            match worked {
                Ok(some) => busy |= some,
                Err(error) => {
                    // Perhaps it's somebody else's by now. If not, we take it up again.
                    println!("[{me}] partition {partition}: {error}");
                    group.doubt();
                }
            }
        }
        quiet = if busy || places.is_empty() {
            0
        } else {
            quiet + 1
        };
        if stop && quiet > 10 {
            break;
        }
        if !busy {
            thread::sleep(Duration::from_millis(50));
        }
    }
    for (partition, (_, meter)) in &meters {
        let (position, (count, amount), strange) = meter.report();
        println!(
            "partition {partition}: read up to {position}, {count} reports too late ({amount}), {strange} strange"
        );
    }
    group.leave()
}
~~~

The group gives each partition an epoch that goes up with every owner. That's exactly what a fence has to be, so you get the numbers for free. Almost: if a meter opens the same partition again after an error, in the same epoch, it needs a new number too, because it has written with the old one. So the lower 20 bits count the attempts.

A program for the reports, that knows the new layout:

<!-- edit: stream/examples/reports.rs -->
~~~rust
//! reports ADDRESS COUNT: eight machines report what twenty tenants use in six hours. Prints
//! the bill as it should be, one line for each tenant and hour.

use std::{collections::BTreeMap, env, io, net::ToSocketAddrs, time::Duration};

use klog::crc::crc32c;
use stream::{batch::Record, client::Client, meter::report, producer::Producer};
~~~

Replace it with:

~~~rust
//! reports ADDRESSES COUNT: eight machines report what twenty tenants use in six hours. Prints
//! the bill as it should be, one line for each tenant and hour.

use std::{collections::BTreeMap, env, io, time::Duration};

use klog::crc::crc32c;
use stream::{
    batch::Record,
    cluster::Cluster,
    meter::{Layout, report},
    producer::Producer,
};
~~~

<!-- edit: stream/examples/reports.rs -->
~~~rust
    let args: Vec<_> = env::args().skip(1).collect();
    let [address, count] = &args[..] else {
        return Err(io::Error::other("usage: reports ADDRESS COUNT"));
    };
    let address = address.to_socket_addrs()?.next().expect("an address");
    let count: u64 = count.parse().map_err(io::Error::other)?;
    let partitions = Client::connect(address)?.partitions()?;
~~~

Replace it with:

~~~rust
    let args: Vec<_> = env::args().skip(1).collect();
    let [addresses, count] = &args[..] else {
        return Err(io::Error::other("usage: reports ADDRESSES COUNT"));
    };
    let cluster = Cluster::parse(addresses)?;
    let count: u64 = count.parse().map_err(io::Error::other)?;
    let partitions = Layout::of(&cluster)?.reports;
~~~

<!-- edit: stream/examples/reports.rs -->
~~~rust
        lines.extend((0..8).map(|source| ("end".to_string(), report(source, 100 * HOUR, 0))));
        let mut producer = Producer::new(address, Duration::from_secs(10))?;
        producer.partition = partition;
~~~

Replace it with:

~~~rust
        lines.extend((0..8).map(|source| ("end".to_string(), report(source, 100 * HOUR, 0))));
        let mut producer = Producer::new(cluster.clone(), Duration::from_secs(10))?;
        producer.partition = partition;
~~~

The old lab for one machine has done its job:

~~~bash
rm lab/crashes.sh
~~~

<!-- run: rm lab/crashes.sh -->

### Step 5: Test it

<!-- file: stream/tests/meter.rs -->
~~~rust
use std::{
    collections::BTreeMap,
    fs, io,
    net::{SocketAddr, TcpListener},
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::Duration,
};

use stream::{
    batch::{Batch, Record, pack},
    broker::Broker,
    client::Client,
    cluster::Cluster,
    log::Config,
    meter::{Hook, Meter, Moment, report},
    server,
    windows::Rules,
};

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;
const RULES: Rules = Rules {
    size: HOUR,
    disorder: 2 * MINUTE,
    lateness: 30 * MINUTE,
    idle: 20 * MINUTE,
};

struct Random(u64);

impl Random {
    fn below(&mut self, limit: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        (self.0 >> 33) % limit
    }
}

fn dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("stream-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

/// One broker with a partition for reports, one for bills, and one for the state.
fn start(dir: &Path) -> SocketAddr {
    let broker = Broker::open(dir, 3, Config::default(), Duration::ZERO).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || server::serve(listener, Arc::new(broker)));
    address
}

/// Reads all totals, checks that each revision came once, and returns the last ones.
fn bill(address: SocketAddr) -> BTreeMap<String, u64> {
    let mut client = Client::connect(address).unwrap();
    client.partition = 1;
    let (mut bill, mut offset) = (BTreeMap::new(), 0);
    let mut revisions = BTreeMap::new();
    loop {
        let batches = client.fetch(offset, 1 << 20, Duration::ZERO).unwrap();
        if batches.is_empty() {
            return bill;
        }
        for bytes in batches {
            let batch = Batch::parse(&bytes).unwrap();
            for (_, record) in batch.records() {
                let key = String::from_utf8(record.key.to_vec()).unwrap();
                let value = str::from_utf8(record.value.unwrap()).unwrap();
                let (amount, revision) = value.split_once(' ').unwrap();
                let next = revisions.entry(key.clone()).or_insert(0);
                assert_eq!(revision, next.to_string(), "revision of {key}");
                *next += 1;
                bill.insert(key, amount.parse().unwrap());
            }
            offset = batch.next();
        }
    }
}

fn nothing() -> Hook {
    Box::new(|_| Ok(()))
}

fn append(client: &mut Client, reports: &[(String, String)]) {
    let records = reports.iter().map(|(key, value)| Record {
        key: key.as_bytes(),
        value: Some(value.as_bytes()),
    });
    client
        .append(&pack(0, 0, &records.collect::<Vec<_>>()))
        .unwrap();
}

/// Every machine says that it's much later now. That closes all windows.
fn finish(client: &mut Client) {
    for source in 0..3 {
        append(
            client,
            &[("end".to_string(), report(source, 100 * HOUR, 0))],
        );
    }
}

#[test]
fn whoever_takes_over_and_whenever_the_bill_is_right() {
    let dir = dir("meter");
    let (mut crashes, mut fenced, mut late) = (0, 0, 0);
    for seed in 0..4 {
        let address = start(&dir.join(seed.to_string()));
        let cluster = Cluster::from(address);
        let mut client = Client::connect(address).unwrap();
        let (mut random, mut sum, mut fence) = (Random(seed), 0, 0);
        let mut open = |crashes: bool| {
            fence += 1;
            let mut random = Random(seed * 1000 + fence);
            let hook: Hook = Box::new(move |moment| match random.below(8) {
                0 if crashes && moment != Moment::Claimed => Err(io::Error::other("crash")),
                _ => Ok(()),
            });
            Meter::open(&cluster, RULES, 0, fence, hook).unwrap()
        };
        let mut meter = open(true);
        // Owners that were replaced while they were alive. They don't know it.
        let mut old: Vec<Meter> = Vec::new();
        for round in 1..=80 {
            let now = round * 10 * MINUTE;
            let mut reports = Vec::new();
            for _ in 0..20 {
                let most = if random.below(10) == 0 { 100 } else { 2 };
                let time = now - random.below(most).min(now / MINUTE) * MINUTE;
                let amount = random.below(100) + 1;
                sum += amount;
                let key = format!("t{}", random.below(5));
                reports.push((key, report(random.below(3), time, amount)));
            }
            append(&mut client, &reports);
            if random.below(6) == 0 {
                old.push(std::mem::replace(&mut meter, open(true)));
            }
            for _ in 0..random.below(3) {
                if let Err(error) = meter.step(now) {
                    assert_eq!(error.to_string(), "crash");
                    crashes += 1;
                    meter = open(true);
                }
            }
            // The old ones go on as if nothing had happened, until somebody tells them.
            old.retain_mut(|meter| match meter.step(now) {
                Ok(_) => true,
                Err(error) => {
                    fenced += u64::from(error.to_string().contains("belongs to owner"));
                    false
                }
            });
        }
        finish(&mut client);
        let mut meter = open(false);
        while meter.step(810 * MINUTE).unwrap() {}
        let (_, (count, too_late), strange) = meter.report();
        assert_eq!(
            bill(address).values().sum::<u64>() + too_late,
            sum,
            "seed {seed}"
        );
        assert_eq!(strange, 0);
        late += count;
    }
    assert!(
        crashes > 20 && fenced > 20 && late > 10,
        "{crashes} {fenced} {late}"
    );
    fs::remove_dir_all(dir).unwrap();
}

/// The hardest moment: the old owner is only slow, and does its work while the new one starts.
#[test]
fn an_old_owner_can_not_slip_in_while_a_new_one_starts() {
    let dir = dir("slip");
    let address = start(&dir);
    let cluster = Cluster::from(address);
    let mut client = Client::connect(address).unwrap();
    let hour = |n: u64| [("ada".to_string(), report(1, n * HOUR, 7))];
    append(&mut client, &hour(0));
    let mut old = Meter::open(&cluster, RULES, 0, 1, nothing()).unwrap();
    while old.step(0).unwrap() {}

    // Now an hour is over. The old one has seen nothing of it yet.
    append(&mut client, &hour(1));
    append(&mut client, &hour(2));
    let hook: Hook = Box::new(move |moment| {
        if moment == Moment::Claimed {
            let error = old.step(0).expect_err("the old owner wrote a checkpoint");
            assert_eq!(
                error.to_string(),
                "producer 1 belongs to owner 2 now, not 1"
            );
        }
        Ok(())
    });
    let mut new = Meter::open(&cluster, RULES, 0, 2, hook).unwrap();
    finish(&mut client);
    while new.step(0).unwrap() {}
    let expected = [0, 1, 2].map(|n| (format!("ada@{}", n * HOUR), 7));
    assert_eq!(bill(address), BTreeMap::from(expected));
    fs::remove_dir_all(dir).unwrap();
}
~~~

<!-- edit: stream/tests/groups.rs -->
~~~rust
                        .iter()
                        .for_each(|&m| _ = groups.beat("g", m, now).unwrap());
                }
~~~

Replace it with:

~~~rust
                        .iter()
                        .for_each(|&m| _ = groups.beat("g", m, 0, now).unwrap());
                }
~~~

<!-- edit: stream/tests/groups.rs -->
~~~rust
        for &member in &alive {
            groups.beat("g", member, now).unwrap();
        }
~~~

Replace it with:

~~~rust
        for &member in &alive {
            groups.beat("g", member, 0, now).unwrap();
        }
~~~

<!-- edit: stream/tests/cluster.rs -->
~~~rust
    let mut two = three.cluster().leader(2).unwrap();
    one.beat("g", 1).unwrap();
    two.beat("g", 2).unwrap();
    let before = one.places("g").unwrap();
~~~

Replace it with:

~~~rust
    let mut two = three.cluster().leader(2).unwrap();
    one.beat("g", 1, 0).unwrap();
    two.beat("g", 2, 0).unwrap();
    let before = one.places("g").unwrap();
~~~

<!-- edit: stream/tests/cluster.rs -->
~~~rust
    // Member 1 is the first to be heard again. Member 2 must not lose its place for that.
    one.beat("g", 1).unwrap();
    assert_eq!(one.places("g").unwrap(), before);
~~~

Replace it with:

~~~rust
    // Member 1 is the first to be heard again. Member 2 must not lose its place for that.
    one.beat("g", 1, 0).unwrap();
    assert_eq!(one.places("g").unwrap(), before);
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test meter
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path stream/Cargo.toml -->

~~~text
test an_old_owner_can_not_slip_in_while_a_new_one_starts ... ok
test whoever_takes_over_and_whenever_the_bill_is_right ... ok
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 4.40s
~~~

In the first one, meters crash and are replaced all the time. The replaced ones aren't stopped: they stay in the list `old` and go on working. More than twenty times, one of them is told that it's no longer the owner.

The second one is the hardest moment made certain. The hook runs *inside* the start of the new meter, right after its claim, and lets the old one do a complete step.

### Step 6: On real processes

<!-- edit: lab/streams.py -->
~~~python

def logc(broker, *words, lines=()):
    text = "".join(f"{line}\n" for line in lines)
    return subprocess.Popen(
        [BIN / "logc", broker.address, *words], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
    ), text


def ask(broker, *words, lines=()):
    process, text = logc(broker, *words, lines=lines)
    return process.communicate(text, timeout=30)[0].strip()
~~~

Replace it with:

~~~python

def logc(broker, *words, lines=(), at=None):
    text = "".join(f"{line}\n" for line in lines)
    return subprocess.Popen(
        [BIN / "logc", at or broker.address, *words], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
    ), text


def ask(broker, *words, lines=(), at=None):
    process, text = logc(broker, *words, lines=lines, at=at)
    return process.communicate(text, timeout=30)[0].strip()
~~~

<!-- edit: lab/streams.py -->
~~~python

def main():
~~~

Replace it with:

~~~python

def totals(cluster, everyone, partition):
    """All lines of the bills as (key, amount, revision), in order."""
    found = ask(cluster.brokers[0], "get", "0", str(partition), at=everyone)
    lines = [line.split(": ", 1)[1].split(" = ") for line in found.splitlines()]
    return [(key, *value.split()) for key, value in lines if not key.startswith("end@")]


def check_bill(truth, lines):
    """Each revision once and in order, and the last one of each total is right."""
    seen, bill = {}, {}
    for key, amount, revision in lines:
        assert int(revision) == seen.get(key, -1) + 1, f"{key}: revision {revision} after {seen.get(key)}"
        seen[key], bill[key] = int(revision), amount
    wrong = {key for key in truth.keys() | bill.keys() if truth.get(key) != bill.get(key)}
    print(f"{len(lines)} totals told, {len(truth)} expected, {len(wrong)} wrong")
    assert not wrong, sorted(wrong)[:3]


def meters(work, port):
    with Streams(work, port, "partitions=4", "session=1500") as cluster:
        everyone = ",".join(broker.address for broker in cluster.brokers)
        meter = lambda *words: Watched(BIN / "meter", everyone, *words)
        reports = Watched(BIN / "examples/reports", everyone, "400000")
        first, second = meter(), meter()
        until("both to have a partition", lambda: all(
            any("takes" in line for _, line in one.lines) for one in (first, second)))
        time.sleep(0.5)
        print("one meter is frozen")
        first.process.send_signal(signal.SIGSTOP)
        time.sleep(2)
        leader = cluster.leader(3)
        print(f"broker {leader.number} dies, which leads the meters' state")
        leader.kill()
        time.sleep(2)
        print("the frozen one wakes up, and the other one is killed")
        first.process.send_signal(signal.SIGCONT)
        second.process.kill()
        time.sleep(0.5)
        leader.start()
        reports.finish()
        last = meter("stop")
        last.finish()
        first.stop()
        second.stop()
        for one in (first, second, last):
            print("\n".join(line for _, line in one.lines))
        truth = dict(line.split() for _, line in reports.lines)
        check_bill(truth, totals(cluster, everyone, 2))


def main():
~~~

<!-- edit: lab/streams.py -->
~~~python
        try:
            {"leaders": leaders, "clients": clients}[mode](Path(work), port)
        finally:
~~~

Replace it with:

~~~python
        try:
            {"leaders": leaders, "clients": clients, "meters": meters}[mode](Path(work), port)
        finally:
~~~

~~~bash
cargo build --release --bins --examples --manifest-path stream/Cargo.toml
python3 -B lab/streams.py meters
~~~

<!-- run: cargo build --quiet --release --bins --examples --manifest-path stream/Cargo.toml && METAD=$PWD/bin/metad METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal python3 -B lab/streams.py meters | tee /dev/stderr | grep -q "140 expected, 0 wrong" -->

~~~text
one meter is frozen
broker 1 dies, which leads the meters' state
the frozen one wakes up, and the other one is killed
[3123584] takes partition 0 in epoch 1
[3123584] takes partition 1 in epoch 1
[3123584] partition 1: producer 2 belongs to owner 2097153 now, not 1048578
[3123584] takes partition 1 in epoch 3
[3123584] takes partition 0 in epoch 3
[3123584] partition 1: producer 2 belongs to owner 4194305 now, not 3145731
[3123589] takes partition 1 in epoch 2
[3123589] takes partition 0 in epoch 2
[3123589] partition 0: Connection reset by peer (os error 104)
[3123589] takes partition 0 in epoch 2
[3125997] takes partition 1 in epoch 4
partition 1: read up to 200407, 0 reports too late (0), 0 strange
140 totals told, 140 expected, 0 wrong
~~~

400,000 reports from eight machines, two meters, and three brokers. The number in brackets is the process. Follow the story of the first meter:

1. It has both partitions in epoch 1, until the second meter joins and gets partition 1.
2. It's frozen, and the second one takes partition 0 as well, in epoch 2. A broker dies too, and the second meter has to open its partition again.
3. It wakes up, and wants to go on with partition 1. "Belongs to owner 2097153 now, not 1048578." That's epoch 2, attempt 1, against epoch 1, attempt 2: divide by 2²⁰.
4. The second meter is killed, and the first one gets both partitions back, in epoch 3.

In the end, there are 140 totals, each told once, and all of them right.

## Break it

**Read first, then claim.** In `Meter::open`, find the end of the state partition, read the last checkpoint before it, and only then send the claim. Leave the hook between the two:

~~~rust
        let end = cluster.leader(layout.state)?.end()?;
        let last = last_checkpoint(cluster, layout.state, partition, end)?;
        hook(Moment::Claimed)?;
        // … the claim …
        let state = match last {
~~~

~~~text
test an_old_owner_can_not_slip_in_while_a_new_one_starts ... FAILED
test whoever_takes_over_and_whenever_the_bill_is_right ... ok
thread 'an_old_owner_can_not_slip_in_while_a_new_one_starts' (3100077) panicked at tests/meter.rs:197:37:
the old owner wrote a checkpoint: true
test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 5.31s
error: test failed, to rerun pass `--test meter`
~~~

The old owner wrote a checkpoint, and nobody has read it. The totals in it may have been sent already. The new one counts the same reports again, and sends other totals under the same number, and the log drops them.

Look at the first test: it passes! Hundreds of changes of owners, crashes and zombies, and it doesn't notice. The gap between reading and claiming is a millisecond, and no zombie happened to work in it. For the hardest moments, don't hope for chance. Make them happen, with a hook at the right place.

Put the claim back in front.

## What it can't do yet

- **A checkpoint has to fit into one batch**, and it's written as a whole each time. With 20,000 tenants an hour, that's too much. Kafka Streams writes only what has changed, one record for each key, and compacts the partition.
- **The state partition only grows,** and a new owner reads all of it. That's an [exercise](../exercises.md), and it has a trap.
- **One lagging partition delays only its own tenants.** That's good. But nobody would notice. A real system would raise an alarm when a group is too far behind.

## Check it

- 41 Rust tests pass. (The meter has two new ones in place of its two old ones.)
- `lab/streams.py meters` ends with 0 wrong.
- You can explain, without looking, why the claim comes first, and why the bills need no fence.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `the first batch of owner … is …` | A producer got a new fence, but its numbers went on. A new owner starts at zero |
| `belongs to owner …` again and again for the same partition | The meter opens it in an old epoch. It has to ask the group first, see `doubt` |
| `a meter needs at least 3 partitions` | The brokers were started with fewer. The lab uses `partitions=4`: two for reports, one for bills, one for state |
| Some totals are missing, and none is wrong | A window isn't over yet for the slowest machine. `reports` closes them all at its end |

Next: [Break everything at once](05-break-everything-at-once.md).

Read more: [Kafka's design page](https://kafka.apache.org/41/design/design/#message-delivery-semantics) on transactions. Its transactional producer has a number for each owner too, the *producer epoch*, and raises it in the first step for the same reason.
