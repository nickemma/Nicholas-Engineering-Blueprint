# 04 One bit back

## The problem

The office was away for twelve seconds, and some readings are gone. For a temperature, that may be fine. For the message that a pump has run dry, it's not. The high side should keep a frame until it has arrived.

But then it has to know that it has arrived. So something has to come back. And everything that comes back is a way in.

## The mental model

- **Don't ask how to protect the way back. Ask how little it can carry.** A number would be enough: "I have everything up to 4711". But a number has 64 bits, and who knows what one can do with them.
- **One bit is enough.** Give each frame a turn: 0, 1, 0, 1. The high side sends the same frame again and again until the answer has the same turn. Then it takes the next one. This is called the **alternating bit protocol**, and it's from 1969.
- **It's a different pipe.** The wire still goes one way. Next to it, there's a second one, and there, the low side may write and not read.
- **Somebody who has taken over the low side will send something else.** What happens then has to be decided *now*.

## The pattern

Make the way back so narrow that you can list everything that can come through it. Decide what happens for each item. There are three here: `0`, `1`, and something else.

## Build it

### Step 1. Turns

<!-- file: src/turns.rs -->
~~~rust
//! Who has which frame. The low side answers with one bit, and that's enough to lose nothing.
//!
//! The high side sends the same frame again and again until the answer has the frame's turn, 0 or 1. Then it takes the next frame, with the other turn.
use crate::wire::Frame;
use crate::{No, Slots};
use std::collections::VecDeque;

/// So many frames wait for a low side that's away.
pub const WAITING: usize = 600;

pub struct Sender {
    now: Frame,
    arrived: bool,
    waiting: VecDeque<(u64, i64, Slots)>,
    made: u64,
    pub lost: u64,
}

impl Sender {
    pub fn new(at: i64, slots: Slots) -> Sender {
        Sender { now: Frame { number: 1, at, turn: false, slots }, arrived: false, waiting: VecDeque::new(), made: 1, lost: 0 }
    }
    /// One more frame that has to go. If there are too many, the oldest one that waits is lost.
    pub fn add(&mut self, at: i64, slots: Slots) {
        if self.waiting.len() == WAITING {
            self.waiting.pop_front();
            self.lost += 1;
        }
        self.made += 1;
        self.waiting.push_back((self.made, at, slots));
    }
    /// What goes over the wire now. There's always something, so silence doesn't say anything.
    pub fn frame(&mut self) -> &Frame {
        if self.arrived
            && let Some((number, at, slots)) = self.waiting.pop_front()
        {
            self.now = Frame { number, at, turn: !self.now.turn, slots };
            self.arrived = false;
        }
        &self.now
    }
    /// Everything that has come back since the last time. All of it has to be 0 or 1, and only the last one counts: older ones can belong to older frames.
    pub fn hear(&mut self, answers: &[u8]) -> Result<(), No> {
        if !answers.iter().all(|answer| matches!(answer, b'0' | b'1')) {
            return Err(No("an answer that's neither 0 nor 1"));
        }
        self.arrived |= answers.last() == Some(&answer_to(&self.now));
        Ok(())
    }
}

/// The answer to a frame.
pub fn answer_to(frame: &Frame) -> u8 {
    b'0' + u8::from(frame.turn)
}
~~~

<!-- edit: src/lib.rs -->
~~~rust
//! What may leave the factory: readings, and nothing else.
~~~
~~~rust
//! What may leave the factory: readings, and nothing else.
pub mod turns;
~~~

Three decisions are worth a second look:

- **`frame` always has something to send.** If nothing's new, the old frame goes out once more. So silence on the wire never means "nothing has happened". It means that something's broken.
- **Only the last answer counts.** The low side can have answered an old frame twice, or it could have filled the pipe for an hour. We take everything that's there and believe the newest. More than one bit in a tenth of a second never gets through.
- **The queue has an end.** If the low side is away for more than ten minutes, the oldest frames are lost. And we count them. A queue without an end is just a slower way to die.

<!-- edit: src/wire.rs -->
~~~rust
    pub at: i64,
~~~
~~~rust
    pub at: i64,
    pub turn: bool,
~~~

<!-- edit: src/wire.rs -->
~~~rust
    /// At most 3,616 bytes: up to 4,096, the kernel writes all of it into a pipe, or none.
    pub fn length(machines: &Machines) -> usize {
        16 + 4 * machines.no_readings().len()
    }
    pub fn to_bytes(&self) -> Vec<u8> {
        let slots = self.slots.iter().flat_map(|slot| slot.unwrap_or(NOTHING).to_le_bytes());
        [self.number.to_le_bytes(), self.at.to_le_bytes()].concat().into_iter().chain(slots).collect()
~~~
~~~rust
    /// At most 3,617 bytes: up to 4,096, the kernel writes all of it into a pipe, or none.
    pub fn length(machines: &Machines) -> usize {
        17 + 4 * machines.no_readings().len()
    }
    pub fn to_bytes(&self) -> Vec<u8> {
        let slots = self.slots.iter().flat_map(|slot| slot.unwrap_or(NOTHING).to_le_bytes());
        [self.number.to_le_bytes(), self.at.to_le_bytes()].concat().into_iter().chain([self.turn.into()]).chain(slots).collect()
~~~

<!-- edit: src/wire.rs -->
~~~rust
        let (at, rest) = rest.split_first_chunk()?;
~~~
~~~rust
        let (at, rest) = rest.split_first_chunk()?;
        let (turn @ (0 | 1), rest) = rest.split_first()? else { return None };
~~~

<!-- edit: src/wire.rs -->
~~~rust
        Some(Frame { number: u64::from_le_bytes(*number), at: i64::from_le_bytes(*at), slots })
~~~
~~~rust
        Some(Frame { number: u64::from_le_bytes(*number), at: i64::from_le_bytes(*at), turn: *turn == 1, slots })
~~~

<!-- edit: tests/frames.rs -->
~~~rust
    (machines, Frame { number: 7, at: 1_767_000_000, slots })
~~~
~~~rust
    (machines, Frame { number: 7, at: 1_767_000_000, turn: true, slots })
~~~

<!-- edit: tests/frames.rs -->
~~~rust
    let empty = Frame { number: 1, at: 0, slots: machines.no_readings() };
~~~
~~~rust
    let empty = Frame { number: 1, at: 0, turn: false, slots: machines.no_readings() };
~~~

<!-- edit: tests/frames.rs -->
~~~rust
        strange[16 + 4 * place..][..4].copy_from_slice(&i32::to_le_bytes(value));
        assert!(Frame::from_bytes(&strange, &machines).is_none(), "{value} at {place}");
    }
~~~
~~~rust
        strange[17 + 4 * place..][..4].copy_from_slice(&i32::to_le_bytes(value));
        assert!(Frame::from_bytes(&strange, &machines).is_none(), "{value} at {place}");
    }
    let mut strange = bytes.clone();
    strange[16] = 2;
    assert!(Frame::from_bytes(&strange, &machines).is_none(), "a third turn");
~~~

### Step 2. Lose everything that can be lost

Before there are pipes and processes, try the idea alone. This test loses answers, starts the low side again, lets the office be away, fills the wire, and does all of that 2,000 times in different orders:

<!-- file: tests/turns.rs -->
~~~rust
//! The two halves without their pipes: everything that can get lost gets lost, and the order of things comes from a seed.
use guard::turns::{Sender, WAITING, answer_to};
use guard::wire::Frame;
use std::collections::VecDeque;

struct Dice(u64);

impl Dice {
    /// True once in `n` times.
    fn once_in(&mut self, n: u64) -> bool {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 32).is_multiple_of(n)
    }
}

#[test]
fn every_frame_arrives_in_order() {
    for seed in 1..=2000 {
        let mut dice = Dice(seed);
        let mut sender = Sender::new(0, vec![]);
        let (mut wire, mut back): (VecDeque<Frame>, Vec<u8>) = Default::default();
        let (mut has, mut office): (Option<Frame>, Vec<i64>) = Default::default();
        let mut made = 0;
        for tick in 0..700 {
            if tick < 300 && dice.once_in(4) {
                made += 1;
                sender.add(made, vec![]);
            }
            if dice.once_in(2) {
                sender.hear(&std::mem::take(&mut back)).unwrap();
            }
            if wire.len() < 5 {
                wire.push_back(sender.frame().clone()); // else it's full
            }
            if dice.once_in(50) {
                has = None; // the low side has been started again
            }
            let calm = tick >= 300;
            if (calm || dice.once_in(3))
                && let Some(frame) = wire.drain(..).next_back()
            {
                if has.as_ref() != Some(&frame) {
                    if !calm && dice.once_in(3) {
                        continue; // the office is away
                    }
                    office.push(frame.at);
                }
                if calm || !dice.once_in(5) {
                    back.push(answer_to(&frame));
                }
                has = Some(frame);
            }
        }
        office.dedup(); // twice is allowed, for the office can see it
        assert_eq!(office, (0..=made).collect::<Vec<_>>(), "seed {seed}");
    }
}

#[test]
fn a_queue_has_an_end() {
    let mut sender = Sender::new(0, vec![]);
    for at in 1..=WAITING as i64 + 5 {
        sender.add(at, vec![]);
        assert_eq!(sender.frame().at, 0, "nobody has said that it's there");
    }
    assert_eq!(sender.lost, 5);
    sender.hear(b"0").unwrap();
    assert_eq!(sender.frame().at, 6, "the oldest ones are gone");
}

#[test]
fn only_the_last_answer_counts() {
    let mut sender = Sender::new(0, vec![]);
    sender.add(1, vec![]);
    sender.hear(b"01").unwrap(); // the 0 is old
    assert_eq!(sender.frame().at, 0);
    sender.hear(b"").unwrap();
    assert_eq!(sender.frame().at, 0);
    for strange in [&b"2"[..], b"0x0", b"\0", b"\n"] {
        assert!(sender.hear(strange).is_err());
    }
}
~~~

### Step 3. The two halves

<!-- edit: src/bin/high.rs -->
~~~rust
//! high LIST LISTEN DIR SECONDS: takes readings from the factory, and sends a frame down the wire every few seconds.
~~~
~~~rust
//! high LIST LISTEN DIR SECONDS: takes readings from the factory, makes a frame of them every few seconds, and sends it until the low side has it.
use guard::turns::Sender;
~~~

<!-- edit: src/bin/high.rs -->
~~~rust
const O_NONBLOCK: i32 = 0o4000;
~~~
~~~rust
const O_NONBLOCK: i32 = 0o4000;
/// There's something on the wire ten times a second, whatever happens.
const TICK: Duration = Duration::from_millis(100);
~~~

<!-- edit: src/bin/high.rs -->
~~~rust
/// Puts a frame on the wire, or not. It never waits, and nobody in the factory hears about it.
fn send(wire: &mut File, frame: &Frame) {
    match wire.write(&frame.to_bytes()) {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::WouldBlock => println!("the wire is full: a frame is lost"),
        Err(error) => panic!("the wire is broken: {error}"),
    }
~~~
~~~rust
/// Puts a frame on the wire. If the wire is full, the next tick tries again. It never waits, and nobody in the factory hears about it.
fn send(wire: &mut File, frame: &Frame) {
    match wire.write(&frame.to_bytes()) {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::WouldBlock => {}
        Err(error) => panic!("the wire is broken: {error}"),
    }
}

/// Listens to the low side. Whatever we don't understand is the end: a guard that's confused lets nothing through.
fn hear(back: &mut File, sender: &mut Sender) {
    let mut answers = [0; 1 << 16]; // as much as a pipe can hold
    match back.read(&mut answers) {
        Ok(count) => sender.hear(&answers[..count]).unwrap_or_else(|no| panic!("the low side is strange: {}", no.0)),
        Err(error) if error.kind() == ErrorKind::WouldBlock => {}
        Err(error) => panic!("the way back is broken: {error}"),
    }
}

fn open(dir: &str, name: &str, mode: u32) -> std::io::Result<File> {
    let path = Path::new(dir).join(name);
    make_pipe(&path, mode)?;
    // Open for both, so that the pipe lives on when the low side goes away.
    let mut pipe = OpenOptions::new().read(true).write(true).custom_flags(O_NONBLOCK).open(&path)?;
    while pipe.read(&mut [0; 4096]).is_ok() {} // what's still in there is from an earlier life
    Ok(pipe)
~~~

<!-- edit: src/bin/high.rs -->
~~~rust
    let path = Path::new(dir).join("wire");
    make_pipe(&path, 0o640)?;
    // Open for reading, too, so that the pipe lives on when the low side goes away.
    let mut wire = OpenOptions::new().read(true).write(true).custom_flags(O_NONBLOCK).open(&path)?;
~~~
~~~rust
    let mut wire = open(dir, "wire", 0o640)?; // the group is the low side: it may read
    let mut back = open(dir, "back", 0o620)?; // and here, it may write
~~~

<!-- edit: src/bin/high.rs -->
~~~rust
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
~~~
~~~rust
    let mut sender = Sender::new(now(), factory.machines.no_readings());
    let (mut tick, mut due) = (Instant::now(), Instant::now() + every);
    loop {
        tick += TICK;
        thread::sleep(tick.saturating_duration_since(Instant::now()));
        if Instant::now() >= due {
            due += every;
            let lost = sender.lost;
            sender.add(now(), std::mem::replace(&mut *factory.newest.lock().expect("no panics"), factory.machines.no_readings()));
            if sender.lost > lost {
                println!("nobody has taken our frames for too long: {} lost by now", sender.lost);
            }
            for (why, count) in std::mem::take(&mut *factory.refused.lock().expect("no panics")) {
                println!("refused {count}: {why}");
            }
        }
        hear(&mut back, &mut sender);
        send(&mut wire, sender.frame());
~~~

<!-- edit: src/bin/low.rs -->
~~~rust
//! low LIST DIR OFFICE: takes frames from the wire and brings them to the office.
use guard::Machines;
use guard::wire::Frame;
use std::error::Error;
use std::fs::{File, read_to_string};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
~~~
~~~rust
//! low LIST DIR OFFICE: takes frames from the wire, brings them to the office, and says so with one bit.
use guard::Machines;
use guard::turns::answer_to;
use guard::wire::Frame;
use std::error::Error;
use std::fs::{File, OpenOptions, read_to_string};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::os::unix::fs::OpenOptionsExt;
~~~

<!-- edit: src/bin/low.rs -->
~~~rust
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
~~~
~~~rust
/// `delivered` is the last frame that the office has.
fn carry(machines: &Machines, dir: &Path, office: &str, delivered: &mut Option<Frame>) -> Result<(), Box<dyn Error>> {
    let mut wire = File::open(dir.join("wire"))?;
    let mut back = OpenOptions::new().write(true).custom_flags(0o4000).open(dir.join("back"))?; // O_NONBLOCK
    let length = Frame::length(machines);
    let mut bytes = vec![0; 64 * length];
    loop {
        let count = wire.read(&mut bytes)?;
        if count == 0 || count % length != 0 {
            return Err("the wire has ended".into());
        }
        // Whatever has piled up before the last frame is the same frame, or one that has arrived.
        let frame = Frame::from_bytes(&bytes[count - length..count], machines).ok_or("a strange frame")?;
        if delivered.as_ref() != Some(&frame) {
            if let Err(error) = deliver(office, &frame.text(machines)) {
                println!("{}: not yet ({error})", frame.number);
                continue;
            }
            println!("{}: delivered", frame.number);
        }
        let _ = back.write(&[answer_to(&frame)]); // if it doesn't get there, the frame comes again
        *delivered = Some(frame);
~~~

<!-- edit: src/bin/low.rs -->
~~~rust
    loop {
        if let Err(error) = carry(&machines, Path::new(dir), office) {
~~~
~~~rust
    let mut delivered = None;
    loop {
        if let Err(error) = carry(&machines, Path::new(dir), office, &mut delivered) {
~~~

Look at `open` in the high side. When it starts, it empties both pipes. There could be an answer from an earlier life in there, and it could be the right bit for the wrong frame.

And look at what the low side does with a pile of frames: it only looks at the last one. All the ones before are either the same frame, or they've arrived already. Otherwise, the high side wouldn't have gone on.

<!-- edit: tests/halves.rs -->
~~~rust
use std::process::{Child, Command, Stdio};
~~~
~~~rust
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
~~~

<!-- edit: tests/halves.rs -->
~~~rust
fn the_wire_is_for_reading_only() {
    let mut lab = Lab::new("mode");
    lab.start("high");
    let mode = std::fs::metadata(lab.dir.join("wire")).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o640, "the group may read, and that's all");
~~~
~~~rust
fn each_pipe_has_one_direction() {
    let mut lab = Lab::new("mode");
    lab.start("high");
    for (pipe, want, why) in [("wire", 0o640, "the group may only read"), ("back", 0o620, "the group may only write")] {
        let mode = std::fs::metadata(lab.dir.join(pipe)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, want, "{why}");
    }
~~~

<!-- edit: tests/halves.rs -->
~~~rust
#[test]
fn a_dead_low_side_doesnt_stop_the_factory() {
~~~
~~~rust
/// The values of press-01, in the order in which they come to the office, without those that come twice.
fn values(office: &Receiver<String>, last: &str) -> Vec<String> {
    let mut all: Vec<String> = vec![];
    wait(|| {
        let text = office.recv_timeout(Duration::from_millis(100)).ok()?;
        all.extend(text.lines().filter_map(|line| Some(line.split_once("\"value\":")?.1.trim_end_matches('}').to_string())));
        all.dedup();
        all.last().is_some_and(|value| value == last).then_some(())
    });
    all
}

/// Sends the values from..to, one for each frame. There's a frame every 200 ms, so this leaves room for a computer that stumbles.
fn send(machine: &mut TcpStream, values: std::ops::Range<u32>) {
    for value in values {
        machine.write_all(message(&value.to_string()).as_bytes()).unwrap();
        sleep(Duration::from_millis(600));
    }
}

fn numbers(range: std::ops::Range<u32>) -> Vec<String> {
    range.map(|n| format!("{n}.0")).collect()
}

#[test]
fn nothing_is_lost_while_the_low_side_is_dead() {
~~~

<!-- edit: tests/halves.rs -->
~~~rust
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
~~~rust
    send(&mut machine, 1..3);
    lab.stop("low");
    send(&mut machine, 3..7);
    lab.start("low");
    send(&mut machine, 7..9);
    assert_eq!(values(&office, "8.0"), numbers(1..9));
}

#[test]
fn an_office_can_be_rude() {
    static VISITS: AtomicU32 = AtomicU32::new(0);
    let mut lab = Lab::new("rude");
    let office = lab.open_office(|connection| {
        let answer: Vec<u8> = match VISITS.fetch_add(1, Ordering::Relaxed) {
            1 => b"no\n".into(),
            2 => vec![],                 // says nothing, and goes
            3 => vec![b'k'; 10_000_000], // floods us, until we go
            4 => {
                sleep(Duration::from_millis(1500));
                vec![]
            }
            _ => b"ok\n".into(),
        };
        connection.write_all(&answer).is_ok() && answer == b"ok\n"
    });
    lab.start("high");
    lab.start("low");
    let mut machine = TcpStream::connect(&lab.factory).unwrap();
    send(&mut machine, 1..9);
    assert_eq!(values(&office, "8.0"), numbers(1..9));
}

#[test]
fn a_strange_answer_stops_the_guard() {
    let mut lab = Lab::new("strange");
    lab.start("high");
    let mut back = std::fs::OpenOptions::new().write(true).open(lab.dir.join("back")).unwrap();
    back.write_all(b"010101").unwrap();
    sleep(Duration::from_millis(500));
    assert!(lab.children[0].1.try_wait().unwrap().is_none(), "zeros and ones are fine");
    back.write_all(b"hello, factory").unwrap();
    let status = wait(|| lab.children[0].1.try_wait().unwrap());
    assert!(!status.success());
    assert!(TcpStream::connect(&lab.factory).is_err(), "nobody listens any more");
}
~~~

<!-- run: { cargo test -q > test.out 2>&1 || { cat test.out; exit 1; }; } && grep 'test result: .* [1-9][0-9]* passed' test.out && rm test.out && cargo clippy -q --all-targets -- -D warnings -->

~~~bash
cargo test -q 2>&1 | grep 'test result: .* [1-9][0-9]* passed'
cargo clippy -q --all-targets -- -D warnings
~~~

~~~text
$ cargo test -q 2>&1 | grep 'test result: .* [1-9][0-9]* passed'
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.53s
test result: ok. 6 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 5.28s
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.22s
$ cargo clippy -q --all-targets -- -D warnings
~~~

### Step 4. An office with bad manners

<!-- edit: lab/src/main.rs -->
~~~rust
        ["office", address] => office(address),
        ["knock", ref addresses @ ..] => knock(addresses),
        ["rogue", dir] => rogue(dir),
        _ => Err("lab factory ADDRESS | office ADDRESS | knock ADDRESS... | rogue DIR".into()),
~~~
~~~rust
        ["office", address, manners] => office(address, manners),
        ["knock", ref addresses @ ..] => knock(addresses),
        ["rogue", dir] => rogue(dir),
        ["liar", dir] => liar(dir),
        _ => Err("lab factory ADDRESS | office ADDRESS MANNERS | knock ADDRESS... | rogue DIR | liar DIR".into()),
~~~

<!-- edit: lab/src/main.rs -->
~~~rust
/// Prints what comes, and says ok after each frame.
fn office(address: &str) -> Result<()> {
    for connection in TcpListener::bind(address)?.incoming() {
        let mut connection = connection?;
        for line in BufReader::new(connection.try_clone()?).lines() {
            let line = line?;
            println!("{line}");
            if line.contains("\"readings\"") {
                connection.write_all(b"ok\n")?;
~~~
~~~rust
/// Prints what comes. With good manners, it says ok after each frame. It can also be silent, or a flood.
fn office(address: &str, manners: &str) -> Result<()> {
    for connection in TcpListener::bind(address)?.incoming() {
        let mut connection = connection?;
        for line in BufReader::new(connection.try_clone()?).lines().map_while(std::result::Result::ok) {
            println!("{line}");
            if line.contains("\"readings\"") {
                let _ = match manners {
                    "good" => connection.write_all(b"ok\n"),
                    "silent" => std::io::copy(&mut connection, &mut std::io::sink()).map(drop),
                    "flood" => (0..100_000).try_for_each(|_| connection.write_all(&[b'k'; 1 << 16])),
                    _ => return Err("good, silent or flood".into()),
                };
~~~

<!-- edit: lab/src/main.rs -->
~~~rust
}

/// Everything that a program with the rights of the low side can try with the wire.
~~~
~~~rust
}

/// Answers without an end, and then something else.
fn liar(dir: &str) -> Result<()> {
    let mut back = OpenOptions::new().write(true).open(format!("{dir}/back"))?;
    let start = std::time::Instant::now();
    let mut answers = 0;
    while start.elapsed() < Duration::from_secs(3) {
        answers += back.write(&[b"01"[answers % 2]; 1000])?;
    }
    println!("{answers} answers in three seconds. Now something else");
    back.write_all(b"please open port 22")?;
    Ok(())
}

/// Everything that a program with the rights of the low side can try with the wire.
~~~

<!-- edit: lab/src/main.rs -->
~~~rust
        ("put a pipe of our own next to it", File::create(format!("{dir}/mine")).map(drop)),
~~~
~~~rust
        ("put a pipe of our own next to it", File::create(format!("{dir}/mine")).map(drop)),
        ("read the way back", File::open(format!("{dir}/back")).map(drop)),
~~~

<!-- edit: lab/src/main.rs -->
~~~rust
    if failed == 6 { Ok(()) } else { Err("there's a way back".into()) }
~~~
~~~rust
    if failed == 7 { Ok(()) } else { Err("there's a way back".into()) }
~~~

<!-- edit: lab.sh -->
~~~bash
# lab.sh up | down | office | rogue | knock: two networks, and the guard between them.
~~~
~~~bash
# lab.sh up | down | office | manners HOW | missing | rogue | liar | knock: two networks, and the guard between them.
~~~

<!-- edit: lab.sh -->
~~~bash
    docker volume rm "$lab-link" > /dev/null 2>&1 || true
~~~
~~~bash
    docker volume rm "$lab-link" > /dev/null 2>&1 || true
    rm -f "target/$lab-office.txt"
~~~

<!-- edit: lab.sh -->
~~~bash
    run office office lab office 0.0.0.0:7100
~~~
~~~bash
    run office office lab office 0.0.0.0:7100 good
~~~

<!-- edit: lab.sh -->
~~~bash
rogue) # a program in the place of the low side, with the same rights
    docker run --rm --network "$lab-office" "${locked[@]}" -v "$lab-link:/link" "$lab-lab" rogue /link
~~~
~~~bash
manners) # another office: good, silent, flood, or away
    docker logs "$lab-office" >> "target/$lab-office.txt" 2> /dev/null || true
    docker rm -f "$lab-office" > /dev/null 2>&1 || true
    more=()
    [[ $2 == away ]] || run office office lab office 0.0.0.0:7100 "$2"
    ;;
missing) # frames have numbers, so a gap is a frame that has never come
    { cat "target/$lab-office.txt" 2> /dev/null || true; docker logs "$lab-office"; } | sed -n 's/^{"frame":\([0-9]*\).*/\1/p' | sort -n | awk '
        $1 == last { twice++ } $1 > last { new++; if (last) gone += $1 - last - 1; last = $1 }
        END { print new " frames, " gone + 0 " missing, " twice + 0 " came twice" }'
    ;;
rogue | liar) # a program in the place of the low side, with the same rights
    docker run --rm --network "$lab-office" "${locked[@]}" -v "$lab-link:/link" "$lab-lab" "$1" /link
~~~

<!-- run: ./lab.sh up && sleep 3 && ./lab.sh manners away && sleep 4 && ./lab.sh manners silent && sleep 4 && ./lab.sh manners flood && sleep 3 && ./lab.sh manners good && sleep 5 && docker logs guard-low 2>&1 | sed 's/^[0-9]*: //' | uniq -c && ./lab.sh missing -->

~~~bash
./lab.sh up
sleep 3
./lab.sh manners away
sleep 4
./lab.sh manners silent
sleep 4
./lab.sh manners flood
sleep 3
./lab.sh manners good
sleep 5
docker logs guard-low 2>&1 | sed 's/^[0-9]*: //' | uniq -c
./lab.sh missing
~~~

~~~text
$ ./lab.sh up
$ sleep 3
$ ./lab.sh manners away
$ sleep 4
$ ./lab.sh manners silent
$ sleep 4
$ ./lab.sh manners flood
$ sleep 3
$ ./lab.sh manners good
$ sleep 5
$ docker logs guard-low 2>&1 | sed 's/^[0-9]*: //' | uniq -c
      5 delivered
      1 not yet (failed to lookup address information: Try again)
      2 not yet (Resource temporarily unavailable (os error 11))
      1 not yet (failed to fill whole buffer)
      1 not yet (Connection refused (os error 111))
      1 not yet (connection timed out)
     27 not yet (the office says something else than ok)
     18 delivered
$ ./lab.sh missing
23 frames, 0 missing, 29 came twice
~~~

The office was away, then it didn't answer, then it sent 64 kilobytes at a time without an end. The low side has read three bytes of that and hung up. And when the office came back, everything was there. Many frames came twice: the rude offices had them, but they never said "ok". They have the same number, so an office can see that. Core 07 calls this "at least once".

### Step 5. A liar

And now the low side itself. It sends answers as fast as it can. Then it sends something else:

<!-- run: ./lab.sh rogue && ./lab.sh liar && sleep 1 && docker ps -a --filter name=guard-high --format '{{.Names}}: {{.Status}}' && docker logs guard-high 2>&1 | grep -A1 panicked -->

~~~bash
./lab.sh rogue
./lab.sh liar
sleep 1
docker ps -a --filter name=guard-high --format '{{.Names}}: {{.Status}}'
docker logs guard-high 2>&1 | grep -A1 panicked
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
read the way back: Permission denied (os error 13)
$ ./lab.sh liar
1981000 answers in three seconds. Now something else
$ sleep 1
$ docker ps -a --filter name=guard-high --format '{{.Names}}: {{.Status}}'
guard-high: Exited (139) 1 second ago
$ docker logs guard-high 2>&1 | grep -A1 panicked
thread 'main' (1) panicked at src/bin/high.rs:83:73:
the low side is strange: an answer that's neither 0 nor 1
~~~

Two million answers, and nothing happened. Then one sentence, and the guard is gone. Is that good? **Think before you read on.**

Somebody who has the low side can stop the readings. But they could do that anyway: they only have to switch the low side off. So we lose nothing by stopping. And we gain something: a guard that stands still, with a reason in its log, is noticed within minutes. One that goes on quietly isn't.

<!-- run: ./lab.sh down -->

~~~bash
./lab.sh down
~~~

## Break it

What if the turn stays the same? The code is shorter then:

<!-- run: set -o pipefail && cp src/turns.rs target/turns.rs && sed -i 's/turn: !self.now.turn/turn: self.now.turn/' src/turns.rs && { cargo test -q --test turns 2>&1 | grep -A1 'panicked\|left:' | cut -c1-110 | head -5 || true; } && cp target/turns.rs src/turns.rs && touch src/turns.rs -->

~~~bash
cp src/turns.rs target/turns.rs
sed -i 's/turn: !self.now.turn/turn: self.now.turn/' src/turns.rs
cargo test -q --test turns 2>&1 | grep -A1 'panicked\|left:' | cut -c1-110 | head -5 || true
cp target/turns.rs src/turns.rs && touch src/turns.rs
~~~

~~~text
$ cp src/turns.rs target/turns.rs
$ sed -i 's/turn: !self.now.turn/turn: self.now.turn/' src/turns.rs
$ cargo test -q --test turns 2>&1 | grep -A1 'panicked\|left:' | cut -c1-110 | head -5 || true
thread 'every_frame_arrives_in_order' (4053461) panicked at tests/turns.rs:57:9:
assertion `left == right` failed: seed 1
  left: [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28
 right: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
$ cp target/turns.rs src/turns.rs && touch src/turns.rs
~~~

Now an old answer counts for a new frame. The frame is gone, and *nobody has noticed*: no error, no line in a log. On your machine, with everything running well, it could take weeks until it happens. The dice found it in the first round.

## Check it

1. With one bit back every tenth of a second, what can somebody in the office tell a machine in the factory?
2. Why does the high side read *all* answers in the pipe, and not just one per tick?
3. The high side is started again. What's lost? How would you repair that, and what would it cost?
4. The guard stops when it gets a strange answer. So the office can tell the factory something after all, once. What?

<details><summary>Answers</summary>

1. Nothing, as long as the high side is itself: the bit ends there. No line of `high` tells a machine anything about it. If somebody has *both*, the high side and the low side, it's ten bits a second at most.
2. The low side could have filled the pipe with two million answers. If we read one every tenth of a second, the right one would come after two days.
3. The queue, because it's in memory. You could write it to a disk. Then the guard has a disk with the factory's readings on it, that can be full, slow, broken or stolen. Decide that with the people who need the readings.
4. "I'm here." The guard's port closes, and a machine can see that. It's one bit, once, and then a human comes. Write it into your design as a leftover risk.

</details>

**Explain it:** To somebody from the factory who says: "You promised that nothing comes back!"

Commit your work.

**Read.** [A note on reliable full-duplex transmission over half-duplex links](https://doi.org/10.1145/362946.362970), by Bartlett, Scantlebury and Wilkinson, 1969. Two pages.
