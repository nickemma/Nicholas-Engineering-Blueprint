# 06 Readers that share the work

> Storage engines track: A log and its readers · Time: ~8 h · Builds on: 05, [Event streams](../../../shared-units/event-streams/README.md)

## The problem

One reader isn't enough. So you start a second one, and now somebody has to decide who reads what. If both read everything, each record is done twice. If they split it, and one of them dies, its part must go to the other.

And dead is hard to tell from slow. A worker that the kernel has put to sleep for a minute looks exactly like one that has crashed. Its work is given away. Then it wakes up, in the middle of a line of code, and goes on as if nothing had happened.

## The mental model

~~~text
                    ┌──────────────┐
  key ──hash──▶     │ partition 0  │──┐
                    ├──────────────┤  ├──▶ worker A  ┐
                    │ partition 1  │──┘               ├ group "bills"
                    ├──────────────┤                  │
                    │ partition 2  │─────▶ worker B  ┘
                    └──────────────┘
   positions of "bills":   0: 21, epoch 2    1: 19, epoch 3    2: 40, epoch 1
~~~

| Term | Meaning here |
|---|---|
| **Partition** | A log of its own. A key always goes to the same one, so the records of a key stay in order |
| **Group** | Readers that share the work. Each partition belongs to one of them at a time. Another group reads everything again, for itself |
| **Position** | The first offset that the group hasn't done yet |
| **Commit** | "The group has done everything before this position" |
| **Heartbeat** | "I'm alive". A member that's quiet for longer than a **session** counts as dead |
| **Epoch** | A number for each partition of a group. It goes up every time the partition changes hands |

There can't be more busy readers than partitions. That's the one number to choose with care when you make a log, since changing it later sends old keys to new places.

## The pattern

**Don't try to find out who's alive. Number the owners.** You can't make sure that a sleeping worker is really gone. But you can make sure that nobody listens to it any more. Every owner gets a number that's higher than the last one. Whoever wants to change something has to show it, and an old number is refused. It's called a **fencing token**, and you've seen it before: a term in Raft does the same to an old leader.

Kafka has one such number for the whole group and calls it the *generation*. When it changes, everyone has to stop and join again. With a number for each partition, those that don't move don't notice.

**Keep the positions in a log.** They're facts about a key: "group `bills`, partition 0: epoch 2, position 21". Only the last one counts. That's a compacted log, and you've built one.

## Build it

### Step 1: Share the partitions

This is the core of the lesson. It knows nothing about the network, and time comes in as an argument, so that a test can let hours pass:

<!-- file: stream/src/groups.rs -->
~~~rust
//! Groups of readers that share the partitions, and how far each group is.

use std::{
    collections::{BTreeMap, HashMap},
    io,
    time::{Duration, Instant},
};

use crate::{
    batch::{Batch, Record, pack},
    checked::{groups, numbers},
    log::Log,
    reader::Reader,
    writer::Writer,
};

/// What a group knows about one partition.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Place {
    pub partition: u32,
    /// Goes up whenever the partition changes hands. Only the one who knows the current
    /// number may say how far the group is.
    pub epoch: u64,
    /// The first offset that isn't done yet.
    pub position: u64,
    /// The member that works on it, or 0.
    pub owner: u64,
}

impl Place {
    pub fn numbers(&self) -> [u64; 4] {
        [self.partition.into(), self.epoch, self.position, self.owner]
    }
}

impl From<[u64; 4]> for Place {
    fn from([partition, epoch, position, owner]: [u64; 4]) -> Self {
        let partition = partition as u32;
        Self {
            partition,
            epoch,
            position,
            owner,
        }
    }
}

struct Group {
    /// When we last heard from each member.
    members: BTreeMap<u64, Instant>,
    places: Vec<Place>,
}

pub struct Groups {
    groups: HashMap<String, Group>,
    /// One record for each group and partition: its epoch and position.
    log: Writer,
    partitions: Vec<Reader>,
    /// A member that's quiet for longer is dead to us.
    session: Duration,
}

impl Groups {
    /// Reads from the log how far every group was. Who was in it doesn't matter: whoever is
    /// still alive will say so.
    pub fn open(log: Log, partitions: Vec<Reader>, session: Duration) -> io::Result<Self> {
        let mut found = HashMap::new();
        let mut offset = log.start();
        while offset < log.end() {
            for bytes in log.read(offset, 1 << 20)? {
                let batch = Batch::parse(&bytes).map_err(io::Error::other)?;
                for (_, record) in batch.records() {
                    if let Some(&[epoch, position]) = groups(record.value.unwrap_or(b"")).first() {
                        found.insert(record.key.to_vec(), (epoch, position));
                    }
                }
                offset = batch.next();
            }
        }
        let (log, _) = Writer::start(log);
        let mut all = Self {
            groups: HashMap::new(),
            log,
            partitions,
            session,
        };
        for (key, (epoch, position)) in found {
            let (partition, name) = split(&key).ok_or(io::Error::other("a strange group"))?;
            if let Some(place) = all.group(name).places.get_mut(partition as usize) {
                (place.epoch, place.position) = (epoch, position);
            }
        }
        Ok(all)
    }

    pub fn reader(&self) -> Reader {
        self.log.reader()
    }

    fn group(&mut self, name: &str) -> &mut Group {
        self.groups
            .entry(name.to_string())
            .or_insert_with(|| Group {
                members: BTreeMap::new(),
                places: (0..)
                    .zip(&self.partitions)
                    .map(|(partition, reader)| Place {
                        partition,
                        position: reader.start(), // A new group begins with the oldest record.
                        ..Place::default()
                    })
                    .collect(),
            })
    }

    pub fn places(&mut self, name: &str) -> Vec<Place> {
        self.group(name).places.clone()
    }

    /// The member is alive, and a member from now on if it wasn't one yet. Returns what's its.
    pub fn beat(&mut self, name: &str, member: u64, now: Instant) -> io::Result<Vec<Place>> {
        self.group(name).members.insert(member, now);
        self.share(name, now)?;
        let places = &self.group(name).places;
        Ok(places
            .iter()
            .filter(|p| p.owner == member)
            .copied()
            .collect())
    }

    pub fn leave(&mut self, name: &str, member: u64, now: Instant) -> io::Result<()> {
        self.group(name).members.remove(&member);
        self.share(name, now)
    }

    /// Drops the members that are quiet for too long, and gives everyone the same share,
    /// within one. Partitions stay where they are if they can.
    fn share(&mut self, name: &str, now: Instant) -> io::Result<()> {
        let session = self.session;
        let group = self.group(name);
        group
            .members
            .retain(|_, heard| now.duration_since(*heard) <= session);
        let mut load: BTreeMap<u64, usize> = group.members.keys().map(|&m| (m, 0)).collect();
        if load.is_empty() {
            group.places.iter_mut().for_each(|place| place.owner = 0);
            return Ok(());
        }
        let (each, mut extra) = (
            group.places.len() / load.len(),
            group.places.len() % load.len(),
        );
        let mut free = Vec::new();
        for (i, place) in group.places.iter().enumerate() {
            match load.get_mut(&place.owner) {
                Some(count) if *count < each => *count += 1,
                Some(count) if *count == each && extra > 0 => {
                    (*count, extra) = (each + 1, extra - 1)
                }
                _ => free.push(i),
            }
        }
        for i in free {
            let (&owner, _) = load
                .iter()
                .min_by_key(|(_, count)| **count)
                .expect("a member");
            *load.get_mut(&owner).expect("the same member") += 1;
            let mut place = self.group(name).places[i];
            (place.owner, place.epoch) = (owner, place.epoch + 1);
            // Safe on disk before the new owner hears about it. So no number is given twice,
            // not even after a crash.
            self.save(name, place)?;
        }
        Ok(())
    }

    /// The group has done everything before `position`, says somebody who had the partition
    /// in this epoch.
    pub fn commit(
        &mut self,
        name: &str,
        partition: u32,
        epoch: u64,
        position: u64,
    ) -> io::Result<()> {
        let refused = |why| io::Error::new(io::ErrorKind::InvalidInput, why);
        let place = self.group(name).places.get(partition as usize).copied();
        let mut place = place.ok_or_else(|| refused(format!("no partition {partition}")))?;
        if epoch != place.epoch {
            let now = place.epoch;
            let why = format!("partition {partition} is in epoch {now}, and this is from {epoch}");
            return Err(refused(why));
        }
        place.position = position;
        self.save(name, place)
    }

    fn save(&mut self, name: &str, place: Place) -> io::Result<()> {
        let key = [&place.partition.to_le_bytes(), name.as_bytes()].concat();
        let value = numbers([place.epoch, place.position]);
        let record = Record {
            key: &key,
            value: Some(&value),
        };
        self.log.append(pack(0, 0, &[record]))?;
        self.group(name).places[place.partition as usize] = place;
        Ok(())
    }
}

fn split(key: &[u8]) -> Option<(u32, &str)> {
    let (partition, name) = key.split_first_chunk()?;
    Some((u32::from_le_bytes(*partition), str::from_utf8(name).ok()?))
}
~~~

- **`beat`** is everything a member has to say. There's no separate "join": whoever is heard is a member. The answer is the list of what's its own.
- **`share`** first drops the members that were quiet for too long. Then it goes through the partitions. An owner keeps what it has until it has its share, and what's left over goes to whoever has the least. It moves as little as it can, because each move costs: the new owner starts at the last commit, and does again what the old one did after it.
- **`save`** comes before the answer. If the server gave out epoch 5 and then forgot it in a crash, it would give 5 to somebody else, and there would be two owners with the same number.
- **`commit`** doesn't ask *who* is speaking. Only the number counts.

The members aren't saved at all. After a restart the server knows how far each group is, but not who's in it. A second later all living members have sent a heartbeat, and it knows again. Don't store what the world tells you anyway.

### Step 2: Many logs in one server

The broker opens a directory with one log for each partition, and one more for the positions:

<!-- file: stream/src/broker.rs -->
~~~rust
//! Several logs in one directory, and the groups that read them.

use std::{io, path::Path, sync::Mutex, time::Duration};

use crate::{
    cleaner::{Cleaner, Rules},
    groups::Groups,
    log::{Config, Log},
    reader::Reader,
    writer::Writer,
};

pub struct Broker {
    partitions: Vec<Writer>,
    pub(crate) groups: Mutex<Groups>,
    /// The log with the groups' positions.
    positions: Reader,
}

impl Broker {
    pub fn open(
        dir: &Path,
        partitions: u32,
        config: Config,
        session: Duration,
    ) -> io::Result<Self> {
        let open = |partition: u32| Log::open(dir.join(partition.to_string()), config);
        let logs: Vec<_> = (0..partitions).map(open).collect::<io::Result<_>>()?;
        let partitions: Vec<_> = logs.into_iter().map(|log| Writer::start(log).0).collect();
        let readers = partitions.iter().map(Writer::reader).collect();
        // Small segments, because only sealed ones get cleaned, and this log is read at start.
        let small = Config {
            segment: 1 << 20,
            ..config
        };
        let groups = Groups::open(Log::open(dir.join("positions"), small)?, readers, session)?;
        let positions = groups.reader();
        Ok(Self {
            partitions,
            groups: Mutex::new(groups),
            positions,
        })
    }

    /// Only the last position counts, whatever the rules for the partitions are.
    pub fn position_cleaner(&self) -> Cleaner {
        Cleaner::new(&self.positions, Rules::Compact { tombstones: 0 })
    }

    pub fn partitions(&self) -> &[Writer] {
        &self.partitions
    }

    pub(crate) fn partition(&self, number: u32) -> io::Result<&Writer> {
        let refused = || {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("no partition {number}"),
            )
        };
        self.partitions.get(number as usize).ok_or_else(refused)
    }
}
~~~

Now every question has to say which partition it's about, and there are six new ones:

<!-- file: stream/src/protocol.rs -->
~~~rust
//! What client and server say to each other. Every message is one of klog's frames.

use std::io::{self, Read, Write};

use klog::record::{self, HEADER_LEN, MAX_PAYLOAD};

use crate::{
    checked::{groups, numbers},
    groups::Place,
};

pub enum Request<'a> {
    /// Add this batch.
    Append { partition: u32, batch: &'a [u8] },
    /// Send batches from this offset on, about `most` bytes. If there are none, wait for
    /// some, up to `wait` milliseconds.
    Fetch {
        partition: u32,
        offset: u64,
        most: u32,
        wait: u32,
    },
    /// Where does the log start?
    Start { partition: u32 },
    /// And where does it end?
    End { partition: u32 },
    /// How many partitions are there?
    Partitions,
    /// I'm in this group, and I'm alive. What's mine?
    Beat { member: u64, group: &'a str },
    /// I'm not in this group any more.
    Leave { member: u64, group: &'a str },
    /// The group has done everything before this position.
    Commit {
        partition: u32,
        epoch: u64,
        position: u64,
        group: &'a str,
    },
    /// How far is the group?
    Places { group: &'a str },
}

pub enum Response {
    /// The offset of a new batch, or whatever else the question was about.
    Number(u64),
    /// After this message come so many bytes from the log, just as they are in the file.
    Data(u64),
    Places(Vec<Place>),
    /// The request makes no sense, and won't make more sense later.
    Refused(String),
    /// It didn't work this time. A batch may be in the log or not.
    Failed(String),
}

impl<'a> Request<'a> {
    /// The kind, then numbers of 8 bytes, then the batch or the group's name.
    pub fn encode(&self) -> Vec<u8> {
        let with = |kind: u8, fields: &[u64], rest: &[u8]| {
            [&[kind], &numbers(fields.iter().copied())[..], rest].concat()
        };
        match *self {
            Self::Append { partition, batch } => with(1, &[partition.into()], batch),
            Self::Fetch {
                partition,
                offset,
                most,
                wait,
            } => with(
                2,
                &[partition.into(), offset, most.into(), wait.into()],
                b"",
            ),
            Self::Start { partition } => with(3, &[partition.into()], b""),
            Self::End { partition } => with(4, &[partition.into()], b""),
            Self::Partitions => with(5, &[], b""),
            Self::Beat { member, group } => with(6, &[member], group.as_bytes()),
            Self::Leave { member, group } => with(7, &[member], group.as_bytes()),
            Self::Commit {
                partition,
                epoch,
                position,
                group,
            } => with(8, &[partition.into(), epoch, position], group.as_bytes()),
            Self::Places { group } => with(9, &[], group.as_bytes()),
        }
    }

    pub fn decode(bytes: &'a [u8]) -> Option<Self> {
        let (kind, mut rest) = bytes.split_first()?;
        let mut number = || {
            let (first, after) = rest.split_first_chunk()?;
            rest = after;
            Some(u64::from_le_bytes(*first))
        };
        let small = |number: u64| u32::try_from(number).ok();
        let request = match kind {
            1 => {
                let partition = small(number()?)?;
                return Some(Self::Append {
                    partition,
                    batch: rest,
                });
            }
            2 => Self::Fetch {
                partition: small(number()?)?,
                offset: number()?,
                most: small(number()?)?,
                wait: small(number()?)?,
            },
            3 => Self::Start {
                partition: small(number()?)?,
            },
            4 => Self::End {
                partition: small(number()?)?,
            },
            5 => Self::Partitions,
            6 => {
                let member = number()?;
                return Some(Self::Beat {
                    member,
                    group: str::from_utf8(rest).ok()?,
                });
            }
            7 => {
                let member = number()?;
                return Some(Self::Leave {
                    member,
                    group: str::from_utf8(rest).ok()?,
                });
            }
            8 => {
                let (partition, epoch, position) = (small(number()?)?, number()?, number()?);
                let group = str::from_utf8(rest).ok()?;
                return Some(Self::Commit {
                    partition,
                    epoch,
                    position,
                    group,
                });
            }
            9 => {
                return Some(Self::Places {
                    group: str::from_utf8(rest).ok()?,
                });
            }
            _ => return None,
        };
        rest.is_empty().then_some(request)
    }
}

impl Response {
    pub fn encode(&self) -> Vec<u8> {
        let (kind, rest) = match self {
            Self::Failed(why) => (0, why.clone().into_bytes()),
            Self::Number(number) => (1, numbers([*number])),
            Self::Data(length) => (2, numbers([*length])),
            Self::Places(places) => (3, numbers(places.iter().flat_map(Place::numbers))),
            Self::Refused(why) => (4, why.clone().into_bytes()),
        };
        [&[kind], &rest[..]].concat()
    }

    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let (kind, rest) = bytes.split_first()?;
        let text = || String::from_utf8_lossy(rest).into_owned();
        let number = || Some(u64::from_le_bytes(rest.try_into().ok()?));
        match kind {
            0 => Some(Self::Failed(text())),
            1 => Some(Self::Number(number()?)),
            2 => Some(Self::Data(number()?)),
            3 => Some(Self::Places(
                groups(rest).into_iter().map(Place::from).collect(),
            )),
            4 => Some(Self::Refused(text())),
            _ => None,
        }
    }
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
    let length = u32::from_le_bytes(frame[..4].try_into().unwrap()) as usize;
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

    /// Where the batch with `offset` is, and what follows it, about `most` bytes. If there's
~~~

Replace it with:

~~~rust

    /// The offset that the next record will get.
    pub fn end(&self) -> u64 {
        self.0.lock().end()
    }

    /// Where the batch with `offset` is, and what follows it, about `most` bytes. If there's
~~~

<!-- file: stream/src/server.rs -->
~~~rust
//! Lets others use the log over TCP. Each connection has its own thread.

use std::{
    io,
    net::{TcpListener, TcpStream},
    os::fd::AsRawFd,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use crate::{
    broker::Broker,
    log::Chunk,
    protocol::{self, Request, Response},
};

/// Nobody waits longer than this for new records. After that, the client asks again.
const LONGEST_WAIT: u32 = 30_000;
/// And nobody gets more than this in one answer.
const LARGEST_ANSWER: u32 = 4 << 20;

pub fn serve(listener: TcpListener, broker: Arc<Broker>) -> io::Result<()> {
    for stream in listener.incoming() {
        let (stream, broker) = (stream?, broker.clone());
        thread::spawn(move || {
            if let Err(error) = talk(&stream, &broker) {
                eprintln!("a connection ended: {error}");
            }
        });
    }
    Ok(())
}

fn talk(stream: &TcpStream, broker: &Broker) -> io::Result<()> {
    stream.set_nodelay(true)?;
    while let Some(message) = protocol::receive(stream)? {
        let request = Request::decode(&message).ok_or(protocol::wrong("not a request"))?;
        let (result, data) = match answer(request, broker) {
            Ok((response, data)) => (Ok(response), data),
            Err(error) => (Err(error), None),
        };
        let response = result.unwrap_or_else(|error| match error.kind() {
            io::ErrorKind::InvalidInput => Response::Refused(error.to_string()),
            _ => Response::Failed(error.to_string()),
        });
        protocol::send(stream, &response.encode())?;
        if let Some(chunk) = data {
            send_chunk(stream, &chunk)?;
        }
    }
    Ok(())
}

fn answer(request: Request, broker: &Broker) -> io::Result<(Response, Option<Chunk>)> {
    let groups = || {
        broker
            .groups
            .lock()
            .expect("nobody panics while holding the groups")
    };
    let response = match request {
        Request::Append { partition, batch } => {
            Response::Number(broker.partition(partition)?.append(batch.to_vec())?)
        }
        Request::Fetch {
            partition,
            offset,
            most,
            wait,
        } => {
            let wait = Duration::from_millis(wait.min(LONGEST_WAIT).into());
            let most = most.min(LARGEST_ANSWER).into();
            let chunk = broker
                .partition(partition)?
                .reader()
                .fetch(offset, most, wait)?;
            let length = chunk.as_ref().map_or(0, |chunk| chunk.length);
            return Ok((Response::Data(length), chunk));
        }
        Request::Start { partition } => {
            Response::Number(broker.partition(partition)?.reader().start())
        }
        Request::End { partition } => Response::Number(broker.partition(partition)?.reader().end()),
        Request::Partitions => Response::Number(broker.partitions().len() as u64),
        Request::Beat { member, group } => {
            Response::Places(groups().beat(group, member, Instant::now())?)
        }
        Request::Leave { member, group } => {
            groups().leave(group, member, Instant::now())?;
            Response::Number(0)
        }
        Request::Commit {
            partition,
            epoch,
            position,
            group,
        } => {
            groups().commit(group, partition, epoch, position)?;
            Response::Number(position)
        }
        Request::Places { group } => Response::Places(groups().places(group)),
    };
    Ok((response, None))
}

/// The kernel takes the bytes from the file to the socket. They never come to us.
pub fn send_chunk(stream: &TcpStream, chunk: &Chunk) -> io::Result<()> {
    let mut place = chunk.place as libc::off_t;
    let end = (chunk.place + chunk.length) as libc::off_t;
    while place < end {
        let (to, from) = (stream.as_raw_fd(), chunk.file.as_raw_fd());
        // SAFETY: both files stay open during the call, and it writes only to `place`.
        let sent = unsafe { libc::sendfile(to, from, &mut place, (end - place) as usize) };
        match sent {
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            1.. => {}
            _ => {
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::Interrupted {
                    return Err(error);
                }
            }
        }
    }
    Ok(())
}
~~~

The groups are behind one lock, and it's held during the sync. So the server can take about 300 commits a second, for all groups together. That sounds like little. But a commit is for thousands of records, not for one, and a worker that commits once a second is doing fine.

### Step 3: Be a member

<!-- file: stream/src/client.rs -->
~~~rust
//! The other end of the connection.

use std::{
    io::{self, Read},
    net::{TcpStream, ToSocketAddrs},
    time::Duration,
};

use klog::record::{self, RecordError};

use crate::{
    batch::Batch,
    groups::Place,
    protocol::{self, Request, Response},
};

pub struct Client {
    stream: TcpStream,
    /// The partition that the questions are about.
    pub partition: u32,
}

impl Client {
    pub fn connect(address: impl ToSocketAddrs) -> io::Result<Self> {
        let stream = TcpStream::connect(address)?;
        stream.set_nodelay(true)?;
        Ok(Self {
            stream,
            partition: 0,
        })
    }

    /// Returns the first offset, once the batch is safe on the server's disk.
    pub fn append(&mut self, batch: &[u8]) -> io::Result<u64> {
        let partition = self.partition;
        self.number(Request::Append { partition, batch })
    }

    /// The offset of the oldest record that's still there.
    pub fn start(&mut self) -> io::Result<u64> {
        let partition = self.partition;
        self.number(Request::Start { partition })
    }

    /// The offset that the next record will get.
    pub fn end(&mut self) -> io::Result<u64> {
        let partition = self.partition;
        self.number(Request::End { partition })
    }

    pub fn partitions(&mut self) -> io::Result<u32> {
        Ok(self.number(Request::Partitions)? as u32)
    }

    pub fn beat(&mut self, group: &str, member: u64) -> io::Result<Vec<Place>> {
        self.list(Request::Beat { member, group })
    }

    pub fn leave(&mut self, group: &str, member: u64) -> io::Result<()> {
        self.number(Request::Leave { member, group }).map(|_| ())
    }

    pub fn commit(&mut self, group: &str, place: &Place) -> io::Result<()> {
        let Place {
            partition,
            epoch,
            position,
            ..
        } = *place;
        self.number(Request::Commit {
            partition,
            epoch,
            position,
            group,
        })
        .map(|_| ())
    }

    pub fn places(&mut self, group: &str) -> io::Result<Vec<Place>> {
        self.list(Request::Places { group })
    }

    /// Whole batches, from the one with `offset` on. Empty if nothing came during `wait`.
    pub fn fetch(&mut self, offset: u64, most: u32, wait: Duration) -> io::Result<Vec<Vec<u8>>> {
        let wait = wait.as_millis() as u32;
        let partition = self.partition;
        let Response::Data(length) = self.ask(Request::Fetch {
            partition,
            offset,
            most,
            wait,
        })?
        else {
            return Err(another());
        };
        let mut data = Vec::new();
        (&self.stream).take(length).read_to_end(&mut data)?;
        if (data.len() as u64) < length {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let (mut batches, mut next, mut rest) = (Vec::new(), None, &data[..]);
        loop {
            // The checksums were made when the batch was written. Nobody has looked at the
            // bytes since then, so it's up to us.
            let (bytes, used) = match record::decode(rest) {
                Ok(frame) => frame,
                Err(RecordError::Incomplete) => return Ok(batches), // The last one was cut off.
                Err(error) => return Err(protocol::wrong(&error.to_string())),
            };
            let batch = Batch::parse(bytes).map_err(protocol::wrong)?;
            let expected = match next {
                Some(next) => batch.first == next,
                None => batch.first <= offset && offset < batch.next(),
            };
            if !expected {
                return Err(protocol::wrong("not the batch that was asked for"));
            }
            next = Some(batch.next());
            batches.push(bytes.to_vec());
            rest = &rest[used..];
        }
    }

    fn number(&mut self, request: Request) -> io::Result<u64> {
        match self.ask(request)? {
            Response::Number(number) => Ok(number),
            _ => Err(another()),
        }
    }

    fn list(&mut self, request: Request) -> io::Result<Vec<Place>> {
        match self.ask(request)? {
            Response::Places(places) => Ok(places),
            _ => Err(another()),
        }
    }

    fn ask(&mut self, request: Request) -> io::Result<Response> {
        protocol::send(&self.stream, &request.encode())?;
        let answer = protocol::receive(&self.stream)?.ok_or(io::ErrorKind::UnexpectedEof)?;
        match Response::decode(&answer) {
            Some(Response::Refused(why)) => Err(io::Error::new(io::ErrorKind::InvalidInput, why)),
            Some(Response::Failed(why)) => Err(io::Error::other(why)),
            Some(response) => Ok(response),
            None => Err(protocol::wrong("not an answer")),
        }
    }
}

fn another() -> io::Error {
    protocol::wrong("an answer to another question")
}
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
    address: SocketAddr,
    /// None before the first batch, and after an error.
~~~

Replace it with:

~~~rust
    address: SocketAddr,
    pub partition: u32,
    /// None before the first batch, and after an error.
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
            address,
            client: None,
~~~

Replace it with:

~~~rust
            address,
            partition: 0,
            client: None,
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
        };
        self.client.insert(client).append(batch)
    }
~~~

Replace it with:

~~~rust
        };
        let client = self.client.insert(client);
        client.partition = self.partition;
        client.append(batch)
    }
~~~

<!-- file: stream/src/consumer.rs -->
~~~rust
//! A member of a group: reads what the server gives it, and says how far it is.

use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read},
    mem,
    net::SocketAddr,
    thread,
    time::{Duration, Instant},
};

use crate::{batch::Batch, client::Client, groups::Place};

pub struct Consumer {
    client: Client,
    group: String,
    member: u64,
    /// The partitions that are mine, with the position I have reached.
    places: BTreeMap<u32, Place>,
    beat: Option<Instant>,
    /// How often the server hears from me.
    every: Duration,
    /// About how many bytes `poll` takes from each partition.
    pub most: u32,
}

impl Consumer {
    pub fn new(address: SocketAddr, group: &str, every: Duration) -> io::Result<Self> {
        let mut member = [0; 8];
        File::open("/dev/urandom")?.read_exact(&mut member)?;
        Ok(Self {
            client: Client::connect(address)?,
            group: group.to_string(),
            member: u64::from_le_bytes(member) | 1,
            places: BTreeMap::new(),
            beat: None,
            every,
            most: 64 << 10,
        })
    }

    pub fn places(&self) -> impl Iterator<Item = &Place> {
        self.places.values()
    }

    /// New batches from my partitions, if there are any. The heartbeat is in here and not in
    /// a thread of its own. So it stops when the work gets stuck, and not only when the
    /// process dies.
    pub fn poll(&mut self) -> io::Result<Vec<(u32, Vec<u8>)>> {
        if self.beat.is_none_or(|beat| beat.elapsed() >= self.every) {
            self.beat = Some(Instant::now());
            let mine = self.client.beat(&self.group, self.member)?;
            let known = mem::take(&mut self.places);
            for place in mine {
                // With the same epoch it was mine all the time, and I know best how far I am.
                let known = known
                    .get(&place.partition)
                    .filter(|k| k.epoch == place.epoch);
                self.places
                    .insert(place.partition, *known.unwrap_or(&place));
            }
        }
        let mut found = Vec::new();
        let count = self.places.len().max(1) as u32;
        for place in self.places.values_mut() {
            self.client.partition = place.partition;
            // Together, all partitions wait for a tenth of a second.
            let wait = Duration::from_millis(100) / count;
            for bytes in self.client.fetch(place.position, self.most, wait)? {
                place.position = Batch::parse(&bytes).expect("checked by fetch").next();
                found.push((place.partition, bytes));
            }
        }
        if self.places.is_empty() {
            thread::sleep(self.every.min(Duration::from_millis(100)));
        }
        Ok(found)
    }

    /// Everything that `poll` has returned is done. Tells for which partitions this came too
    /// late, because they belong to somebody else by now.
    pub fn commit(&mut self) -> io::Result<Vec<io::Error>> {
        let mut late = Vec::new();
        for place in self.places.values() {
            match self.client.commit(&self.group, place) {
                Err(error) if error.kind() == io::ErrorKind::InvalidInput => late.push(error),
                result => result?,
            }
        }
        if !late.is_empty() {
            self.beat = None; // Ask at once what's still mine.
        }
        Ok(late)
    }

    /// Without this, the others would have to wait until the session is over.
    pub fn leave(mut self) -> io::Result<()> {
        self.client.leave(&self.group, self.member)
    }
}
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod batch;
mod checked;
pub mod cleaner;
pub mod client;
pub mod log;
~~~

Replace it with:

~~~rust
pub mod batch;
pub mod broker;
mod checked;
pub mod cleaner;
pub mod client;
pub mod consumer;
pub mod groups;
pub mod log;
~~~

Two details:

- **The heartbeat is in `poll`.** A thread of its own would be easier to get right, but it would go on saying "I'm alive" for a worker that hangs in an endless loop. Here a worker is alive as long as it comes back for more. The price: if a portion takes longer than a session, the worker loses its partitions while it's working hard. So take portions that fit.
- **`places` can change at each heartbeat.** If the epoch is the same, the partition was mine all the time, and my own position is newer than the server's. If it's different, somebody else had it in between, and only the committed position counts.

When does a worker commit? After the work. If it dies in between, the next one does the last portion again. The other way round, a portion would be lost. That's *at least once*, and it's the best that a position alone can give you.

### Step 4: Test it

The old tests start a broker now:

<!-- edit: stream/tests/serve.rs -->
~~~rust
    path::PathBuf,
    thread,
~~~

Replace it with:

~~~rust
    path::PathBuf,
    sync::Arc,
    thread,
~~~

<!-- edit: stream/tests/serve.rs -->
~~~rust
    batch::{Batch, Record, pack},
    client::Client,
    log::{Config, Log},
    server,
    writer::Writer,
};
~~~

Replace it with:

~~~rust
    batch::{Batch, Record, pack},
    broker::Broker,
    client::Client,
    log::{Config, Log},
    server,
};
~~~

<!-- edit: stream/tests/serve.rs -->
~~~rust
    };
    let (writer, _) = Writer::start(Log::open(&dir, config).unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || server::serve(listener, writer));
    (dir, address)
~~~

Replace it with:

~~~rust
    };
    let broker = Broker::open(&dir, 1, config, Duration::ZERO).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || server::serve(listener, Arc::new(broker)));
    (dir, address)
~~~

<!-- edit: stream/tests/retry.rs -->
~~~rust
    path::{Path, PathBuf},
    thread,
~~~

Replace it with:

~~~rust
    path::{Path, PathBuf},
    sync::Arc,
    thread,
~~~

<!-- edit: stream/tests/retry.rs -->
~~~rust
    batch::{Record, pack},
    cleaner::sweep,
~~~

Replace it with:

~~~rust
    batch::{Record, pack},
    broker::Broker,
    cleaner::sweep,
~~~

<!-- edit: stream/tests/retry.rs -->
~~~rust
    server,
    writer::Writer,
};
~~~

Replace it with:

~~~rust
    server,
};
~~~

<!-- edit: stream/tests/retry.rs -->
~~~rust
    let dir = dir("lost");
    let (writer, _) = Writer::start(Log::open(&dir, SMALL).unwrap());
    let reader = writer.reader();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = cutting_proxy(listener.local_addr().unwrap());
    thread::spawn(move || server::serve(listener, writer));
~~~

Replace it with:

~~~rust
    let dir = dir("lost");
    let broker = Broker::open(&dir, 1, SMALL, Duration::ZERO).unwrap();
    let reader = broker.partitions()[0].reader();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = cutting_proxy(listener.local_addr().unwrap());
    thread::spawn(move || server::serve(listener, Arc::new(broker)));
~~~

<!-- file: stream/tests/groups.rs -->
~~~rust
use std::{
    collections::BTreeSet,
    fs,
    net::TcpListener,
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

use stream::{
    batch::{Batch, Record, pack},
    broker::Broker,
    client::Client,
    consumer::Consumer,
    groups::{Groups, Place},
    log::{Config, Log},
    server,
    writer::Writer,
};

const SESSION: Duration = Duration::from_millis(1000);

fn dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("stream-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

#[test]
fn the_work_is_shared_and_moves_only_if_it_must() {
    let dir = dir("share");
    // After a restart, the old writer's thread may need a moment to give the log back.
    let open = |name: &str| {
        loop {
            match Log::open(dir.join(name), Config::default()) {
                Err(error) if error.to_string().contains("in use") => thread::yield_now(),
                result => return result.unwrap(),
            }
        }
    };
    let readers: Vec<_> = (0..7)
        .map(|n| Writer::start(open(&n.to_string())).0.reader())
        .collect();
    let start = |readers| Groups::open(open("positions"), readers, SESSION).unwrap();
    let mut groups = start(readers.clone());

    let (mut now, mut random) = (Instant::now(), 3u64);
    let mut alive = BTreeSet::new();
    let mut before: Vec<Place> = groups.places("g");
    for round in 0..150 {
        random = random
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        let member = (random >> 33) % 5 + 1;
        let mut restarted = false;
        match random >> 60 {
            0..6 => _ = alive.insert(member),
            6 | 7 => {
                // It says goodbye.
                alive.remove(&member);
                groups.leave("g", member, now).unwrap();
            }
            8 | 9 => {
                // It dies, and the others notice when its session is over.
                alive.remove(&member);
                for _ in 0..3 {
                    now += SESSION / 2;
                    alive
                        .iter()
                        .for_each(|&m| _ = groups.beat("g", m, now).unwrap());
                }
            }
            10 => {
                drop(groups);
                groups = start(readers.clone());
                restarted = true;
            }
            _ => {}
        }
        for &member in &alive {
            groups.beat("g", member, now).unwrap();
        }
        let places = groups.places("g");
        for member in &alive {
            let count = places.iter().filter(|p| p.owner == *member).count();
            let fair = [7 / alive.len(), 7usize.div_ceil(alive.len())];
            assert!(fair.contains(&count), "round {round}: {places:?}");
        }
        for (old, new) in before.iter().zip(&places) {
            let moved = old.owner != new.owner && new.owner != 0;
            assert!(
                new.epoch > old.epoch || !moved,
                "round {round}: {old:?} {new:?}"
            );
            assert!(
                new.epoch == old.epoch || moved || restarted,
                "round {round}: {old:?} {new:?}"
            );
            // Whoever had it before is too late, and whoever has it now isn't.
            let mut position = new.position;
            if new.epoch > old.epoch {
                assert!(groups.commit("g", new.partition, old.epoch, 0).is_err());
            }
            if new.epoch > old.epoch || round % 7 == u64::from(new.partition) {
                position = round;
                groups
                    .commit("g", new.partition, new.epoch, position)
                    .unwrap();
            }
            let now = groups.places("g")[new.partition as usize];
            assert_eq!((now.epoch, now.position), (new.epoch, position));
        }
        before = groups.places("g");
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_group_loses_nothing_when_a_member_dies() {
    let dir = dir("dies");
    let session = Duration::from_millis(400);
    let broker = Broker::open(&dir, 4, Config::default(), session).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || server::serve(listener, Arc::new(broker)));
    let mut client = Client::connect(address).unwrap();
    let record = Record {
        key: b"k",
        value: None,
    };
    for partition in 0..4 {
        client.partition = partition;
        for _ in 0..50 {
            client.append(&pack(0, 0, &[record; 2])).unwrap();
        }
    }

    let done = Mutex::new(BTreeSet::new());
    // Done isn't enough: if a partition moves just before the commit, somebody has to do the
    // last portion again.
    let finished = |client: &mut Client| {
        let places = client.places("g").unwrap();
        places.iter().all(|place| place.position == 100)
    };
    let started = Instant::now();
    thread::scope(|scope| {
        for n in 0..3 {
            let (done, finished) = (&done, &finished);
            scope.spawn(move || {
                let mut consumer = Consumer::new(address, "g", session / 4).unwrap();
                let mut client = Client::connect(address).unwrap();
                while !finished(&mut client) && started.elapsed() < Duration::from_secs(20) {
                    let found = consumer.poll().unwrap();
                    if n == 0 && !found.is_empty() {
                        return; // It took work and dies, without a word to anyone.
                    }
                    for (partition, bytes) in found {
                        let batch = Batch::parse(&bytes).unwrap();
                        let offsets = batch.records().map(|(offset, _)| (partition, offset));
                        done.lock().unwrap().extend(offsets);
                    }
                    consumer.commit().unwrap();
                }
                consumer.leave().unwrap();
            });
        }
    });
    assert_eq!(done.lock().unwrap().len(), 400);
    let places = client.places("g").unwrap();
    assert!(
        places.iter().all(|place| place.position == 100),
        "{places:?}"
    );
    fs::remove_dir_all(dir).unwrap();
}
~~~

And the programs. `logc` can `consume` and show a `group`, and `logd` takes the number of partitions:

<!-- file: stream/src/bin/logd.rs -->
~~~rust
//! logd DIR ADDRESS [NAME=NUMBER ...]: serves the partitions in a directory.
//!
//! partitions=N     how many there are, 1 if you don't say
//! segment=BYTES    start a new file at this size
//! age=MS size=BYTES    delete old segments by age, by size, or both
//! compact=MS       or keep the last record of each key, and tombstones for this long
//! session=MS       a group member that's quiet for longer loses its partitions

use std::{
    collections::HashMap, env, io, net::TcpListener, path::Path, sync::Arc, thread, time::Duration,
};

use stream::{
    broker::Broker,
    cleaner::{Cleaner, Rules},
    log::Config,
    server,
    writer::now,
};

const OPTIONS: [&str; 6] = ["partitions", "segment", "age", "size", "compact", "session"];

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
        if !OPTIONS.contains(&name) {
            return Err(io::Error::other(format!("no option {name}")));
        }
        numbers.insert(name, number.parse::<u64>().map_err(io::Error::other)?);
    }
    let number = |name| numbers.get(name).copied();
    let mut config = Config::default();
    config.segment = number("segment").unwrap_or(config.segment);
    let rules = match (number("compact"), number("age"), number("size")) {
        (Some(tombstones), None, None) => Some(Rules::Compact { tombstones }),
        (Some(_), ..) => return Err(io::Error::other("compact, or age and size, but not both")),
        (None, None, None) => None,
        (None, age, size) => Some(Rules::Delete {
            age: age.unwrap_or(u64::MAX),
            size: size.unwrap_or(u64::MAX),
        }),
    };

    let session = Duration::from_millis(number("session").unwrap_or(10_000));
    let partitions = number("partitions").unwrap_or(1) as u32;
    let broker = Arc::new(Broker::open(Path::new(dir), partitions, config, session)?);
    let readers = broker.partitions().iter().map(|writer| writer.reader());
    let ends: Vec<_> = readers
        .clone()
        .map(|reader| reader.end().to_string())
        .collect();
    let listener = TcpListener::bind(address)?;
    println!("{dir} up to offset {}, on {address}", ends.join(" "));

    let mut cleaners: Vec<_> = rules
        .iter()
        .flat_map(|&rules| {
            readers
                .clone()
                .map(move |reader| Cleaner::new(&reader, rules))
        })
        .collect();
    cleaners.push(broker.position_cleaner());
    thread::spawn(move || {
        loop {
            for cleaner in &mut cleaners {
                match cleaner.pass(now()) {
                    Ok((before, after)) if after < before => println!("{before} -> {after} bytes"),
                    Ok(_) => {}
                    Err(error) => eprintln!("the cleaner failed: {error}"),
                }
            }
            thread::sleep(Duration::from_secs(1));
        }
    });
    server::serve(listener, broker)
}
~~~

<!-- file: stream/src/bin/logc.rs -->
~~~rust
//! logc ADDRESS put                adds each line KEY=VALUE as a record, or KEY for "it's gone"
//! logc ADDRESS get OFFSET [P]     prints what is there, in partition P or 0
//! logc ADDRESS follow OFFSET [P]  and then waits for more
//! logc ADDRESS consume GROUP [MS] shares the partitions with others in the group, and
//!                                 works for so long on every record
//! logc ADDRESS group GROUP        shows how far a group is
//!
//! OFFSET can be the word `start`: the oldest record that's still there.

use std::{
    env, io,
    net::{SocketAddr, ToSocketAddrs},
    process, thread,
    time::Duration,
};

use klog::crc::crc32c;
use stream::{
    batch::{Batch, Record},
    client::Client,
    consumer::Consumer,
    producer::Producer,
};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    let usage = || io::Error::other("usage: see the first lines of logc.rs");
    let (&address, rest) = args.split_first().ok_or_else(usage)?;
    let address = address.to_socket_addrs()?.next().ok_or_else(usage)?;
    let number = |text: &str| text.parse::<u64>().map_err(io::Error::other);
    match rest {
        ["put"] => put(address),
        [how @ ("get" | "follow"), offset, partition @ ..] if partition.len() < 2 => {
            let mut client = Client::connect(address)?;
            client.partition = partition.first().map_or(Ok(0), |p| number(p))? as u32;
            let offset = match *offset {
                "start" => client.start()?,
                offset => number(offset)?,
            };
            print(client, offset, *how == "follow")
        }
        ["consume", group, work @ ..] if work.len() < 2 => {
            let work = work.first().map_or(Ok(0), |ms| number(ms))?;
            consume(address, group, Duration::from_millis(work))
        }
        ["group", group] => show(Client::connect(address)?, group),
        _ => Err(usage()),
    }
}

/// The same key always goes to the same partition, so its records stay in order.
fn put(address: SocketAddr) -> io::Result<()> {
    let count = patiently(|| Client::connect(address)?.partitions())?;
    let producer = |partition| {
        let mut producer = Producer::new(address, Duration::from_secs(10))?;
        producer.partition = partition;
        Ok(producer)
    };
    let mut producers: Vec<_> = (0..count).map(producer).collect::<io::Result<_>>()?;
    for line in io::stdin().lines() {
        let line = line?;
        let (key, value) = match line.split_once('=') {
            Some((key, value)) => (key, Some(value.as_bytes())),
            None => (&line[..], None),
        };
        let key = key.as_bytes();
        let partition = crc32c(key) % count;
        let offset = producers[partition as usize].send(&[Record { key, value }])?;
        if count > 1 {
            print!("partition {partition}, ");
        }
        println!("offset {offset} is safe");
    }
    Ok(())
}

/// The server may be about to start. Asking twice does no harm, so ask for five seconds.
fn patiently<T>(attempt: impl Fn() -> io::Result<T>) -> io::Result<T> {
    for _ in 0..100 {
        if let Ok(answer) = attempt() {
            return Ok(answer);
        }
        thread::sleep(Duration::from_millis(50));
    }
    attempt()
}

fn print(mut client: Client, mut offset: u64, follow: bool) -> io::Result<()> {
    let wait = Duration::from_secs(if follow { 10 } else { 0 });
    loop {
        let batches = client.fetch(offset, 1 << 20, wait)?;
        if batches.is_empty() && !follow {
            return Ok(());
        }
        for bytes in batches {
            let batch = Batch::parse(&bytes).map_err(io::Error::other)?;
            for (at, record) in batch.records().filter(|(at, _)| *at >= offset) {
                let value = record.value.unwrap_or(b"(gone)").escape_ascii();
                println!("{at}: {} = {value}", record.key.escape_ascii());
            }
            offset = batch.next();
        }
    }
}

/// Works on record after record, and says after each round how far it is.
fn consume(address: SocketAddr, group: &str, work: Duration) -> io::Result<()> {
    let mut consumer = Consumer::new(address, group, Duration::from_millis(300))?;
    consumer.most = 400; // Small portions, so that a slow worker is heard in between.
    let (me, mut mine) = (process::id(), Vec::new());
    loop {
        let found = consumer.poll()?;
        let now: Vec<_> = consumer.places().map(|p| (p.partition, p.epoch)).collect();
        if now != mine {
            let list: Vec<_> = now
                .iter()
                .map(|(p, e)| format!("{p} (epoch {e})"))
                .collect();
            println!("[{me}] has partitions {}", list.join(", "));
            mine = now;
        }
        for (partition, bytes) in &found {
            let batch = Batch::parse(bytes).map_err(io::Error::other)?;
            for (offset, record) in batch.records() {
                thread::sleep(work);
                let value = record.value.unwrap_or(b"(gone)").escape_ascii();
                let key = record.key.escape_ascii();
                println!("[{me}] {partition}/{offset}: {key} = {value}");
            }
        }
        if !found.is_empty() {
            for late in consumer.commit()? {
                println!("[{me}] too late: {late}");
            }
        }
    }
}

fn show(mut client: Client, group: &str) -> io::Result<()> {
    println!("partition  epoch  position    end  behind");
    for place in client.places(group)? {
        client.partition = place.partition;
        let (position, end) = (place.position, client.end()?);
        let behind = end.saturating_sub(position);
        let (partition, epoch) = (place.partition, place.epoch);
        println!("{partition:>9}  {epoch:>5}  {position:>8}  {end:>5}  {behind:>6}");
    }
    Ok(())
}
~~~

The log of partition 0 is in a directory of its own now, so the script from lesson 05 has to look there:

<!-- edit: lab/lost-answers.sh -->
~~~bash
stop || true
"$bin/dump" "$dir/log" | awk '/line = /{print $NF}' > "$dir/found"
echo "sent 20, killed $(($(wc -l < "$dir/starts") - 1)) times, found $(wc -l < "$dir/found")," \
~~~

Replace it with:

~~~bash
stop || true
"$bin/dump" "$dir/log/0" | awk '/line = /{print $NF}' > "$dir/found"
echo "sent 20, killed $(($(wc -l < "$dir/starts") - 1)) times, found $(wc -l < "$dir/found")," \
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test groups
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path stream/Cargo.toml -->

~~~text
test a_group_loses_nothing_when_a_member_dies ... ok
test the_work_is_shared_and_moves_only_if_it_must ... ok
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.92s
~~~

The first test lets five members come, leave and die for 150 rounds, and restarts the server in between. After each round:

- Everyone alive has the same number of partitions, within one.
- An epoch went up if the partition moved, and otherwise only after a restart.
- A commit with the old number is refused, and one with the new number works.

The second one uses real connections. Three members share 400 records. One takes a portion and dies without a word. In the end, all 400 were done.

Look at when it stops: not when all records are done, but when all *positions* are at the end. Its first version stopped at the former, and it passed on a quiet machine. With six copies running at once, it failed 12 times out of 30. A member did the last records, its partition moved before it could commit, and the test was over before anybody could do that portion again. The code was right, and the test had asked too early. If a test fails once in a while, don't run it again until it's green. Load the machine, and it will fail often enough to be understood.

### Step 5: Put a worker to sleep

`kill -STOP` freezes a process, and `kill -CONT` lets it go on. In between it can't do anything, and it won't know that time has passed:

<!-- file: lab/sleeper.sh -->
~~~bash
#!/usr/bin/env bash
# A worker has two partitions and falls asleep. Another one takes over and finishes the work.
# Then the first one wakes up, and doesn't know that anything has happened.
set -eu
bin=stream/target/release; dir=$(mktemp -d); port=${1:-7700}; address=127.0.0.1:$port
trap 'kill $(jobs -p) 2> /dev/null; wait 2> /dev/null; rm -r "$dir"' EXIT
"$bin/logd" "$dir/log" "$address" partitions=2 session=1000 > /dev/null &
until (: < "/dev/tcp/127.0.0.1/$port") 2> /dev/null; do sleep 0.1; done
seq 40 | sed 's/.*/tenant-&=&/' | "$bin/logc" "$address" put > /dev/null

"$bin/logc" "$address" consume bills 30 > "$dir/a" & a=$!
for _ in {1..500}; do # until it's in the middle of a portion: they have ten records
    (($(cat "$dir/a" 2> /dev/null | grep -c ' = ') < 13)) || break
    sleep 0.01
done
kill -STOP $a
"$bin/logc" "$address" consume bills 30 > "$dir/b" & b=$!
echo "== the sleeper is $a, the other one $b"
sleep 3;   "$bin/logc" "$address" group bills
kill -CONT $a; sleep 1; echo "== awake again"
"$bin/logc" "$address" group bills
echo "== what they said, without the records"
grep -hv ' = ' "$dir/a" "$dir/b"
echo "$(cat "$dir/a" "$dir/b" | grep ' = ' | cut -d' ' -f2 | sort | uniq -d | wc -l) of 40 records were done twice"
~~~

~~~bash
cargo build --release --bins --manifest-path stream/Cargo.toml
bash lab/sleeper.sh
~~~

<!-- run: cargo build --release --bins --manifest-path stream/Cargo.toml && bash lab/sleeper.sh | tee /dev/stderr | grep -q "too late: partition 0" && bash lab/lost-answers.sh | tee /dev/stderr | grep -q "found 20, 0 of them twice" -->

~~~text
== the sleeper is 2873291, the other one 2873294
partition  epoch  position    end  behind
        0      2        21     21       0
        1      2        19     19       0
== awake again
partition  epoch  position    end  behind
        0      2        21     21       0
        1      3        19     19       0
== what they said, without the records
[2873291] has partitions 0 (epoch 1), 1 (epoch 1)
[2873291] too late: partition 0 is in epoch 2, and this is from 1
[2873291] too late: partition 1 is in epoch 2, and this is from 1
[2873291] has partitions 1 (epoch 3)
[2873294] has partitions 1 (epoch 2)
[2873294] has partitions 0 (epoch 2), 1 (epoch 2)
[2873294] has partitions 0 (epoch 2)
10 of 40 records were done twice
~~~

Follow the story in the epochs. The sleeper had both partitions in epoch 1. The other one came, and got one of them at once: two members, so one each. A second later the sleeper's session was over, and it got the second one as well, both in epoch 2.

Then the sleeper woke up. It finished the portion that it had in its hands, wanted to commit, and heard "too late", twice. After that it asked again, and got partition 1 back, in epoch 3.

Which ten records were done twice, and could the server have prevented it?

<details>
<summary>Answer</summary>

The sleeper's last portion. It had read these records but not committed them, so the other one began with them. When the sleeper woke up, it finished them too. The server can refuse the *commit*, but not the work: these records had left the server long before. If the work is sending an email, two emails were sent. Only the place where the result goes could notice, if it knew the epoch or a sequence number. Lesson 08 does that.

</details>

The script waits for the sleeper's thirteenth record, and not for a time. Its first version froze the sleeper after 0.6 seconds. Two portions take a little longer than that, so it nearly always worked. On another machine, the sleeper was frozen exactly between two portions. It had nothing in its hands, nobody was too late, and the check failed, although the server was right. If a test needs a certain moment, wait for the moment.

## Break it

**Don't ask for the number.** In `commit`, change the condition to `if false && epoch != place.epoch`, build, and run the script again:

~~~text
== the sleeper is 2873266, the other one 2873276
partition  epoch  position    end  behind
        0      2        21     21       0
        1      2        19     19       0
== awake again
partition  epoch  position    end  behind
        0      2        10     21      11
        1      3        19     19       0
== what they said, without the records
[2873266] has partitions 0 (epoch 1), 1 (epoch 1)
[2873266] has partitions 1 (epoch 3)
[2873276] has partitions 1 (epoch 2)
[2873276] has partitions 0 (epoch 2), 1 (epoch 2)
[2873276] has partitions 0 (epoch 2)
19 of 40 records were done twice
~~~

The group was done: 21 of 21. Then the sleeper's old commit moved partition 0 back to 10. Now the group is 11 records behind, and nobody works on them. The owner believes that it's finished, and it is. If it's restarted next week, for whatever reason, the new one does these records again.

Nobody made a mistake here that you could see in a log file. Every message was true when it was meant to be sent. This kind of bug only happens when a machine is busy, a virtual machine is moved, or a garbage collector takes its time, and then never again while you're looking.

~~~text
test the_work_is_shared_and_moves_only_if_it_must ... FAILED
test a_group_loses_nothing_when_a_member_dies ... ok
thread 'the_work_is_shared_and_moves_only_if_it_must' (2873194) panicked at tests/groups.rs:103:17:
assertion failed: groups.commit("g", new.partition, old.epoch, 0).is_err()
test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.98s
~~~

Put the condition back.

## What it can't do yet

- **It does things twice.** That's in the nature of a commit after the work. Lesson 08 ends it, for results that go back into the log.
- **There's one server.** If it's down, nobody reads or writes. That's what the capstone is about.
- **Everyone gets the same number of partitions**, whether they're full or empty.
- **The hand-over is sudden.** The old owner isn't asked to finish its portion first. Kafka does ask, and waits for it, if the owner is still alive.
- **The number of partitions is what you give at the start.** If you start `logd` with fewer the next time, it won't serve the others.

## Check it

- Twenty-four tests pass.
- In `lab/sleeper.sh`, the group is at the end before and after the sleeper wakes up.
- You can explain why the epoch must be on disk before the new owner gets it, and why the list of members needn't be.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| Both workers have the same partition | `share` counted a member that isn't in the list any more, or `owner` wasn't changed when `epoch` was |
| Partitions move at each heartbeat | An owner doesn't keep what it has. Look at the two cases with `count` in `share` |
| A worker keeps losing its partitions | Its portion takes longer than the session. Take smaller ones, or start `logd` with a longer `session` |
| `offset … is gone, the log starts at …` in a worker | It was away for so long that retention deleted what it hadn't read |
| The numbers of the processes and the doubles differ from the ones here | They will, by a few records. What counts is `behind` |

Next: [Which hour does it belong to?](07-which-hour-does-it-belong-to.md)

Read more: Martin Kleppmann on [distributed locks and fencing tokens](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html), and Kafka's [consumer rebalance protocol](https://kafka.apache.org/41/operations/consumer-rebalance-protocol/), which also moved the sharing into the broker.
