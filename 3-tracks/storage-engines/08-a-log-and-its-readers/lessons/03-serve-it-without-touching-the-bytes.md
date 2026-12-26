# 03 Serve it without touching the bytes

> Storage engines track: A log and its readers · Time: ~8 h · Builds on: 02, [Core 06](../../../../2-core/06-linux-networking-and-profiling/README.md)

## The problem

The log is on one machine, and those who want to read it are on others. So there's a server between them, and it has two chances to go wrong.

It can be **slow**. The classic way to send a file is to read it into your memory and write it to the socket. Each byte is copied twice, for a program that never looks at it. A log is read far more often than it's written, so that's where a log server spends its life.

And it can be **too quick**. A batch is in the file as soon as it's written, but it's safe only after the sync. If a reader gets it in between, and then the power fails, the reader has seen something that never happened. It may have sent a bill for it.

## The mental model

~~~text
                     safe        end
 ─────────────────────┼───────────┼────▶ offsets
   readers get these  │ written,  │
                      │ not synced│
                      └───────────┘
                       only the writer knows about these


 copying:   page cache ──▶ your memory ──▶ socket        two copies, two system calls
 sendfile:  page cache ──────────────────▶ socket        your program never sees a byte
~~~

| Term | Meaning here |
|---|---|
| **Page cache** | The kernel's memory for file contents. What was written or read lately is still there |
| **`sendfile`** | A system call: "send this part of this file into this socket" |
| **Safe** | Everything up to the last sync that worked. Readers never get more |
| **Long poll** | A request that's answered when there's something to say, or when its time is up |

## The pattern

**Store what you send.** `sendfile` can only send bytes as they are. So the format in the file must be the format on the wire, and the same one that the producer packed. That's why the log keeps whole batches, why it hands them out whole, even if you asked for the middle, and why the checksum is made once and checked at the very end, by the reader. Kafka is fast for this reason more than for any other.

**Let the reader pull.** The server doesn't remember who reads what. Each request says where to start and how much to send. A slow reader asks less often, and hurts nobody.

## Build it

### Step 1: Read while somebody writes

So far the writer's thread owned the log alone. Now many threads read it, and one of them must not wait for a sync that belongs to another. So the sync has to happen while nobody holds the log.

The segment learns where its safe part ends, and shares its file:

<!-- edit: stream/src/segment.rs -->
~~~rust
    path::{Path, PathBuf},
};
~~~

Replace it with:

~~~rust
    path::{Path, PathBuf},
    sync::Arc,
};
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
    pub size: u64,
    file: File,
    path: PathBuf,
~~~

Replace it with:

~~~rust
    pub size: u64,
    /// Up to here it's on disk for certain.
    pub safe: u64,
    /// Shared with everyone who syncs or reads without holding the log.
    pub file: Arc<File>,
    path: PathBuf,
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
            size: 0,
            file,
            path,
~~~

Replace it with:

~~~rust
            size: 0,
            safe: 0,
            file: Arc::new(file),
            path,
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
                segment.next = next;
            }
~~~

Replace it with:

~~~rust
                segment.next = next;
                segment.safe = segment.size;
            }
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
                }
                segment.save_index()?;
            }
~~~

Replace it with:

~~~rust
                }
                segment.seal()?;
            }
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
            segment.file.set_len(whole)?;
            segment.file.sync_data()?;
            segment.size = whole;
        }
        Ok(segment)
~~~

Replace it with:

~~~rust
            segment.file.set_len(whole)?;
            segment.size = whole;
        }
        // The records are there, but perhaps only in memory: whoever wrote them may have
        // ended before the sync.
        segment.sync()?;
        Ok(segment)
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
            size: file.metadata()?.len(),
            file,
            path: path.to_owned(),
~~~

Replace it with:

~~~rust
            size: file.metadata()?.len(),
            safe: 0,
            file: Arc::new(file),
            path: path.to_owned(),
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
    pub fn append(&mut self, frame: &[u8], next: u64, spacing: u64) -> io::Result<()> {
        self.file.write_all(frame)?;
        note(&mut self.index, spacing, self.next, self.size);
~~~

Replace it with:

~~~rust
    pub fn append(&mut self, frame: &[u8], next: u64, spacing: u64) -> io::Result<()> {
        (&*self.file).write_all(frame)?;
        note(&mut self.index, spacing, self.next, self.size);
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust

    pub fn sync(&self) -> io::Result<()> {
        self.file.sync_data()
    }

    /// Closes the segment for good: first the records, then the index that speaks about them.
    pub fn seal(&self) -> io::Result<()> {
        self.sync()?;
~~~

Replace it with:

~~~rust

    pub fn sync(&mut self) -> io::Result<()> {
        self.file.sync_data()?;
        self.safe = self.size;
        Ok(())
    }

    /// Closes the segment for good: first the records, then the index that speaks about them.
    pub fn seal(&mut self) -> io::Result<()> {
        self.sync()?;
~~~

<!-- edit: stream/src/segment.rs -->
~~~rust
        })?;
        Ok(())
    }
~~~

Replace it with:

~~~rust
        })?;
        Ok(())
    }

    /// Where the batch with `offset` starts, and how long its frame is.
    pub fn find(&self, offset: u64) -> io::Result<Option<(u64, u64)>> {
        let mut found = None;
        self.read(offset, |batch| {
            found = Some((batch.place, (HEADER_LEN + batch.bytes.len()) as u64));
            false
        })?;
        Ok(found)
    }
~~~

Look at `open_last`. It used to sync only after a cut. Now it always does. If the server is killed between a write and its sync, the batch is still in the page cache, and the next start finds it there, whole and correct. It just isn't on the disk yet. *Found* doesn't mean *safe*.

The log gets three new functions:

<!-- edit: stream/src/log.rs -->
~~~rust
    path::{Path, PathBuf},
};
~~~

Replace it with:

~~~rust
    path::{Path, PathBuf},
    sync::Arc,
};
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        }
    }
}
~~~

Replace it with:

~~~rust
        }
    }
}

/// A piece of a file with batches in it. The last one can be cut off.
pub struct Chunk {
    pub file: Arc<File>,
    pub place: u64,
    pub length: u64,
}
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
            if log.last().size >= log.config.segment {
                let sealed = log.last();
                sealed.seal()?;
                let next = Segment::create(&log.dir, sealed.next)?;
                log.segments.push(next);
            }
            let last = log.segments.last_mut().expect("always one segment");
            last.append(&frame, first + u64::from(count), log.config.spacing)
        })?;
~~~

Replace it with:

~~~rust
            if log.last().size >= log.config.segment {
                log.last_mut().seal()?;
                let next = Segment::create(&log.dir, log.end())?;
                log.segments.push(next);
            }
            let spacing = log.config.spacing;
            log.last_mut()
                .append(&frame, first + u64::from(count), spacing)
        })?;
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
    pub fn sync(&mut self) -> io::Result<()> {
        self.guarded(|log| log.last().sync())
    }
~~~

Replace it with:

~~~rust
    pub fn sync(&mut self) -> io::Result<()> {
        self.guarded(|log| log.last_mut().sync())
    }

    /// The file that needs a sync, and its size. With these, somebody can sync it while
    /// others read the log, and then report with `synced`.
    pub fn tail(&self) -> (Arc<File>, u64) {
        (self.last().file.clone(), self.last().size)
    }

    pub fn synced(&mut self, size: u64, result: io::Result<()>) -> io::Result<()> {
        self.guarded(|log| {
            result?;
            log.last_mut().safe = size;
            Ok(())
        })
    }
~~~

<!-- edit: stream/src/log.rs -->
~~~rust

    /// The offset the next record will get.
~~~

Replace it with:

~~~rust

    /// Where readers find the batch with `offset`, and about `most` bytes from there on.
    /// None if it isn't safe yet.
    pub fn locate(&self, offset: u64, most: u64) -> io::Result<Option<Chunk>> {
        let after = self
            .segments
            .partition_point(|segment| segment.base <= offset);
        let segment = &self.segments[after.saturating_sub(1)];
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

    /// The offset the next record will get.
~~~

<!-- edit: stream/src/log.rs -->
~~~rust
        self.segments.len()
    }
~~~

Replace it with:

~~~rust
        self.segments.len()
    }

    fn last_mut(&mut self) -> &mut Segment {
        self.segments.last_mut().expect("always one segment")
    }
~~~

- **`tail`** and **`synced`** split the sync in two: get the file, sync it without the log, and report.
- **`locate`** is the read side. It returns no data, only *where* the data is. A chunk may end in the middle of a batch, because finding the exact border would mean reading. Only the first batch is always complete: with half of it, a reader could never go on.

`Shared` puts the log behind a lock, and `Reader` waits:

<!-- file: stream/src/reader.rs -->
~~~rust
//! Reads from a log while somebody writes to it, and waits for what isn't there yet.

use std::{
    io,
    sync::{Arc, Condvar, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use crate::log::{Chunk, Log};

/// The log, between the one thread that writes and all those that read.
pub(crate) struct Shared {
    log: Mutex<Log>,
    pub grew: Condvar,
}

impl Shared {
    pub fn new(log: Log) -> Self {
        Self {
            log: Mutex::new(log),
            grew: Condvar::new(),
        }
    }

    pub fn lock(&self) -> MutexGuard<'_, Log> {
        self.log
            .lock()
            .expect("nobody panics while holding the log")
    }
}

#[derive(Clone)]
pub struct Reader(pub(crate) Arc<Shared>);

impl Reader {
    /// Where the batch with `offset` is, and what follows it, about `most` bytes. If there's
    /// nothing yet, waits for it, but not longer than `wait`. Then the answer is None.
    pub fn fetch(&self, offset: u64, most: u64, wait: Duration) -> io::Result<Option<Chunk>> {
        let until = Instant::now() + wait;
        let mut log = self.0.lock();
        loop {
            if offset > log.end() {
                let why = format!("offset {offset} is past the end, {}", log.end());
                return Err(io::Error::new(io::ErrorKind::InvalidInput, why));
            }
            let left = until.saturating_duration_since(Instant::now());
            let found = log.locate(offset, most)?;
            if found.is_some() || left.is_zero() {
                return Ok(found);
            }
            let waited = self.0.grew.wait_timeout(log, left);
            log = waited.expect("nobody panics while holding the log").0;
        }
    }
}
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod log;
mod segment;
~~~

Replace it with:

~~~rust
pub mod log;
pub mod reader;
mod segment;
~~~

`wait_timeout` gives the lock back while it sleeps, and takes it again before it returns. The loop is there because *woken* doesn't mean *there's something for you*.

And the writer lets go of the log during the sync:

<!-- edit: stream/src/writer.rs -->
~~~rust
//! One thread owns the log. Everyone who waits for a sync shares the next one.

use std::{
    io,
    sync::mpsc::{Receiver, SyncSender, sync_channel},
    thread::{self, JoinHandle},
~~~

Replace it with:

~~~rust
//! One thread writes to the log. Everyone who waits for a sync shares the next one.

use std::{
    io,
    sync::{
        Arc,
        mpsc::{Receiver, SyncSender, sync_channel},
    },
    thread::{self, JoinHandle},
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust

use crate::log::Log;
~~~

Replace it with:

~~~rust

use crate::{
    log::Log,
    reader::{Reader, Shared},
};
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust
#[derive(Clone)]
pub struct Writer(SyncSender<Request>);

impl Writer {
    /// The thread ends when the last `Writer` is gone, and gives the log back.
    pub fn start(log: Log) -> (Self, JoinHandle<Log>) {
        let (sender, requests) = sync_channel(WAITING);
        (Self(sender), thread::spawn(move || run(log, requests)))
    }
~~~

Replace it with:

~~~rust
#[derive(Clone)]
pub struct Writer {
    requests: SyncSender<Request>,
    shared: Arc<Shared>,
}

impl Writer {
    /// The thread ends when the last `Writer` is gone.
    pub fn start(log: Log) -> (Self, JoinHandle<()>) {
        let (sender, requests) = sync_channel(WAITING);
        let shared = Arc::new(Shared::new(log));
        let writer = Self {
            requests: sender,
            shared: shared.clone(),
        };
        (writer, thread::spawn(move || run(&shared, requests)))
    }

    pub fn reader(&self) -> Reader {
        Reader(self.shared.clone())
    }
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust
        let gone = || io::Error::other("the writer has ended");
        self.0.send(Request { batch, answer }).map_err(|_| gone())?;
        answered.recv().map_err(|_| gone())?
~~~

Replace it with:

~~~rust
        let gone = || io::Error::other("the writer has ended");
        self.requests
            .send(Request { batch, answer })
            .map_err(|_| gone())?;
        answered.recv().map_err(|_| gone())?
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust

fn run(mut log: Log, requests: Receiver<Request>) -> Log {
    while let Ok(first) = requests.recv() {
        // Whatever arrived during the last sync is here by now. Nobody waits for more.
        let group = [first].into_iter().chain(requests.try_iter().take(WAITING));
        let written: Vec<_> = group
~~~

Replace it with:

~~~rust

fn run(shared: &Shared, requests: Receiver<Request>) {
    while let Ok(first) = requests.recv() {
        // Whatever arrived during the last sync is here by now. Nobody waits for more.
        let group = [first].into_iter().chain(requests.try_iter().take(WAITING));
        let mut log = shared.lock();
        let written: Vec<_> = group
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust
            .collect();
        let synced = log.sync();
        for (answer, result) in written {
~~~

Replace it with:

~~~rust
            .collect();
        // The sync is the slow part. Readers can have the log in the meantime.
        let (file, size) = log.tail();
        drop(log);
        let result = file.sync_data();
        let synced = shared.lock().synced(size, result);
        shared.grew.notify_all();
        for (answer, result) in written {
~~~

<!-- edit: stream/src/writer.rs -->
~~~rust
    }
    log
}
~~~

Replace it with:

~~~rust
    }
}
~~~

The old test joined the thread to get the log back. There's nothing to get now:

<!-- edit: stream/tests/writer.rs -->
~~~rust
    drop(writer);
    drop(thread.join().unwrap());
~~~

Replace it with:

~~~rust
    drop(writer);
    thread.join().unwrap();
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path stream/Cargo.toml -->

The eleven tests from before still pass. Who writes and who syncs has changed, but nobody outside can tell.

### Step 2: Say it over TCP

One dependency, for the system call:

<!-- file: stream/Cargo.toml -->
~~~toml
[package]
name = "stream"
version = "0.1.0"
edition = "2024"
rust-version = "1.89"

[dependencies]
klog = { path = "../klog" }
libc = "0.2"
~~~

<!-- file: stream/Cargo.lock -->
~~~toml
# This file is automatically @generated by Cargo.
# It is not intended for manual editing.
version = 4

[[package]]
name = "klog"
version = "0.1.0"

[[package]]
name = "libc"
version = "0.2.192"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8cccbe505377e09edd634cc071be482879f2a2c6e8503a71693da34dba924308"

[[package]]
name = "stream"
version = "0.1.0"
dependencies = [
 "klog",
 "libc",
]
~~~

<!-- edit: stream/src/lib.rs -->
~~~rust
pub mod batch;
pub mod log;
pub mod reader;
mod segment;
pub mod writer;
~~~

Replace it with:

~~~rust
pub mod batch;
pub mod client;
pub mod log;
mod protocol;
pub mod reader;
mod segment;
pub mod server;
pub mod writer;
~~~

The protocol has two questions and three answers, each in one of `klog`'s frames:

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
}

pub enum Response {
    /// The batch is safe, and this is its first offset.
    Appended(u64),
    /// After this message come so many bytes from the log, just as they are in the file.
    Data(u64),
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
            _ => None,
        }
    }
}

impl Response {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Self::Appended(offset) => [&[1], &offset.to_le_bytes()[..]].concat(),
            Self::Data(length) => [&[2], &length.to_le_bytes()[..]].concat(),
            Self::Failed(why) => [&[0], why.as_bytes()].concat(),
        }
    }

    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let (kind, rest) = bytes.split_first()?;
        match kind {
            0 => Some(Self::Failed(String::from_utf8_lossy(rest).into())),
            1 if rest.len() == 8 => Some(Self::Appended(number(rest))),
            2 if rest.len() == 8 => Some(Self::Data(number(rest))),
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

`Data` is special. The message only says how many bytes follow, and the bytes come after it, outside any frame. They're frames already, straight from the file, with their own checksums.

<!-- file: stream/src/server.rs -->
~~~rust
//! Lets others use the log over TCP. Each connection has its own thread.

use std::{
    io,
    net::{TcpListener, TcpStream},
    os::fd::AsRawFd,
    thread,
    time::Duration,
};

use crate::{
    log::Chunk,
    protocol::{self, Request, Response},
    writer::Writer,
};

/// Nobody waits longer than this for new records. After that, the client asks again.
const LONGEST_WAIT: u32 = 30_000;
/// And nobody gets more than this in one answer.
const LARGEST_ANSWER: u32 = 4 << 20;

pub fn serve(listener: TcpListener, writer: Writer) -> io::Result<()> {
    for stream in listener.incoming() {
        let (stream, writer) = (stream?, writer.clone());
        thread::spawn(move || {
            if let Err(error) = talk(&stream, &writer) {
                eprintln!("a connection ended: {error}");
            }
        });
    }
    Ok(())
}

fn talk(stream: &TcpStream, writer: &Writer) -> io::Result<()> {
    stream.set_nodelay(true)?;
    let reader = writer.reader();
    while let Some(message) = protocol::receive(stream)? {
        let request = Request::decode(&message).ok_or(protocol::wrong("not a request"))?;
        let mut data = None;
        let result = match request {
            Request::Append(batch) => writer.append(batch.to_vec()).map(Response::Appended),
            Request::Fetch { offset, most, wait } => {
                let wait = Duration::from_millis(wait.min(LONGEST_WAIT).into());
                let most = most.min(LARGEST_ANSWER).into();
                reader.fetch(offset, most, wait).map(|chunk| {
                    data = chunk;
                    Response::Data(data.as_ref().map_or(0, |chunk| chunk.length))
                })
            }
        };
        let response = result.unwrap_or_else(|error| Response::Failed(error.to_string()));
        protocol::send(stream, &response.encode())?;
        if let Some(chunk) = data {
            send_chunk(stream, &chunk)?;
        }
    }
    Ok(())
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

- **A thread for each connection.** You know from Core 06 that this doesn't scale to a hundred thousand clients. A log has few: some producers, and as many readers as there are partitions to read. For a few hundred, threads are the simplest thing that works.
- **`send_chunk`** loops, because `sendfile` may send less than you asked for. It moves `place` itself. If it returns 0, the file is shorter than the log believes, and there's nothing sensible left to do but hang up.
- **Limits come from the server.** A client can ask for 4 GB, or for a wait of a month. It gets 4 MB and 30 seconds.

The client does the checking that the server leaves out:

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
    protocol::{self, Request, Response},
};

pub struct Client(TcpStream);

impl Client {
    pub fn connect(address: impl ToSocketAddrs) -> io::Result<Self> {
        let stream = TcpStream::connect(address)?;
        stream.set_nodelay(true)?;
        Ok(Self(stream))
    }

    /// Returns the first offset, once the batch is safe on the server's disk.
    pub fn append(&mut self, batch: &[u8]) -> io::Result<u64> {
        match self.ask(Request::Append(batch))? {
            Response::Appended(offset) => Ok(offset),
            _ => Err(protocol::wrong("an answer to another question")),
        }
    }

    /// Whole batches, from the one with `offset` on. Empty if nothing came during `wait`.
    pub fn fetch(&mut self, offset: u64, most: u32, wait: Duration) -> io::Result<Vec<Vec<u8>>> {
        let wait = wait.as_millis() as u32;
        let Response::Data(length) = self.ask(Request::Fetch { offset, most, wait })? else {
            return Err(protocol::wrong("an answer to another question"));
        };
        let mut data = Vec::new();
        (&self.0).take(length).read_to_end(&mut data)?;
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

    fn ask(&mut self, request: Request) -> io::Result<Response> {
        protocol::send(&self.0, &request.encode())?;
        let answer = protocol::receive(&self.0)?.ok_or(io::ErrorKind::UnexpectedEof)?;
        match Response::decode(&answer) {
            Some(Response::Failed(why)) => Err(io::Error::other(why)),
            Some(response) => Ok(response),
            None => Err(protocol::wrong("not an answer")),
        }
    }
}
~~~

`fetch` drops the cut batch at the end, and the next request starts there. It costs some bytes sent twice, and saves the server from reading. Then two programs:

<!-- file: stream/src/bin/logd.rs -->
~~~rust
//! logd DIR ADDRESS: serves one log.

use std::{env, io, net::TcpListener};

use stream::{
    log::{Config, Log},
    server,
    writer::Writer,
};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [dir, address] = &args[..] else {
        return Err(io::Error::other("usage: logd DIR ADDRESS"));
    };
    let log = Log::open(dir, Config::default())?;
    let listener = TcpListener::bind(address)?;
    println!("{dir} up to offset {}, on {address}", log.end());
    let (writer, _) = Writer::start(log);
    server::serve(listener, writer)
}
~~~

<!-- file: stream/src/bin/logc.rs -->
~~~rust
//! logc ADDRESS put            adds each line KEY=VALUE as a record, or KEY for "it's gone"
//! logc ADDRESS get OFFSET     prints what is there
//! logc ADDRESS follow OFFSET  and then waits for more

use std::{env, io, time::Duration};

use stream::{
    batch::{Batch, Record, pack},
    client::Client,
};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    match args[..] {
        [address, "put"] => put(Client::connect(address)?),
        [address, how @ ("get" | "follow"), offset] => {
            let offset = offset.parse().map_err(io::Error::other)?;
            print(Client::connect(address)?, offset, how == "follow")
        }
        _ => Err(io::Error::other(
            "usage: logc ADDRESS put|get|follow [OFFSET]",
        )),
    }
}

fn put(mut client: Client) -> io::Result<()> {
    for line in io::stdin().lines() {
        let line = line?;
        let (key, value) = match line.split_once('=') {
            Some((key, value)) => (key, Some(value.as_bytes())),
            None => (&line[..], None),
        };
        let key = key.as_bytes();
        let offset = client.append(&pack(0, 0, &[Record { key, value }]))?;
        println!("offset {offset} is safe");
    }
    Ok(())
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
~~~

### Step 3: Test it

<!-- file: stream/tests/serve.rs -->
~~~rust
use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};

use stream::{
    batch::{Batch, Record, pack},
    client::Client,
    log::{Config, Log},
    server,
    writer::Writer,
};

const NOW: Duration = Duration::ZERO;

/// A server that runs until the test ends.
fn start(name: &str) -> (PathBuf, SocketAddr) {
    let dir = std::env::temp_dir().join(format!("stream-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let config = Config {
        segment: 5000,
        spacing: 500,
    };
    let (writer, _) = Writer::start(Log::open(&dir, config).unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    thread::spawn(move || server::serve(listener, writer));
    (dir, address)
}

fn batch(first: u64, count: u64) -> Vec<u8> {
    let values: Vec<_> = (first..first + count).map(|n| n.to_string()).collect();
    let records = values.iter().map(|value| Record {
        key: b"n",
        value: Some(value.as_bytes()),
    });
    pack(0, 0, &records.collect::<Vec<_>>())
}

#[test]
fn a_reader_gets_everything_once_while_it_is_written() {
    let (dir, address) = start("both");
    let writing = thread::spawn(move || {
        let mut client = Client::connect(address).unwrap();
        let mut next = 0;
        while next < 500 {
            assert_eq!(client.append(&batch(next, next % 7 + 1)).unwrap(), next);
            next += next % 7 + 1;
        }
        next
    });
    let mut client = Client::connect(address).unwrap();
    let mut next = 0;
    while next < 500 {
        // Answers of 200 bytes, so that most of them end in the middle of a batch.
        for bytes in client.fetch(next, 200, Duration::from_secs(5)).unwrap() {
            for (offset, record) in Batch::parse(&bytes).unwrap().records() {
                assert_eq!(
                    (offset, record.value),
                    (next, Some(next.to_string().as_bytes()))
                );
                next += 1;
            }
        }
    }
    assert_eq!(next, writing.join().unwrap());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_reader_at_the_end_waits_and_is_woken() {
    let (dir, address) = start("wait");
    let mut client = Client::connect(address).unwrap();
    let started = Instant::now();
    assert!(
        client
            .fetch(0, 1000, Duration::from_millis(100))
            .unwrap()
            .is_empty()
    );
    assert!(started.elapsed() >= Duration::from_millis(100));
    let waiting = thread::spawn(move || {
        let found = client.fetch(0, 1000, Duration::from_secs(20)).unwrap();
        (found.len(), Instant::now())
    });
    thread::sleep(Duration::from_millis(100));
    Client::connect(address)
        .unwrap()
        .append(&batch(0, 1))
        .unwrap();
    let written = Instant::now();
    let (found, woken) = waiting.join().unwrap();
    assert_eq!(found, 1);
    assert!(woken.saturating_duration_since(written) < Duration::from_secs(1));
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn only_synced_batches_are_served() {
    let dir = std::env::temp_dir().join(format!("stream-safe-{}", std::process::id()));
    let mut log = Log::open(&dir, Config::default()).unwrap();
    log.append(&mut batch(0, 3), 1).unwrap();
    assert!(
        log.locate(0, 1000).unwrap().is_none(),
        "served before the sync"
    );
    log.sync().unwrap();
    let safe = log.locate(0, 1000).unwrap().unwrap().length;
    log.append(&mut batch(3, 3), 1).unwrap();
    assert_eq!(log.locate(0, 1000).unwrap().unwrap().length, safe);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn mistakes_are_answered_and_nonsense_ends_the_connection() {
    let (dir, address) = start("wrong");
    let mut client = Client::connect(address).unwrap();
    let error = client.fetch(7, 1000, NOW).unwrap_err().to_string();
    assert_eq!(error, "offset 7 is past the end, 0");
    assert!(client.append(b"not a batch").is_err());
    assert_eq!(client.append(&batch(0, 1)).unwrap(), 0);

    let mut stream = TcpStream::connect(address).unwrap();
    stream.write_all(b"GET / HTTP/1.1\r\n\r\n").unwrap();
    // The server hangs up, with or without an error, but it sends nothing.
    assert_eq!(stream.read(&mut [0; 10]).unwrap_or(0), 0);
    assert_eq!(client.append(&batch(1, 1)).unwrap(), 1);
    fs::remove_dir_all(dir).unwrap();
}
~~~

~~~bash
cargo test --manifest-path stream/Cargo.toml --test serve
~~~

<!-- run: cargo test --manifest-path stream/Cargo.toml --test serve -->

~~~text
test only_synced_batches_are_served ... ok
test mistakes_are_answered_and_nonsense_ends_the_connection ... ok
test a_reader_at_the_end_waits_and_is_woken ... ok
test a_reader_gets_everything_once_while_it_is_written ... ok
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.49s
~~~

The first test asks for 200 bytes at a time while batches of up to 7 records arrive. So nearly every answer ends in the middle of one, and still each record must come once and in order.

### Step 4: Watch a request

Start the server under `strace` in one terminal:

~~~bash
cargo build --release --bins --manifest-path stream/Cargo.toml
strace -f --seccomp-bpf -s 12 -o trace.txt -e trace=recvfrom,sendto,sendfile \
  stream/target/release/logd /tmp/stream-l3 127.0.0.1:7700
~~~

<!-- run: cargo build --release --bins --manifest-path stream/Cargo.toml -->

And use it from another. The third line has no value, so it's a tombstone:

~~~bash
cd stream/target/release
printf 'ada=17\nben=4\nada\n' | ./logc 127.0.0.1:7700 put
./logc 127.0.0.1:7700 get 1
./logc 127.0.0.1:7700 get 9
~~~

~~~text
offset 0 is safe
offset 1 is safe
offset 2 is safe
1: ben = 4
2: ada = (gone)
Error: Custom { kind: Other, error: "offset 9 is past the end, 3" }
~~~

Stop the server with Ctrl-C, and look at the request that got the data:

~~~bash
grep -B4 sendfile trace.txt | cut -d' ' -f2-
~~~

~~~text
recvfrom(7, "\21", 1, 0, NULL, NULL) = 1
recvfrom(7, "\0\0\0\227&$W47\275g", 11, 0, NULL, NULL) = 11
recvfrom(7, "\2\1\0\0\0\0\0\0\0\0\0\20"..., 17, 0, NULL, NULL) = 17
sendto(7, "\t\0\0\0\3\24`}\6\246]E"..., 21, MSG_NOSIGNAL, NULL, 0) = 21
sendfile(7, 4, [65] => [192], 127) = 127
~~~

The question is 17 bytes, and the frame's header before it makes 12 more, taken in two reads. `sendto` answers with 9 bytes in a frame: "data, 127 bytes". Then `sendfile(7, 4, [65] => [192], 127)`: from file 4 to socket 7, starting at byte 65. The contents, `ben` and `4`, aren't anywhere in this trace. The program doesn't know them.

Why byte 65, when you asked for offset 1?

<details>
<summary>Answer</summary>

The first batch has one record, `ada=17`. That's 12 bytes for the frame, 36 for the batch's numbers, 12 for the record's, 3 for the key and 2 for the value: 65. `locate` walked over it, and this is where the next one starts. The other two batches are 64 and 63 bytes long, 127 together.

</details>

### Step 5: Measure the difference

<!-- file: stream/examples/serve.rs -->
~~~rust
//! What does it cost to send a cached log to a reader, with and without touching the bytes?

use std::{
    env, fs,
    io::{self, Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::FileExt,
    thread,
    time::Instant,
};

use stream::{
    batch::{Record, pack},
    log::{Chunk, Config, Log},
    server::send_chunk,
};

const SIZE: u64 = 48 << 20;
const ROUNDS: u64 = 10;

fn main() -> io::Result<()> {
    let dir = env::temp_dir().join("stream-serve");
    let _ = fs::remove_dir_all(&dir);
    let mut log = Log::open(&dir, Config::default())?;
    let value = [b'x'; 88];
    let record = Record {
        key: b"tenant-7",
        value: Some(&value),
    };
    while log.tail().1 < SIZE {
        log.append(&mut pack(0, 0, &[record; 100]), 0)?;
    }
    log.sync()?;

    println!("answer    how         MB/s   processor time per GB");
    for size in [16 << 10, 128 << 10, 1 << 20] {
        for (how, send) in [
            (
                "copy",
                copy_chunk as fn(&TcpStream, &Chunk) -> io::Result<()>,
            ),
            ("sendfile", send_chunk),
        ] {
            let (speed, cost) = measure(&log, size, send)?;
            println!(
                "{:>4} KB   {how:8}  {speed:>5.0}   {cost:>5.0} ms",
                size >> 10
            );
        }
    }
    fs::remove_dir_all(&dir)
}

/// What most servers do: read the file into memory, and write the memory to the socket.
fn copy_chunk(mut stream: &TcpStream, chunk: &Chunk) -> io::Result<()> {
    let mut buffer = vec![0; chunk.length as usize];
    chunk.file.read_exact_at(&mut buffer, chunk.place)?;
    stream.write_all(&buffer)
}

fn measure(
    log: &Log,
    size: u64,
    send: fn(&TcpStream, &Chunk) -> io::Result<()>,
) -> io::Result<(f64, f64)> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?;
    let reader = thread::spawn(move || -> io::Result<()> {
        let mut stream = TcpStream::connect(address)?;
        let mut buffer = vec![0; 1 << 20];
        while stream.read(&mut buffer)? > 0 {}
        Ok(())
    });
    let (stream, _) = listener.accept()?;
    let (file, end) = log.tail();
    let (started, before) = (Instant::now(), processor_time());
    for _ in 0..ROUNDS {
        for place in (0..end).step_by(size as usize) {
            let length = size.min(end - place);
            let file = file.clone();
            send(
                &stream,
                &Chunk {
                    file,
                    place,
                    length,
                },
            )?;
        }
    }
    drop(stream);
    reader.join().expect("the reader")?;
    let gigabytes = (end * ROUNDS) as f64 / 1e9;
    let speed = gigabytes * 1e3 / started.elapsed().as_secs_f64();
    Ok((speed, (processor_time() - before) / gigabytes))
}

/// Milliseconds that this thread has kept a processor busy, in the kernel and outside.
fn processor_time() -> f64 {
    // SAFETY: the struct is plain numbers, and the call only fills it.
    let usage = unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_THREAD, &mut usage);
        usage
    };
    let time = |t: libc::timeval| t.tv_sec as f64 * 1e3 + t.tv_usec as f64 / 1e3;
    time(usage.ru_utime) + time(usage.ru_stime)
}
~~~

~~~bash
cargo run --quiet --release --example serve --manifest-path stream/Cargo.toml
~~~

<!-- run: cargo fmt --manifest-path stream/Cargo.toml --check && cargo clippy --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings && cargo run --quiet --release --example serve --manifest-path stream/Cargo.toml -->

~~~text
answer    how         MB/s   processor time per GB
  16 KB   copy       1176     850 ms
  16 KB   sendfile   2344     426 ms
 128 KB   copy       1315     758 ms
 128 KB   sendfile   4332     106 ms
1024 KB   copy       1481     671 ms
1024 KB   sendfile   4636      85 ms
~~~

The last column is the one that counts. Between two real machines the network sets the speed, but the processor time is yours to save. For answers of 128 KB, `sendfile` needs a seventh.

Look down the column as well. With `sendfile`, large answers cost a fifth of small ones: the bytes are nearly free, and what's left is the price of each call. Copying gets hardly any cheaper, because there the bytes *are* the price. So ask for a lot at once if you want to read a lot.

These numbers are for a log that's in the page cache, on one machine, without encryption. With TLS, someone has to touch each byte to encrypt it. Linux can do that inside the kernel (kTLS), and then `sendfile` works again, but the bytes aren't free any more.

## Break it

**Serve what isn't safe.** This script gives the server a very slow disk, with two seconds more for every sync. A reader asks while the first sync is running, and once more after it:

<!-- file: lab/slow-disk.sh -->
~~~bash
#!/usr/bin/env bash
# A producer and a reader, on a server whose disk needs two seconds more for every sync.
set -eu
bin=stream/target/release; dir=$(mktemp -d); port=${1:-7700}; address=127.0.0.1:$port
strace -f --seccomp-bpf -o /dev/null -e trace=fdatasync -e inject=fdatasync:delay_enter=2000000 \
  "$bin/logd" "$dir/log" "$address" > /dev/null &
trap 'pkill -f "logd $dir/log"; wait; rm -r "$dir"' EXIT
until (: < "/dev/tcp/127.0.0.1/$port") 2> /dev/null; do sleep 0.1; done

say() { while read -r line; do echo "$(date +%S.%1N)  $1 $line"; done; }
echo "sends ada=17" | say producer:
echo "ada=17" | "$bin/logc" "$address" put | say producer: &
sleep 0.5; (echo "asks"; "$bin/logc" "$address" get 0) | say "reader:  "
sleep 2;   (echo "asks"; "$bin/logc" "$address" get 0) | say "reader:  "
~~~

~~~bash
bash lab/slow-disk.sh
~~~

~~~text
03.5  producer: sends ada=17
04.0  reader:   asks
05.5  producer: offset 0 is safe
06.0  reader:   asks
06.0  reader:   0: ada = 17
~~~

The first column is seconds. At 04.0 the reader asks and gets nothing, although the record is in the file. Now change both places in `locate` that say `segment.safe` to `segment.size`, build, and run it again:

~~~text
03.5  producer: sends ada=17
04.0  reader:   asks
04.0  reader:   0: ada = 17
05.5  producer: offset 0 is safe
06.0  reader:   asks
06.0  reader:   0: ada = 17
~~~

The reader has the record at 04.0. The producer hears that it's safe at 05.5. If the power fails between these two, the reader has counted 17 for Ada, the log doesn't have it, and the producer sends it again, because it never got an answer. After the restart it gets another offset, or somebody else's record has taken offset 0. Reader and log now tell different stories, and nothing will ever bring them together.

One of the tests sees it at once:

~~~text
test only_synced_batches_are_served ... FAILED
test mistakes_are_answered_and_nonsense_ends_the_connection ... ok
test a_reader_at_the_end_waits_and_is_woken ... ok
test a_reader_gets_everything_once_while_it_is_written ... ok
served before the sync
test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.49s
~~~

That test is possible because "safe" is a number in the program now, and not only a hope. Put the two words back.

In the capstone, "safe" gets a stronger meaning: synced *here* isn't enough, other machines must have the batch as well. The line between what's written and what's shown stays, and only moves further to the left. Kafka calls it the high watermark.

## What it can't do yet

- **It serves everybody.** There's no login and no encryption. Keep it on `127.0.0.1`.
- **A connection that says nothing keeps its thread forever.** A real server closes it after some minutes.
- **It never forgets.** Lesson 04 deletes, while others are reading. Think about it now: what happens to a chunk whose file gets deleted before `sendfile` has sent it?
- **Readers remember their own place.** `logc follow` forgets it when it ends. Lesson 06 keeps places in the log itself.

## Check it

- Fifteen tests pass.
- In your trace, `sendfile` moves the data, and no other call shows a record's contents on the way out.
- `lab/slow-disk.sh` shows nothing to the reader before the producer has its answer.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `Address already in use` | An old `logd` is still running, or another program has the port. `ss -ltnp` shows who |
| `… is in use` | Two servers for one directory, or `dump` on a log that's being served |
| A reader waits forever at the end | `notify_all` is missing after `synced`, or the wait isn't in a loop |
| `not the batch that was asked for` | `locate` returned a place inside a batch, or the client doesn't start again at the batch that was cut |
| `sendfile` shows a smaller number than it was asked for | That's allowed. The loop sends the rest |
| `slow-disk.sh` prints nothing and doesn't end | The programs aren't built, or the port is taken. Give it another: `bash lab/slow-disk.sh 7799` |

Next: [Forget on purpose](04-forget-on-purpose.md).

Read more: [`sendfile(2)`](https://man7.org/linux/man-pages/man2/sendfile.2.html), and [Kafka's page on its design](https://kafka.apache.org/41/design/design/), where the section on efficiency tells the same story.
