# 08 State that survives

> Storage engines track: A log and its readers · Time: ~8 h · Builds on: 05, 07

## The problem

The windows from lesson 07 are in memory. If the process dies, they're gone, and with them a morning's worth of reports. The log still has the reports, but which of them were counted already? And which totals were sent?

Every order that comes to mind has a hole:

| You do this first | And then you die | After the restart |
|---|---|---|
| Say "I've read up to here" | before the totals are saved | The reports are never counted |
| Send the total | before you say how far you've read | The reports are counted again, and the total is sent again |
| Save the state | before you send the total | The state says "told", but nobody was told |

*At least once* isn't good enough for a bill, and *at most once* isn't either.

## The mental model

~~~text
   input log                    one file, one moment                      output log
 ┌──────────┐   read     ┌─────────────────────────────┐    send    ┌──────────────────┐
 │ … 41 42  │──────────▶ │ windows     (up to 42)      │──────────▶ │ producer 1       │
 └──────────┘            │ position    43              │  number 7  │ last number: 7   │
      ▲                  │ sequence    7               │            │ "7? I have that" │
      │                  │ pending     the totals of 7 │            └──────────────────┘
      └── start again ───└─────────────────────────────┘── send 7 again ─────▲
          from 43
~~~

| Term | Meaning here |
|---|---|
| **State** | Everything that the past has left behind and the future needs |
| **Checkpoint** | A file with the whole state, from one moment |
| **Pending** | Output that's about to be sent. Perhaps it has been sent already |
| **Outbox** | Another word for it. You built one in Core 03, in a table |

## The pattern

**First the promise, then the deed, and the deed can be repeated.** There are only two places that survive a crash, the checkpoint and the output log, and you can't change both in one step. So you change one, and give it everything that's needed to do the other *again*.

The checkpoint says: I've read up to 43, and what follows from that is *this* batch, with number 7. Then the batch is sent. If the process dies anywhere, the next one reads the checkpoint and sends number 7 once more, the same bytes under the same name. Lesson 05 does the rest: the log takes it, or says "I have that".

The result is called **exactly once**. The words are misleading, because things do happen twice. But you can't see it in the result.

## Build it

### Step 1: A file that isn't only a help

So far, the small files could be lost. The index and the producers can be built again from the log. A checkpoint can't: nobody else knows it. Three things change.

<!-- file: stream/src/checked.rs -->
~~~rust
//! Small files with a checksum. Readers see the old one or the new one, never half of one.

use std::{
    fs::{self, File},
    io::{self, Write},
    path::Path,
};

use klog::record::{self, MAX_PAYLOAD};

/// After this, the new file is on disk under its name, whatever happens.
pub fn save(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let temporary = path.with_extension("tmp");
    let mut file = File::create(&temporary)?;
    // The first frame says how much follows, so a file that ends early is noticed.
    let length = (bytes.len() as u64).to_le_bytes();
    for part in [&length[..]].into_iter().chain(bytes.chunks(MAX_PAYLOAD)) {
        let header = record::encode_header(part).map_err(io::Error::other)?;
        file.write_all(&[&header, part].concat())?;
    }
    file.sync_data()?;
    fs::rename(&temporary, path)?;
    File::open(path.parent().expect("a directory"))?.sync_all()
}

/// None if there is no such file. A damaged one is an error: for an index that doesn't
/// matter, but for a checkpoint it does.
pub fn load(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let bytes = match fs::read(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        bytes => bytes?,
    };
    let damaged = |why: &str| {
        let why = format!("{}: {why}", path.display());
        io::Error::new(io::ErrorKind::InvalidData, why)
    };
    let (mut rest, mut parts) = (&bytes[..], Vec::new());
    while !rest.is_empty() {
        let (part, used) = record::decode(rest).map_err(|error| damaged(&error.to_string()))?;
        parts.push(part);
        rest = &rest[used..];
    }
    let (length, parts) = parts.split_first().ok_or_else(|| damaged("it's empty"))?;
    let all = parts.concat();
    if *length != (all.len() as u64).to_le_bytes() {
        return Err(damaged("a part is missing"));
    }
    Ok(Some(all))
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

- **Missing and damaged are different answers.** Missing means: this is the first start. Damaged means: something is wrong, and somebody has to look at it. If both were `None`, a broken disk would make the meter start from the beginning, and send every total again under numbers that the log has never seen.
- **`save` returns when the *name* is safe, too.** That's the sync of the directory. Otherwise the batch could be sent, and after a power cut the old checkpoint would be back.
- **It can be larger than one frame**, and says at the front how long it is.

For the index and the producers, nothing changes in effect. A file that can't be read is as good as none:

<!-- edit: stream/src/segment.rs -->
~~~rust
    fn load_index(&self, next: u64) -> Option<Vec<(u64, u64)>> {
        let mut groups = checked::groups(&checked::load(&self.index_path())?);
        let fits = groups.pop()? == [next, self.size];
~~~

Replace it with:

~~~rust
    fn load_index(&self, next: u64) -> Option<Vec<(u64, u64)>> {
        let mut groups = checked::groups(&checked::load(&self.index_path()).ok()??);
        let fits = groups.pop()? == [next, self.size];
~~~

<!-- edit: stream/src/producers.rs -->
~~~rust
    pub fn load(path: &Path) -> Option<Self> {
        let groups = checked::groups(&checked::load(path)?);
        let last = |[id, sequence, first, time]: [u64; 4]| {
~~~

Replace it with:

~~~rust
    pub fn load(path: &Path) -> Option<Self> {
        let groups = checked::groups(&checked::load(path).ok()??);
        let last = |[id, sequence, first, time]: [u64; 4]| {
~~~

### Step 2: Turn the windows into bytes

<!-- edit: stream/src/windows.rs -->
~~~rust
use std::collections::BTreeMap;
~~~

Replace it with:

~~~rust
use std::collections::BTreeMap;

use crate::checked::{groups, numbers};

/// How many totals `advance` returns at most. They have to fit into one batch.
const MOST: usize = 5000;
~~~

<!-- edit: stream/src/windows.rs -->
~~~rust
    /// Totals of all windows that are over, and corrections for those that were before.
    pub fn advance(&mut self, now: u64) -> Vec<Total> {
~~~

Replace it with:

~~~rust
    /// Totals of all windows that are over, and corrections for those that were before.
    /// If there are many, the next call returns the rest.
    pub fn advance(&mut self, now: u64) -> Vec<Total> {
~~~

<!-- edit: stream/src/windows.rs -->
~~~rust
        for ((start, key), window) in &mut self.windows {
            if start + self.rules.size > self.watermark {
                break;
~~~

Replace it with:

~~~rust
        for ((start, key), window) in &mut self.windows {
            if start + self.rules.size > self.watermark || totals.len() == MOST {
                break;
~~~

<!-- edit: stream/src/windows.rs -->
~~~rust
            let end = first.key().0 + self.rules.size;
            if end + self.rules.lateness > self.watermark {
                break;
~~~

Replace it with:

~~~rust
            let end = first.key().0 + self.rules.size;
            if end + self.rules.lateness > self.watermark || first.get().changed {
                break;
~~~

<!-- edit: stream/src/windows.rs -->
~~~rust
        totals
    }
~~~

Replace it with:

~~~rust
        totals
    }

    /// Everything it knows, as bytes. The rules aren't in there.
    pub fn save(&self) -> Vec<u8> {
        let (count, amount) = self.too_late;
        let mut bytes = numbers([self.watermark, count, amount, self.sources.len() as u64]);
        for (id, source) in &self.sources {
            bytes.extend(numbers([*id, source.newest, source.heard]));
        }
        for ((start, key), window) in &self.windows {
            let (amount, changed) = (window.amount, u64::from(window.changed));
            let length = key.len() as u64;
            bytes.extend(numbers([*start, amount, window.revision, changed, length]));
            bytes.extend(key);
        }
        bytes
    }

    /// None if these bytes can't be from `save`.
    pub fn load(rules: Rules, mut bytes: &[u8]) -> Option<Self> {
        fn take<const N: usize>(bytes: &mut &[u8]) -> Option<[u64; N]> {
            let (taken, rest) = bytes.split_at_checked(8 * N)?;
            *bytes = rest;
            groups(taken).first().copied()
        }
        let mut all = Self::new(rules);
        let [watermark, count, amount, sources] = take(&mut bytes)?;
        (all.watermark, all.too_late) = (watermark, (count, amount));
        for _ in 0..sources {
            let [id, newest, heard] = take(&mut bytes)?;
            all.sources.insert(id, Source { newest, heard });
        }
        while !bytes.is_empty() {
            let [start, amount, revision, changed, length] = take(&mut bytes)?;
            let (key, rest) = bytes.split_at_checked(length as usize)?;
            bytes = rest;
            let changed = changed == 1;
            let window = Window {
                amount,
                revision,
                changed,
            };
            all.windows.insert((start, key.to_vec()), window);
        }
        Some(all)
    }
~~~

Besides `save` and `load` there's a new limit. If ten thousand tenants have used something in an hour, there are ten thousand totals when it's over, and they have to fit into one batch of 1 MB. So `advance` returns 5,000 at most, and the next call returns more. And look at the loop that forgets windows: it now stops at one that hasn't been told yet.

### Step 3: The meter

<!-- file: stream/src/meter.rs -->
~~~rust
//! Reads what machines report, adds it up for each tenant and hour, and writes the totals
//! into another log. Each total once, whenever and however often this process dies.

use std::{
    fs::{self, File},
    io,
    net::SocketAddr,
    path::{Path, PathBuf},
    time::Duration,
};

use crate::{
    batch::{Batch, Record},
    checked::{self, numbers},
    client::Client,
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

/// Everything that has to survive, for one partition of the input. All of it is in one file,
/// because all of it belongs to the same moment.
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
    fn save(&self, path: &Path) -> io::Result<()> {
        let count = self.pending.len() as u64;
        let mut bytes = numbers([self.position, self.sequence, self.strange, count]);
        for total in &self.pending {
            let length = total.key.len() as u64;
            bytes.extend(numbers([total.start, total.amount, total.revision, length]));
            bytes.extend(&total.key);
        }
        bytes.extend(self.windows.save());
        checked::save(path, &bytes)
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

/// A moment between two steps, for tests that want to crash there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Moment {
    Read,
    Saved,
    Sent,
}

pub struct Meter {
    path: PathBuf,
    input: Client,
    output: Producer,
    state: State,
    /// Bytes of input since the last checkpoint.
    unsaved: usize,
    /// Called at every `Moment`. An error stops everything, like a crash.
    pub crash: Box<dyn FnMut(Moment) -> io::Result<()> + Send>,
    /// Only one process may work with these checkpoints.
    _lock: File,
}

impl Meter {
    /// Goes on where the last checkpoint in `dir` says, or begins with the oldest record.
    pub fn open(
        dir: &Path,
        rules: Rules,
        partition: u32,
        input: SocketAddr,
        output: SocketAddr,
    ) -> io::Result<Self> {
        fs::create_dir_all(dir)?;
        let lock = File::create(dir.join(format!("{partition}.lock")))?;
        lock.try_lock()
            .map_err(|_| io::Error::other(format!("partition {partition} has a meter already")))?;
        let mut input = Client::connect(input)?;
        input.partition = partition;

        let path = dir.join(format!("{partition}.checkpoint"));
        let state = match checked::load(&path)? {
            Some(bytes) => State::load(rules, &bytes)
                .ok_or_else(|| io::Error::other("a checkpoint of another version"))?,
            None => State {
                windows: Windows::new(rules),
                position: input.start()?,
                sequence: 0,
                pending: Vec::new(),
                strange: 0,
            },
        };
        // The same name after every start. The log knows it, and the number that comes next.
        let (name, patience) = (u64::from(partition) + 1, Duration::from_secs(10));
        let mut meter = Self {
            path,
            input,
            output: Producer::resume(output, patience, name, state.sequence),
            state,
            unsaved: 0,
            crash: Box::new(|_| Ok(())),
            _lock: lock,
        };
        // Perhaps the output has it already. Then it says so, and nothing happens.
        meter.send()?;
        Ok(meter)
    }

    /// Reads some input, and writes what follows from it. Returns false if there was nothing
    /// to do.
    pub fn step(&mut self, now: u64) -> io::Result<bool> {
        let batches = self
            .input
            .fetch(self.state.position, 256 << 10, Duration::ZERO)?;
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
        (self.crash)(Moment::Read)?;

        self.state.pending = self.state.windows.advance(now);
        let idle = batches.is_empty() && self.state.pending.is_empty();
        if !self.state.pending.is_empty() || self.unsaved >= ENOUGH {
            // First the promise, then the deed: whoever starts after a crash finds out from
            // the checkpoint what was about to be sent, and under which number.
            self.state.save(&self.path)?;
            self.unsaved = 0;
            (self.crash)(Moment::Saved)?;
            self.send()?;
            (self.crash)(Moment::Sent)?;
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
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod log;
pub mod producer;
~~~

Replace it with:

~~~rust
pub mod log;
pub mod meter;
pub mod producer;
~~~

`step` is the heart, and the order in it is everything:

1. Read, and add to the windows. That's only in memory. If the process dies now, the reports are read again, into windows that don't know them yet. Nothing has happened.
2. Take the totals that are due, and make them `pending`.
3. Save all of it.
4. Send it.

And `open` starts with number 4 again.

Why is `pending` in the file at all? The new process could read the same reports again, and get the same totals. Think about it before you go on, and remember what `advance` depends on.

<details>
<summary>Answer</summary>

It would get the same totals only if it read exactly as much as the first time, and at the same time of day. But in the meantime new reports have arrived, so the first step after the restart reads more, and the windows are in another state when the totals are taken. And `idle` depends on the clock. The batch with number 7 would have other contents. The log would say "I have 7", which is true, but it has the *other* 7. The new totals would be lost.

You'll see this happen below. In general: either everything is the same when you do it again, down to the order of the records, or you write down what you were about to do. Writing it down is easier.

</details>

There's a third player: a *second* meter for the same partition. Both would send number 8, with different contents. On one machine the kernel can prevent that. It gives the lock to one process, and takes it back when that process is gone, and not one moment earlier. A process that's asleep keeps it. That's better than any session, but it works only within one machine. In the capstone, the epoch from lesson 06 takes over.

### Step 4: Crash at every moment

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
    log::Config,
    meter::{Meter, report},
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

fn start(dir: &Path) -> SocketAddr {
    let broker = Broker::open(dir, 1, Config::default(), Duration::ZERO).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || server::serve(listener, Arc::new(broker)));
    address
}

/// Reads all totals, checks that each revision came once, and returns the last ones.
fn bill(output: SocketAddr) -> BTreeMap<String, u64> {
    let mut client = Client::connect(output).unwrap();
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

#[test]
fn a_crash_at_any_moment_changes_no_total() {
    let dir = dir("meter");
    let (mut crashes, mut late) = (0, 0);
    for seed in 0..4 {
        let dir = dir.join(seed.to_string());
        let (input, output) = (start(&dir.join("in")), start(&dir.join("out")));
        let mut client = Client::connect(input).unwrap();
        let (mut random, mut sum) = (Random(seed), 0);
        let open = |seed| {
            let mut random = Random(seed);
            let meter = Meter::open(&dir.join("state"), RULES, 0, input, output);
            let mut meter = meter.unwrap();
            meter.crash = Box::new(move |moment| match random.below(6) {
                0 => Err(io::Error::other(format!("crash at {moment:?}"))),
                _ => Ok(()),
            });
            meter
        };
        let mut meter = open(seed);
        // New reports come in while the meter works, crashes and starts again.
        for round in 1..=80 {
            let now = round * 10 * MINUTE;
            let reports: Vec<_> = (0..20)
                .map(|_| {
                    let most = if random.below(10) == 0 { 100 } else { 2 };
                    let late = random.below(most);
                    let time = now - late.min(now / MINUTE) * MINUTE;
                    let amount = random.below(100) + 1;
                    sum += amount;
                    (
                        format!("t{}", random.below(5)),
                        report(random.below(3), time, amount),
                    )
                })
                .collect();
            let records: Vec<_> = reports
                .iter()
                .map(|(key, value)| Record {
                    key: key.as_bytes(),
                    value: Some(value.as_bytes()),
                })
                .collect();
            client.append(&pack(0, 0, &records)).unwrap();
            for _ in 0..random.below(3) {
                if let Err(error) = meter.step(now) {
                    assert!(error.to_string().starts_with("crash at"), "{error}");
                    crashes += 1;
                    drop(meter);
                    meter = open(seed * 1000 + round);
                }
            }
        }
        // Every machine says that it's much later now, and then the meter may finish.
        for source in 0..3 {
            let last = report(source, 100 * HOUR, 0);
            let record = Record {
                key: b"end",
                value: Some(last.as_bytes()),
            };
            client.append(&pack(0, 0, &[record])).unwrap();
        }
        meter.crash = Box::new(|_| Ok(()));
        while meter.step(810 * MINUTE).unwrap() {}
        let (_, (count, too_late), strange) = meter.report();
        assert_eq!(
            bill(output).values().sum::<u64>() + too_late,
            sum,
            "seed {seed}"
        );
        assert_eq!(strange, 0);
        late += count;
    }
    assert!(
        crashes > 40 && late > 10,
        "{crashes} crashes, {late} too late"
    );
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_damaged_checkpoint_is_not_a_fresh_start() {
    let dir = dir("damaged");
    let (input, output) = (start(&dir.join("in")), start(&dir.join("out")));
    let state = dir.join("state");
    let open = || Meter::open(&state, RULES, 0, input, output);
    let mut client = Client::connect(input).unwrap();
    for (key, time) in [("ada", 0), ("ada", 5 * HOUR)] {
        let value = report(1, time, 7);
        let record = Record {
            key: key.as_bytes(),
            value: Some(value.as_bytes()),
        };
        client.append(&pack(0, 0, &[record])).unwrap();
    }
    let mut meter = open().unwrap();
    while meter.step(5 * HOUR).unwrap() {}
    assert!(open().is_err(), "two meters for one partition");
    drop(meter);

    let path = state.join("0.checkpoint");
    let good = fs::read(&path).unwrap();
    for cut in [0, 1, 20, good.len() - 1] {
        fs::write(&path, &good[..cut]).unwrap();
        assert!(open().is_err(), "a checkpoint of {cut} bytes");
    }
    fs::write(&path, good).unwrap();
    assert_eq!(open().unwrap().report().0, 2);
    assert_eq!(bill(output), BTreeMap::from([("ada@0".to_string(), 7)]));
    fs::remove_dir_all(dir).unwrap();
}
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test meter
~~~

<!-- run: cargo test --manifest-path stream/Cargo.toml --test meter -->

~~~text
test a_damaged_checkpoint_is_not_a_fresh_start ... ok
test a_crash_at_any_moment_changes_no_total ... ok
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.98s
~~~

`crash` is called between all steps, and the test makes it fail at one moment in six. New reports come in all the time. In the end, each revision of each total must be there once, in order, and the last totals plus what came too late must be everything.

The second test cuts the checkpoint short. Each cut must be an error, also the one at zero bytes. That's what's left if somebody runs out of disk and tries to be clever.

### Step 5: Crash for real

A program that makes reports, and prints the bill as it should be:

<!-- file: stream/examples/reports.rs -->
~~~rust
//! reports ADDRESS COUNT: eight machines report what twenty tenants use in six hours. Prints
//! the bill as it should be, one line for each tenant and hour.

use std::{collections::BTreeMap, env, io, net::ToSocketAddrs, time::Duration};

use klog::crc::crc32c;
use stream::{batch::Record, client::Client, meter::report, producer::Producer};

const HOUR: u64 = 3_600_000;

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [address, count] = &args[..] else {
        return Err(io::Error::other("usage: reports ADDRESS COUNT"));
    };
    let address = address.to_socket_addrs()?.next().expect("an address");
    let count: u64 = count.parse().map_err(io::Error::other)?;
    let partitions = Client::connect(address)?.partitions()?;

    let (mut random, mut bill) = (1u64, BTreeMap::new());
    let mut below = |limit| {
        random = random
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        (random >> 33) % limit
    };
    let mut lines = vec![Vec::new(); partitions as usize];
    for n in 0..count {
        // Up to two minutes out of order.
        let time = n * 6 * HOUR / count + below(120_000);
        let (tenant, amount) = (format!("tenant-{}", below(20)), below(100) + 1);
        *bill
            .entry(format!("{tenant}@{}", time / HOUR * HOUR))
            .or_insert(0) += amount;
        let partition = crc32c(tenant.as_bytes()) % partitions;
        lines[partition as usize].push((tenant, report(below(8), time, amount)));
    }
    for (partition, mut lines) in (0..).zip(lines) {
        // Much later, every machine has nothing more to report. That closes all the windows.
        lines.extend((0..8).map(|source| ("end".to_string(), report(source, 100 * HOUR, 0))));
        let mut producer = Producer::new(address, Duration::from_secs(10))?;
        producer.partition = partition;
        for part in lines.chunks(500) {
            let records = part.iter().map(|(key, value)| Record {
                key: key.as_bytes(),
                value: Some(value.as_bytes()),
            });
            producer.send(&records.collect::<Vec<_>>())?;
        }
    }
    for (key, amount) in bill {
        println!("{key} {amount}");
    }
    Ok(())
}
~~~

The meter as a process:

<!-- file: stream/src/bin/meter.rs -->
~~~rust
//! meter INPUT OUTPUT DIR [stop]: turns reports into totals for each tenant and hour.
//!
//! INPUT and OUTPUT are addresses of logd, and DIR is for the checkpoints. With `stop`, it
//! ends when there is nothing left to read.

use std::{env, io, net::ToSocketAddrs, path::Path, thread, time::Duration};

use stream::{client::Client, meter::Meter, windows::Rules, writer::now};

const MINUTE: u64 = 60_000;
const RULES: Rules = Rules {
    size: 60 * MINUTE,
    disorder: 5 * MINUTE,
    lateness: 60 * MINUTE,
    idle: 10 * MINUTE,
};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let (input, output, dir, stop) = match &args[..] {
        [input, output, dir] => (input, output, dir, false),
        [input, output, dir, word] if word == "stop" => (input, output, dir, true),
        _ => return Err(io::Error::other("usage: meter INPUT OUTPUT DIR [stop]")),
    };
    let address = |text: &String| {
        let first = text.to_socket_addrs()?.next();
        first.ok_or(io::Error::other("no such address"))
    };
    let (input, output) = (address(input)?, address(output)?);
    let open = |partition| Meter::open(Path::new(dir), RULES, partition, input, output);
    let partitions = Client::connect(input)?.partitions()?;
    let mut meters: Vec<_> = (0..partitions).map(open).collect::<io::Result<_>>()?;
    loop {
        let mut busy = false;
        for meter in &mut meters {
            busy |= meter.step(now())?;
        }
        if !busy && stop {
            break;
        }
        if !busy {
            thread::sleep(Duration::from_millis(50));
        }
    }
    for (partition, meter) in meters.iter().enumerate() {
        let (position, (count, amount), strange) = meter.report();
        println!(
            "partition {partition}: read up to {position}, {count} reports too late ({amount}), {strange} strange"
        );
    }
    Ok(())
}
~~~

And a script that kills it forty times while the reports come in. It uses `kill -9` from inside, at a random system call: in the middle of writing the checkpoint, before the `rename`, after the `rename`, after sending and before the answer:

<!-- file: lab/crashes.sh -->
~~~bash
#!/usr/bin/env bash
# Turns reports into a bill, with a meter that's killed over and over, each time at another
# system call. Then compares the bill with the one that it should be.
set -eu
export LC_ALL=C
bin=stream/target/release; dir=$(mktemp -d); port=${1:-7700}; most=${2:-40}
in=127.0.0.1:$port; out=127.0.0.1:$((port + 1))
trap 'kill $(jobs -p) 2> /dev/null; wait 2> /dev/null; rm -r "$dir"' EXIT
"$bin/logd" "$dir/in" "$in" partitions=2 > /dev/null 2>&1 &
"$bin/logd" "$dir/out" "$out" > /dev/null 2>&1 &
for p in "$port" $((port + 1)); do
  until (: < "/dev/tcp/127.0.0.1/$p") 2> /dev/null; do sleep 0.1; done
done
"$bin/examples/reports" "$in" 200000 | sort > "$dir/truth" &
reports=$!

kills=0
while [ $kills -lt "$most" ]; do
  call=$(shuf -n1 -e rename fdatasync fsync sendto recvfrom write)
  # The first few of them are only the start, so sometimes it doesn't even get that far.
  { strace -f -o /dev/null -e trace="$call" -e inject="$call:signal=KILL:when=$((RANDOM % 12 + 1))" \
    "$bin/meter" "$in" "$out" "$dir/state" stop > /dev/null; } 2> /dev/null || kills=$((kills + 1))
done
wait $reports
"$bin/meter" "$in" "$out" "$dir/state" stop
"$bin/logc" "$out" get 0 | grep -v ' end@' | sed 's/^[0-9]*: //; s/ = / /' > "$dir/totals"
echo "killed $kills times, $(wc -l < "$dir/totals") totals, $(sort "$dir/totals" | uniq -d | wc -l) of them twice"
# The last line for each tenant and hour is the one that counts.
awk '{last[$1] = $2} END {for (key in last) print key, last[key]}' "$dir/totals" | sort > "$dir/bill"
diff "$dir/truth" "$dir/bill" > "$dir/diff" && echo "the bill is right" ||
  { echo "the bill is WRONG in $(grep -c '^<' "$dir/diff") of $(wc -l < "$dir/truth") lines"; head -3 "$dir/diff"; }
~~~

~~~bash
cargo build --release --bins --examples --manifest-path stream/Cargo.toml
bash lab/crashes.sh
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo build --release --bins --examples --manifest-path stream/Cargo.toml && bash lab/crashes.sh | tee /dev/stderr | grep -q "the bill is right" -->

~~~text
partition 0: read up to 99694, 0 reports too late (0), 0 strange
partition 1: read up to 100322, 0 reports too late (0), 0 strange
killed 40 times, 140 totals, 0 of them twice
the bill is right
~~~

Twenty tenants and seven hours are 140 lines. (The reports are up to two minutes out of order, so a few fall into a seventh hour.) After forty violent deaths, each total was told exactly once, and they're all right.

What does the safety cost? On the reference machine, a meter without crashes read two million reports in 1.1 seconds, and took nine checkpoints of 2 KB. The state is small because it's sums. The reports themselves are already safe, in the log.

## Break it

**Don't save what's pending.** In `State::save`, change `count` to `0`, and the loop to `for total in &self.pending[..0]`:

~~~text
partition 0: read up to 99694, 0 reports too late (0), 0 strange
partition 1: read up to 100322, 0 reports too late (0), 0 strange
killed 40 times, 40 totals, 0 of them twice
the bill is WRONG in 100 of 140 lines
2d1
< tenant-0@10800000 83916
4,5d2
~~~

Most of the bill is missing. The windows were saved after the totals had been taken from them, so they say "told". The process died before it told anybody. Each restart believes it.

Your numbers will differ, and with some luck the bill can even be right: it depends on where the kills hit. The test needs no luck:

~~~text
test a_damaged_checkpoint_is_not_a_fresh_start ... ok
test a_crash_at_any_moment_changes_no_total ... FAILED
thread 'a_crash_at_any_moment_changes_no_total' (2887549) panicked at tests/meter.rs:73:17:
assertion `left == right` failed: revision of t0@10800000
  left: "1"
 right: "0"
test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.94s
~~~

**Send first, then save.** Undo the last change. In `step`, move the two lines with `self.send()` and `Moment::Sent` in front of `self.state.save`. It looks harmless: if it dies in between, the total is sent again, with the same number, and the log drops the double.

~~~text
partition 0: read up to 99694, 0 reports too late (0), 0 strange
partition 1: read up to 100322, 0 reports too late (0), 0 strange
killed 40 times, 140 totals, 0 of them twice
the bill is right
~~~

The script agrees! The bill is right after forty kills. Now the test:

~~~text
test a_damaged_checkpoint_is_not_a_fresh_start ... ok
test a_crash_at_any_moment_changes_no_total ... FAILED
thread 'a_crash_at_any_moment_changes_no_total' (2887543) panicked at tests/meter.rs:73:17:
assertion `left == right` failed: revision of t0@39600000
  left: "1"
 right: "0"
test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.01s
~~~

Revision 1 of a total is there, and revision 0 isn't. It's what the answer above said: new reports came in between, so the second batch 7 wasn't the same as the first. In the script, the reports are all there soon, and a restart reads the same again. In the test, they come in slowly. A crash test proves something only for the situations that it creates. That's why there are two, and why this module's gate runs both.

Put the lines back.

## What it can't do yet

- **It can't move to another machine.** The checkpoint is a file on this one. Systems like Kafka Streams write each change of the state into a compacted log, and a new owner reads it from there. After lesson 04, you know how that would work.
- **It writes everything each time.** With gigabytes of state, that's too much. Then the state goes into a storage engine like the one from [Storage 03](../../03-rust-storage-engine/README.md), and a checkpoint is a list of files.
- **It ends at the output log.** Exactly once holds up to there. Whoever sends an email for each total is on their own again, and needs a place where the email's number is remembered.
- **It stops at damage.** That's intended, but somebody has to be told.

## Check it

- Thirty tests pass.
- `lab/crashes.sh` says that the bill is right, each time you run it.
- You can go through `step` line by line and say, for a crash after each one, what the next process finds and does.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `partition 0 has a meter already` | One is still running. The lock belongs to the process, so there's no old file to remove |
| `producer 1 sent batch 0 after 12` | The checkpoints were deleted, but the output log wasn't. They belong together |
| `a checkpoint of another version` | You changed what `State` saves. Old files don't fit any more. Real systems put a version number in front |
| `0.checkpoint: incomplete frame` | It really is damaged. Something other than `save` has written to it |
| Nothing comes out | No window is over yet. In your own tests, let every source send something much later at the end |

Next: [Run the gate](09-run-the-log-gate.md).

Read more: [Kafka Streams' processing guarantees](https://kafka.apache.org/41/streams/core-concepts/#processing-guarantees), and the paper on [Flink's snapshots](https://arxiv.org/abs/1506.08603), which take a checkpoint across many machines without stopping them.
