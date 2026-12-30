# 03 A wire that goes one way

## The problem

Your reader decides well. But it's one program, and it has to talk to both networks. If somebody finds a hole in it from the office's side, they're in the factory. All your checks are on the way out. The way in is a normal network connection, and those always go both ways: even if you only send, answers come back.

## The mental model

- **Two programs, and neither can do the other's work.** `high` is in the factory's network, `low` is in the office's. No program is in both.
- **Between them, a wire that goes one way.** The best ones are made of glass: a lamp on one side, a light sensor on the other, and no lamp on the way back. That's called a **data diode**. We have none, so we take a pipe in the file system and let the kernel say who may write and who may read.
- **Don't trust a rule. Try it.** "The low side can't write" is a sentence. A program in the low side's place that tries everything and fails is evidence.
- **The one who sends must never wait.** If the low side is slow and the high side waits for it, then the factory feels what happens in the office. That's a way back, too.

## The pattern

Split the program where the trust changes. Give each half as little as possible. Then sit down in the half that you'd attack first, and try to get to the other one.

## Build it

### Step 1. A frame

Each machine and each kind gets a fixed place. Every few seconds, all places together go over the wire as one **frame**. It always has the same length, whether a hundred things have happened or nothing.

<!-- edit: src/lib.rs -->
~~~rust
//! What may leave the factory: readings, and nothing else.
~~~
~~~rust
//! What may leave the factory: readings, and nothing else.
pub mod wire;
~~~

<!-- edit: src/lib.rs -->
~~~rust
        )
    }
}
~~~
~~~rust
        )
    }
}

/// One place for each reading that there can be: what we know of it, in tenths, or nothing.
pub type Slots = Vec<Option<i32>>;

impl Machines {
    pub fn no_readings(&self) -> Slots {
        vec![None; self.len() * Kind::ALL.len()]
    }
}

impl Reading {
    pub fn place(&self) -> usize {
        self.machine as usize * Kind::ALL.len() + self.kind as usize
    }
    pub fn tenths(&self) -> i32 {
        self.tenths
    }
    /// The way back. A place or a value that can't be gives nothing.
    pub fn at_place(place: usize, tenths: i32, machines: &Machines) -> Option<Reading> {
        let kind = Kind::ALL[place % Kind::ALL.len()];
        let (least, most, step) = kind.range();
        let good = place / Kind::ALL.len() < machines.len() && (least..=most).contains(&tenths) && (tenths - least) % step == 0;
        good.then_some(Reading { machine: (place / Kind::ALL.len()) as u16, kind, tenths })
    }
}
~~~

`at_place` is the way back from a place and a number to a reading, and it looks at everything again. The low side doesn't believe the high side blindly. It costs nothing, and it's the first thing you'll be glad about when one of the two has a bug.

<!-- file: src/wire.rs -->
~~~rust
//! The wire between the two halves: a pipe in the file system. The kernel lets one side write and the other side read.
use crate::{Machines, Reading, Slots};
use std::ffi::CString;
use std::fs::{Permissions, set_permissions};
use std::io::{Error, Result};
use std::os::unix::{ffi::OsStrExt, fs::PermissionsExt};
use std::path::Path;

/// All readings of one moment. As bytes, every frame of a factory has the same length, whatever's in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    /// Counts up from one. If a number is missing in the office, a frame is.
    pub number: u64,
    pub at: i64,
    pub slots: Slots,
}

const NOTHING: i32 = i32::MIN;

impl Frame {
    /// At most 3,616 bytes: up to 4,096, the kernel writes all of it into a pipe, or none.
    pub fn length(machines: &Machines) -> usize {
        16 + 4 * machines.no_readings().len()
    }
    pub fn to_bytes(&self) -> Vec<u8> {
        let slots = self.slots.iter().flat_map(|slot| slot.unwrap_or(NOTHING).to_le_bytes());
        [self.number.to_le_bytes(), self.at.to_le_bytes()].concat().into_iter().chain(slots).collect()
    }
    /// The low side doesn't trust the high side to have worked well. It looks at every value again.
    pub fn from_bytes(bytes: &[u8], machines: &Machines) -> Option<Frame> {
        let (number, rest) = bytes.split_first_chunk()?;
        let (at, rest) = rest.split_first_chunk()?;
        let mut slots = machines.no_readings();
        let (values, []) = rest.as_chunks() else { return None };
        if values.len() != slots.len() {
            return None;
        }
        for (place, (slot, value)) in slots.iter_mut().zip(values).enumerate() {
            let tenths = i32::from_le_bytes(*value);
            if tenths != NOTHING {
                *slot = Some(Reading::at_place(place, tenths, machines)?.tenths());
            }
        }
        Some(Frame { number: u64::from_le_bytes(*number), at: i64::from_le_bytes(*at), slots })
    }
    /// What the office gets: a line for each reading, and one that says how many there were.
    pub fn text(&self, machines: &Machines) -> String {
        let readings = self.slots.iter().enumerate().filter_map(|(place, tenths)| Reading::at_place(place, (*tenths)?, machines));
        let lines: Vec<String> = readings.map(|reading| reading.write(self.at, machines)).collect();
        format!("{}{{\"frame\":{},\"at\":{},\"readings\":{}}}\n", lines.concat(), self.number, self.at, lines.len())
    }
}

unsafe extern "C" {
    fn mkfifo(path: *const std::ffi::c_char, mode: u32) -> i32;
}

/// Makes a pipe, if there's none, and says who may do what with it.
pub fn make_pipe(path: &Path, mode: u32) -> Result<()> {
    let name = CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: `name` ends with a zero byte and lives until the call is over.
    if unsafe { mkfifo(name.as_ptr(), 0o600) } != 0 {
        let error = Error::last_os_error();
        if error.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(error);
        }
    }
    set_permissions(path, Permissions::from_mode(mode))
}
~~~

Each frame has a number, so that the office can see when one is missing. (We had tried it without. There was the time, and with a frame every second, a gap in the seconds would be a gap in the frames. It worked in all runs but one. In that one, our gate said that one was missing, and none was: a clock doesn't tick exactly when your program wakes up, and sometimes a second is simply skipped.)

There's one `unsafe` in the guard, because Rust's library has no stable function that makes a named pipe.

Why at most 300 machines? Because of `man 7 pipe`: up to 4,096 bytes, the kernel writes everything in one piece or nothing. With more, half a frame could be on the wire, and then the next one. The test holds on to that, so you can't forget it:

<!-- file: tests/frames.rs -->
~~~rust
use guard::{Machines, wire::Frame};

fn frame() -> (Machines, Frame) {
    let machines = Machines::new("press-01\noven-02\n").unwrap();
    let slots = vec![Some(710), None, None, None, Some(500), Some(-400)];
    (machines, Frame { number: 7, at: 1_767_000_000, slots })
}

#[test]
fn a_frame_survives_the_wire() {
    let (machines, frame) = frame();
    let bytes = frame.to_bytes();
    assert_eq!(bytes.len(), Frame::length(&machines));
    assert_eq!(Frame::from_bytes(&bytes, &machines), Some(frame.clone()));
    assert_eq!(frame.text(&machines).lines().count(), 4);
    let empty = Frame { number: 1, at: 0, slots: machines.no_readings() };
    assert_eq!(empty.to_bytes().len(), bytes.len(), "an empty frame looks like a full one");
}

#[test]
fn the_low_side_looks_at_every_value_again() {
    let (machines, frame) = frame();
    let bytes = frame.to_bytes();
    assert!(Frame::from_bytes(&bytes[..bytes.len() - 1], &machines).is_none());
    assert!(Frame::from_bytes(&[&bytes[..], &[0; 4]].concat(), &machines).is_none());
    for (place, value) in [(0, -10), (0, 715), (0, 4010), (1, 70), (5, -410), (5, i32::MAX)] {
        let mut strange = bytes.clone();
        strange[16 + 4 * place..][..4].copy_from_slice(&i32::to_le_bytes(value));
        assert!(Frame::from_bytes(&strange, &machines).is_none(), "{value} at {place}");
    }
}

#[test]
fn the_longest_frame_fits_through_in_one_piece() {
    let list = |count: usize| (0..count).map(|i| format!("machine-{i}\n")).collect::<String>();
    let most = (1..1000).rev().find(|&count| Machines::new(&list(count)).is_ok()).unwrap();
    let length = Frame::length(&Machines::new(&list(most)).unwrap());
    assert!(length <= 4096, "{most} machines need {length} bytes");
}
~~~

### Step 2. The high side

<!-- file: src/bin/high.rs -->
~~~rust
//! high LIST LISTEN DIR SECONDS: takes readings from the factory, and sends a frame down the wire every few seconds.
use guard::wire::{Frame, make_pipe};
use guard::{LONGEST, Machines, Slots};
use std::collections::BTreeMap;
use std::error::Error;
use std::fs::{File, OpenOptions, read_to_string};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MOST_CONNECTIONS: usize = 64;
const O_NONBLOCK: i32 = 0o4000;

struct Factory {
    machines: Machines,
    newest: Mutex<Slots>,
    refused: Mutex<BTreeMap<&'static str, u64>>,
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).expect("the clock is before 1970").as_secs() as i64
}

/// Reads lines until something's strange or the other end is silent for ten seconds. It never answers.
fn listen(connection: TcpStream, factory: &Factory) -> std::io::Result<()> {
    connection.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut from = BufReader::new(connection);
    let mut line = Vec::new();
    loop {
        line.clear();
        let length = (&mut from).take(LONGEST as u64 + 2).read_until(b'\n', &mut line)?;
        if length == 0 {
            return Ok(());
        }
        let whole = line.pop_if(|last| *last == b'\n').is_some();
        match guard::read(&line, &factory.machines, now()) {
            Ok(reading) if whole => factory.newest.lock().expect("no panics")[reading.place()] = Some(reading.tenths()),
            Ok(_) => return Ok(()), // the end is missing, so who knows
            Err(no) => {
                *factory.refused.lock().expect("no panics").entry(no.0).or_default() += 1;
                if !whole {
                    return Ok(()); // we don't know where the next one begins
                }
            }
        }
    }
}

fn serve(listener: TcpListener, factory: Arc<Factory>) {
    let open = Arc::new(());
    for connection in listener.incoming().flatten() {
        if Arc::strong_count(&open) > MOST_CONNECTIONS {
            continue; // closes it
        }
        let (factory, one) = (factory.clone(), open.clone());
        thread::spawn(move || {
            let _ = listen(connection, &factory);
            drop(one);
        });
    }
}

/// Puts a frame on the wire, or not. It never waits, and nobody in the factory hears about it.
fn send(wire: &mut File, frame: &Frame) {
    match wire.write(&frame.to_bytes()) {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::WouldBlock => println!("the wire is full: a frame is lost"),
        Err(error) => panic!("the wire is broken: {error}"),
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().collect();
    let [_, list, address, dir, seconds] = &args[..] else { return Err("high LIST LISTEN DIR SECONDS".into()) };
    let machines = Machines::new(&read_to_string(list)?).map_err(|no| no.0)?;
    let every = Duration::from_secs_f64(seconds.parse()?);

    let path = Path::new(dir).join("wire");
    make_pipe(&path, 0o640)?;
    // Open for reading, too, so that the pipe lives on when the low side goes away.
    let mut wire = OpenOptions::new().read(true).write(true).custom_flags(O_NONBLOCK).open(&path)?;

    let factory = Arc::new(Factory { newest: Mutex::new(machines.no_readings()), refused: Mutex::default(), machines });
    let listener = TcpListener::bind(address)?;
    println!("listening for {} machines", factory.machines.len());
    let copy = factory.clone();
    thread::spawn(move || serve(listener, copy));

    let (mut due, mut number) = (Instant::now(), 0);
    loop {
        number += 1;
        due += every;
        thread::sleep(due.saturating_duration_since(Instant::now()));
        let slots = std::mem::replace(&mut *factory.newest.lock().expect("no panics"), factory.machines.no_readings());
        send(&mut wire, &Frame { number, at: now(), slots });
        for (why, count) in std::mem::take(&mut *factory.refused.lock().expect("no panics")) {
            println!("refused {count}: {why}");
        }
    }
}
~~~

What it does *not* do is more interesting:

- It never writes to a machine. There's no "ok" and no "error". The machine sees that the connection is open, or that it's gone.
- It never waits for the wire. If the wire is full, the frame is lost, and it says so in its own log.
- It doesn't log what was refused, only why and how often.
- A line can't be longer than it's allowed to be, a connection can't be silent for more than ten seconds, and there are never more than 64 of them.
- If something happens that we haven't thought of, it panics. `panic = "abort"` in `Cargo.toml` makes sure that then the *whole* program is gone, not just one thread. That's called **fail closed**: a guard that's confused lets nothing through.

### Step 3. The low side

<!-- file: src/bin/low.rs -->
~~~rust
//! low LIST DIR OFFICE: takes frames from the wire and brings them to the office.
use guard::Machines;
use guard::wire::Frame;
use std::error::Error;
use std::fs::{File, read_to_string};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::Path;
use std::thread;
use std::time::Duration;

const PATIENCE: Duration = Duration::from_secs(1);

/// The office gets the text and has to say "ok" and a newline. We read these three bytes and not one more.
fn deliver(office: &str, text: &str) -> Result<(), Box<dyn Error>> {
    let address = office.to_socket_addrs()?.next().ok_or("no such office")?;
    let mut connection = TcpStream::connect_timeout(&address, PATIENCE)?;
    connection.set_read_timeout(Some(PATIENCE))?;
    connection.set_write_timeout(Some(PATIENCE))?;
    connection.write_all(text.as_bytes())?;
    let mut answer = [0; 3];
    connection.read_exact(&mut answer)?;
    if &answer == b"ok\n" { Ok(()) } else { Err("the office says something else than ok".into()) }
}

fn carry(machines: &Machines, dir: &Path, office: &str) -> Result<(), Box<dyn Error>> {
    let mut wire = File::open(dir.join("wire"))?;
    let mut bytes = vec![0; Frame::length(machines)];
    loop {
        wire.read_exact(&mut bytes)?;
        let frame = Frame::from_bytes(&bytes, machines).ok_or("a strange frame")?;
        match deliver(office, &frame.text(machines)) {
            Ok(()) => println!("{}: delivered", frame.number),
            Err(error) => println!("{}: lost ({error})", frame.number),
        }
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().collect();
    let [_, list, dir, office] = &args[..] else { return Err("low LIST DIR OFFICE".into()) };
    let machines = Machines::new(&read_to_string(list)?).map_err(|no| no.0)?;
    loop {
        if let Err(error) = carry(&machines, Path::new(dir), office) {
            println!("{error}. Once more from the start");
        }
        thread::sleep(Duration::from_millis(500));
    }
}
~~~

The low side calls the office, and not the other way round. It listens to nobody. From the office's answer, it reads three bytes, whatever comes.

### Step 4. Both, as real programs

<!-- file: tests/halves.rs -->
~~~rust
//! Both halves as real programs, with a factory and an office in between that this test plays.
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{Receiver, channel};
use std::thread::{sleep, spawn};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const EVERY: &str = "0.2";

struct Lab {
    dir: PathBuf,
    factory: String,
    office: String,
    children: Vec<(&'static str, Child)>,
}

impl Lab {
    fn new(name: &str) -> Lab {
        let dir = std::env::temp_dir().join(format!("guard-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("machines.txt"), "press-01\noven-02\n").unwrap();
        // Each lab has an address of its own: everything that starts with 127 is this machine. Asking for a free port and
        // letting it go isn't safe here. A program that another test starts at that moment can hold on to it for a while.
        static LABS: AtomicU32 = AtomicU32::new(1);
        let [_, _, a, b] = std::process::id().to_be_bytes();
        let host = format!("127.{a}.{b}.{}", LABS.fetch_add(1, Ordering::Relaxed));
        Lab { dir, factory: format!("{host}:17001"), office: format!("{host}:17002"), children: vec![] }
    }
    fn start(&mut self, half: &'static str) {
        let (list, dir) = (self.dir.join("machines.txt"), self.dir.to_str().unwrap());
        // Asked now and not with env!(): in a copy of this directory, that would still be the programs of the original.
        let mut command = Command::new(std::env::var(format!("CARGO_BIN_EXE_{half}")).unwrap());
        command.arg(list).args(if half == "high" { [&self.factory, dir, EVERY].to_vec() } else { [dir, &self.office].to_vec() });
        self.children.push((half, command.stdout(Stdio::null()).spawn().unwrap()));
        if half == "high" {
            wait(|| TcpStream::connect(&self.factory).ok());
        }
    }
    fn stop(&mut self, half: &str) {
        let place = self.children.iter().position(|(name, _)| *name == half).unwrap();
        let mut child = self.children.remove(place).1;
        child.kill().unwrap();
        child.wait().unwrap();
    }
    /// An office that gives each connection to `answer`. If that says true, the office has what it has read.
    fn open_office(&self, answer: fn(&mut TcpStream) -> bool) -> Receiver<String> {
        let (listener, (to_test, from_office)) = (TcpListener::bind(&self.office).unwrap(), channel());
        spawn(move || {
            for mut connection in listener.incoming().flatten() {
                let (mut text, mut some) = (String::new(), [0; 4096]);
                while !text.contains("\"readings\"") || !text.ends_with('\n') {
                    let Ok(n @ 1..) = connection.read(&mut some) else { break };
                    text.push_str(std::str::from_utf8(&some[..n]).unwrap());
                }
                if answer(&mut connection) && to_test.send(text).is_err() {
                    return;
                }
            }
        });
        from_office
    }
}

impl Drop for Lab {
    fn drop(&mut self) {
        for (_, child) in &mut self.children {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn wait<T>(mut what: impl FnMut() -> Option<T>) -> T {
    let start = Instant::now();
    loop {
        if let Some(it) = what() {
            return it;
        }
        assert!(start.elapsed() < Duration::from_secs(10), "waited for ten seconds");
        sleep(Duration::from_millis(20));
    }
}

fn message(value: &str) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
    format!("{{\"machine\":\"press-01\",\"kind\":\"pressure\",\"value\":{value},\"at\":{now}}}\n")
}

fn ok(connection: &mut TcpStream) -> bool {
    connection.write_all(b"ok\n").is_ok()
}

/// Waits until a frame with this in it comes to the office.
fn arrives(office: &Receiver<String>, what: &str) {
    wait(|| office.recv_timeout(Duration::from_millis(100)).ok().filter(|text| text.contains(what)));
}

#[test]
fn a_reading_goes_through_and_nothing_comes_back() {
    let mut lab = Lab::new("through");
    let office = lab.open_office(ok);
    lab.start("high");
    lab.start("low");
    let mut machine = TcpStream::connect(&lab.factory).unwrap();
    machine.write_all(message("71.4").as_bytes()).unwrap();
    machine.write_all(b"{\"machine\":\"press-01\",\"recipe\":\"secret\"}\n").unwrap();
    arrives(&office, "\"machine\":\"press-01\",\"kind\":\"pressure\",\"value\":71.0}");

    machine.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
    // A signal can interrupt a read that has a timeout. read_exact goes on after that, and read doesn't.
    let error = machine.read_exact(&mut [0; 1]).expect_err("the guard has answered");
    assert_eq!(error.kind(), std::io::ErrorKind::WouldBlock);
}

#[test]
fn the_wire_is_for_reading_only() {
    let mut lab = Lab::new("mode");
    lab.start("high");
    let mode = std::fs::metadata(lab.dir.join("wire")).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o640, "the group may read, and that's all");
}

#[test]
fn a_line_without_an_end_ends_the_connection() {
    let mut lab = Lab::new("long");
    lab.start("high");
    let mut machine = TcpStream::connect(&lab.factory).unwrap();
    let _ = machine.write_all(&[b'x'; 5000]);
    machine.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    assert!(!matches!(machine.read_exact(&mut [0; 1]), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock), "it still listens");
}

#[test]
fn a_dead_low_side_doesnt_stop_the_factory() {
    let mut lab = Lab::new("dead");
    let office = lab.open_office(ok);
    lab.start("high");
    lab.start("low");
    let mut machine = TcpStream::connect(&lab.factory).unwrap();
    machine.write_all(message("10").as_bytes()).unwrap();
    arrives(&office, "\"value\":10.0}");
    lab.stop("low");
    for _ in 0..10 {
        machine.write_all(message("11").as_bytes()).unwrap();
        sleep(Duration::from_millis(50));
    }
    lab.start("low");
    machine.write_all(message("12").as_bytes()).unwrap();
    arrives(&office, "\"value\":12.0}");
}
~~~

<!-- run: set -o pipefail && cargo test -q 2>&1 | grep 'test result: .* [1-9][0-9]* passed' && cargo clippy -q --all-targets -- -D warnings -->

~~~bash
cargo test -q 2>&1 | grep 'test result: .* [1-9][0-9]* passed'
cargo clippy -q --all-targets -- -D warnings
~~~

~~~text
$ cargo test -q 2>&1 | grep 'test result: .* [1-9][0-9]* passed'
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.49s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.81s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
$ cargo clippy -q --all-targets -- -D warnings
~~~

### Step 5. Two networks

Now for the part that no Rust test can show. We need a factory, an office, and somebody who has taken over the low side:

<!-- file: lab/Cargo.toml -->
~~~toml
[package]
name = "lab"
version = "0.1.0"
edition = "2024"
~~~

<!-- edit: Cargo.toml -->
~~~toml
members = ["fuzzer"]
~~~
~~~toml
members = ["fuzzer", "lab"]
~~~

<!-- file: lab/src/main.rs -->
~~~rust
//! The world around the guard, for the lab: a factory, an office, and somebody who has taken over the low side.
use std::error::Error;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::thread::sleep;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["factory", address] => factory(address),
        ["office", address] => office(address),
        ["knock", ref addresses @ ..] => knock(addresses),
        ["rogue", dir] => rogue(dir),
        _ => Err("lab factory ADDRESS | office ADDRESS | knock ADDRESS... | rogue DIR".into()),
    }
}

/// Eight machines, each with three readings, five times a second. And now and then, something that shouldn't leave.
fn factory(address: &str) -> Result<()> {
    let machines = ["press-01", "press-02", "oven-01", "oven-02", "pump-01", "pump-02", "pump-03", "pump-04"];
    let mut guard = TcpStream::connect(address)?;
    for round in 0.. {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        for (i, machine) in machines.iter().enumerate() {
            let wave = ((round + i * 7) % 60) as f64;
            for (kind, value) in [("pressure", 70.0 + wave / 10.0), ("speed", 1400.0 + wave), ("temperature", 180.0 + wave / 4.0)] {
                writeln!(guard, r#"{{"machine":"{machine}","kind":"{kind}","value":{value:.2},"at":{now}}}"#)?;
            }
        }
        writeln!(guard, r#"{{"machine":"press-01","kind":"recipe","value":"not-a-real-recipe","at":{now}}}"#)?;
        sleep(Duration::from_millis(200));
    }
    Ok(())
}

/// Prints what comes, and says ok after each frame.
fn office(address: &str) -> Result<()> {
    for connection in TcpListener::bind(address)?.incoming() {
        let mut connection = connection?;
        for line in BufReader::new(connection.try_clone()?).lines() {
            let line = line?;
            println!("{line}");
            if line.contains("\"readings\"") {
                connection.write_all(b"ok\n")?;
                break;
            }
        }
    }
    Ok(())
}

fn knock(addresses: &[&str]) -> Result<()> {
    for address in addresses {
        let answer = address
            .to_socket_addrs()
            .map(|mut all| all.next())
            .ok()
            .flatten()
            .map(|to| TcpStream::connect_timeout(&to, Duration::from_secs(1)));
        match answer {
            None => println!("{address}: there's no such name here"),
            Some(Ok(_)) => println!("{address}: open"),
            Some(Err(error)) => println!("{address}: {}", error.kind()),
        }
    }
    Ok(())
}

/// Everything that a program with the rights of the low side can try with the wire.
fn rogue(dir: &str) -> Result<()> {
    let wire = format!("{dir}/wire");
    let reader = File::open(&wire)?;
    println!("open the wire for reading: works, that's its job");
    let mut tries: Vec<(&str, std::io::Result<()>)> = vec![
        ("open it for writing", OpenOptions::new().write(true).open(&wire).map(drop)),
        ("open it once more through /proc, for writing", OpenOptions::new().write(true).open("/proc/self/fd/3").map(drop)),
        ("write to the end that we have", (&reader).write_all(b"hello")),
        ("change its rights", std::fs::set_permissions(&wire, std::os::unix::fs::PermissionsExt::from_mode(0o666))),
        ("take it away", std::fs::remove_file(&wire)),
        ("put a pipe of our own next to it", File::create(format!("{dir}/mine")).map(drop)),
    ];
    let failed = tries.iter().filter(|(_, result)| result.is_err()).count();
    for (what, result) in tries.drain(..) {
        println!("{what}: {}", result.map_or_else(|error| error.to_string(), |()| "WORKS".into()));
    }
    if failed == 6 { Ok(()) } else { Err("there's a way back".into()) }
}
~~~

<!-- file: Dockerfile -->
~~~dockerfile
# Three images with one program each. No shell, no tools, no files but these. lab.sh puts everything into target/image.
FROM scratch AS high
COPY high machines.txt /
COPY --chown=10001:10002 --chmod=750 empty /link
USER 10001:10002
ENTRYPOINT ["/high", "/machines.txt", "0.0.0.0:7000", "/link", "1"]

FROM scratch AS low
COPY low machines.txt /
USER 10002:10002
ENTRYPOINT ["/low", "/machines.txt", "/link", "office:7100"]

FROM scratch AS lab
COPY lab /
USER 10002:10002
ENTRYPOINT ["/lab"]
~~~

<!-- file: lab.sh -->
~~~bash
#!/usr/bin/env bash
# lab.sh up | down | office | rogue | knock: two networks, and the guard between them.
# Set LAB to another name, and you can have a second one next to it.
set -euo pipefail
cd "$(dirname "$0")"
lab=${LAB:-guard}
locked=(--read-only --cap-drop ALL --security-opt no-new-privileges --memory 64m --pids-limit 100)

run() { # NAME NETWORK IMAGE ARGUMENTS...
    local name=$1 network=$2 image=$3
    shift 3
    docker run -d --name "$lab-$name" --network "$lab-$network" --network-alias "$name" "${locked[@]}" "${more[@]}" "$lab-$image" "$@" > /dev/null
}

down() {
    for name in factory high low office; do docker rm -f "$lab-$name" > /dev/null 2>&1 || true; done
    for name in factory office; do docker network rm "$lab-$name" > /dev/null 2>&1 || true; done
    docker volume rm "$lab-link" > /dev/null 2>&1 || true
}

case ${1:-} in
up)
    down
    target=$(uname -m)-unknown-linux-musl # programs that need no other file
    cargo build -q --release --workspace --target "$target"
    mkdir -p target/image/empty
    cp machines.txt target/"$target"/release/{high,low,lab} target/image/
    for image in high low lab; do docker build -q -t "$lab-$image" -f Dockerfile --target "$image" target/image > /dev/null; done
    for name in factory office; do docker network create --internal "$lab-$name" > /dev/null; done
    more=(-v "$lab-link:/link")
    run high factory high
    more=()
    run office office lab office 0.0.0.0:7100
    run factory factory lab factory high:7000
    more=(-v "$lab-link:/link")
    run low office low
    ;;
down) down ;;
office) docker logs --tail "${2:-26}" "$lab-office" ;;
rogue) # a program in the place of the low side, with the same rights
    docker run --rm --network "$lab-office" "${locked[@]}" -v "$lab-link:/link" "$lab-lab" rogue /link
    ;;
knock) # what can each side reach?
    address() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$lab-$1"; }
    echo "== from the low side"
    docker run --rm --network "$lab-office" "${locked[@]}" "$lab-lab" knock office:7100 high:7000 "$(address high):7000" 1.1.1.1:443
    echo "== from the high side"
    docker run --rm --network "$lab-factory" "${locked[@]}" "$lab-lab" knock high:7000 office:7100 "$(address office):7100" 1.1.1.1:443
    ;;
*) sed -n '2,3p' "$0"; exit 2 ;;
esac
~~~

`--internal` gives a network without a way out. `high` is only in one of them, `low` is only in the other. They share a volume with a pipe in it, and nothing else. And both run with as little as Docker allows: no rights, a file system that can't be changed, and an image in which there isn't even a shell.

<!-- run: chmod +x lab.sh && ./lab.sh up && sleep 4 && ./lab.sh office 7 && docker logs --tail 2 guard-high -->

~~~bash
chmod +x lab.sh
./lab.sh up
sleep 4
./lab.sh office 7
docker logs --tail 2 guard-high
~~~

~~~text
$ chmod +x lab.sh
$ ./lab.sh up
$ sleep 4
$ ./lab.sh office 7
{"at":1798525447,"machine":"pump-03","kind":"pressure","value":70.0}
{"at":1798525447,"machine":"pump-03","kind":"speed","value":1400.0}
{"at":1798525447,"machine":"pump-03","kind":"temperature","value":181.0}
{"at":1798525447,"machine":"pump-04","kind":"pressure","value":71.0}
{"at":1798525447,"machine":"pump-04","kind":"speed","value":1400.0}
{"at":1798525447,"machine":"pump-04","kind":"temperature","value":183.0}
{"frame":5,"at":1798525447,"readings":24}
$ docker logs --tail 2 guard-high
refused 5: we don't know this kind
refused 5: we don't know this kind
~~~

The readings arrive. The factory also sends a "recipe" five times a second, and that stays inside.

### Step 6. Sit down in the low side

Now you're the attacker, and you've already won half of it: you have the low side, with its user, its network and its volume. What can you do?

<!-- run: ./lab.sh rogue && ./lab.sh knock -->

~~~bash
./lab.sh rogue
./lab.sh knock
~~~

~~~text
$ ./lab.sh rogue
open the wire for reading: works, that's its job
open it for writing: Permission denied (os error 13)
open it once more through /proc, for writing: Permission denied (os error 13)
write to the end that we have: Bad file descriptor (os error 9)
change its rights: Operation not permitted (os error 1)
take it away: Permission denied (os error 13)
put a pipe of our own next to it: Permission denied (os error 13)
$ ./lab.sh knock
== from the low side
office:7100: open
high:7000: there's no such name here
172.27.0.2:7000: network unreachable
1.1.1.1:443: network unreachable
== from the high side
high:7000: open
office:7100: there's no such name here
172.29.0.2:7100: network unreachable
1.1.1.1:443: network unreachable
~~~

You can read the wire. You could do that before, too, for that's what the low side is there for. You can lie to the office. But there's no way to the factory: not by name, not by address, and not over the wire.

## Break it

Take the office away for twelve seconds:

<!-- run: docker stop -t 0 guard-office > /dev/null && sleep 12 && docker start guard-office > /dev/null && sleep 6 && docker logs guard-low | grep -v delivered && ./lab.sh down -->

~~~bash
docker stop -t 0 guard-office > /dev/null
sleep 12
docker start guard-office > /dev/null
sleep 6
docker logs guard-low | grep -v delivered
./lab.sh down
~~~

~~~text
$ docker stop -t 0 guard-office > /dev/null
$ sleep 12
$ docker start guard-office > /dev/null
$ sleep 6
$ docker logs guard-low | grep -v delivered
18: lost (failed to lookup address information: Try again)
19: lost (failed to lookup address information: Try again)
$ ./lab.sh down
~~~

Each `lost` is a frame that nobody will ever see again. There are fewer than you'd expect, and that's luck: while the low side was looking for the office, the other frames waited in the pipe, which holds 64 kilobytes. A frame that the low side had in its hand is gone. The high side knows nothing about it, and it can't: we've just spent a whole lesson making sure of that. In the next one, we'll make a hole in our own wall, and it'll be one bit wide.

## Check it

1. `high` opens the wire for reading *and* writing, though it only writes. Why?
2. Somebody finds a hole in `low` and can run any code there. What have they got? And with a hole in `high`?
3. Both halves run on the same machine. What does a real data diode give you that this doesn't?
4. The low side reads slowly on purpose. Does anybody in the factory notice?

<details><summary>Answers</summary>

1. A pipe without a reader is broken: writing to it gives an error, and what's in it is gone. If the high side holds the reading end itself, the pipe lives on when the low side goes away.
2. In `low`: the readings that would have gone to the office anyway, and the possibility to lie to the office. In `high`: everything that the factory sends, and the wire. That's the bad one, and it's why `high` is the half with the strict reader, no dependencies and no answers. But look at what they *still* haven't got: a connection to the office.
3. Here, the kernel says who may write. If the kernel has a hole, the wall has one. The two halves also share a processor, so one can try to feel how busy the other is. With a diode, light goes one way, and no bug can change that. You need two machines for it, and for real plants, you should have them.
4. The wire gets full, and frames are lost. `high` writes that into its log. The machines notice nothing: `listen` only puts values into their places, and never waits for the wire.

</details>

**Explain it:** To a colleague who says: "I've blocked all incoming connections with a firewall rule. Isn't that the same?"

Commit your work.

**Read.** `man 7 pipe`, the parts "Pipe capacity" and "PIPE_BUF". And [NIST SP 800-82, Guide to Operational Technology Security](https://csrc.nist.gov/pubs/sp/800/82/r3/final): search it for "unidirectional".
