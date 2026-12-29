# 01 A program inside the kernel

## The problem

You'd like to know every program that starts on a machine. You could look at the list of processes once a second. But most programs live for a few milliseconds, and an attacker's `cat` is gone before you look. You could read the programs' own logs. But an attacker's program doesn't write one.

There's one place where nobody gets past: the kernel. Each program that wants to start another one has to ask it. So that's where you want to stand.

## The mental model

- **eBPF lets you hang a small program into the running kernel,** at a place that you choose. Each time the kernel comes by, your program runs.
- **The kernel doesn't trust you.** Before it takes your program, the *verifier* goes through every path in it. It must come to an end, and it may touch only memory that's proven to be there. If the verifier isn't convinced, your program isn't loaded.
- **Your program is tiny and has no friends.** It has 512 bytes of stack, no heap, and about two hundred functions that the kernel lends it.
- **So it does as little as possible:** write down what happened, and hand it to a normal program outside. Between the two is a *ring buffer*, a piece of memory that both can see.

## The pattern

Two halves. The one in the kernel sees and writes down. The one outside thinks.

## Build it

### Step 1. What the halves say to each other

<!-- file: kernel/src/event.rs -->
~~~rust
//! What the kernel's half tells the other half. Both compile this file, so they always agree.

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Event {
    pub pid: u32,
    pub uid: u32,
    pub name: [u8; 16], // of the program that asks
    pub path: [u8; 128],
}
~~~

`repr(C)` fixes the order of the fields and the gaps between them. Both halves compile the same file, so neither of them can misunderstand the other.

### Step 2. The kernel's half

<!-- file: kernel/Cargo.toml -->
~~~toml
[package]
name = "kernel"
version = "0.1.0"
edition = "2024"

[dependencies]
aya-ebpf = "=0.3.0"

[profile.release]
panic = "abort"
debug = 2
lto = true
~~~

<!-- file: kernel/.cargo/config.toml -->
~~~toml
[build]
target = "bpfel-unknown-none"

[unstable]
build-std = ["core"]

[target.bpfel-unknown-none]
linker = "bpf-linker"
rustflags = ["-C", "link-arg=--btf"]
~~~

<!-- file: kernel/src/main.rs -->
~~~rust
//! Runs inside the kernel: each time that a program wants to start another one, it writes down who and what.
#![no_std]
#![no_main]

mod event;

use aya_ebpf::helpers::{bpf_get_current_comm, bpf_get_current_pid_tgid, bpf_get_current_uid_gid, bpf_probe_read_user_str_bytes};
use aya_ebpf::macros::{map, tracepoint};
use aya_ebpf::maps::RingBuf;
use aya_ebpf::programs::TracePointContext;
use event::Event;

#[map]
static EVENTS: RingBuf = RingBuf::with_byte_size(256 * 1024, 0);

/// Where the first argument of the system call lies. /sys/kernel/tracing/events/syscalls/sys_enter_execve/format says so.
const FILENAME: usize = 16;

#[tracepoint(category = "syscalls", name = "sys_enter_execve")]
pub fn exec(ctx: TracePointContext) -> u32 {
    let Some(mut place) = EVENTS.reserve::<Event>(0) else {
        return 0; // no room
    };
    let event = place.as_mut_ptr();
    unsafe {
        event.write_bytes(0, 1); // or old memory of the kernel goes out with it
        (*event).pid = (bpf_get_current_pid_tgid() >> 32) as u32;
        (*event).uid = bpf_get_current_uid_gid() as u32;
        (*event).name = bpf_get_current_comm().unwrap_or_default();
        if let Ok(path) = ctx.read_at::<*const u8>(FILENAME) {
            let _ = bpf_probe_read_user_str_bytes(path, &mut (*event).path);
        }
    }
    place.submit(0);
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

Read it slowly, there's something in nearly every line:

- `reserve` asks for room in the ring buffer. If there's none, you get nothing, and the `else` is where an event gets lost. You'll come back to that in lesson 02.
- `write_bytes(0, 1)` clears the room. It may hold what somebody else has left there. Without this line, your sensor would hand out old pieces of the kernel's memory.
- `path` is an address in *another program's* memory. You can't follow it like a normal pointer. You have to ask the kernel to copy it, and that may fail.

### Step 3. The other half

<!-- file: Cargo.toml -->
~~~toml
[workspace]
members = ["sensor"]
exclude = ["kernel"]
resolver = "3"

[profile.release]
panic = "abort"
strip = true
~~~

<!-- file: sensor/Cargo.toml -->
~~~toml
[package]
name = "sensor"
version = "0.1.0"
edition = "2024"

[dependencies]
aya = "=0.16.0"
~~~

<!-- file: sensor/src/main.rs -->
~~~rust
//! sensor COMMAND...: watches the machine while the command runs, and prints what it sees.
#[path = "../../kernel/src/event.rs"]
mod event;

use aya::Ebpf;
use aya::maps::RingBuf;
use aya::programs::TracePoint;
use event::Event;
use std::error::Error;
use std::process::Command;
use std::time::Duration;

fn text(bytes: &[u8]) -> String {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[..end]).into_owned()
}

fn main() -> Result<(), Box<dyn Error>> {
    let command: Vec<String> = std::env::args().skip(1).collect();
    let mut kernel = Ebpf::load_file("/lab/kernel.o")?;
    let exec: &mut TracePoint = kernel.program_mut("exec").ok_or("no program exec")?.try_into()?;
    exec.load()?;
    exec.attach("syscalls", "sys_enter_execve")?;
    let mut events = RingBuf::try_from(kernel.map_mut("EVENTS").ok_or("no map EVENTS")?)?;

    let mut child = Command::new(&command[0]).args(&command[1..]).spawn()?;
    let mut over = false;
    loop {
        while let Some(bytes) = events.next() {
            assert_eq!(bytes.len(), size_of::<Event>());
            // The kernel wrote these bytes from the same struct, and every pattern of bits is allowed in it.
            let event: Event = unsafe { std::ptr::read_unaligned(bytes.as_ptr().cast()) };
            println!("pid {:<4} uid {:<4} {:<10} starts {}", event.pid, event.uid, text(&event.name), text(&event.path));
        }
        if over {
            return Ok(());
        }
        over = child.try_wait()?.is_some(); // then look once more
        std::thread::sleep(Duration::from_millis(5));
    }
}
~~~

<!-- file: build.sh -->
~~~bash
#!/usr/bin/env bash
# build.sh: builds the kernel's half and the other half into bin/.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
docker image inspect watch-vm > /dev/null 2>&1 || docker build -q -t watch-vm vm > /dev/null
[[ -x bin/bpf-linker ]] || { docker run --rm --entrypoint cat watch-vm /linker/bpf-linker > bin/new && chmod +x bin/new && mv bin/new bin/bpf-linker; }
# Rust builds for the kernel only with settings that aren't stable yet. This variable lets the stable compiler use them.
(cd kernel && PATH="$PWD/../bin:$PATH" RUSTC_BOOTSTRAP=1 cargo build --release "${@:--q}")
cp kernel/target/bpfel-unknown-none/release/kernel bin/kernel.o
cargo build -q --release --target x86_64-unknown-linux-musl
for program in target/x86_64-unknown-linux-musl/release/*; do
    if [[ -f $program && -x $program ]]; then cp "$program" bin/; fi
done
~~~

A scene to watch, in which three things happen:

<!-- file: guest/first.sh -->
~~~bash
sensor sh -c 'date > /dev/null; su ada -c "cat /etc/passwd > /dev/null"; /tmp/no-such-program 2> /dev/null; true'
~~~

<!-- run: chmod +x build.sh && ./build.sh && ./vm.sh guest/first.sh bin/kernel.o bin/sensor -->

~~~bash
chmod +x build.sh
./build.sh
./vm.sh guest/first.sh bin/kernel.o bin/sensor
~~~

~~~text
$ chmod +x build.sh
$ ./build.sh
$ ./vm.sh guest/first.sh bin/kernel.o bin/sensor
pid 94   uid 0    sensor     starts /lab/sh
pid 94   uid 0    sensor     starts /bin/sh
pid 95   uid 0    sh         starts /bin/date
pid 96   uid 0    sh         starts /bin/su
pid 96   uid 1000 su         starts /bin/sh
pid 97   uid 1000 sh         starts /bin/cat
pid 98   uid 0    sh         starts /tmp/no-such-program
~~~

You're looking at the kernel, live. And there's more in these few lines than you've asked for:

- The sensor itself is in the list, because it starts the first `sh`. It tries `/lab/sh` before `/bin/sh`: that's how a shell looks for a program.
- `/lab/sh` doesn't exist, and neither does `/tmp/no-such-program`. **You see who *asks*, and not what comes of it.** Is that good or bad? Lesson 03 will ask again.
- After `su`, the number of the user changes from 0 to 1000, in the same process.

## Break it

Two mistakes, and the kernel's answer. First, follow the pointer yourself, instead of asking for a copy:

<!-- run: cp kernel/src/main.rs /tmp/main.rs && sed -i 's|let _ = bpf_probe_read_user_str_bytes(path, &mut (\*event).path);|(*event).path[0] = *path;|; s|, bpf_probe_read_user_str_bytes||' kernel/src/main.rs && ./build.sh && ./vm.sh guest/first.sh bin/kernel.o bin/sensor 2>&1 | tr '\\' '\n' | grep -E '^R[0-9]+ .*(invalid|prohibited)' -->

~~~bash
cp kernel/src/main.rs /tmp/main.rs
sed -i 's|let _ = bpf_probe_read_user_str_bytes(path, &mut (\*event).path);|(*event).path[0] = *path;|; s|, bpf_probe_read_user_str_bytes||' kernel/src/main.rs
./build.sh
./vm.sh guest/first.sh bin/kernel.o bin/sensor 2>&1 | tr '\\' '\n' | grep -E '^R[0-9]+ .*(invalid|prohibited)'
~~~

~~~text
$ cp kernel/src/main.rs /tmp/main.rs
$ sed -i 's|let _ = bpf_probe_read_user_str_bytes(path, &mut (\*event).path);|(*event).path[0] = *path;|; s|, bpf_probe_read_user_str_bytes||' kernel/src/main.rs
$ ./build.sh
$ ./vm.sh guest/first.sh bin/kernel.o bin/sensor 2>&1 | tr '\\' '\n' | grep -E '^R[0-9]+ .*(invalid|prohibited)'
R1 invalid mem access 'scalar'
~~~

A *scalar* is just a number. The verifier knows that this register holds a number from outside, and not an address that it has handed out. So it doesn't let you follow it. In a kernel module, the same line would've been compiled, loaded, and a hole.

Second, use the room without asking if you've got it:

<!-- run: cp /tmp/main.rs kernel/src/main.rs && sed -i 's|let Some(mut place) = EVENTS.reserve::<Event>(0) else {|let mut place = unsafe { EVENTS.reserve::<Event>(0).unwrap_unchecked() };|; s|^        return 0; // no room$||; s|^    };$||' kernel/src/main.rs && ./build.sh && ./vm.sh guest/first.sh bin/kernel.o bin/sensor 2>&1 | tr '\\' '\n' | grep -E '^R[0-9]+ .*(invalid|prohibited)' && cp /tmp/main.rs kernel/src/main.rs && ./build.sh -->

~~~bash
cp /tmp/main.rs kernel/src/main.rs
sed -i 's|let Some(mut place) = EVENTS.reserve::<Event>(0) else {|let mut place = unsafe { EVENTS.reserve::<Event>(0).unwrap_unchecked() };|; s|^        return 0; // no room$||; s|^    };$||' kernel/src/main.rs
./build.sh
./vm.sh guest/first.sh bin/kernel.o bin/sensor 2>&1 | tr '\\' '\n' | grep -E '^R[0-9]+ .*(invalid|prohibited)'
cp /tmp/main.rs kernel/src/main.rs && ./build.sh
~~~

~~~text
$ cp /tmp/main.rs kernel/src/main.rs
$ sed -i 's|let Some(mut place) = EVENTS.reserve::<Event>(0) else {|let mut place = unsafe { EVENTS.reserve::<Event>(0).unwrap_unchecked() };|; s|^        return 0; // no room$||; s|^    };$||' kernel/src/main.rs
$ ./build.sh
$ ./vm.sh guest/first.sh bin/kernel.o bin/sensor 2>&1 | tr '\\' '\n' | grep -E '^R[0-9]+ .*(invalid|prohibited)'
R5 pointer arithmetic on ringbuf_mem_or_null prohibited, null-check it first
$ cp /tmp/main.rs kernel/src/main.rs && ./build.sh
~~~

`or_null`, and `null-check it first`: this isn't only a refusal, it's advice. Rust would've let you do it, because of the `unsafe`. The verifier doesn't care what your language has promised. It looks at the finished program.

**But it only checks that you do no harm.** It doesn't know what your sensor is *for*. A sensor that sees nothing at all passes without a complaint.

## Check it

1. Why does `Event` have a fixed `[u8; 128]` for the path, and not a `String`? What happens to a longer path?
2. The verifier refuses programs that might not come to an end. Why is that so important, just here?
3. Your sensor needs root to load its program. Is that a new risk for the machine?

<details><summary>Answers</summary>

1. There's no heap in the kernel's half, and the verifier has to know how much is written. A longer path is cut off, without a word. An attacker who knows your sensor could use a very long directory name. So a rule must never rely on the *end* of a path that fills the field.
2. It runs in the middle of somebody's system call. If it doesn't come back, that program stands still, and maybe the whole processor with it. One loop without an end, at a place where every program comes by, and the machine is gone.
3. Yes. Whoever takes over the sensor sees everything, and can load programs of their own. That's why the outer half should be small, should read nothing from the network, and should give away its rights after loading.

</details>

**Explain it:** Why can't a program on the machine get past a sensor in the kernel? What does the verifier prove, and what doesn't it prove? Why are there two halves?

**Read.** The kernel's own page about [*the eBPF verifier*](https://docs.kernel.org/bpf/verifier.html). Find the part about "register value tracking", and in it the reason why `scalar` was in your error message.
