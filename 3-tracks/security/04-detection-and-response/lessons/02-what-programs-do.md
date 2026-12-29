# 02 What programs do

## The problem

"Somebody has started `cat`." So what? People start `cat` all day. It gets interesting if you know that it was started by a web server, that it opened `/etc/shadow`, and that the same web server then connected to an address that nobody knows.

One event says next to nothing. You need more kinds of them, and you need to know how they belong together.

## The mental model

- **Three questions cover most of it:** what did it *start*, what did it *open*, where did it *connect*?
- **A process has a parent.** That's how you get from `cat` back to the web server.
- **A pid isn't a name.** It's a number that's used again. A pid together with the moment when the process began is a name.
- **A sensor that's too slow loses events.** That will happen. The question is only whether it *tells* you.

## The pattern

Hang yourself in at a few places. Send the same event from all of them. Remember who was born from whom. And count what you've lost.

## Build it

### Step 1. One event for everything

<!-- file: kernel/src/event.rs -->
~~~rust
//! What the kernel's half tells the other half. Both compile this file, so they always agree.

pub const EXEC: u32 = 1;
pub const OPEN: u32 = 2;
pub const CONNECT: u32 = 3;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Event {
    pub time: u64,  // nanoseconds since the machine has started
    pub start: u64, // when this process began. With the pid, that's a name that's never used twice
    pub kind: u32,
    pub pid: u32,
    pub parent: u32,
    pub uid: u32,
    pub name: [u8; 16],  // of the program that asks
    pub what: [u8; 128], // a path, or an address as the kernel keeps it
}
~~~

<!-- file: kernel/src/main.rs -->
~~~rust
//! Runs inside the kernel, at four places: a new process, and a program that starts, opens a file or connects.
#![no_std]
#![no_main]
#![allow(static_mut_refs)]

mod event;

use aya_ebpf::EbpfContext;
use aya_ebpf::helpers::{bpf_get_current_comm, bpf_get_current_pid_tgid, bpf_get_current_uid_gid, bpf_ktime_get_boot_ns};
use aya_ebpf::helpers::{bpf_probe_read_user_buf, bpf_probe_read_user_str_bytes};
use aya_ebpf::macros::{map, tracepoint};
use aya_ebpf::maps::{LruHashMap, PerCpuArray, RingBuf};
use aya_ebpf::programs::TracePointContext;
use event::{CONNECT, EXEC, Event, OPEN};

#[repr(C)]
#[derive(Clone, Copy)]
struct Process {
    start: u64,
    parent: u32,
    unused: u32,
}

#[map]
static EVENTS: RingBuf = RingBuf::with_byte_size(256 * 1024, 0);
#[map]
static PROCESSES: LruHashMap<u32, Process> = LruHashMap::with_max_entries(16384, 0);
#[map]
static LOST: PerCpuArray<u64> = PerCpuArray::with_max_entries(1, 0);

/// report makes an event, lets the caller fill in what it's about, and sends it.
#[inline(always)]
fn report(kind: u32, fill: impl FnOnce(&mut [u8; 128])) -> u32 {
    let Some(mut place) = EVENTS.reserve::<Event>(0) else {
        if let Some(lost) = LOST.get_ptr_mut(0) {
            unsafe { *lost += 1 }
        }
        return 0;
    };
    let event = place.as_mut_ptr();
    let pid = (bpf_get_current_pid_tgid() >> 32) as u32;
    unsafe {
        event.write_bytes(0, 1); // or old memory of the kernel goes out with it
        (*event).time = bpf_ktime_get_boot_ns();
        (*event).kind = kind;
        (*event).pid = pid;
        (*event).uid = bpf_get_current_uid_gid() as u32;
        (*event).name = bpf_get_current_comm().unwrap_or_default();
        if let Some(process) = PROCESSES.get(&pid) {
            (*event).start = process.start;
            (*event).parent = process.parent;
        }
        fill(&mut (*event).what);
    }
    place.submit(0);
    0
}

/// The places of the arguments are in /sys/kernel/tracing/events/syscalls/NAME/format.
#[inline(always)]
fn path(ctx: &TracePointContext, place: usize, kind: u32) -> u32 {
    report(kind, |what| unsafe {
        if let Ok(path) = ctx.read_at::<*const u8>(place) {
            let _ = bpf_probe_read_user_str_bytes(path, what);
        }
    })
}

#[tracepoint(category = "syscalls", name = "sys_enter_execve")]
pub fn exec(ctx: TracePointContext) -> u32 {
    path(&ctx, 16, EXEC)
}

#[tracepoint(category = "syscalls", name = "sys_enter_openat")]
pub fn open(ctx: TracePointContext) -> u32 {
    path(&ctx, 24, OPEN)
}

#[tracepoint(category = "syscalls", name = "sys_enter_connect")]
pub fn connect(ctx: TracePointContext) -> u32 {
    report(CONNECT, |what| unsafe {
        let (Ok(address), Ok(length)) = (ctx.read_at::<*const u8>(24), ctx.read_at::<u64>(32)) else { return };
        let length = if length > 28 { 28 } else { length as usize }; // an IPv6 address has 28 bytes, and nothing we know has more
        if let Some(part) = what.get_mut(..length) {
            let _ = bpf_probe_read_user_buf(address, part);
        }
    })
}

/// The one who asks for a new process is its parent. Threads come this way, too, and they aren't processes.
#[tracepoint(category = "task", name = "task_newtask")]
pub fn begin(ctx: TracePointContext) -> u32 {
    const CLONE_THREAD: u64 = 0x10000;
    let (Ok(pid), Ok(flags)) = (unsafe { ctx.read_at::<u32>(8) }, unsafe { ctx.read_at::<u64>(32) }) else { return 0 };
    if flags & CLONE_THREAD == 0 {
        let process = Process { start: unsafe { bpf_ktime_get_boot_ns() }, parent: ctx.tgid(), unused: 0 };
        let _ = PROCESSES.insert(&pid, &process, 0);
    }
    0
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

#[unsafe(link_section = "license")]
#[unsafe(no_mangle)]
static LICENSE: [u8; 13] = *b"Dual MIT/GPL\0"; // the kernel lends some of its functions only to free software
~~~

- `report` is the same for all kinds. Only the last field differs, and each kind fills it in itself.
- `begin` runs at the birth of a process, and notes its parent and the time in a *map*. That's memory that stays between two calls. It's of the kind `LRU`: when it's full, the oldest entry goes. So a machine with many processes can't fill it up.
- `LOST` has one counter for each processor. With a single one, two processors could add at the same moment, and one of the two would be forgotten. That would be a pity, just here.
- Look at `get_mut(..length)`. You've made sure that `length` is at most 28, and the verifier follows your calculation. Without the line before, it wouldn't let you copy.

### Step 2. The other half

<!-- file: sensor/src/main.rs -->
~~~rust
//! sensor [--quiet] COMMAND...: watches the machine while the command runs, and prints what it sees.
#[path = "../../kernel/src/event.rs"]
mod event;

use aya::Ebpf;
use aya::maps::{PerCpuArray, RingBuf};
use aya::programs::TracePoint;
use event::{CONNECT, EXEC, Event, OPEN};
use std::error::Error;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::process::Command;
use std::time::Duration;

const PROGRAMS: [(&str, &str, &str); 4] = [
    ("begin", "task", "task_newtask"),
    ("exec", "syscalls", "sys_enter_execve"),
    ("open", "syscalls", "sys_enter_openat"),
    ("connect", "syscalls", "sys_enter_connect"),
];

fn text(bytes: &[u8]) -> String {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[..end]).into_owned()
}

/// address reads what the kernel calls a sockaddr: two bytes for the family, two for the port, and then it depends.
fn address(b: &[u8; 128]) -> String {
    let port = u16::from_be_bytes([b[2], b[3]]);
    match u16::from_ne_bytes([b[0], b[1]]) {
        1 => format!("unix:{}", text(&b[2..])),
        2 => format!("{}:{port}", Ipv4Addr::new(b[4], b[5], b[6], b[7])),
        10 => format!("[{}]:{port}", Ipv6Addr::from(<[u8; 16]>::try_from(&b[8..24]).unwrap())),
        family => format!("family {family}"),
    }
}

fn line(e: &Event) -> String {
    let what = match e.kind {
        EXEC => format!("exec    {}", text(&e.what)),
        OPEN => format!("open    {}", text(&e.what)),
        CONNECT => format!("connect {}", address(&e.what)),
        other => format!("what's kind {other}?"),
    };
    format!("{:>7.3} s  {:>4} <- {:<4} uid {:<4} {:<10} {what}", e.time as f64 / 1e9, e.parent, e.pid, e.uid, text(&e.name))
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut command: Vec<String> = std::env::args().skip(1).collect();
    let quiet = command[0] == "--quiet";
    if quiet {
        command.remove(0);
    }
    let mut kernel = Ebpf::load_file("/lab/kernel.o")?;
    for (name, category, event) in PROGRAMS {
        let program: &mut TracePoint = kernel.program_mut(name).ok_or(name)?.try_into()?;
        program.load()?;
        program.attach(category, event)?;
    }
    let lost: PerCpuArray<_, u64> = PerCpuArray::try_from(kernel.take_map("LOST").ok_or("no map LOST")?)?;
    let mut events = RingBuf::try_from(kernel.take_map("EVENTS").ok_or("no map EVENTS")?)?;

    let mut child = Command::new(&command[0]).args(&command[1..]).spawn()?;
    let (mut seen, mut over) = (0u64, false);
    loop {
        while let Some(bytes) = events.next() {
            assert_eq!(bytes.len(), size_of::<Event>());
            // The kernel wrote these bytes from the same struct, and every pattern of bits is allowed in it.
            let event: Event = unsafe { std::ptr::read_unaligned(bytes.as_ptr().cast()) };
            seen += 1;
            if !quiet {
                println!("{}", line(&event));
            }
        }
        if over {
            break;
        }
        over = child.try_wait()?.is_some(); // then look once more
        std::thread::sleep(Duration::from_millis(5));
    }
    println!("{seen} events, {} lost", lost.get(&0, 0)?.iter().sum::<u64>());
    Ok(())
}
~~~

### Step 3. Somebody who does things on purpose

To test a sensor, you need to know what it *should* have seen. So here's a program that does one thing at a time, on request:

<!-- file: Cargo.toml -->
~~~toml
[workspace]
members = ["actor", "sensor"]
exclude = ["kernel"]
resolver = "3"

[profile.release]
panic = "abort"
strip = true
~~~

<!-- file: actor/Cargo.toml -->
~~~toml
[package]
name = "actor"
version = "0.1.0"
edition = "2024"

[dependencies]
~~~

<!-- file: actor/src/main.rs -->
~~~rust
//! actor WHAT: does one thing, so that you know what the sensor should have seen.
use std::fs::File;
use std::net::TcpStream;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    match words[..] {
        ["storm", n] => {
            // Two threads open a file, again and again.
            let n: usize = n.parse().unwrap();
            std::thread::scope(|s| {
                for _ in 0..2 {
                    s.spawn(|| (0..n / 2).for_each(|_| drop(File::open("/etc/passwd").unwrap())));
                }
            });
        }
        ["connect", address] => println!("actor: {:?}", TcpStream::connect(address).map(drop).map_err(|e| e.kind())),
        _ => panic!("actor storm N | connect ADDRESS"),
    }
}
~~~

<!-- file: guest/second.sh -->
~~~bash
nc -l -p 8080 127.0.0.1 > /dev/null &
sensor sh -c 'su ada -c "/bin/cat /etc/shadow; actor connect 127.0.0.1:8080; actor connect [::1]:443"'
sensor --quiet actor storm 200000
~~~

<!-- run: ./build.sh && ./vm.sh guest/second.sh bin/kernel.o bin/sensor bin/actor -->

~~~bash
./build.sh
./vm.sh guest/second.sh bin/kernel.o bin/sensor bin/actor
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/second.sh bin/kernel.o bin/sensor bin/actor
  0.961 s    94 <- 95   uid 0    sensor     exec    /lab/sh
  0.961 s    94 <- 95   uid 0    sensor     exec    /bin/sh
  0.967 s    94 <- 95   uid 0    sh         open    /etc/ld.so.cache
  0.967 s    94 <- 95   uid 0    sh         open    /lib/x86_64-linux-gnu/glibc-hwcaps/x86-64-v3/libc.so.6
  0.967 s    94 <- 95   uid 0    sh         open    /lib/x86_64-linux-gnu/glibc-hwcaps/x86-64-v2/libc.so.6
  0.967 s    94 <- 95   uid 0    sh         open    /lib/x86_64-linux-gnu/libc.so.6
  0.988 s    95 <- 96   uid 0    sh         exec    /bin/su
  0.990 s    95 <- 96   uid 0    su         open    /dev/
  0.990 s    95 <- 96   uid 0    su         open    /dev/
  0.990 s    95 <- 96   uid 0    su         open    /proc/self/loginuid
  0.990 s    95 <- 96   uid 0    su         open    /dev/
  0.990 s    95 <- 96   uid 0    su         open    /dev/
  0.991 s    95 <- 96   uid 0    su         open    /etc/passwd
  0.991 s    95 <- 96   uid 0    su         open    /etc/passwd
  0.991 s    95 <- 96   uid 0    su         open    /etc/localtime
  0.991 s    95 <- 96   uid 0    su         connect unix:/dev/log
  0.991 s    95 <- 96   uid 0    su         open    /etc/group
  0.991 s    95 <- 96   uid 1000 su         exec    /bin/sh
  0.992 s    95 <- 96   uid 1000 sh         open    /etc/ld.so.cache
  0.992 s    95 <- 96   uid 1000 sh         open    /lib/x86_64-linux-gnu/glibc-hwcaps/x86-64-v3/libc.so.6
  0.992 s    95 <- 96   uid 1000 sh         open    /lib/x86_64-linux-gnu/glibc-hwcaps/x86-64-v2/libc.so.6
  0.992 s    95 <- 96   uid 1000 sh         open    /lib/x86_64-linux-gnu/libc.so.6
cat: can't open '/etc/shadow': Permission denied
  1.076 s    96 <- 97   uid 1000 sh         exec    /bin/cat
  1.078 s    96 <- 97   uid 1000 cat        open    /etc/shadow
actor: Ok(())
  1.091 s    96 <- 98   uid 1000 sh         exec    /lab/actor
  1.092 s    96 <- 98   uid 1000 actor      connect 127.0.0.1:8080
actor: Err(ConnectionRefused)
  1.106 s    95 <- 96   uid 1000 sh         open    .
  1.107 s    96 <- 99   uid 1000 sh         exec    /lab/actor
  1.107 s    96 <- 99   uid 1000 actor      connect [::1]:443
29 events, 0 lost
1 events, 0 lost
~~~

Read it from the bottom of the scene to the top, starting at `/etc/shadow`. It's opened by `cat`, whose parent is the shell of user 1000. That process was `su` a moment ago. It's a story now, and no longer a list.

`cat` wasn't allowed to read the file, by the way. You see the try, and that's worth a lot: honest programs rarely ask for this file.

## Break it

Now look at the last line. The actor opened a file **200,000 times**. Your sensor has seen one event, and that was the start of the actor itself. "0 lost."

Is the sensor too slow? No, then it would've counted. It has never been asked. There's more than one system call that opens a file. `openat` is the usual one. The actor is linked with another C library, and that one still uses the older `open`.

**So "nothing seen" and "nothing happened" look exactly alike.** Remember this feeling, because it's the subject of the next lesson. For now, add the older call:

<!-- edit: sensor/src/main.rs -->
~~~rust
const PROGRAMS: [(&str, &str, &str); 4] = [
    ("begin", "task", "task_newtask"),
    ("exec", "syscalls", "sys_enter_execve"),
    ("open", "syscalls", "sys_enter_openat"),
~~~
~~~rust
const PROGRAMS: [(&str, &str, &str); 5] = [
    ("begin", "task", "task_newtask"),
    ("exec", "syscalls", "sys_enter_execve"),
    ("open", "syscalls", "sys_enter_openat"),
    ("open_old", "syscalls", "sys_enter_open"),
~~~

And in the kernel:

<!-- edit: kernel/src/main.rs -->
~~~rust
#[tracepoint(category = "syscalls", name = "sys_enter_connect")]
~~~
~~~rust
/// The older call for the same thing. The C library decides which of them a program uses.
#[tracepoint(category = "syscalls", name = "sys_enter_open")]
pub fn open_old(ctx: TracePointContext) -> u32 {
    path(&ctx, 16, OPEN)
}

#[tracepoint(category = "syscalls", name = "sys_enter_connect")]
~~~

<!-- file: guest/storm.sh -->
~~~bash
sensor --quiet actor storm 200000
sensor --quiet actor storm 20000
sensor --quiet actor storm 2000
~~~

<!-- run: ./build.sh && ./vm.sh guest/storm.sh bin/kernel.o bin/sensor bin/actor -->

~~~bash
./build.sh
./vm.sh guest/storm.sh bin/kernel.o bin/sensor bin/actor
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/storm.sh bin/kernel.o bin/sensor bin/actor
190918 events, 9084 lost
20002 events, 0 lost
1957 events, 45 lost
~~~

Now the sensor sees them, and it's too slow. But this time you *know*. Add up the two numbers in a line: they're the number of files plus the starts of the actor. Nothing is missing without being counted.

The buffer has 256 KB. That's room for about 1,300 events, and the other half sleeps for 5 ms between two looks. Give it more room:

<!-- run: sed -i 's/with_byte_size(256 \* 1024, 0)/with_byte_size(4 * 1024 * 1024, 0)/' kernel/src/main.rs && ./build.sh && ./vm.sh guest/storm.sh bin/kernel.o bin/sensor bin/actor -->

~~~bash
sed -i 's/with_byte_size(256 \* 1024, 0)/with_byte_size(4 * 1024 * 1024, 0)/' kernel/src/main.rs
./build.sh
./vm.sh guest/storm.sh bin/kernel.o bin/sensor bin/actor
~~~

~~~text
$ sed -i 's/with_byte_size(256 \* 1024, 0)/with_byte_size(4 * 1024 * 1024, 0)/' kernel/src/main.rs
$ ./build.sh
$ ./vm.sh guest/storm.sh bin/kernel.o bin/sensor bin/actor
200002 events, 0 lost
20002 events, 0 lost
2002 events, 0 lost
~~~

That's enough for this storm, on this machine. It isn't a solution for ever: an attacker can make a larger storm, and do something quiet in the middle of it. That's why the number of lost events is an alarm in itself. You'll build it in lesson 05.

## Check it

1. A process with pid 4711 opens a file, ends, and an hour later another process gets 4711. Which field tells the two apart?
2. The map of processes is empty when the sensor starts. What do you see of a program that was already running?
3. Why does the kernel's half not wait until there's room in the buffer again?

<details><summary>Answers</summary>

1. `start`. Two processes can't have the same pid at the same time, so the pair of pid and start is never used twice, until the machine starts again.
2. Its events come, but with `parent` 0 and `start` 0. Its children are complete. So a sensor should start as early as possible. In real life, it also reads `/proc` once at the beginning, to fill in what's already there.
3. It runs in the middle of another program's system call. If it waited, then the whole machine would wait for your sensor. Losing events is bad. Stopping the shop because of a full buffer is worse. There are places where people decide the other way round, but then it must be a decision.

</details>

**Explain it:** Why do three kinds of events tell you more than one? Why did the sensor say "0 lost" when it had missed 200,000? What's the difference between losing an event and never seeing it?

**Read.** The man page [*syscalls(2)*](https://man7.org/linux/man-pages/man2/syscalls.2.html). Look for the calls whose names contain "open" or "exec". Which of them does your sensor watch? Write down the others before you begin the next lesson.
