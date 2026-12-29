# 03 What your sensor misses

## The problem

Your sensor missed 200,000 opened files, because a program used an older system call. You found out by accident. How many more ways are there? An attacker doesn't have to know your sensor to slip past it. It's enough that their tool happens to use one of the ways that you didn't think of.

People often buy a sensor, see a lot of events, and believe that they see *everything*. Nobody has measured it. You will.

## The mental model

- **Coverage is a fraction.** Below the line are all the ways to do a thing. Above it are the ways that you see. If you don't know the lower number, you know nothing.
- **A system call is a door. There are many doors to the same room.** `open`, `openat`, `openat2`, and one where you don't knock at all: `io_uring` hands jobs to the kernel through shared memory.
- **What the program says and what it means are different things.** `way-link` may point to something else. `../x` depends on where you stand. A system call shows you the *words*.
- **Behind all doors, there's one place where the kernel decides.** That's where its security modules (LSM) are asked: "may this process open this file?" It has a file there, and no longer a name.

## The pattern

Make a list of all ways. Go each of them once, with a name of its own. See which names arrive. Then move the sensor to the place where the ways come together, and measure again.

## Build it

### Step 1. All the ways

<!-- file: actor/Cargo.toml -->
~~~toml
[package]
name = "actor"
version = "0.1.0"
edition = "2024"

[dependencies]
io-uring = "0.7"
libc = "0.2"
~~~

<!-- file: actor/src/ways.rs -->
~~~rust
//! Every way that we know to start a program, to open a file and to connect. Each leaves a name of its own.
use io_uring::{IoUring, opcode, squeue, types};
use std::ffi::CString;
use std::fs;
use std::io::{Error, Result};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::symlink;
use std::process::Command;

fn c(text: &str) -> CString {
    CString::new(text).unwrap()
}

/// Turns the answer of a system call into a result, and closes what it has opened.
fn opened(answer: i64) -> Result<()> {
    if answer < 0 {
        return Err(Error::last_os_error());
    }
    drop(unsafe { OwnedFd::from_raw_fd(answer as i32) });
    Ok(())
}

/// in_child runs a call that never comes back if it works.
fn in_child(call: impl FnOnce() -> i64) -> Result<()> {
    unsafe {
        let pid = libc::fork();
        if pid == 0 {
            call();
            libc::_exit(127);
        }
        let mut status = 0;
        libc::waitpid(pid, &mut status, 0);
        if status == 0 { Ok(()) } else { Err(Error::other(format!("status {status}"))) }
    }
}

fn execveat(fd: i32, path: &str, flags: i32) -> i64 {
    let (path, arg) = (c(path), c("run-"));
    let (args, none) = ([arg.as_ptr(), std::ptr::null()], [std::ptr::null::<libc::c_char>()]);
    unsafe { libc::syscall(libc::SYS_execveat, fd, path.as_ptr(), args.as_ptr(), none.as_ptr(), flags) }
}

/// ring hands one job to the kernel without a system call of its own for it.
fn ring(job: squeue::Entry) -> Result<i32> {
    let mut ring = IoUring::new(2)?;
    unsafe { ring.submission().push(&job).map_err(Error::other)? };
    ring.submit_and_wait(1)?;
    let answer = ring.completion().next().unwrap().result();
    if answer < 0 { Err(Error::from_raw_os_error(-answer)) } else { Ok(answer) }
}

fn sockaddr(port: u16) -> libc::sockaddr_in {
    libc::sockaddr_in { sin_family: 2, sin_port: port.to_be(), sin_addr: libc::in_addr { s_addr: u32::from_ne_bytes([127, 0, 0, 1]) }, sin_zero: [0; 8] }
}

pub fn all() {
    let me = fs::read("/proc/self/exe").unwrap();
    for name in ["execve", "execveat", "descriptor"] {
        fs::copy("/proc/self/exe", format!("/tmp/run-{name}")).unwrap();
    }
    fs::write("/tmp/run-script", "#!/tmp/run-execve\n").unwrap();
    Command::new("/bin/chmod").args(["755", "/tmp/run-script"]).status().unwrap();
    for name in ["open", "openat", "openat2", "relative", "target", "ring"] {
        fs::write(format!("/tmp/way-{name}"), "x").unwrap();
    }
    symlink("/tmp/way-target", "/tmp/way-link").unwrap();
    std::env::set_current_dir("/tmp").unwrap();
    let listeners: Vec<TcpListener> = [9001, 9002].map(|port| TcpListener::bind(("127.0.0.1", port)).unwrap()).into();
    let here = libc::AT_FDCWD;
    fs::write("/tmp/begin", "").unwrap(); // all before this was only preparation

    let did = |name: &str, result: Result<()>| println!("did {name}: {}", result.map_or_else(|e| e.to_string(), |_| "ok".into()));
    did("exec execve", Command::new("/tmp/run-execve").status().map(drop));
    did("exec execveat", in_child(|| execveat(here, "/tmp/run-execveat", 0)));
    did("exec descriptor", in_child(|| {
        let file = fs::File::open("/tmp/run-descriptor").unwrap();
        execveat(file.as_raw_fd(), "", libc::AT_EMPTY_PATH)
    }));
    did("exec script", Command::new("/tmp/run-script").status().map(drop));
    did("exec memory", in_child(|| {
        let fd = unsafe { libc::memfd_create(c("run-memory").as_ptr(), 0) };
        fs::write(format!("/proc/self/fd/{fd}"), &me).unwrap();
        execveat(fd, "", libc::AT_EMPTY_PATH)
    }));

    let path = c("/tmp/way-open");
    did("open open", opened(unsafe { libc::syscall(libc::SYS_open, path.as_ptr(), 0) }));
    let path = c("/tmp/way-openat");
    did("open openat", opened(unsafe { libc::syscall(libc::SYS_openat, here, path.as_ptr(), 0) }));
    let (path, how) = (c("/tmp/way-openat2"), [0u64; 3]); // flags, mode, resolve
    did("open openat2", opened(unsafe { libc::syscall(libc::SYS_openat2, here, path.as_ptr(), how.as_ptr(), 24) }));
    did("open relative", fs::File::open("way-relative").map(drop));
    did("open link", fs::File::open("/tmp/way-link").map(drop));
    let path = c("/tmp/way-ring");
    did("open ring", ring(opcode::OpenAt::new(types::Fd(here), path.as_ptr()).build()).and_then(|fd| opened(fd.into())));

    did("connect connect", TcpStream::connect(("127.0.0.1", 9001)).map(drop));
    let (address, socket) = (sockaddr(9002), unsafe { libc::socket(2, 1, 0) });
    did("connect ring", ring(opcode::Connect::new(types::Fd(socket), (&raw const address).cast(), 16).build()).map(drop));
    did("connect datagram", UdpSocket::bind("127.0.0.1:0").and_then(|s| s.send_to(b"x", "127.0.0.1:9003")).map(drop));
    drop(listeners);
}
~~~

<!-- edit: actor/src/main.rs -->
~~~rust
//! actor WHAT: does one thing, so that you know what the sensor should have seen.
use std::fs::File;
~~~
~~~rust
//! actor WHAT: does one thing, so that you know what the sensor should have seen.
mod ways;

use std::fs::File;
~~~

<!-- edit: actor/src/main.rs -->
~~~rust
fn main() {
~~~
~~~rust
fn main() {
    if std::env::args().next().is_some_and(|name| name.contains("run-")) {
        return; // it was started under another name, and that's all it had to do
    }
~~~

<!-- edit: actor/src/main.rs -->
~~~rust
        _ => panic!("actor storm N | connect ADDRESS"),
~~~
~~~rust
        ["ways"] => ways::all(),
        _ => panic!("actor storm N | connect ADDRESS | ways"),
~~~

Fourteen ways, and each leaves a path or a port that nobody else uses. `exec memory` starts a program that was never a file: `memfd_create` makes something like a file in memory only. Installers do that sometimes, and so do attackers who don't want to leave anything on the disk.

<!-- file: guest/ways.sh -->
~~~bash
sensor actor ways > out/seen
~~~

<!-- file: coverage.py -->
~~~python
"""coverage.py: which of the actor's ways has the sensor seen, and has it named the right thing?"""
import re
import sys
from pathlib import Path

EXPECT = {
    "exec execve": "/tmp/run-execve",
    "exec execveat": "/tmp/run-execveat",
    "exec descriptor": "/tmp/run-descriptor",
    "exec script": "/tmp/run-script",
    "exec memory": "run-memory",
    "open open": "/tmp/way-open",
    "open openat": "/tmp/way-openat",
    "open openat2": "/tmp/way-openat2",
    "open relative": "/tmp/way-relative",
    "open link": "/tmp/way-target",
    "open ring": "/tmp/way-ring",
    "connect connect": "127.0.0.1:9001",
    "connect ring": "127.0.0.1:9002",
    "connect datagram": "127.0.0.1:9003",
}
text = Path("out/seen").read_text()
seen = [tuple(m) for m in re.findall(r"^ +[\d.]+ s .* (exec|open|connect) +(\S.*)$", text, re.M)]
seen = seen[seen.index(("open", "/tmp/begin")) + 1 :]  # what comes before is only preparation
missed = 0
for way, thing in EXPECT.items():
    did = re.search(rf"did {way}: (.*)", text)
    if not did or did[1] != "ok":
        sys.exit(f"{way} didn't work, so it says nothing: {did and did[1]}")
    kind = way.split()[0]
    named = [what for k, what in seen if k == kind and (what == thing or way == "exec memory" and thing in what)]
    missed += not named
    print(f"{'seen  ' if named else 'MISSED'}  {way:<18}{named[-1] if named else ''}")
print(f"{len(EXPECT) - missed} of {len(EXPECT)}")
sys.exit(missed > 0)
~~~

Two details keep this honest. If a way didn't work, the program stops: a way that nobody has gone can't be missed. And it only counts what comes after `/tmp/begin`, or else the actor's own preparations would look like hits.

<!-- run: ./build.sh && ./vm.sh guest/ways.sh bin/kernel.o bin/sensor bin/actor && { python3 coverage.py || echo "exit $?"; } -->

~~~bash
./build.sh
./vm.sh guest/ways.sh bin/kernel.o bin/sensor bin/actor
python3 coverage.py || echo "exit $?"
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/ways.sh bin/kernel.o bin/sensor bin/actor
$ python3 coverage.py || echo "exit $?"
seen    exec execve       /tmp/run-execve
MISSED  exec execveat
MISSED  exec descriptor
seen    exec script       /tmp/run-script
MISSED  exec memory
seen    open open         /tmp/way-open
seen    open openat       /tmp/way-openat
MISSED  open openat2
MISSED  open relative
MISSED  open link
MISSED  open ring
seen    connect connect   127.0.0.1:9001
MISSED  connect ring
MISSED  connect datagram
5 of 14
exit 1
~~~

Five of fourteen. And three of the missed ones are worth a second look. `relative` and `link` *did* make an event. But the event says `way-relative`, without a directory, and `way-link`, which is only a sign that points to the real file. A rule that looks for `/etc/shadow` would've been silent both times.

### Step 2. The place where the kernel decides

A program for a security hook gets the kernel's own objects: a `struct file`, and not a name. But where in this struct is the path? That differs from kernel to kernel. Luckily, the kernel carries a description of itself, called BTF:

<!-- file: sensor/src/btf.rs -->
~~~rust
//! The kernel describes its own structs in /sys/kernel/btf/vmlinux. This finds the place of a field in one of them.
use std::error::Error;

const STRUCT: usize = 4;
const UNION: usize = 5;

struct Types<'a> {
    btf: &'a [u8],
    names: usize,
    at: Vec<usize>, // where each type begins; the first one, "void", isn't written down
}

impl<'a> Types<'a> {
    fn number(&self, at: usize) -> usize {
        u32::from_le_bytes(self.btf[at..at + 4].try_into().unwrap()) as usize
    }

    fn name(&self, at: usize) -> &'a [u8] {
        self.btf[self.names + self.number(at)..].split(|&b| b == 0).next().unwrap()
    }

    fn read(btf: &'a [u8]) -> Self {
        let mut types = Types { btf, names: 0, at: vec![0] };
        let header = types.number(4);
        types.names = header + types.number(16);
        let mut at = header + types.number(8);
        let end = at + types.number(12);
        while at < end {
            types.at.push(at);
            let info = types.number(at + 4);
            let count = info & 0xffff;
            at += 12 + match info >> 24 & 0x1f {
                1 | 14 | 17 => 4,                   // a number, a variable, a tag
                3 => 12,                            // an array
                STRUCT | UNION | 15 | 19 => 12 * count, // the last two: a section, an enum with 64 bits
                6 | 13 => 8 * count,                // an enum, the parameters of a function
                _ => 0,
            };
        }
        types
    }

    /// find looks in a struct, and in the parts of it that have no name of their own. It answers in bits.
    fn find(&self, at: usize, field: &[u8]) -> Option<usize> {
        let info = self.number(at + 4);
        if !matches!(info >> 24 & 0x1f, STRUCT | UNION) {
            return None;
        }
        (0..info & 0xffff).map(|n| at + 12 + 12 * n).find_map(|member| {
            let place = self.number(member + 8) & if info >> 31 == 1 { 0xff_ffff } else { usize::MAX };
            match self.name(member) {
                name if name == field => Some(place),
                b"" => self.find(self.at[self.number(member + 4)], field).map(|inside| place + inside),
                _ => None,
            }
        })
    }
}

pub fn place(btf: &[u8], wanted: &str, field: &str) -> Result<u64, Box<dyn Error>> {
    let types = Types::read(btf);
    let is_it = |at: &&usize| types.name(**at) == wanted.as_bytes() && types.number(**at + 4) >> 24 & 0x1f == STRUCT;
    let at = types.at[1..].iter().find(is_it).ok_or(format!("the kernel has no struct {wanted}"))?;
    let bits = types.find(*at, field.as_bytes()).ok_or(format!("struct {wanted} has no field {field}"))?;
    Ok(bits as u64 / 8)
}
~~~

This looks up where a field lies, on the machine where the sensor runs. So the same sensor works on a kernel that puts its fields into another order. (Sensors in C let their loader do this. The name for it is CO-RE, "compile once, run everywhere".)

<!-- file: kernel/src/main.rs -->
~~~rust
//! Runs inside the kernel: at the birth of a process, and where the kernel itself decides about programs, files and connections.
#![no_std]
#![no_main]
#![allow(static_mut_refs)]

mod event;

use aya_ebpf::EbpfContext;
use aya_ebpf::helpers::{bpf_get_current_comm, bpf_get_current_pid_tgid, bpf_get_current_uid_gid, bpf_ktime_get_boot_ns};
use aya_ebpf::helpers::{bpf_d_path, bpf_probe_read_kernel_buf};
use aya_ebpf::macros::{lsm, map, tracepoint};
use aya_ebpf::maps::{LruHashMap, PerCpuArray, RingBuf};
use aya_ebpf::programs::{LsmContext, TracePointContext};
use event::{CONNECT, EXEC, Event, OPEN};

#[repr(C)]
#[derive(Clone, Copy)]
struct Process {
    start: u64,
    parent: u32,
    unused: u32,
}

#[map]
static EVENTS: RingBuf = RingBuf::with_byte_size(4 * 1024 * 1024, 0);
#[map]
static PROCESSES: LruHashMap<u32, Process> = LruHashMap::with_max_entries(16384, 0);
#[map]
static LOST: PerCpuArray<u64> = PerCpuArray::with_max_entries(1, 0);

/// report makes an event, lets the caller fill in what it's about, and sends it.
#[inline(always)]
fn report(kind: u32, fill: impl FnOnce(&mut [u8; 128])) -> i32 {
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

// Where these fields lie depends on the kernel. The other half looks it up, and writes it here before the program is loaded.
#[unsafe(no_mangle)]
static BPRM_FILE: u64 = 0;
#[unsafe(no_mangle)]
static FILE_PATH: u64 = 0;
#[unsafe(no_mangle)]
static MESSAGE_NAME: u64 = 0;

/// field follows a pointer that the kernel has given us. The verifier knows its type, and checks that the place is right.
#[inline(always)]
unsafe fn field(object: *const u8, place: &u64) -> *const u8 {
    unsafe { object.add(core::ptr::read_volatile(place) as usize) }
}

/// full_path asks the kernel which file this is, however it was named by the one who opens it.
#[inline(always)]
unsafe fn full_path(file: *const u8, what: &mut [u8; 128]) {
    unsafe { bpf_d_path(field(file, &FILE_PATH) as *mut _, what.as_mut_ptr().cast(), 128) };
}

#[lsm(hook = "bprm_check_security")]
pub fn exec(ctx: LsmContext) -> i32 {
    report(EXEC, |what| unsafe {
        let file = *(field(ctx.arg(0), &BPRM_FILE) as *const *const u8);
        full_path(file, what);
    })
}

#[lsm(hook = "file_open")]
pub fn open(ctx: LsmContext) -> i32 {
    report(OPEN, |what| unsafe { full_path(ctx.arg(0), what) })
}

#[inline(always)]
fn address(from: *const u8, length: i32, what: &mut [u8; 128]) {
    let length = if length as u32 > 28 { 28 } else { length as usize }; // an IPv6 address has 28 bytes, and nothing we know has more
    if let Some(part) = what.get_mut(..length) {
        let _ = unsafe { bpf_probe_read_kernel_buf(from, part) };
    }
}

#[lsm(hook = "socket_connect")]
pub fn connect(ctx: LsmContext) -> i32 {
    report(CONNECT, |what| address(ctx.arg(1), ctx.arg(2), what))
}

/// A datagram needs no connection. It has its address with it, or none if the socket is connected already.
#[lsm(hook = "socket_sendmsg")]
pub fn send(ctx: LsmContext) -> i32 {
    let to = unsafe { *(field(ctx.arg(1), &MESSAGE_NAME) as *const *const u8) };
    if to.is_null() {
        return 0;
    }
    report(CONNECT, |what| address(to, 28, what))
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

- `bpf_d_path` asks the kernel for the full path of a file. It doesn't matter which link or which directory somebody came through.
- The place of a field comes in as a constant, *before* the verifier looks at the program. It sees a fixed number, and checks that there's really a `struct path` at that place.
- A security hook could also say no. Each of these returns 0: "I don't mind." In lesson 08, one of them won't.

<!-- edit: sensor/src/main.rs -->
~~~rust
#[path = "../../kernel/src/event.rs"]
mod event;

use aya::Ebpf;
use aya::maps::{PerCpuArray, RingBuf};
use aya::programs::TracePoint;
~~~
~~~rust
mod btf;
#[path = "../../kernel/src/event.rs"]
mod event;

use aya::maps::{PerCpuArray, RingBuf};
use aya::programs::{Lsm, TracePoint};
use aya::{Btf, EbpfLoader};
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
const PROGRAMS: [(&str, &str, &str); 5] = [
    ("begin", "task", "task_newtask"),
    ("exec", "syscalls", "sys_enter_execve"),
    ("open", "syscalls", "sys_enter_openat"),
    ("open_old", "syscalls", "sys_enter_open"),
    ("connect", "syscalls", "sys_enter_connect"),
];
~~~
~~~rust
const HOOKS: [(&str, &str); 4] =
    [("exec", "bprm_check_security"), ("open", "file_open"), ("connect", "socket_connect"), ("send", "socket_sendmsg")];
~~~

<!-- edit: sensor/src/main.rs -->
~~~rust
    let mut kernel = Ebpf::load_file("/lab/kernel.o")?;
    for (name, category, event) in PROGRAMS {
        let program: &mut TracePoint = kernel.program_mut(name).ok_or(name)?.try_into()?;
        program.load()?;
        program.attach(category, event)?;
~~~
~~~rust
    let layout = std::fs::read("/sys/kernel/btf/vmlinux")?;
    let mut kernel = EbpfLoader::new()
        .override_global("BPRM_FILE", &btf::place(&layout, "linux_binprm", "file")?, true)
        .override_global("FILE_PATH", &btf::place(&layout, "file", "f_path")?, true)
        .override_global("MESSAGE_NAME", &btf::place(&layout, "msghdr", "msg_name")?, true)
        .load_file("/lab/kernel.o")?;
    let begin: &mut TracePoint = kernel.program_mut("begin").ok_or("no program begin")?.try_into()?;
    begin.load()?;
    begin.attach("task", "task_newtask")?;
    let types = Btf::from_sys_fs()?;
    for (name, hook) in HOOKS {
        let program: &mut Lsm = kernel.program_mut(name).ok_or(name)?.try_into()?;
        program.load(hook, &types)?;
        program.attach()?;
~~~

<!-- run: ./build.sh && ./vm.sh guest/ways.sh bin/kernel.o bin/sensor bin/actor && python3 coverage.py -->

~~~bash
./build.sh
./vm.sh guest/ways.sh bin/kernel.o bin/sensor bin/actor
python3 coverage.py
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/ways.sh bin/kernel.o bin/sensor bin/actor
$ python3 coverage.py
seen    exec execve       /tmp/run-execve
seen    exec execveat     /tmp/run-execveat
seen    exec descriptor   /tmp/run-descriptor
seen    exec script       /tmp/run-script
seen    exec memory       /memfd:run-memory (deleted)
seen    open open         /tmp/way-open
seen    open openat       /tmp/way-openat
seen    open openat2      /tmp/way-openat2
seen    open relative     /tmp/way-relative
seen    open link         /tmp/way-target
seen    open ring         /tmp/way-ring
seen    connect connect   127.0.0.1:9001
seen    connect ring      127.0.0.1:9002
seen    connect datagram  127.0.0.1:9003
14 of 14
~~~

Fourteen of fourteen, with exactly as many programs in the kernel as before. And the names are right: the link shows its target, and the program from memory says `/memfd:`.

## Break it

It would be nice to stop here. But "fourteen of fourteen" only says something about *your list*. So look for a fifteenth. In lesson 02, Ada tried to read `/etc/shadow`, and you saw it:

<!-- file: guest/refused.sh -->
~~~bash
sensor su ada -c '/bin/cat /etc/shadow; /bin/cat /etc/passwd > /dev/null' | grep -E ' (exec +/bin/cat|open +/etc/(shadow|passwd))$'
~~~

<!-- run: ./vm.sh guest/refused.sh bin/kernel.o bin/sensor -->

~~~bash
./vm.sh guest/refused.sh bin/kernel.o bin/sensor
~~~

~~~text
$ ./vm.sh guest/refused.sh bin/kernel.o bin/sensor
cat: can't open '/etc/shadow': Permission denied
  1.191 s    94 <- 96   uid 0    su         open    /etc/passwd
  1.191 s    94 <- 96   uid 0    su         open    /etc/passwd
  1.193 s    96 <- 97   uid 1000 sh         exec    /bin/cat
  1.207 s    96 <- 98   uid 1000 sh         exec    /bin/cat
  1.208 s    96 <- 98   uid 1000 cat        open    /etc/passwd
~~~

`cat` starts twice, but it opens only one file. **The try has disappeared.** The kernel first looks at the simple rights: owner, group, others. If they say no, then nobody asks the security modules any more. Your old sensor saw words, and so it saw the try as well. The new one sees decisions, and this one was made before its turn.

You've swapped one blind spot for another. The new one is smaller, but it's there, and now you know its name. In the gate, you'll close it.

There are more. Write them down next to your sensor, where the next person finds them:

| What happens | Why the sensor doesn't see it |
|---|---|
| Something is refused by the simple rights | The hook comes later. The gate |
| A program gets an open file from another one | It was opened by the other one, and that's what the event says |
| A program that's already running changes its own mind | It starts nothing and opens nothing. You only see what it does next |
| Reading and writing through a file that's open | Only the opening is an event |
| A finished file is moved or linked into a directory | Nobody opens anything there. [Exercise 1](../exercises.md) |
| All that happened before the sensor started | It wasn't there |

## Check it

1. Why is a list of ways that you've written yourself still better than none?
2. `io_uring` could be switched off on your servers (`kernel.io_uring_disabled`). Would the old sensor be good enough then?
3. The path in an event has room for 128 bytes. What does `bpf_d_path` do with a longer one, and what does your sensor report?

<details><summary>Answers</summary>

1. It turns a feeling into a number, and it can grow. Each time that somebody finds a new way, it goes on the list, and from then on nobody can lose it again. It's the corpus of a fuzzer, for sensors.
2. It would miss less. But `execveat`, `openat2`, links and relative paths would still be there. Switching off what you don't need is a good idea anyway: a door that's gone needs no guard.
3. Try it: make a directory with a name of 150 letters. You get the *end* of the path, and the beginning is gone. So a rule that looks for `/tmp/` at the front misses it. But every full path begins with a slash, and this one doesn't. That's strange enough for an alarm of its own.

</details>

**Explain it:** Why does a hook in the kernel's decision see more than one at a system call? Why does it also see less? What does "fourteen of fourteen" prove?

**Read.** The kernel's page about [*LSM BPF programs*](https://docs.kernel.org/bpf/prog_lsm.html). Then look at the list of hooks in the kernel's `lsm_hook_defs.h`. Pick two that you'd watch next, and say what you'd see there.
