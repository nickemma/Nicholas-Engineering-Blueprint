# 03 Let clients find their way

> Stream processor capstone · Time: ~8 h · Builds on: 02, [Storage 08 lesson 06](../../08-a-log-and-its-readers/lessons/06-readers-that-share-the-work.md)

## The problem

When a leader dies, another one takes over within two seconds. But the producers still talk to the dead one, and so do the workers. And the groups are gone altogether: who works on which partition, and how far they are, was kept by one broker.

So there are two things to do. Clients have to find the leader, again and again. And the groups have to move, without the workers noticing.

## The mental model

~~~text
 producer:  "who leads partition 0?"
      broker 1:  "me, in epoch 1"        ◀── cut off, and still believes it
      broker 2:  "broker 3, in epoch 2"  ◀── the highest epoch wins
      broker 3:  "me, in epoch 2"

 partitions:   0        1        2 = positions
 led by:       broker 3 broker 2 broker 1 ◀── whoever leads this one knows the groups
~~~

| Term | Meaning here |
|---|---|
| **Coordinator** | The broker that answers for the groups. It's the leader of the partition with the positions, and nobody else |
| **Stale** | Knowledge that was right once. Each answer about leaders may be stale |

## The pattern

**An answer about the present comes with a number.** Any broker may be cut off, and won't know it. So the question "who leads?" doesn't have a true answer, only a newest one. The epoch says which that is.

**Put the state into a log, and whoever leads the log has the state.** The coordinator isn't a special program with a backup of its own. The positions are records in a partition, copied to three brokers like all the others. If the leader changes, the new one reads the partition and knows everything. You get a coordinator that survives for free, from what you've already built.

## Build it

### Step 1: Ask everyone, believe the newest

<!-- file: stream/src/cluster.rs -->
~~~rust
//! Several brokers, and the question which of them leads a partition.

use std::{io, net::SocketAddr, net::ToSocketAddrs, thread};

use crate::client::Client;

/// The addresses of some brokers. All of them is best, but one that's alive is enough.
#[derive(Clone, Debug)]
pub struct Cluster(Vec<SocketAddr>);

impl From<SocketAddr> for Cluster {
    fn from(address: SocketAddr) -> Self {
        Self(vec![address])
    }
}

impl Cluster {
    /// Addresses with commas between them.
    pub fn parse(text: &str) -> io::Result<Self> {
        let mut all = Vec::new();
        for address in text.split(',') {
            all.extend(address.to_socket_addrs()?);
        }
        Ok(Self(all))
    }

    /// Asks every broker, and returns the answers with their connections. A dead one costs a
    /// moment, but all of them are asked at the same time.
    fn ask<T: Send>(
        &self,
        question: impl Fn(&mut Client) -> io::Result<T> + Sync,
    ) -> io::Result<Vec<(Client, SocketAddr, T)>> {
        let ask = |address: &SocketAddr| {
            let mut client = Client::connect(address)?;
            let answer = question(&mut client)?;
            io::Result::Ok((client, *address, answer))
        };
        let (mut answers, mut last) = (Vec::new(), io::Error::other("no brokers"));
        thread::scope(|scope| {
            let ask = &ask;
            let asked = self
                .0
                .iter()
                .map(|address| scope.spawn(move || ask(address)));
            for thread in asked.collect::<Vec<_>>() {
                match thread.join().expect("only asks") {
                    Ok(answer) => answers.push(answer),
                    Err(error) => last = error,
                }
            }
        });
        if answers.is_empty() {
            Err(last)
        } else {
            Ok(answers)
        }
    }

    /// A connection to the leader of a partition.
    pub fn leader(&self, partition: u32) -> io::Result<Client> {
        let found = self.ask(|client| client.leader(partition))?;
        // One that's cut off from the others still names the old leader, perhaps itself. So
        // the first answer isn't good enough: the highest epoch is right.
        let newest = found.into_iter().max_by_key(|(_, _, (epoch, _))| *epoch);
        let (mut client, asked, (_, leader)) = newest.expect("at least one");
        // The address is empty if the broker is alone.
        if !leader.is_empty() && leader != asked.to_string() {
            client = Client::connect(leader)?;
        }
        client.partition = partition;
        Ok(client)
    }

    /// How many partitions there are. The one after the last keeps the groups' positions.
    pub fn partitions(&self) -> io::Result<u32> {
        let found = self.ask(|client| client.partitions())?;
        Ok(found.first().expect("at least one").2)
    }
}
~~~

A connection to a frozen broker is a trap. The kernel accepts it, takes your question, and nobody ever answers. So the client now has a limit for each question:

<!-- edit: stream/src/client.rs -->
~~~rust

pub struct Client {
~~~

Replace it with:

~~~rust

/// How long we wait for an answer, if the server has nothing to wait for itself. One that is
/// frozen takes our question and never answers.
const PATIENCE: Duration = Duration::from_secs(5);

pub struct Client {
~~~

<!-- edit: stream/src/client.rs -->
~~~rust
    pub fn connect(address: impl ToSocketAddrs) -> io::Result<Self> {
        let stream = TcpStream::connect(address)?;
        stream.set_nodelay(true)?;
~~~

Replace it with:

~~~rust
    pub fn connect(address: impl ToSocketAddrs) -> io::Result<Self> {
        let mut last = io::Error::other("no address");
        let mut connect = |address| {
            let stream = TcpStream::connect_timeout(&address, Duration::from_secs(1));
            stream.map_err(|error| last = error).ok()
        };
        let found = address.to_socket_addrs()?.find_map(&mut connect);
        let stream = found.ok_or(last)?;
        stream.set_nodelay(true)?;
~~~

<!-- edit: stream/src/client.rs -->
~~~rust
        self.number(Request::End { partition })
    }
~~~

Replace it with:

~~~rust
        self.number(Request::End { partition })
    }

    /// Who leads the partition, as far as this broker knows: an epoch and an address. It's
    /// empty if the broker is alone.
    pub fn leader(&mut self, partition: u32) -> io::Result<(u64, String)> {
        match self.ask(Request::Where { partition })? {
            Response::Leader(epoch, address) => Ok((epoch, address)),
            _ => Err(another()),
        }
    }
~~~

<!-- edit: stream/src/client.rs -->
~~~rust
    fn ask(&mut self, request: Request) -> io::Result<Response> {
        protocol::send(&self.stream, &request.encode())?;
~~~

Replace it with:

~~~rust
    fn ask(&mut self, request: Request) -> io::Result<Response> {
        let patience = match request {
            Request::Fetch { wait, .. } | Request::Copy { wait, .. } => {
                Duration::from_millis(wait.into()) + Duration::from_secs(1)
            }
            Request::Where { .. } | Request::Partitions => Duration::from_millis(500),
            _ => PATIENCE,
        };
        self.stream.set_read_timeout(Some(patience))?;
        protocol::send(&self.stream, &request.encode())?;
~~~

The producer changes little. It already threw its connection away after an error. Now it asks for the leader before it makes a new one:

<!-- edit: stream/src/producer.rs -->
~~~rust
    io::{self, Read},
    net::SocketAddr,
    thread,
~~~

Replace it with:

~~~rust
    io::{self, Read},
    thread,
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
    client::Client,
};
~~~

Replace it with:

~~~rust
    client::Client,
    cluster::Cluster,
};
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
pub struct Producer {
    address: SocketAddr,
    pub partition: u32,
~~~

Replace it with:

~~~rust
pub struct Producer {
    cluster: Cluster,
    pub partition: u32,
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
    /// A producer with a name that nobody else has.
    pub fn new(address: SocketAddr, patience: Duration) -> io::Result<Self> {
        let mut id = [0; 8];
        File::open("/dev/urandom")?.read_exact(&mut id)?;
        Ok(Self::resume(
            address,
            patience,
~~~

Replace it with:

~~~rust
    /// A producer with a name that nobody else has.
    pub fn new(cluster: impl Into<Cluster>, patience: Duration) -> io::Result<Self> {
        let mut id = [0; 8];
        File::open("/dev/urandom")?.read_exact(&mut id)?;
        Ok(Self::resume(
            cluster,
            patience,
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
    /// A producer that goes on where one with the same name has stopped.
    pub fn resume(address: SocketAddr, patience: Duration, id: u64, sequence: u64) -> Self {
        Self {
            address,
            partition: 0,
~~~

Replace it with:

~~~rust
    /// A producer that goes on where one with the same name has stopped.
    pub fn resume(cluster: impl Into<Cluster>, patience: Duration, id: u64, sequence: u64) -> Self {
        Self {
            cluster: cluster.into(),
            partition: 0,
~~~

<!-- edit: stream/src/producer.rs -->
~~~rust
            Some(client) => client,
            None => Client::connect(self.address)?,
        };
        let client = self.client.insert(client);
        client.partition = self.partition;
        client.append(batch)
    }
~~~

Replace it with:

~~~rust
            Some(client) => client,
            None => self.cluster.leader(self.partition)?,
        };
        self.client.insert(client).append(batch)
    }
~~~

Everything else is what you built in Storage 08. The producer sends the same batch with the same number to *another* broker. That one has never talked to this producer. How does it know whether it has the batch?

<details>
<summary>Answer</summary>

From the log. Every copy notes the producers' numbers while it writes the leader's batches. If the batch was copied before the old leader died, the new one answers with its offset. If not, it takes it. That's why lesson 02 had to forget the producers of a part that was cut.

</details>

### Step 2: Groups that move

The positions become a partition like the others, the one after the last:

<!-- file: stream/src/broker.rs -->
~~~rust
//! Several logs in one directory, and the groups that read them.

use std::{
    io,
    path::Path,
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};

use crate::{
    cleaner::{Cleaner, Rules},
    controller::View,
    groups::Groups,
    log::{Config, Log},
    partition::Partition,
    reader::Reader,
};

pub struct Broker {
    /// The last one keeps the groups' positions.
    partitions: Vec<Partition>,
    /// Only the leader of that last partition knows the groups, and only for one epoch.
    groups: Mutex<Option<(u64, Groups)>>,
    session: Duration,
    /// Who leads what, as far as we've heard: an epoch and an address for each partition.
    leaders: Mutex<Vec<(u64, String)>>,
}

impl Broker {
    pub fn open(
        dir: &Path,
        partitions: u32,
        config: Config,
        session: Duration,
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
        let mut all: Vec<_> = (0..partitions).map(open).collect::<io::Result<_>>()?;
        // Small segments, because only sealed ones get cleaned, and this log is read at start.
        let small = Config {
            segment: 1 << 20,
            ..config
        };
        let positions = Log::open(dir.join("positions"), small)?;
        all.push(Partition::new(partitions, positions, needed));
        Ok(Self {
            partitions: all,
            groups: Mutex::new(None),
            session,
            leaders: Mutex::new(Vec::new()),
        })
    }

    /// Only the last position counts, whatever the rules for the partitions are.
    pub fn position_cleaner(&self) -> Cleaner {
        let (positions, _) = self.partitions.split_last().expect("always one");
        Cleaner::new(&positions.reader(), Rules::Compact { tombstones: 0 })
    }

    /// Without the one for the positions.
    pub fn partitions(&self) -> &[Partition] {
        let (_, partitions) = self.partitions.split_last().expect("always one");
        partitions
    }

    /// With it.
    pub fn all(&self) -> &[Partition] {
        &self.partitions
    }

    pub(crate) fn partition(&self, number: u32) -> io::Result<&Partition> {
        let refused = || {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("no partition {number}"),
            )
        };
        self.partitions.get(number as usize).ok_or_else(refused)
    }

    /// For clients that read. Only the leader knows how far they may go. A copy would never have
    /// anything new for them, and that looks like a log where nothing happens.
    pub(crate) fn reader(&self, number: u32) -> io::Result<Reader> {
        let partition = self.partition(number)?;
        partition.leads()?;
        Ok(partition.reader())
    }

    /// Does something with the groups, if we lead their partition. In a new epoch, everything
    /// is read from the log again: in the meantime, somebody else has written to it.
    pub(crate) fn groups<T>(
        &self,
        work: impl FnOnce(&mut Groups) -> io::Result<T>,
    ) -> io::Result<T> {
        let (positions, partitions) = self.partitions.split_last().expect("always one");
        let mut groups = lock(&self.groups);
        let epoch = positions.leads()?;
        if groups.as_ref().is_none_or(|(known, _)| *known != epoch) {
            let readers = partitions.iter().map(Partition::reader).collect();
            let opened = Groups::open(positions.clone(), readers, self.session)?;
            *groups = Some((epoch, opened));
        }
        let (_, groups) = groups.as_mut().expect("just opened");
        let started = Instant::now();
        let result = work(groups);
        groups.excuse(started.elapsed());
        result
    }

    /// Takes the roles that the controller has given us, and remembers those of the others.
    pub fn obey(&self, me: u64, view: &View) -> io::Result<()> {
        let mut leaders = Vec::new();
        for (partition, info) in self.partitions.iter().zip(view.partitions.iter().flatten()) {
            let leader = view.brokers.get(&info.leader);
            let address = leader.map_or("", |leader| &leader.address);
            partition.obey(me, info, address)?;
            leaders.push((info.epoch, address.to_string()));
        }
        *lock(&self.leaders) = leaders;
        Ok(())
    }

    /// The epoch and the address of a partition's leader. The address is empty if we're alone.
    pub(crate) fn leader(&self, partition: u32) -> io::Result<(u64, String)> {
        let role = self.partition(partition)?;
        let leaders = lock(&self.leaders);
        match leaders.get(partition as usize) {
            Some((_, address)) if address.is_empty() => Err(io::Error::other("no leader")),
            Some(leader) => Ok(leader.clone()),
            None => Ok((role.leads()?, String::new())),
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().expect("nobody panics while holding it")
}
~~~

`groups` is the whole move. Whoever leads the partition may answer. If the epoch isn't the one from last time, everything is read from the log again. In the meantime another broker may have led, and written to it.

<!-- edit: stream/src/groups.rs -->
~~~rust
    checked::{groups, numbers},
    log::Log,
    reader::Reader,
    writer::Writer,
};
~~~

Replace it with:

~~~rust
    checked::{groups, numbers},
    partition::Partition,
    reader::Reader,
};
~~~

<!-- edit: stream/src/groups.rs -->
~~~rust
    groups: HashMap<String, Group>,
    /// One record for each group and partition: its epoch and position.
    log: Writer,
    partitions: Vec<Reader>,
~~~

Replace it with:

~~~rust
    groups: HashMap<String, Group>,
    /// One record for each group and partition: its epoch, position and owner.
    log: Partition,
    partitions: Vec<Reader>,
~~~

<!-- edit: stream/src/groups.rs -->
~~~rust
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
~~~

Replace it with:

~~~rust
impl Groups {
    /// Reads from the log how far every group was, and who worked on what.
    pub fn open(log: Partition, partitions: Vec<Reader>, session: Duration) -> io::Result<Self> {
        let mut found = HashMap::new();
        for bytes in log.batches()? {
            let batch = Batch::parse(&bytes).map_err(io::Error::other)?;
            for (_, record) in batch.records() {
                if let Some(&place) = groups::<3>(record.value.unwrap_or(b"")).first() {
                    found.insert(record.key.to_vec(), place);
                }
            }
        }
        let mut all = Self {
~~~

<!-- edit: stream/src/groups.rs -->
~~~rust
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
~~~

Replace it with:

~~~rust
        };
        for (key, [epoch, position, owner]) in found {
            let (number, name) = split(&key).ok_or(io::Error::other("a strange group"))?;
            let group = all.group(name);
            if let Some(place) = group.places.get_mut(number as usize) {
                (place.epoch, place.position, place.owner) = (epoch, position, owner);
                if owner != 0 {
                    // It gets one session to show that it's still alive.
                    group.members.insert(owner, Instant::now());
                }
            }
        }
        Ok(all)
    }
~~~

<!-- edit: stream/src/groups.rs -->
~~~rust
            .collect())
    }
~~~

Replace it with:

~~~rust
            .collect())
    }

    /// We were busy for so long, perhaps waiting for a copy that's dead. In that time we
    /// couldn't hear anyone, so it's not their fault that they were quiet.
    pub fn excuse(&mut self, busy: Duration) {
        let members = self
            .groups
            .values_mut()
            .flat_map(|g| g.members.values_mut());
        members.for_each(|heard| *heard += busy);
    }
~~~

<!-- edit: stream/src/groups.rs -->
~~~rust
        let key = [&place.partition.to_le_bytes(), name.as_bytes()].concat();
        let value = numbers([place.epoch, place.position]);
        let record = Record {
~~~

Replace it with:

~~~rust
        let key = [&place.partition.to_le_bytes(), name.as_bytes()].concat();
        let value = numbers([place.epoch, place.position, place.owner]);
        let record = Record {
~~~

Now the owner is saved as well. In Storage 08 you left it out, with a good reason: don't store what the world tells you anyway. Back then, one server restarted, and that was rare. Here, a coordinator that knows the positions but not the owners would give *all* partitions to the first worker that sends a heartbeat, and take half of them back when the second one does. Each change of leaders would tear every worker from its work. The reason was good, and the situation is another one.

<!-- edit: stream/src/partition.rs -->
~~~rust
        Ok(first)
    }
~~~

Replace it with:

~~~rust
        Ok(first)
    }

    /// Our epoch, if we lead.
    pub fn leads(&self) -> io::Result<u64> {
        let replica = self.shared.lock();
        match replica.role() {
            Role::Leader { .. } => Ok(replica.epoch()),
            Role::Follower { .. } => Err(not_leader()),
        }
    }

    /// Every batch that's in the log.
    pub fn batches(&self) -> io::Result<Vec<Vec<u8>>> {
        let replica = self.shared.lock();
        replica.read(replica.start(), usize::MAX)
    }
~~~

<!-- edit: stream/src/member.rs -->
~~~rust
    broker::Broker,
    controller::{Controller, Request, View},
};
~~~

Replace it with:

~~~rust
    broker::Broker,
    controller::{Controller, Request},
};
~~~

<!-- edit: stream/src/member.rs -->
~~~rust
    // Until we know better, nobody leads anything.
    for partition in broker.partitions() {
        partition.wait_for_role(me)?;
~~~

Replace it with:

~~~rust
    // Until we know better, nobody leads anything.
    for partition in broker.all() {
        partition.wait_for_role(me)?;
~~~

<!-- edit: stream/src/member.rs -->
~~~rust
) -> io::Result<()> {
    let partitions = broker.partitions().len() as u32;
    let beat = Request::Beat {
~~~

Replace it with:

~~~rust
) -> io::Result<()> {
    let partitions = broker.all().len() as u32;
    let beat = Request::Beat {
~~~

<!-- edit: stream/src/member.rs -->
~~~rust
    };
    obey(broker, me, &controller.ask(&beat)?)?;
    for partition in broker.partitions() {
        // Is there a copy that's too slow, or one that has caught up?
~~~

Replace it with:

~~~rust
    };
    broker.obey(me, &controller.ask(&beat)?)?;
    for partition in broker.all() {
        // Is there a copy that's too slow, or one that has caught up?
~~~

<!-- edit: stream/src/member.rs -->
~~~rust
            };
            obey(broker, me, &controller.ask(&request)?)?;
        }
~~~

Replace it with:

~~~rust
            };
            broker.obey(me, &controller.ask(&request)?)?;
        }
~~~

<!-- edit: stream/src/member.rs -->
~~~rust
}

fn obey(broker: &Broker, me: u64, view: &View) -> io::Result<()> {
    let roles = view.partitions.iter().flatten();
    for (partition, info) in broker.partitions().iter().zip(roles) {
        let leader = view.brokers.get(&info.leader);
        partition.obey(me, info, leader.map_or("", |leader| &leader.address))?;
    }
    Ok(())
}
~~~

Replace it with:

~~~rust
}
~~~

### Step 3: One more question

<!-- edit: stream/src/protocol.rs -->
~~~rust
    End { partition: u32 },
    /// How many partitions are there?
~~~

Replace it with:

~~~rust
    End { partition: u32 },
    /// Who leads this partition?
    Where { partition: u32 },
    /// How many partitions are there?
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
    Past(u64, u64),
    /// The request makes no sense, and won't make more sense later.
~~~

Replace it with:

~~~rust
    Past(u64, u64),
    /// The epoch and the address of a leader.
    Leader(u64, String),
    /// The request makes no sense, and won't make more sense later.
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            Self::Partitions => with(5, &[], b""),
            Self::Beat { member, group } => with(6, &[member], group.as_bytes()),
~~~

Replace it with:

~~~rust
            Self::Partitions => with(5, &[], b""),
            Self::Where { partition } => with(12, &[partition.into()], b""),
            Self::Beat { member, group } => with(6, &[member], group.as_bytes()),
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            5 => Self::Partitions,
            11 => Self::Past {
~~~

Replace it with:

~~~rust
            5 => Self::Partitions,
            12 => Self::Where {
                partition: small(number()?)?,
            },
            11 => Self::Past {
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            Self::Past(epoch, end) => (5, numbers([*epoch, *end])),
            Self::Refused(why) => (4, why.clone().into_bytes()),
~~~

Replace it with:

~~~rust
            Self::Past(epoch, end) => (5, numbers([*epoch, *end])),
            Self::Leader(epoch, address) => {
                (6, [&epoch.to_le_bytes(), address.as_bytes()].concat())
            }
            Self::Refused(why) => (4, why.clone().into_bytes()),
~~~

<!-- edit: stream/src/protocol.rs -->
~~~rust
            4 => Some(Self::Refused(text())),
            5 => {
~~~

Replace it with:

~~~rust
            4 => Some(Self::Refused(text())),
            6 => {
                let (epoch, address) = rest.split_first_chunk()?;
                let address = String::from_utf8_lossy(address).into_owned();
                Some(Self::Leader(u64::from_le_bytes(*epoch), address))
            }
            5 => {
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
fn answer(request: Request, broker: &Broker) -> io::Result<(Response, Option<Chunk>)> {
    let groups = || {
        broker
            .groups
            .lock()
            .expect("nobody panics while holding the groups")
    };
    let response = match request {
~~~

Replace it with:

~~~rust
fn answer(request: Request, broker: &Broker) -> io::Result<(Response, Option<Chunk>)> {
    let response = match request {
~~~

Readers may only talk to the leader. A copy's own high mark doesn't move, so it can't know how far they may read:

<!-- edit: stream/src/server.rs -->
~~~rust
            let chunk = broker
                .partition(partition)?
                .reader()
                .fetch(offset, most, wait)?;
~~~

Replace it with:

~~~rust
            let chunk = broker.reader(partition)?.fetch(offset, most, wait)?;
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
        Request::Start { partition } => {
            Response::Number(broker.partition(partition)?.reader().start())
        }
        Request::End { partition } => {
            Response::Number(broker.partition(partition)?.reader().high())
        }
~~~

Replace it with:

~~~rust
        Request::Start { partition } => Response::Number(broker.reader(partition)?.start()),
        Request::End { partition } => Response::Number(broker.reader(partition)?.high()),
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
        Request::Partitions => Response::Number(broker.partitions().len() as u64),
        Request::Beat { member, group } => {
            Response::Places(groups().beat(group, member, Instant::now())?)
        }
        Request::Leave { member, group } => {
            groups().leave(group, member, Instant::now())?;
            Response::Number(0)
~~~

Replace it with:

~~~rust
        Request::Where { partition } => {
            let (epoch, address) = broker.leader(partition)?;
            Response::Leader(epoch, address)
        }
        Request::Partitions => Response::Number(broker.partitions().len() as u64),
        Request::Beat { member, group } => {
            Response::Places(broker.groups(|groups| groups.beat(group, member, Instant::now()))?)
        }
        Request::Leave { member, group } => {
            broker.groups(|groups| groups.leave(group, member, Instant::now()))?;
            Response::Number(0)
~~~

<!-- edit: stream/src/server.rs -->
~~~rust
        } => {
            groups().commit(group, partition, epoch, position)?;
            Response::Number(position)
        }
        Request::Places { group } => Response::Places(groups().places(group)),
    };
~~~

Replace it with:

~~~rust
        } => {
            broker.groups(|groups| groups.commit(group, partition, epoch, position))?;
            Response::Number(position)
        }
        Request::Places { group } => {
            Response::Places(broker.groups(|groups| Ok(groups.places(group)))?)
        }
    };
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod client;
pub mod consumer;
~~~

Replace it with:

~~~rust
pub mod client;
pub mod cluster;
pub mod consumer;
~~~

### Step 4: A worker that isn't easily upset

A consumer now has several connections, one to the coordinator and one to the leader of each of its partitions, and each can break by itself:

<!-- file: stream/src/consumer.rs -->
~~~rust
//! A member of a group: reads what the server gives it, and says how far it is.

use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read},
    mem, thread,
    time::{Duration, Instant},
};

use crate::{batch::Batch, client::Client, cluster::Cluster, groups::Place};

/// How long to look for somebody who takes a commit.
const PATIENCE: Duration = Duration::from_secs(10);
const PAUSE: Duration = Duration::from_millis(50);

pub struct Consumer {
    cluster: Cluster,
    /// The leader of the positions. None before the first question, and after an error.
    coordinator: Option<Client>,
    /// The leaders of my partitions, as far as I'm connected to them.
    leaders: BTreeMap<u32, Client>,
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
    pub fn new(cluster: impl Into<Cluster>, group: &str, every: Duration) -> io::Result<Self> {
        let mut member = [0; 8];
        File::open("/dev/urandom")?.read_exact(&mut member)?;
        Ok(Self {
            cluster: cluster.into(),
            coordinator: None,
            leaders: BTreeMap::new(),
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

    /// Asks whoever keeps the positions. After an error, it's somebody else next time.
    fn coordinate<T>(&mut self, ask: impl FnOnce(&mut Client) -> io::Result<T>) -> io::Result<T> {
        let mut client = match self.coordinator.take() {
            Some(client) => client,
            None => self.cluster.leader(self.cluster.partitions()?)?,
        };
        let result = ask(&mut client);
        if result.as_ref().map_or_else(is_refusal, |_| true) {
            self.coordinator = Some(client); // An answer, even if it's no.
        }
        result
    }

    /// New batches from my partitions, if there are any. The heartbeat is in here and not in
    /// a thread of its own. So it stops when the work gets stuck, and not only when the
    /// process dies.
    pub fn poll(&mut self) -> io::Result<Vec<(u32, Vec<u8>)>> {
        if self.beat.is_none_or(|beat| beat.elapsed() >= self.every) {
            self.beat = Some(Instant::now());
            let (group, member) = (self.group.clone(), self.member);
            match self.coordinate(|client| client.beat(&group, member)) {
                Ok(mine) => self.accept(mine),
                Err(error) if is_refusal(&error) => return Err(error),
                // Nobody tells us anything right now. So we go on with what we have. If it's
                // somebody else's by now, our commit will be too late.
                Err(_) => {}
            }
        }
        let mut found = Vec::new();
        let count = self.places.len().max(1) as u32;
        for place in self.places.values_mut() {
            let number = place.partition;
            let mut leader = match self.leaders.remove(&number) {
                Some(leader) => leader,
                None => match self.cluster.leader(number) {
                    Ok(leader) => leader,
                    Err(_) => continue, // There may be one next time.
                },
            };
            // Together, all partitions wait for a tenth of a second.
            let wait = Duration::from_millis(100) / count;
            match leader.fetch(place.position, self.most, wait) {
                Ok(batches) => {
                    self.leaders.insert(number, leader);
                    for bytes in batches {
                        place.position = Batch::parse(&bytes).expect("checked by fetch").next();
                        found.push((number, bytes));
                    }
                }
                Err(error) if is_refusal(&error) => return Err(error),
                Err(_) => {}
            }
        }
        if self.places.is_empty() {
            thread::sleep(self.every.min(Duration::from_millis(100)));
        }
        Ok(found)
    }

    fn accept(&mut self, mine: Vec<Place>) {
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

    /// Everything that `poll` has returned is done. Tells for which partitions this came too
    /// late, because they belong to somebody else by now.
    pub fn commit(&mut self) -> io::Result<Vec<io::Error>> {
        let (mut late, group) = (Vec::new(), self.group.clone());
        let until = Instant::now() + PATIENCE;
        for place in self.places.clone().values() {
            // Saying it twice does no harm: it's the same position in the same epoch.
            loop {
                match self.coordinate(|client| client.commit(&group, place)) {
                    Ok(()) => break,
                    Err(error) if is_refusal(&error) => {
                        late.push(error);
                        break;
                    }
                    Err(error) if Instant::now() > until => return Err(error),
                    Err(_) => thread::sleep(PAUSE),
                }
            }
        }
        if !late.is_empty() {
            self.beat = None; // Ask at once what's still mine.
        }
        Ok(late)
    }

    /// Without this, the others would have to wait until the session is over.
    pub fn leave(mut self) -> io::Result<()> {
        let (group, member) = (self.group.clone(), self.member);
        self.coordinate(|client| client.leave(&group, member))
    }
}

fn is_refusal(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::InvalidInput
}
~~~

Look at what `poll` does when nobody answers its heartbeat: nothing. It goes on working. Isn't that wrong, if its partitions belong to somebody else by now? It may do some work for nothing. But it can't do harm, because its commit carries the epoch. You see what fencing buys: the worker needn't *know* whether it's still the owner.

`logc` takes several addresses, and `logd` no longer cleans the positions when there are copies:

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
//!
//! OFFSET can be the word `start`: the oldest record that's still there.

use std::{
    env, io,
    net::{SocketAddr, ToSocketAddrs},
    process, thread,
    time::Duration,
};
~~~

Replace it with:

~~~rust
//!
//! ADDRESS can be several, with commas between them. OFFSET can be the word `start`: the oldest record that's still there.

use std::{env, io, process, thread, time::Duration};
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
    client::Client,
    consumer::Consumer,
~~~

Replace it with:

~~~rust
    client::Client,
    cluster::Cluster,
    consumer::Consumer,
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
    let (&address, rest) = args.split_first().ok_or_else(usage)?;
    let address = address.to_socket_addrs()?.next().ok_or_else(usage)?;
    let number = |text: &str| text.parse::<u64>().map_err(io::Error::other);
    match rest {
        ["put"] => put(address),
        [how @ ("get" | "follow"), offset, partition @ ..] if partition.len() < 2 => {
            let mut client = Client::connect(address)?;
            client.partition = partition.first().map_or(Ok(0), |p| number(p))? as u32;
            let offset = match *offset {
~~~

Replace it with:

~~~rust
    let (&address, rest) = args.split_first().ok_or_else(usage)?;
    let cluster = Cluster::parse(address)?;
    let number = |text: &str| text.parse::<u64>().map_err(io::Error::other);
    match rest {
        ["put"] => put(&cluster),
        [how @ ("get" | "follow"), offset, partition @ ..] if partition.len() < 2 => {
            let partition = partition.first().map_or(Ok(0), |p| number(p))? as u32;
            let mut client = cluster.leader(partition)?;
            let offset = match *offset {
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
            let work = work.first().map_or(Ok(0), |ms| number(ms))?;
            consume(address, group, Duration::from_millis(work))
        }
        ["group", group] => show(Client::connect(address)?, group),
        _ => Err(usage()),
~~~

Replace it with:

~~~rust
            let work = work.first().map_or(Ok(0), |ms| number(ms))?;
            consume(cluster, group, Duration::from_millis(work))
        }
        ["group", group] => show(&cluster, group),
        _ => Err(usage()),
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
/// The same key always goes to the same partition, so its records stay in order.
fn put(address: SocketAddr) -> io::Result<()> {
    let count = patiently(|| Client::connect(address)?.partitions())?;
    let producer = |partition| {
        let mut producer = Producer::new(address, Duration::from_secs(10))?;
        producer.partition = partition;
~~~

Replace it with:

~~~rust
/// The same key always goes to the same partition, so its records stay in order.
fn put(cluster: &Cluster) -> io::Result<()> {
    let count = patiently(|| cluster.partitions())?;
    let producer = |partition| {
        let mut producer = Producer::new(cluster.clone(), Duration::from_secs(10))?;
        producer.partition = partition;
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust
/// Works on record after record, and says after each round how far it is.
fn consume(address: SocketAddr, group: &str, work: Duration) -> io::Result<()> {
    let mut consumer = Consumer::new(address, group, Duration::from_millis(300))?;
    consumer.most = 400; // Small portions, so that a slow worker is heard in between.
~~~

Replace it with:

~~~rust
/// Works on record after record, and says after each round how far it is.
fn consume(cluster: Cluster, group: &str, work: Duration) -> io::Result<()> {
    let mut consumer = Consumer::new(cluster, group, Duration::from_millis(300))?;
    consumer.most = 400; // Small portions, so that a slow worker is heard in between.
~~~

<!-- edit: stream/src/bin/logc.rs -->
~~~rust

fn show(mut client: Client, group: &str) -> io::Result<()> {
    println!("partition  epoch  position    end  behind");
    for place in client.places(group)? {
        client.partition = place.partition;
        let (position, end) = (place.position, client.end()?);
        let behind = end.saturating_sub(position);
~~~

Replace it with:

~~~rust

fn show(cluster: &Cluster, group: &str) -> io::Result<()> {
    println!("partition  epoch  position    end  behind");
    let places = cluster.leader(cluster.partitions()?)?.places(group)?;
    for place in places {
        let end = cluster.leader(place.partition)?.end()?;
        let position = place.position;
        let behind = end.saturating_sub(position);
~~~

<!-- edit: stream/src/bin/logd.rs -->
~~~rust
        .collect();
    cleaners.push(broker.position_cleaner());
    thread::spawn(move || {
~~~

Replace it with:

~~~rust
        .collect();
    if metad.is_empty() {
        // Copies must stay the same to the last byte, so no broker may clean on its own.
        cleaners.push(broker.position_cleaner());
    }
    thread::spawn(move || {
~~~

### Step 5: Test it

<!-- edit: stream/tests/groups.rs -->
~~~rust
    log::{Config, Log},
    server,
~~~

Replace it with:

~~~rust
    log::{Config, Log},
    partition::Partition,
    server,
~~~

<!-- edit: stream/tests/groups.rs -->
~~~rust
        .collect();
    let start = |readers| Groups::open(open("positions"), readers, SESSION).unwrap();
    let mut groups = start(readers.clone());
~~~

Replace it with:

~~~rust
        .collect();
    let positions = || Partition::new(7, open("positions"), 1);
    let start = |readers| Groups::open(positions(), readers, SESSION).unwrap();
    let mut groups = start(readers.clone());
~~~

<!-- file: stream/tests/cluster.rs -->
~~~rust
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    net::{SocketAddr, TcpListener},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use stream::{
    batch::{Batch, Record},
    broker::Broker,
    cluster::Cluster,
    consumer::Consumer,
    controller::{BrokerInfo, PartitionInfo, View},
    log::Config,
    producer::Producer,
    server,
};

const SESSION: Duration = Duration::from_millis(800);
const PATIENCE: Duration = Duration::from_secs(10);

/// Three brokers with two partitions, and we are their controller.
struct Three {
    dir: PathBuf,
    brokers: Vec<Arc<Broker>>,
    addresses: Vec<SocketAddr>,
    view: View,
}

impl Three {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("stream-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let (mut brokers, mut addresses) = (Vec::new(), Vec::new());
        for number in 1..=3 {
            let place = dir.join(number.to_string());
            let broker = Broker::with_copies(&place, 2, Config::default(), SESSION, 2);
            let broker = Arc::new(broker.unwrap());
            for partition in broker.all() {
                partition.wait_for_role(number).unwrap();
            }
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            addresses.push(listener.local_addr().unwrap());
            brokers.push(broker.clone());
            thread::spawn(move || server::serve(listener, broker));
        }
        let info = |address: &SocketAddr| BrokerInfo {
            address: address.to_string(),
            alive: true,
        };
        let partition = PartitionInfo {
            leader: 1,
            epoch: 1,
            version: 1,
            in_sync: vec![1, 2, 3],
        };
        let view = View {
            brokers: (1..)
                .zip(addresses.iter().map(info))
                .collect::<HashMap<_, _>>(),
            partitions: Some(vec![partition; 3]),
        };
        let three = Self {
            dir,
            brokers,
            addresses,
            view,
        };
        three.tell(&[1, 2, 3]);
        three
    }

    /// Gives a partition to another broker, with these copies in sync.
    fn lead(&mut self, partition: usize, leader: u64, in_sync: &[u64]) {
        let info = &mut self.view.partitions.as_mut().unwrap()[partition];
        (info.leader, info.epoch, info.version) = (leader, info.epoch + 1, info.version + 1);
        info.in_sync = in_sync.to_vec();
    }

    fn tell(&self, who: &[u64]) {
        for &number in who {
            self.brokers[number as usize - 1]
                .obey(number, &self.view)
                .unwrap();
        }
    }

    fn cluster(&self) -> Cluster {
        let all: Vec<_> = self.addresses.iter().map(|a| a.to_string()).collect();
        Cluster::parse(&all.join(",")).unwrap()
    }
}

impl Drop for Three {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn send(producer: &mut Producer, n: u64) -> u64 {
    let value = n.to_string();
    let record = Record {
        key: b"n",
        value: Some(value.as_bytes()),
    };
    producer.send(&[record]).unwrap()
}

#[test]
fn a_producer_goes_on_through_changes_of_leaders() {
    let mut three = Three::new("goes");
    let mut producer = Producer::new(three.cluster(), PATIENCE).unwrap();
    let (done, count) = (AtomicBool::new(false), AtomicU64::new(0));
    let sent = thread::scope(|scope| {
        let sending = scope.spawn(|| {
            let mut n = 0;
            while !done.load(Ordering::Relaxed) {
                assert_eq!(send(&mut producer, n), n, "lost, or there twice");
                n += 1;
                count.store(n, Ordering::Relaxed);
            }
            n
        });
        // Twelve changes, and more if a slow disk needs the time.
        let end = Instant::now() + PATIENCE;
        for change in 0.. {
            let enough = count.load(Ordering::Relaxed) > 30 || Instant::now() > end;
            if change >= 12 && enough {
                break;
            }
            thread::sleep(Duration::from_millis(80));
            three.lead(0, change % 3 + 1, &[1, 2, 3]);
            three.tell(&[1, 2, 3]);
        }
        done.store(true, Ordering::Relaxed);
        sending.join().unwrap()
    });
    assert!(sent > 30, "only {sent}");
    let mut client = three.cluster().leader(0).unwrap();
    let mut next = 0;
    while next < sent {
        for bytes in client.fetch(next, 1 << 20, Duration::from_secs(1)).unwrap() {
            for (offset, record) in Batch::parse(&bytes).unwrap().records() {
                assert_eq!(record.value, Some(offset.to_string().as_bytes()));
                next = offset + 1;
            }
        }
    }
}

#[test]
fn the_highest_epoch_is_right_and_not_the_first_answer() {
    let mut three = Three::new("highest");
    send(&mut Producer::new(three.cluster(), PATIENCE).unwrap(), 0);
    // Broker 3 leads, and broker 1 hasn't heard of it. It would still say: that's me.
    three.lead(0, 3, &[2, 3]);
    three.tell(&[2, 3]);
    let started = Instant::now();
    assert_eq!(
        send(&mut Producer::new(three.cluster(), PATIENCE).unwrap(), 1),
        1
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "asked the wrong one first"
    );
}

#[test]
fn a_reader_does_not_stay_with_a_broker_that_only_copies() {
    let mut three = Three::new("stays");
    let mut producer = Producer::new(three.cluster(), PATIENCE).unwrap();
    let mut reader = Consumer::new(three.cluster(), "g", SESSION / 8).unwrap();
    let mut next = 0;
    for leader in [1, 2] {
        if leader > 1 {
            // Broker 1 is alive, and the reader's connection to it as well.
            three.lead(0, leader, &[1, 2, 3]);
            three.tell(&[1, 2, 3]);
        }
        let until = next + 5;
        (next..until).for_each(|n| _ = send(&mut producer, n));
        let end = Instant::now() + Duration::from_secs(5);
        while next < until {
            assert!(
                Instant::now() < end,
                "still reads from a broker that only copies"
            );
            for (_, bytes) in reader.poll().unwrap() {
                next = Batch::parse(&bytes).unwrap().next();
            }
        }
    }
}

#[test]
fn a_group_keeps_its_places_when_the_coordinator_changes() {
    let mut three = Three::new("coordinator");
    for partition in 0..2 {
        let mut producer = Producer::new(three.cluster(), PATIENCE).unwrap();
        producer.partition = partition;
        (0..20).for_each(|n| _ = send(&mut producer, n));
    }
    let consumer = || Consumer::new(three.cluster(), "g", SESSION / 8).unwrap();
    let (mut one, mut two) = (consumer(), consumer());
    let mut done = BTreeSet::new();
    let mut work = |consumer: &mut Consumer| {
        for (partition, bytes) in consumer.poll().unwrap() {
            for (offset, _) in Batch::parse(&bytes).unwrap().records() {
                assert!(
                    done.insert((partition, offset)),
                    "{partition}/{offset} twice"
                );
            }
        }
        let late = consumer.commit().unwrap();
        assert!(late.is_empty(), "{late:?}");
        consumer
            .places()
            .map(|p| (p.partition, p.epoch))
            .collect::<Vec<_>>()
    };
    let end = Instant::now() + Duration::from_secs(5);
    let before = loop {
        assert!(Instant::now() < end, "the work isn't shared");
        let places = (work(&mut one), work(&mut two));
        if places.0.len() == 1 && places.1.len() == 1 {
            break places;
        }
    };
    // The positions move to broker 2, twice around the session.
    three.lead(2, 2, &[1, 2, 3]);
    three.tell(&[1, 2, 3]);
    let started = Instant::now();
    while started.elapsed() < 2 * SESSION {
        let after = (work(&mut one), work(&mut two));
        assert_eq!(after, before, "somebody lost a place");
    }
    assert_eq!(done.len(), 40);
    let places = three.cluster().leader(2).unwrap().places("g").unwrap();
    assert!(
        places.iter().all(|place| place.position == 20),
        "{places:?}"
    );
}

#[test]
fn a_coordinator_that_was_stuck_blames_nobody() {
    let mut three = Three::new("stuck");
    let mut one = three.cluster().leader(2).unwrap();
    let mut two = three.cluster().leader(2).unwrap();
    one.beat("g", 1).unwrap();
    two.beat("g", 2).unwrap();
    let before = one.places("g").unwrap();
    // Copy 3 doesn't hear of the new epoch, so nothing counts until it's off the list. A
    // commit waits for that, and it has the groups.
    three.lead(2, 1, &[1, 2, 3]);
    three.tell(&[1, 2]);
    let (cluster, place) = (three.cluster(), &before[0]);
    thread::scope(|scope| {
        scope.spawn(move || cluster.leader(2).unwrap().commit("g", place));
        thread::sleep(SESSION * 3 / 2);
        let info = &mut three.view.partitions.as_mut().unwrap()[2];
        (info.version, info.in_sync) = (info.version + 1, vec![1, 2]);
        three.tell(&[1, 2]);
    });
    // Member 1 is the first to be heard again. Member 2 must not lose its place for that.
    one.beat("g", 1).unwrap();
    assert_eq!(one.places("g").unwrap(), before);
}
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test cluster
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path stream/Cargo.toml -->

~~~text
test the_highest_epoch_is_right_and_not_the_first_answer ... ok
test a_producer_goes_on_through_changes_of_leaders ... ok
test a_coordinator_that_was_stuck_blames_nobody ... ok
test a_group_keeps_its_places_when_the_coordinator_changes ... ok
test a_reader_does_not_stay_with_a_broker_that_only_copies ... ok
test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.57s
~~~

The producer's test changes the leader twelve times in a second, and requires that record `n` gets offset `n`, every time. A lost one or a double would shift all the numbers after it.

### Step 6: Kill two leaders

<!-- edit: lab/streams.py -->
~~~python
import tempfile
import time
~~~

Replace it with:

~~~python
import tempfile
import threading
import time
~~~

<!-- edit: lab/streams.py -->
~~~python

def main():
~~~

Replace it with:

~~~python

class Watched:
    """A program that runs along, and when each of its lines came."""

    def __init__(self, *command, lines=()):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.lines = []
        self.reader = threading.Thread(target=self.read)
        self.reader.start()
        threading.Thread(target=self.feed, args=[lines]).start()

    def read(self):
        for line in self.process.stdout:
            self.lines.append((time.monotonic(), line.rstrip()))

    def feed(self, lines):
        for line in lines:
            self.process.stdin.write(f"{line}\n")
        self.process.stdin.close()

    def stop(self):
        self.process.kill()
        self.finish()

    def finish(self):
        self.process.wait(timeout=60)
        self.reader.join()

    def longest_pause(self):
        times = [when for when, _ in self.lines]
        return max(after - before for before, after in zip(times, times[1:]))


def clients(work, port):
    count = 400
    with Streams(work, port, "partitions=2", "session=1500") as cluster:
        everyone = ",".join(broker.address for broker in cluster.brokers)
        producer = Watched(BIN / "logc", everyone, "put", lines=[f"job-{n}={n}" for n in range(count)])
        workers = [Watched(BIN / "logc", everyone, "consume", "bills") for _ in range(2)]
        until("the first records", lambda: len(producer.lines) > 50)
        for partition, what in ((0, "partition 0"), (2, "the positions")):
            leader = cluster.leader(partition)
            print(f"kill broker {leader.number}, which leads {what}, after {len(producer.lines)} records")
            leader.kill()
            until("another leader", lambda: cluster.leader(partition) not in (None, leader))
            leader.start()
            cluster.in_sync(1, 2, 3, partition=partition)
        producer.finish()
        for partition in range(3):
            cluster.show(partition)

        sent = [line for _, line in producer.lines]
        print(f"{len(sent)} records sent, {len(set(sent))} different offsets, longest pause {producer.longest_pause():.1f} s")
        group = lambda: ask(cluster.brokers[0], "group", "bills")
        until("the workers to finish", lambda: all(line.split()[4] == "0" for line in group().splitlines()[1:]))
        print(group())
        for worker in workers:
            worker.stop()
        done = [line.split()[1] for worker in workers for _, line in worker.lines if " = " in line]
        late = [line for worker in workers for _, line in worker.lines if "too late" in line]
        print(f"{len(set(done))} records done, {len(done) - len(set(done))} of them twice, {len(late)} commits too late")
        assert len(set(sent)) == len(set(done)) == count


def main():
~~~

<!-- edit: lab/streams.py -->
~~~python
        try:
            {"leaders": leaders}[mode](Path(work), port)
        finally:
~~~

Replace it with:

~~~python
        try:
            {"leaders": leaders, "clients": clients}[mode](Path(work), port)
        finally:
~~~

~~~bash
cargo build --release --bins --manifest-path stream/Cargo.toml
python3 -B lab/streams.py clients
~~~

<!-- run: cargo build --quiet --release --bins --manifest-path stream/Cargo.toml && METAD=$PWD/bin/metad METAD_WAL_WRITER=$PWD/klog/target/debug/metad-wal python3 -B lab/streams.py clients | tee /dev/stderr | grep -q "400 records done" -->

~~~text
kill broker 1, which leads partition 0, after 52 records
kill broker 3, which leads the positions, after 88 records
partition 0: leader 2, epoch 2, in sync [1, 2, 3]
partition 1: leader 2, epoch 1, in sync [1, 2, 3]
partition 2: leader 1, epoch 2, in sync [1, 2, 3]
400 records sent, 400 different offsets, longest pause 1.5 s
partition  epoch  position    end  behind
        0      1       200    200       0
        1      2       200    200       0
400 records done, 1 of them twice, 1 commits too late
~~~

One producer and two workers run through it all, and each was started with one command. Two brokers were killed under them, one with the records, one with the positions. No record is missing, and none got two offsets. The longest pause is the session: that's how long it takes until the group believes that a broker is dead.

You could make the session shorter. What would you pay?

<details>
<summary>Answer</summary>

A broker that's only slow for a moment would be replaced, and its followers would have to compare their logs with somebody else's. With a session of 200 ms, one long sync on a busy disk is enough. The pause gets shorter, and it comes more often. Kafka's default is nine seconds.

</details>

## Break it

**Believe the first answer.** In `cluster.rs`, take `.next()` instead of `.max_by_key(…)`:

~~~text
test a_producer_goes_on_through_changes_of_leaders ... ok
test a_group_keeps_its_places_when_the_coordinator_changes ... ok
test the_highest_epoch_is_right_and_not_the_first_answer ... FAILED
called `Result::unwrap()` on an `Err` value: Custom { kind: Other, error: "the other copies don't have it yet" }
test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 12.35s
~~~

The producer found broker 1, which still took itself for the leader. That one took the batch, wrote it down, and waited for copies that no longer come. After three seconds it gave up, the producer asked again, and got the same first answer. Ten seconds of this, with two healthy brokers next to it.

**Forget the owners.** Undo that. In `Groups::open`, leave out the owner as in Storage 08:

~~~rust
                (place.epoch, place.position) = (epoch, position);
                if false && owner != 0 {
~~~

~~~text
test the_highest_epoch_is_right_and_not_the_first_answer ... ok
test a_producer_goes_on_through_changes_of_leaders ... ok
test a_group_keeps_its_places_when_the_coordinator_changes ... FAILED
assertion `left == right` failed: somebody lost a place
  left: ([(0, 2), (1, 3)], [(1, 4)])
 right: ([(0, 1)], [(1, 2)])
test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.66s
~~~

Before, each worker had one partition. After the change of coordinators, worker 1 believes that it has both, and worker 2 has got one of them back. All epochs went up, and all work in progress was for nothing.

**Let a copy answer.** Undo that. In `Broker::reader`, leave out the line with `leads`:

~~~text
test the_highest_epoch_is_right_and_not_the_first_answer ... ok
test a_producer_goes_on_through_changes_of_leaders ... ok
test a_coordinator_that_was_stuck_blames_nobody ... ok
test a_group_keeps_its_places_when_the_coordinator_changes ... ok
test a_reader_does_not_stay_with_a_broker_that_only_copies ... FAILED
still reads from a broker that only copies
test result: FAILED. 4 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 5.43s
~~~

That line was missing in the first version of this lesson, and all tests passed. Then the lab failed on another machine: `waited too long for the workers to finish`. The obvious guess was a slow machine. It was a worker that would have waited for ever.

Broker 1 had been killed and started again. For a few milliseconds it accepts connections, and nobody has heard yet that broker 2 leads now. A worker that asks in this moment is sent to broker 1. That one soon learns that it only copies, and it goes on answering: "nothing new". Without an error, the worker has no reason to look for another leader.

In the lab it hardly ever happens, because the worker is usually still waiting for its last commit when broker 1 comes back. With no commit on its way when the broker was killed, 3 of 16 runs got stuck. With the line, none of 24 did. An empty answer and "I'm the wrong one to ask" must never look the same.

**The one I hadn't planned.** `excuse` in `groups.rs` wasn't there at first. In the lab, a commit came too late now and then, although no worker had been away. When a broker dies, the coordinator waits for that copy too, up to 1.5 seconds, and in this time it holds the groups. The heartbeats stand in line. When it can listen again, it looks at its clock: nobody has been heard for 1.5 seconds, so all of them must be dead. Except for the one whose heartbeat comes first. It gets everything.

The coordinator had been absent, and blamed the others. Remove the line with `excuse` in `broker.rs`, and the last test shows it. Whenever you measure how long *somebody else* was quiet, ask how long you weren't listening yourself.

## What it can't do yet

- **All groups wait for each other.** The coordinator has one lock, and holds it while a commit is being copied. Real coordinators spread the groups over many partitions with positions.
- **The positions only grow.** With copies, no broker may compact by itself. That's an [exercise](../exercises.md).
- **Clients ask all brokers they know, each time.** With a hundred brokers, you'd ask three.
- **A worker's results aren't safe.** It does some records twice, as before. That's the next lesson.

## Check it

- 42 Rust tests pass.
- `lab/streams.py clients` ends with 400 records sent, 400 different offsets and 400 records done.
- You can say who the coordinator is at any moment, and why there can't be two that both succeed.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `no leader` for a long time | Too few copies in sync are alive. Ask metad with the harness: `cluster.show()` |
| The producer pauses for five seconds | The limit for a question is too long, or a frozen broker is asked one after another instead of all at once |
| Workers get all their partitions anew after a change | The owner isn't in the record, or is read in the wrong order |
| `behind` stays above zero | A worker has stopped after an error: look at its output. Or it reads from a broker that only copies: `ss -tnp` shows whom it's connected to |

Next: [A meter without a disk](04-a-meter-without-a-disk.md).

Read more: [Kafka's design page](https://kafka.apache.org/41/design/design/) on the consumer's position, and its [protocol guide](https://kafka.apache.org/41/design/protocol/), where a client's first question is always the one for metadata.
