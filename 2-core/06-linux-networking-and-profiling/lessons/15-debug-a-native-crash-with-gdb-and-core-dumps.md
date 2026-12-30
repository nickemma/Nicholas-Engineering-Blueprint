# 15 Debug a native crash with gdb and core dumps

## The problem

The profilers in this module watch a process that's running. They have nothing to say about one that has died. A Rust or C service that crashes leaves one line behind, `Segmentation fault (core dumped)`, and an exit status of 139. A Python service that dies inside a C library prints a Python traceback that stops at the call into C, where the bug actually is. A service that silently stops taking connections doesn't crash at all, and its logs are clean.

The Blueprint's own CI hit one of these. The AI track's data-parallel training check passed on the run before, failed once, and passed again on a rerun with the same code:

~~~text
terminate called without an active exception
E1210 18:12:53.467000 123571 .venv/lib/python3.12/site-packages/torch/distributed/elastic/multiprocessing/api.py:1002] failed (exitcode: -6) local_rank: 1 (pid: 123647) of binary: /tmp/guide-m3be_gwx/serve/.venv/bin/python
  traceback : Signal 6 (SIGABRT) received by PID 123647
~~~

That's a C++ library inside a Python process aborting during shutdown. To read a failure like that, you need to see the native stack: which function in which library, called from where, with what values. That's what a debugger and a core file give you.

This lesson plants four bugs in the data plane you built in lessons 11–14, behind a Cargo feature so the real service never contains them. You'll find each one from the outside, the way you would in production: a C crash from its core file, a Rust panic that does or doesn't kill the process, a counter that something corrupts, and a Python program that dies in C.

## The mental model

A **core file** is a snapshot of a process at the moment it died: every byte of its memory and every thread's registers, written by the kernel. On its own it's just numbers. A stack is a chain of return addresses, and a local variable is a few bytes at some offset from a register.

Three more things turn those numbers into names:

- **The exact binary.** Its symbol table maps addresses to function names. A different build of the same source has different addresses, so the linker stamps each binary with a **build ID**, and the core records the build ID of every file the process had mapped.
- **Debug info (DWARF).** Sections in the binary that map instructions to source lines and describe where each variable lives. The compiler writes them only when asked: `-g` for C, the `debug` setting of a Cargo profile for Rust.
- **The same shared libraries.** The core holds addresses inside `libc.so.6`. To name them, the debugger needs the very `libc.so.6` the process loaded, not one from another machine or container.

If any of the three is missing, gdb prints `??` where a name should be. A **live** process needs the same three, but the kernel lets one process read another's memory only with permission. `ptrace_scope`, from lesson 05, decides who has it.

## The pattern

Reproduce the failure. Keep the evidence: the core, and the exact binary that wrote it. Ask the debugger four things in order: which signal, which thread, which frames, which values. Then name the contract that was broken. A debugger shows you what happened. It's still up to you to say why it's wrong.

## Build it

### Step 1. Build a debugging image and check where cores go

Like lesson 04's `perftools`, the debuggers live in an image, so you don't install anything on the host. It uses the same Ubuntu release as the host machine in this guide. Python programs run *inside* it in step 7, and gdb needs that Python's own debug symbols, which `python3-dbg` provides.

Create `wire/debug/Dockerfile`.

<!-- file: wire/debug/Dockerfile -->
~~~dockerfile
# Debuggers for lesson 15: gdb, py-spy, and the ELF tools. The same Ubuntu
# release as the host, so the Python it runs matches its debug symbols.
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends gdb elfutils binutils file procps \
      python3 python3-dbg python3-pip \
 && pip3 install --break-system-packages --no-cache-dir py-spy==0.4.1 \
 && rm -rf /var/lib/apt/lists/*
~~~

gdb in a container has a problem, and it's this lesson's mental model in miniature: the container has its own `libc.so.6`, not the one your program loaded. The first wrapper mounts the host's root read-only at `/host` and tells gdb that's where the program's files are (`set sysroot`). It also points gdb at the helper scripts that come with your Rust toolchain, the ones the `rust-gdb` command loads, so it prints a `Vec` or an `Arc` as values, not raw structs. `--pid=host` and `SYS_PTRACE` let it attach to a process running on the host. Like `--privileged` in lesson 04, use it only on a machine you own.

Create `wire/debug/gdb`.

<!-- file: wire/debug/gdb -->
~~~sh
#!/bin/sh
# Runs gdb from the debugtools image against this machine's files. The
# host's root is mounted read-only at /host, so gdb reads the same libraries
# the program loaded, and Rust's own gdb helpers from your toolchain.
set -eu
rust=$(readlink -f "$(rustc --print sysroot)")
commit=$(rustc -vV | sed -n 's/^commit-hash: //p')
tty=""
[ -t 0 ] && tty="-t"
exec docker run --rm -i $tty --cap-add=SYS_PTRACE --pid=host \
    -v /:/host:ro -v "$PWD:$PWD" -w "$PWD" \
    -e PYTHONPATH="/host$rust/lib/rustlib/etc" \
    debugtools gdb -q \
    -iex "set sysroot /host" \
    -iex "set auto-load safe-path /" \
    -iex "directory /host$rust/lib/rustlib/etc" \
    -iex "set substitute-path /rustc/$commit /host$rust/lib/rustlib/src/rust" \
    -iex "set substitute-path $rust /host$rust" \
    "$@"
~~~

The second wrapper runs a command entirely inside the container: Python and its debuggers in step 7, and tools that only read files. `--ulimit core=-1` lets programs in it write core files.

Create `wire/debug/run`.

<!-- file: wire/debug/run -->
~~~sh
#!/bin/sh
# Runs a command in the debugtools image, in this directory. It runs as root
# so its tools can trace its processes; anything it creates here is handed
# back to you when it finishes.
set -eu
tty=""
[ -t 0 ] && tty="-t"
exec docker run --rm -i $tty --cap-add=SYS_PTRACE --ulimit core=-1 \
    -e owner="$(id -u):$(id -g)" -v "$PWD:$PWD" -w "$PWD" debugtools \
    sh -c '"$@"; status=$?
           find . -xdev -user 0 -exec chown "$owner" {} +
           exit $status' sh "$@"
~~~

<!-- run: chmod +x wire/debug/gdb wire/debug/run -->

~~~bash
chmod +x wire/debug/gdb wire/debug/run
docker build -t debugtools wire/debug
~~~

For the rest of this lesson, work in `wire/klog`. Check the tools, and the two settings that decide whether a crash leaves a core:

~~~bash
cd wire/klog
../debug/run sh -c 'gdb --version | head -1; py-spy --version; eu-stack --version | head -1; python3 --version'
cat /proc/sys/kernel/core_pattern
cat /proc/sys/kernel/yama/ptrace_scope
ulimit -c
~~~

~~~text
$ ../debug/run sh -c 'gdb --version | head -1; py-spy --version; eu-stack --version | head -1; python3 --version'
GNU gdb (Ubuntu 15.1-1ubuntu1~24.04.1) 15.1
py-spy 0.4.1
eu-stack (elfutils) 0.190
Python 3.12.3
$ cat /proc/sys/kernel/core_pattern
core
$ cat /proc/sys/kernel/yama/ptrace_scope
1
$ ulimit -c
0
~~~

- **`core_pattern`** tells the kernel what to do with a core. `core` means "write a file called `core` in the crashing process's working directory". That's the WSL default, and it's what this lesson needs. If yours starts with `|`, the kernel pipes cores to a program instead: apport on Ubuntu desktops, or systemd-coredump, which keeps them for `coredumpctl list` and `coredumpctl gdb`. For this lesson, switch to plain files until the next reboot with `sudo sysctl -w kernel.core_pattern=core`. The gate in step 8 checks this.
- **`ulimit -c`** is the largest core this shell lets a process write, in blocks. **0 means no core at all**, which is the usual default, because a core can be as large as the process's memory. You'll raise it in a subshell, only for the program you're testing.
- **`ptrace_scope` 1**, from lesson 05: a process may only trace its own children. The gdb wrapper attaches to other processes because it holds `SYS_PTRACE`.

<!-- append: .gitignore -->
~~~text
core
core.[0-9]*
wire/klog/ship/
wire/klog/symbols/
~~~

Add those lines to the repository's `.gitignore`. A core holds everything the process had in memory, so never commit one.

### Step 2. Plant the drills behind a feature

Each drill is a real kind of bug, triggered by a payload, so you can set one off from outside the way a bad request would. A Cargo **feature** keeps them out of every build that doesn't ask for them: `cargo build` and the gate's release build don't contain a line of this code. The `abort` profile is the debug profile with one change, which step 4 needs.

Add to the end of `wire/klog/Cargo.toml`:

<!-- append: wire/klog/Cargo.toml -->
~~~toml
[features]
# Planted bugs for Core 06 lesson 15. Never part of a normal build.
drills = []

[profile.abort]
inherits = "dev"
panic = "abort"
~~~

Add to the end of `wire/klog/src/lib.rs`:

<!-- append: wire/klog/src/lib.rs -->
~~~rust
#[cfg(feature = "drills")]
pub mod drill;
~~~

Create `wire/klog/src/drill.rs`. `drill:panic` indexes past the end of a vector. `drill:null` calls Core 05's C `sum_bytes` the way `native::sum`'s safe wrapper exists to prevent: with no buffer. `after_connection` releases a connection slot that the connection's `Permit` will release again.

<!-- file: wire/klog/src/drill.rs -->
~~~rust
//! Planted bugs for lesson 15. Only a build with `--features drills` has them.

use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};

unsafe extern "C" {
    fn sum_bytes(bytes: *const u8, len: usize) -> u64;
}

/// Runs the bug a payload names. Every other payload does nothing.
pub fn on_frame(payload: &[u8]) {
    match payload {
        b"drill:panic" => {
            // Asks for the third field of a payload that has two.
            let fields: Vec<&[u8]> = payload.split(|&b| b == b':').collect();
            println!("{}", fields[2].len());
        }
        b"drill:null" => {
            // Skips native::sum and its slice, and passes no buffer at all.
            unsafe { sum_bytes(std::ptr::null(), payload.len()) };
        }
        _ => {}
    }
}

/// Gives a connection's slot back early when its frame was bad. The
/// connection's Permit gives the same slot back again when it drops.
pub fn after_connection(result: &io::Result<()>, active: &AtomicUsize) {
    if let Err(err) = result
        && err.kind() == io::ErrorKind::InvalidData
    {
        active.fetch_sub(1, Ordering::Relaxed);
    }
}
~~~

In `wire/klog/src/data_plane.rs`, hand each decoded payload to the drills:

<!-- edit: wire/klog/src/data_plane.rs -->
~~~rust
            .ok_or_else(|| invalid("incomplete frame"))?;
~~~
~~~rust
            .ok_or_else(|| invalid("incomplete frame"))?;
        #[cfg(feature = "drills")]
        crate::drill::on_frame(bytes);
~~~

In `wire/klog/src/bin/data-plane.rs`, keep each connection's result so the slot drill can see it:

<!-- edit: wire/klog/src/bin/data-plane.rs -->
~~~rust
        let permit = Permit(Arc::clone(&active));
        thread::Builder::new().spawn(move || {
            let _permit = permit;
            let _ = stream
                .configure()
                .and_then(|()| klog::data_plane::serve(&mut stream));
        })?;
~~~
~~~rust
        let permit = Permit(Arc::clone(&active));
        #[cfg(feature = "drills")]
        let slots = Arc::clone(&active);
        thread::Builder::new().spawn(move || {
            let _permit = permit;
            let result = stream
                .configure()
                .and_then(|()| klog::data_plane::serve(&mut stream));
            #[cfg(feature = "drills")]
            klog::drill::after_connection(&result, &slots);
            let _ = result;
        })?;
~~~

Finally, a small client. It sends one frame, optionally with a damaged header, closes its side, and reports what came back. Create `wire/klog/src/bin/send-frame.rs`.

<!-- file: wire/klog/src/bin/send-frame.rs -->
~~~rust
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;

fn main() -> io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (path, payload, corrupt) = match args.as_slice() {
        [path, payload] => (path, payload, false),
        [path, payload, flag] if flag == "--corrupt" => (path, payload, true),
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "usage: send-frame SOCKET PAYLOAD [--corrupt]",
            ));
        }
    };
    let mut header = klog::record::encode_header(payload.as_bytes())
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidInput, err))?;
    if corrupt {
        header[0] ^= 1;
    }
    let mut stream = UnixStream::connect(path)?;
    stream.write_all(&header)?;
    stream.write_all(payload.as_bytes())?;
    stream.shutdown(Shutdown::Write)?;
    let mut answer = Vec::new();
    // A server that drops a connection with unread bytes resets it.
    if let Err(err) = stream.read_to_end(&mut answer)
        && err.kind() != io::ErrorKind::ConnectionReset
    {
        return Err(err);
    }
    match answer.get(klog::record::HEADER_LEN..) {
        Some(len) if len.len() == 8 => {
            println!("ack {}", u64::from_le_bytes(len.try_into().unwrap()))
        }
        _ => println!("closed with no answer ({} bytes)", answer.len()),
    }
    Ok(())
}
~~~

<!-- run: cd wire/klog && cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo clippy --quiet --all-targets --features drills -- -D warnings && cargo build --quiet --features drills --bins -->

Build with the drills, and check that an ordinary payload still works. `drill:unknown` isn't a drill, so it gets the usual acknowledgement of its 13 bytes:

~~~text
$ cargo build --quiet --features drills --bins
$ rm -f /tmp/klog.sock
$ ./target/debug/data-plane unix /tmp/klog.sock & sleep 0.5
unix /tmp/klog.sock
$ ./target/debug/send-frame /tmp/klog.sock job
ack 3
$ ./target/debug/send-frame /tmp/klog.sock drill:unknown
ack 13
$ kill %1
~~~

### Step 3. Read a C crash from its core

Start the data plane with cores allowed, and send the null drill. `exec` makes the subshell *become* the data plane, so `$!` is the data plane's own process ID:

~~~bash
rm -f /tmp/klog.sock core
(ulimit -c unlimited; exec ./target/debug/data-plane unix /tmp/klog.sock) & sleep 0.5
./target/debug/send-frame /tmp/klog.sock drill:null
wait $!; echo "exit $?"
ls -l core
../debug/gdb -batch -ex 'bt 4' target/debug/data-plane core
~~~

~~~text
$ rm -f /tmp/klog.sock core
$ (ulimit -c unlimited; exec ./target/debug/data-plane unix /tmp/klog.sock) & sleep 0.5
unix /tmp/klog.sock
$ ./target/debug/send-frame /tmp/klog.sock drill:null
closed with no answer (0 bytes)
$ wait $!; echo "exit $?"
exit 139
$ ls -l core
-rw------- 1 ada ada 2723840 Dec 15 02:12 core
$ ../debug/gdb -batch -ex 'bt 4' target/debug/data-plane core
[New LWP 313341]
[New LWP 313338]
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
Core was generated by `./target/debug/data-plane unix /tmp/klog.sock'.
Program terminated with signal SIGSEGV, Segmentation fault.
#0  0x00005e55b6a33215 in sum_bytes ()
[Current thread is 1 (Thread 0x72eae97ff6c0 (LWP 313341))]
#0  0x00005e55b6a33215 in sum_bytes ()
#1  0x00005e55b6a310c6 in klog::drill::on_frame (payload=&[u8](size=10) = {...}) at src/drill.rs:20
#2  0x00005e55b6a2754f in klog::data_plane::serve<std::os::unix::net::stream::UnixStream> (stream=0x72eae97febc0) at src/data_plane.rs:34
#3  0x00005e55b6a2d14e in data_plane::run::{closure#0}::{closure#0}<std::os::unix::net::stream::UnixStream, std::os::unix::net::listener::Incoming> () at src/bin/data-plane.rs:72
~~~

Exit status 139 is 128 + 11, and signal 11 is SIGSEGV. The core is 2.7 MB: the process's memory and every thread's registers. `-batch` runs the `-ex` commands and exits. Without it you get the `(gdb)` prompt and can type the same commands one at a time.

Read the backtrace from the top. The process died in `sum_bytes`. It was called from `klog::drill::on_frame` at `src/drill.rs:20`, which `serve` called at `data_plane.rs:34`. The Rust frames have file, line and arguments. The C frame has only a name: `sum_bytes ()`, no arguments and no line. The Rust code was built with debug info. The C code wasn't, because `build.rs` from Core 05 never passed `-g` to the compiler.

The wrappers matter too. Run the same command with gdb's own view of the system, the container's libraries instead of the host's:

~~~bash
../debug/run gdb -q -batch -ex 'bt 1' target/debug/data-plane core
~~~

~~~text
$ ../debug/run gdb -q -batch -ex 'bt 1' target/debug/data-plane core

warning: Build-id of /lib/x86_64-linux-gnu/libc.so.6 does not match core file.
[New LWP 313341]
[New LWP 313338]
To enable execution of this file add
	add-auto-load-safe-path /usr/lib/x86_64-linux-gnu/libthread_db.so.1
line to your configuration file "/root/.config/gdb/gdbinit".
To completely disable this security protection add
	set auto-load safe-path /
line to your configuration file "/root/.config/gdb/gdbinit".
For more information about this security protection see the
"Auto-loading safe path" section in the GDB manual.  E.g., run from the shell:
	info "(gdb)Auto-loading safe path"

warning: File "/usr/lib/x86_64-linux-gnu/libthread_db.so.1" auto-loading has been declined by your `auto-load safe-path' set to "$debugdir:$datadir/auto-load".

warning: Unable to find libthread_db matching inferior's thread library, thread debugging will not be available.
Core was generated by `./target/debug/data-plane unix /tmp/klog.sock'.
Program terminated with signal SIGSEGV, Segmentation fault.
#0  0x00005e55b6a33215 in sum_bytes ()
warning: Missing auto-load script at offset 0 in section .debug_gdb_scripts
of file /home/ada/hotspot/wire/klog/target/debug/data-plane.
Use `info auto-load python-scripts [REGEXP]' to list them.
[Current thread is 1 (LWP 313341)]
#0  0x00005e55b6a33215 in sum_bytes ()
~~~

`Build-id of /lib/x86_64-linux-gnu/libc.so.6 does not match core file`: the container's libc isn't the one the process loaded, so every frame inside libc would be wrong or `??`. The thread library is refused too, and the Rust helper scripts are missing. Each line is one of the three things from the mental model, missing.

Now ask Cargo's build script for C debug info whenever the profile has Rust debug info. Cargo tells build scripts through the `DEBUG` environment variable. In `wire/klog/build.rs`:

<!-- edit: wire/klog/build.rs -->
~~~rust
    for key in ["CC", "AR", "SWITCHYARD_C_ASAN"] {
~~~
~~~rust
    for key in ["CC", "AR", "SWITCHYARD_C_ASAN", "DEBUG"] {
~~~

<!-- edit: wire/klog/build.rs -->
~~~rust
    compiler.args(["-std=c11", "-Wall", "-Wextra", "-Werror", "-fPIC"]);
~~~
~~~rust
    compiler.args(["-std=c11", "-Wall", "-Wextra", "-Werror", "-fPIC"]);
    // Cargo sets DEBUG to "true" when the profile generates debug info.
    if env::var("DEBUG").as_deref() == Ok("true") {
        compiler.arg("-g");
    }
~~~

<!-- run: cd wire/klog && cargo build --quiet --features drills --bins -->

Rebuild, crash it again, and this time look around: the crashing frame and its locals, the caller and what it passed, and every thread.

~~~bash
cargo build --quiet --features drills --bins
rm -f /tmp/klog.sock core
(ulimit -c unlimited; exec ./target/debug/data-plane unix /tmp/klog.sock) & sleep 0.5
./target/debug/send-frame /tmp/klog.sock drill:null
wait $!; echo "exit $?"
../debug/gdb -batch -ex 'bt 3' -ex 'frame 0' -ex 'info locals' \
  -ex 'frame 1' -ex 'p payload' -ex 'info threads' target/debug/data-plane core
~~~

~~~text
$ cargo build --quiet --features drills --bins
$ rm -f /tmp/klog.sock core
$ (ulimit -c unlimited; exec ./target/debug/data-plane unix /tmp/klog.sock) & sleep 0.5
unix /tmp/klog.sock
$ ./target/debug/send-frame /tmp/klog.sock drill:null
closed with no answer (0 bytes)
$ wait $!; echo "exit $?"
exit 139
$ ../debug/gdb -batch -ex 'bt 3' -ex 'frame 0' -ex 'info locals' -ex 'frame 1' -ex 'p payload' -ex 'info threads' target/debug/data-plane core
[New LWP 314560]
[New LWP 314557]
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
Core was generated by `./target/debug/data-plane unix /tmp/klog.sock'.
Program terminated with signal SIGSEGV, Segmentation fault.
#0  0x0000601ea977d215 in sum_bytes (bytes=0x0, len=10) at native/sum_bytes.c:7
7	        sum += bytes[i];
[Current thread is 1 (Thread 0x75c078bff6c0 (LWP 314560))]
#0  0x0000601ea977d215 in sum_bytes (bytes=0x0, len=10) at native/sum_bytes.c:7
#1  0x0000601ea977b0c6 in klog::drill::on_frame (payload=&[u8](size=10) = {...}) at src/drill.rs:20
#2  0x0000601ea977154f in klog::data_plane::serve<std::os::unix::net::stream::UnixStream> (stream=0x75c078bfebc0) at src/data_plane.rs:34
#0  0x0000601ea977d215 in sum_bytes (bytes=0x0, len=10) at native/sum_bytes.c:7
7	        sum += bytes[i];
i = 0
sum = 0
#1  0x0000601ea977b0c6 in klog::drill::on_frame (payload=&[u8](size=10) = {...}) at src/drill.rs:20
20	            unsafe { sum_bytes(std::ptr::null(), payload.len()) };
$1 = &[u8](size=10) = {100, 114, 105, 108, 108, 58, 110, 117, 108, 108}
  Id   Target Id                          Frame 
* 1    Thread 0x75c078bff6c0 (LWP 314560) 0x0000601ea977d215 in sum_bytes (bytes=0x0, len=10) at native/sum_bytes.c:7
  2    Thread 0x75c078e1a780 (LWP 314557) 0x000075c078d2b7b4 in accept4 () from /host/lib/x86_64-linux-gnu/libc.so.6
~~~

Now the evidence is complete. `sum_bytes (bytes=0x0, len=10)` at `sum_bytes.c:7`: the C function was told there were 10 bytes at address 0. `i = 0`, so it died on the very first read. Frame 1 shows who did it: line 20 of `drill.rs`, which passed `std::ptr::null()` with the length of a 10-byte payload. `p payload` prints those bytes. 100, 114, 105, 108, 108 is ASCII for `drill`. `info threads` shows the other thread, the listener, waiting in `accept4` for the next connection. A core captures every thread, not only the one that crashed.

The broken contract is the one `native::sum`'s `SAFETY` comment states: the pointer must address `len` readable bytes. Safe Rust can't break it, because a slice carries both. The drill went around the slice.

### Step 4. Panic, abort, and SIGABRT

A Rust panic in a spawned thread **unwinds** that thread. It runs destructors, and the thread ends. The process lives on:

~~~bash
rm -f /tmp/klog.sock core
(ulimit -c unlimited; exec ./target/debug/data-plane unix /tmp/klog.sock) & sleep 0.5
./target/debug/send-frame /tmp/klog.sock drill:panic
./target/debug/send-frame /tmp/klog.sock job
kill %1; wait; ls core
~~~

~~~text
$ rm -f /tmp/klog.sock core
$ (ulimit -c unlimited; exec ./target/debug/data-plane unix /tmp/klog.sock) & sleep 0.5
unix /tmp/klog.sock
$ ./target/debug/send-frame /tmp/klog.sock drill:panic

thread '<unnamed>' (314729) panicked at src/drill.rs:16:34:
index out of bounds: the len is 2 but the index is 2
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace
closed with no answer (0 bytes)
$ ./target/debug/send-frame /tmp/klog.sock job
ack 3
$ kill %1; wait; ls core
ls: cannot access 'core': No such file or directory
~~~

One connection lost, the server still serving, no core. That's good for availability and bad for evidence: the message on stderr is all you get. Lots of services run with `panic = "abort"` instead, because a half-working process can be worse than a dead one that gets restarted. Build that profile and send the same payload:

~~~bash
cargo build --quiet --profile abort --features drills --bin data-plane
rm -f /tmp/klog.sock core
(ulimit -c unlimited; exec ./target/abort/data-plane unix /tmp/klog.sock) & sleep 0.5
./target/debug/send-frame /tmp/klog.sock drill:panic
wait $!; echo "exit $?"
../debug/gdb -batch -ex 'bt 18' target/abort/data-plane core
~~~

~~~text
$ cargo build --quiet --profile abort --features drills --bin data-plane
$ rm -f /tmp/klog.sock core
$ (ulimit -c unlimited; exec ./target/abort/data-plane unix /tmp/klog.sock) & sleep 0.5
unix /tmp/klog.sock
$ ./target/debug/send-frame /tmp/klog.sock drill:panic

thread '<unnamed>' (315002) panicked at src/drill.rs:16:34:
index out of bounds: the len is 2 but the index is 2
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace
closed with no answer (0 bytes)
$ wait $!; echo "exit $?"
exit 134
$ ../debug/gdb -batch -ex 'bt 18' target/abort/data-plane core
[New LWP 315002]
[New LWP 314999]
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
Core was generated by `./target/abort/data-plane unix /tmp/klog.sock'.
Program terminated with signal SIGABRT, Aborted.
#0  0x0000792093c9e8fc in pthread_kill () from /host/lib/x86_64-linux-gnu/libc.so.6
[Current thread is 1 (Thread 0x792093bff6c0 (LWP 315002))]
#0  0x0000792093c9e8fc in pthread_kill () from /host/lib/x86_64-linux-gnu/libc.so.6
#1  0x0000792093c4527e in raise () from /host/lib/x86_64-linux-gnu/libc.so.6
#2  0x0000792093c288ff in abort () from /host/lib/x86_64-linux-gnu/libc.so.6
#3  0x000065472a5cea3a in std::sys::pal::unix::abort_internal () at library/std/src/sys/pal/unix/mod.rs:300
#4  0x000065472a5cd2f9 in std::process::abort () at library/std/src/process.rs:2639
#5  0x000065472a5b9cba in std::rt::__rust_abort () at library/std/src/rt.rs:33
#6  0x000065472a5a271a in panic_abort::__rust_start_panic () at library/panic_abort/src/lib.rs:46
#7  0x000065472a5b9c0e in std::panicking::rust_panic () at library/std/src/panicking.rs:883
#8  0x000065472a5cd5b5 in std::panicking::panic_with_hook () at library/std/src/panicking.rs:836
#9  0x000065472a5b93b2 in std::panicking::panic_handler::{closure#0} () at library/std/src/panicking.rs:685
#10 0x000065472a5b2329 in std::sys::backtrace::__rust_end_short_backtrace<std::panicking::panic_handler::{closure_env#0}, !> () at library/std/src/sys/backtrace.rs:182
#11 0x000065472a5b9d9d in std::panicking::panic_handler () at library/std/src/panicking.rs:676
#12 0x000065472a5e4d6c in core::panicking::panic_fmt () at library/core/src/panicking.rs:80
#13 0x000065472a5e4bbc in core::panicking::panic_bounds_check () at library/core/src/panicking.rs:271
#14 0x000065472a5a6fe4 in core::slice::index::{impl#2}::index<&[u8]> (self=2, slice=&[&[u8]](size=2) = {...}) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/slice/index.rs:238
#15 0x000065472a5a4844 in core::slice::index::{impl#0}::index<&[u8], usize> (self=..., index=2) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/slice/index.rs:19
#16 alloc::vec::{impl#15}::index<&[u8], usize, alloc::alloc::Global> (self=0x792093bfe858, index=2) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/alloc/src/vec/mod.rs:3896
#17 0x000065472a5a4e57 in klog::drill::on_frame (payload=&[u8](size=11) = {...}) at src/drill.rs:16
~~~

Exit 134 is 128 + 6: SIGABRT. Read the stack from the bottom this time. Frame 17 is your code, `drill.rs:16`. Frames 13–16 are the indexing and its failed bounds check. Frames 3–12 are the panic machinery deciding to abort. Frames 0–2 are how a process aborts itself: `abort()` calls `raise`, which sends SIGABRT to the calling thread with `pthread_kill`. Nothing catches it, so the kernel ends the process and writes the core.

Now look at the CI failure from the start of this lesson again: `terminate called without an active exception`, then signal 6. It's the same shape in C++. `std::terminate` runs when C++ can't continue. One cause is a `std::thread` object destroyed while its thread is still running and nobody has called `join()` or `detach()`. `std::terminate` calls `abort()`, and the top three frames would be the same three libc frames you see here. With a core and the library's debug info, the frames below them would name the destructor and the shutdown path that ran it. The C++ and CUDA deep dive in the AI track does exactly that.

### Step 5. Find who wrote a value with a watchpoint

Some bugs don't crash. Send a good frame, a frame with a damaged header, and then two more good ones:

~~~bash
rm -f /tmp/klog.sock
./target/debug/data-plane unix /tmp/klog.sock & sleep 0.5
./target/debug/send-frame /tmp/klog.sock job
./target/debug/send-frame /tmp/klog.sock job --corrupt
./target/debug/send-frame /tmp/klog.sock job
./target/debug/send-frame /tmp/klog.sock job
kill %1
~~~

~~~text
$ rm -f /tmp/klog.sock
$ ./target/debug/data-plane unix /tmp/klog.sock & sleep 0.5
unix /tmp/klog.sock
$ ./target/debug/send-frame /tmp/klog.sock job
ack 3
$ ./target/debug/send-frame /tmp/klog.sock job --corrupt
closed with no answer (0 bytes)
$ ./target/debug/send-frame /tmp/klog.sock job
closed with no answer (0 bytes)
$ ./target/debug/send-frame /tmp/klog.sock job
closed with no answer (0 bytes)
$ kill %1
~~~

Refusing the damaged frame is right. Refusing every connection after it isn't. The process is alive, nothing was logged, and the CPU is idle, so there's nothing for a profiler or `strace` to show. `try_admit` refuses when `active` reaches 64, so the question is: who changed `active`, and to what?

A **watchpoint** stops the program whenever a memory location changes, whichever thread does it. x86 CPUs have four debug registers that watch addresses in hardware, so the program runs at full speed until the write. Create `wire/klog/watch.gdb`:

<!-- file: wire/klog/watch.gdb -->
~~~text
# Stop on every write to the data plane's count of connections in use.
frame function data_plane::run<std::os::unix::net::stream::UnixStream, std::os::unix::net::listener::Incoming>
watch -l active.ptr.pointer.data.v.value
commands
  bt 3
  continue
end
continue
~~~

It selects the frame of `run`, where the `active` variable lives. Then it watches the counter inside the `Arc`, prints three frames each time the counter changes, and continues. `-l` watches the *address*, so the watchpoint stays valid after `run`'s frame is gone. Restart the data plane, and attach gdb to it in a second terminal:

~~~bash
rm -f /tmp/klog.sock
./target/debug/data-plane unix /tmp/klog.sock & sleep 0.5
~~~

~~~bash
../debug/gdb -p "$(pgrep -x data-plane)" -x watch.gdb
~~~

From the first terminal, send a good frame, a damaged one, and one more good one:

~~~text
$ ./target/debug/send-frame /tmp/klog.sock job
ack 3
$ ./target/debug/send-frame /tmp/klog.sock job --corrupt
closed with no answer (0 bytes)
$ ./target/debug/send-frame /tmp/klog.sock job
closed with no answer (0 bytes)
~~~

In gdb:

~~~text
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
0x00007f9b1d92b777 in accept4 () from /host/lib/x86_64-linux-gnu/libc.so.6
#6  0x00006313b85d6ad4 in data_plane::run<std::os::unix::net::stream::UnixStream, std::os::unix::net::listener::Incoming> (incoming=...) at src/bin/data-plane.rs:60
60	    for result in incoming {
Hardware watchpoint 1: -location active.ptr.pointer.data.v.value

Hardware watchpoint 1: -location active.ptr.pointer.data.v.value

Old value = core::sync::atomic::private::Align8<usize> (0)
New value = core::sync::atomic::private::Align8<usize> (1)
0x00006313b85cdd19 in core::sync::atomic::atomic_compare_exchange_weak<usize> (dst=0x6313c8d85e70, old=0, new=1, success=core::sync::atomic::Ordering::Relaxed, failure=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4465
4465	                intrinsics::atomic_cxchgweak::<T, { AO::Relaxed }, { AO::Relaxed }>(dst, old, new)
#0  0x00006313b85cdd19 in core::sync::atomic::atomic_compare_exchange_weak<usize> (dst=0x6313c8d85e70, old=0, new=1, success=core::sync::atomic::Ordering::Relaxed, failure=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4465
#1  0x00006313b85d7d5a in core::sync::atomic::Atomic<usize>::compare_exchange_weak (self=0x6313c8d85e70, current=0, new=1, success=core::sync::atomic::Ordering::Relaxed, failure=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:3509
#2  0x00006313b85d40de in data_plane::try_admit (active=0x6313c8d85e70) at src/bin/data-plane.rs:45
[New Thread 0x7f9b1d7ff6c0 (LWP 315381)]
[Switching to Thread 0x7f9b1d7ff6c0 (LWP 315381)]

Thread 2 "data-plane" hit Hardware watchpoint 1: -location active.ptr.pointer.data.v.value

Old value = core::sync::atomic::private::Align8<usize> (1)
New value = core::sync::atomic::private::Align8<usize> (0)
0x00006313b85d7de0 in core::sync::atomic::atomic_sub<usize, usize> (dst=0x6313c8d85e70, val=1, order=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4372
4372	            Relaxed => intrinsics::atomic_xsub::<T, U, { AO::Relaxed }>(dst, val),
#0  0x00006313b85d7de0 in core::sync::atomic::atomic_sub<usize, usize> (dst=0x6313c8d85e70, val=1, order=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4372
#1  core::sync::atomic::Atomic<usize>::fetch_sub (self=0x6313c8d85e70, val=1, order=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:3576
#2  0x00006313b85cfaf9 in data_plane::{impl#2}::drop (self=0x7f9b1d7feb48) at src/bin/data-plane.rs:35
[Thread 0x7f9b1d7ff6c0 (LWP 315381) exited]
[Switching to Thread 0x7f9b1dbe1780 (LWP 315248)]

Thread 1 "data-plane" hit Hardware watchpoint 1: -location active.ptr.pointer.data.v.value

Old value = core::sync::atomic::private::Align8<usize> (0)
New value = core::sync::atomic::private::Align8<usize> (1)
0x00006313b85cdd19 in core::sync::atomic::atomic_compare_exchange_weak<usize> (dst=0x6313c8d85e70, old=0, new=1, success=core::sync::atomic::Ordering::Relaxed, failure=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4465
4465	                intrinsics::atomic_cxchgweak::<T, { AO::Relaxed }, { AO::Relaxed }>(dst, old, new)
#0  0x00006313b85cdd19 in core::sync::atomic::atomic_compare_exchange_weak<usize> (dst=0x6313c8d85e70, old=0, new=1, success=core::sync::atomic::Ordering::Relaxed, failure=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4465
#1  0x00006313b85d7d5a in core::sync::atomic::Atomic<usize>::compare_exchange_weak (self=0x6313c8d85e70, current=0, new=1, success=core::sync::atomic::Ordering::Relaxed, failure=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:3509
#2  0x00006313b85d40de in data_plane::try_admit (active=0x6313c8d85e70) at src/bin/data-plane.rs:45
[New Thread 0x7f9b1d7ff6c0 (LWP 315383)]
[Switching to Thread 0x7f9b1d7ff6c0 (LWP 315383)]

Thread 3 "data-plane" hit Hardware watchpoint 1: -location active.ptr.pointer.data.v.value

Old value = core::sync::atomic::private::Align8<usize> (1)
New value = core::sync::atomic::private::Align8<usize> (0)
0x00006313b85dade0 in core::sync::atomic::atomic_sub<usize, usize> (dst=0x6313c8d85e70, val=1, order=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4372
4372	            Relaxed => intrinsics::atomic_xsub::<T, U, { AO::Relaxed }>(dst, val),
#0  0x00006313b85dade0 in core::sync::atomic::atomic_sub<usize, usize> (dst=0x6313c8d85e70, val=1, order=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4372
#1  core::sync::atomic::Atomic<usize>::fetch_sub (self=0x6313c8d85e70, val=1, order=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:3576
#2  0x00006313b85daff0 in klog::drill::after_connection (result=0x7f9b1d7feb50, active=0x6313c8d85e70) at src/drill.rs:32

Thread 3 "data-plane" hit Hardware watchpoint 1: -location active.ptr.pointer.data.v.value

Old value = core::sync::atomic::private::Align8<usize> (0)
New value = core::sync::atomic::private::Align8<usize> (18446744073709551615)
0x00006313b85d7de0 in core::sync::atomic::atomic_sub<usize, usize> (dst=0x6313c8d85e70, val=1, order=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4372
4372	            Relaxed => intrinsics::atomic_xsub::<T, U, { AO::Relaxed }>(dst, val),
#0  0x00006313b85d7de0 in core::sync::atomic::atomic_sub<usize, usize> (dst=0x6313c8d85e70, val=1, order=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:4372
#1  core::sync::atomic::Atomic<usize>::fetch_sub (self=0x6313c8d85e70, val=1, order=core::sync::atomic::Ordering::Relaxed) at /home/ada/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/src/rust/library/core/src/sync/atomic.rs:3576
#2  0x00006313b85cfaf9 in data_plane::{impl#2}::drop (self=0x7f9b1d7feb48) at src/bin/data-plane.rs:35
[Thread 0x7f9b1d7ff6c0 (LWP 315383) exited]

Thread 1 "data-plane" received signal SIGTERM, Terminated.
[Switching to Thread 0x7f9b1dbe1780 (LWP 315248)]
0x00007f9b1d92b7b4 in accept4 () from /host/lib/x86_64-linux-gnu/libc.so.6
[Inferior 1 (process 315248) detached]
~~~

Follow the value. The good frame: `try_admit` takes the slot (0 → 1), and `Permit::drop` at `data-plane.rs:35` gives it back (1 → 0). The damaged frame: 0 → 1, then 1 → 0 in **`klog::drill::after_connection` at `drill.rs:32`**, then 0 → **18446744073709551615** in `Permit::drop`. That's `usize::MAX`: subtracting 1 from an unsigned 0 wraps around. From then on `current < CONNECTIONS` is false, and `try_admit` turns every connection away. The last frame doesn't trigger the watchpoint at all, because a refused connection never writes the counter.

Two writes for one connection is the bug. The fix is to delete the early release: the `Permit` already owns the slot, and dropping it is the only release. Press Ctrl-C in gdb, then `detach` and `quit`, to leave the process running without the debugger. Note what attaching cost: every thread stopped while gdb stopped, and every stop was a pause the clients saw. On a production process, prefer a core: `gcore PID` writes one from a live process without killing it.

### Step 6. Break it: ship a stripped binary

Production binaries are usually **stripped**. The debug info is several times the size of the code, and it describes your source to anyone who has the file. The usual practice is to split it off at build time, keep it in a symbol store, and leave a link to it in the binary. Do that with the drills build, and crash the stripped copy:

~~~bash
rm -rf ship symbols && mkdir ship symbols
cp target/debug/data-plane ship/
objcopy --only-keep-debug ship/data-plane symbols/data-plane.debug
strip ship/data-plane
objcopy --add-gnu-debuglink=symbols/data-plane.debug ship/data-plane
ls -l target/debug/data-plane ship/data-plane symbols/data-plane.debug
readelf -n ship/data-plane symbols/data-plane.debug | grep -E '^File|Build ID'
rm -f /tmp/klog.sock core
(ulimit -c unlimited; exec ./ship/data-plane unix /tmp/klog.sock) & sleep 0.5
./target/debug/send-frame /tmp/klog.sock drill:null
wait $!; echo "exit $?"
../debug/gdb -batch -ex 'bt 3' ship/data-plane core
../debug/run eu-unstrip -n --core core
cp symbols/data-plane.debug ship/
../debug/gdb -batch -ex 'bt 3' ship/data-plane core
~~~

~~~text
$ rm -rf ship symbols && mkdir ship symbols
$ cp target/debug/data-plane ship/
$ objcopy --only-keep-debug ship/data-plane symbols/data-plane.debug
$ strip ship/data-plane
$ objcopy --add-gnu-debuglink=symbols/data-plane.debug ship/data-plane
$ ls -l target/debug/data-plane ship/data-plane symbols/data-plane.debug
-rwxr-xr-x 1 ada ada  483416 Dec 15 02:13 ship/data-plane
-rwxr-xr-x 1 ada ada 5023560 Dec 15 02:13 symbols/data-plane.debug
-rwxr-xr-x 2 ada ada 5505928 Dec 15 02:12 target/debug/data-plane
$ readelf -n ship/data-plane symbols/data-plane.debug | grep -E '^File|Build ID'
readelf: Error: Unable to find program interpreter name
File: ship/data-plane
    Build ID: d81963f2deeca675bcf7b1793e825e7a121507a1
File: symbols/data-plane.debug
    Build ID: d81963f2deeca675bcf7b1793e825e7a121507a1
$ rm -f /tmp/klog.sock core
$ (ulimit -c unlimited; exec ./ship/data-plane unix /tmp/klog.sock) & sleep 0.5
unix /tmp/klog.sock
$ ./target/debug/send-frame /tmp/klog.sock drill:null
closed with no answer (0 bytes)
$ wait $!; echo "exit $?"
exit 139
$ ../debug/gdb -batch -ex 'bt 3' ship/data-plane core
[New LWP 315453]
[New LWP 315450]
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
Core was generated by `./ship/data-plane unix /tmp/klog.sock'.
Program terminated with signal SIGSEGV, Segmentation fault.
#0  0x000058e64a666215 in ?? ()
[Current thread is 1 (Thread 0x7fe795dff6c0 (LWP 315453))]
#0  0x000058e64a666215 in ?? ()
#1  0x000058e64a6640c6 in ?? ()
#2  0x000058e64a65a54f in ?? ()
$ ../debug/run eu-unstrip -n --core core
0x58e64a637000+0x79000 d81963f2deeca675bcf7b1793e825e7a121507a1@0x58e64a63732c . - /home/ada/hotspot/wire/klog/ship/data-plane
0x7fe795e00000+0x212000 36332baa6d9a6dea0fc8a69c4fabb902da2741ed@0x7fe795e00390 - - /usr/lib/x86_64-linux-gnu/libc.so.6
0x7fe79622c000+0x2000 b575fffb3a9cfac91fd3cfc3558f38895a73a8b0@0x7fe79622c5a0 . - linux-vdso.so.1
0x7fe79622e000+0x3a000 884fd6f65060dd803c8c4746f5e022dfc0e278ad@0x7fe79622e2d8 - - /usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2
0x7fe7961ea000+0x2d3a8 58736497cba1173fec6ad05c75e996dacefd1def@0x7fe7961ea310 /lib/x86_64-linux-gnu/libgcc_s.so.1 - libgcc_s.so.1
$ cp symbols/data-plane.debug ship/
$ ../debug/gdb -batch -ex 'bt 3' ship/data-plane core
[New LWP 315453]
[New LWP 315450]
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
Core was generated by `./ship/data-plane unix /tmp/klog.sock'.
Program terminated with signal SIGSEGV, Segmentation fault.
#0  0x000058e64a666215 in sum_bytes (bytes=0x0, len=10) at native/sum_bytes.c:7
7	        sum += bytes[i];
[Current thread is 1 (Thread 0x7fe795dff6c0 (LWP 315453))]
#0  0x000058e64a666215 in sum_bytes (bytes=0x0, len=10) at native/sum_bytes.c:7
#1  0x000058e64a6640c6 in klog::drill::on_frame (payload=&[u8](size=10) = {...}) at src/drill.rs:20
#2  0x000058e64a65a54f in klog::data_plane::serve<std::os::unix::net::stream::UnixStream> (stream=0x7fe795dfebc0) at src/data_plane.rs:34
~~~

- The binary shrank from 5.5 MB to 483 KB. Almost all of it was debug info.
- Both files carry the same **build ID**. `readelf`'s error is about the `.debug` file: it keeps the section headers but none of the program's contents, so it has no interpreter path to print.
- With the debug file out of reach, every frame is `??`. The addresses are still correct. There's just nothing to turn them into names.
- `eu-unstrip -n --core` lists every file mapped into the crashed process, with its build ID. That's how you know *which* debug file to fetch: from your own store, or, for distribution packages, from a **debuginfod** server, which serves debug files by build ID.
- With the debug file next to the binary, where the debug link says to look, the same core gives the same answer as step 3. The core never changed. Only what gdb could read changed.

### Step 7. Follow a Python crash into C

Python reaches native code through extension modules and `ctypes`. A bug on the native side kills the interpreter, and Python's own traceback ends at the call. Build `sum_bytes.c` as a shared library, with debug info, and call it from Python. Create `wire/klog/drills/sum_ctypes.py`:

<!-- file: wire/klog/drills/sum_ctypes.py -->
~~~python
"""Call the C sum_bytes from Python through ctypes."""

import ctypes
import sys

lib = ctypes.CDLL(sys.argv[1])
lib.sum_bytes.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
lib.sum_bytes.restype = ctypes.c_uint64


def total(data, length):
    return lib.sum_bytes(data, length)


def main():
    data = bytes(range(256)) * (64 * 1024)  # 16 MiB
    if sys.argv[2] == "busy":
        for _ in range(10_000):
            total(data, len(data))
    else:
        # The length is in bits, not bytes: eight times the buffer.
        print(total(data, len(data) * 8))


main()
~~~

<!-- run: cd wire/klog && cc -g -shared -fPIC native/sum_bytes.c -o target/libsum_bytes.so && ! python3 -X faulthandler drills/sum_ctypes.py target/libsum_bytes.so crash -->

The crash mode passes a length in bits where C expects bytes. Run it in the container, where gdb has this Python's debug symbols. `-X faulthandler` makes Python print its own stack when a fatal signal arrives. Then open the core, and finally catch the busy mode in the act with py-spy:

~~~bash
cc -g -shared -fPIC native/sum_bytes.c -o target/libsum_bytes.so
rm -f core
../debug/run python3 -X faulthandler drills/sum_ctypes.py target/libsum_bytes.so crash; echo "exit $?"
ls -l core
../debug/run gdb -q -batch -ex 'bt 8' -ex 'py-bt' /usr/bin/python3 core
../debug/run sh -c 'python3 drills/sum_ctypes.py target/libsum_bytes.so busy & sleep 1; py-spy dump --native --pid $!; kill $!'
~~~

~~~text
$ cc -g -shared -fPIC native/sum_bytes.c -o target/libsum_bytes.so
$ rm -f core
$ ../debug/run python3 -X faulthandler drills/sum_ctypes.py target/libsum_bytes.so crash; echo "exit $?"
Fatal Python error: Segmentation fault

Current thread 0x00007d7a0a3a9080 (most recent call first):
  File "/home/ada/hotspot/wire/klog/drills/sum_ctypes.py", line 12 in total
  File "/home/ada/hotspot/wire/klog/drills/sum_ctypes.py", line 22 in main
  File "/home/ada/hotspot/wire/klog/drills/sum_ctypes.py", line 25 in <module>
Segmentation fault (core dumped)
exit 139
$ ls -l core
-rw------- 1 ada ada 22196224 Dec 15 02:13 core
$ ../debug/run gdb -q -batch -ex 'bt 8' -ex 'py-bt' /usr/bin/python3 core
[New LWP 7]
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
Core was generated by `python3 -X faulthandler drills/sum_ctypes.py target/libsum_bytes.so crash'.
Program terminated with signal SIGSEGV, Segmentation fault.
#0  0x00007d7a0a448c0c in pthread_kill () from /lib/x86_64-linux-gnu/libc.so.6
#0  0x00007d7a0a448c0c in pthread_kill () from /lib/x86_64-linux-gnu/libc.so.6
#1  0x00007d7a0a3ef27e in raise () from /lib/x86_64-linux-gnu/libc.so.6
#2  <signal handler called>
#3  0x00007d7a0a0af126 in sum_bytes (bytes=0x7d7a090ad030 "", len=134217728) at native/sum_bytes.c:7
#4  0x00007d7a0a0bab16 in ?? () from /lib/x86_64-linux-gnu/libffi.so.8
#5  0x00007d7a0a0b73ef in ?? () from /lib/x86_64-linux-gnu/libffi.so.8
#6  0x00007d7a0a0ba0be in ffi_call () from /lib/x86_64-linux-gnu/libffi.so.8
#7  0x00007d7a0a0cd11c in _call_function_pointer (argtypecount=<optimized out>, argcount=2, resmem=0x7ffe4fc46740, restype=<optimized out>, atypes=<optimized out>, avalues=0x7ffe4fc46720, pProc=0x7d7a0a0af0f9 <sum_bytes>, flags=<optimized out>) at ../Modules/_ctypes/callproc.c:931
Traceback (most recent call first):
  File "/home/ada/hotspot/wire/klog/drills/sum_ctypes.py", line 12, in total
    return lib.sum_bytes(data, length)
  File "/home/ada/hotspot/wire/klog/drills/sum_ctypes.py", line 22, in main
    print(total(data, len(data) * 8))
  File "/home/ada/hotspot/wire/klog/drills/sum_ctypes.py", line 25, in <module>
    main()
$ ../debug/run sh -c 'python3 drills/sum_ctypes.py target/libsum_bytes.so busy & sleep 1; py-spy dump --native --pid $!; kill $!'
Process 8: python3 drills/sum_ctypes.py target/libsum_bytes.so busy
Python v3.12.3 (/usr/bin/python3.12)

Thread 8 (active)
    sum_bytes (sum_bytes.c:6)
    0x7c9befdc9b16 (libffi.so.8.1.4)
    0x7c9befdc63ef (libffi.so.8.1.4)
    ffi_call (libffi.so.8.1.4)
    0x7c9befddc11c (_ctypes.cpython-312-x86_64-linux-gnu.so)
    0x7c9befdd72af (_ctypes.cpython-312-x86_64-linux-gnu.so)
    total (sum_ctypes.py:12)
    main (sum_ctypes.py:19)
    <module> (sum_ctypes.py:25)
    0x7c9bf00e31ca (libc.so.6)
~~~

Three views of the same failure:

- **faulthandler** names the Python line, `total` at line 12, and stops there. Python can't see past its own frames.
- **gdb on the core** shows the whole stack. Frames 0–1 are faulthandler re-raising the signal after printing, so the process still dies and dumps a core. Frame 2, `<signal handler called>`, marks where the kernel interrupted the program to run that handler. Frame 3 is the fault: `sum_bytes` with `len=134217728`, eight times the 16 MiB buffer. Below it are `libffi` and `_ctypes`, the machinery that turns a Python call into a C call. `py-bt`, from `python3-dbg`, reads the interpreter's own data structures in the core and prints the Python stack, source lines included.
- **py-spy** reads a *running* process from outside, without stopping it for more than a moment. `--native` merges both stacks: `sum_bytes.c:6` under `total (sum_ctypes.py:12)`. This is the tool for a Python service that's stuck or slow in native code.

How far past the buffer did the C code get before the kernel stopped it?

~~~bash
../debug/run gdb -q -batch -ex 'frame 3' -ex 'p i' -ex 'p len' -ex 'p/x bytes + i' /usr/bin/python3 core
~~~

~~~text
$ ../debug/run gdb -q -batch -ex 'frame 3' -ex 'p i' -ex 'p len' -ex 'p/x bytes + i' /usr/bin/python3 core
[New LWP 7]
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
Core was generated by `python3 -X faulthandler drills/sum_ctypes.py target/libsum_bytes.so crash'.
Program terminated with signal SIGSEGV, Segmentation fault.
#0  0x00007d7a0a448c0c in pthread_kill () from /lib/x86_64-linux-gnu/libc.so.6
#3  0x00007d7a0a0af126 in sum_bytes (bytes=0x7d7a090ad030 "", len=134217728) at native/sum_bytes.c:7
7	        sum += bytes[i];
$1 = 23347152
$2 = 134217728
$3 = 0x7d7a0a6f1000
~~~

The buffer is 16,777,216 bytes, but the loop reached byte 23,347,152 before the fault: 6.5 MB of memory that wasn't its to read. The faulting address ends in `000`. That's the start of a page that isn't mapped. **An out-of-bounds read doesn't fault at the end of the buffer. It faults at the first unmapped page after it**, and every byte before that was read without complaint. A smaller mistake, say one byte, wouldn't crash at all. It would just add one wrong byte to the sum. That's why Core 05 ran this code under AddressSanitizer: ASan checks every access, not just the ones that leave the mapping.

### Step 8. Run the gate

The [gate](../gate/README.md) now does what you did in step 3, with no one watching. It requires that the drills feature is off by default, builds the drills, crashes the null drill, finds the core, and requires the backtrace to name `sum_bytes` with `bytes=0x0` at a line of `sum_bytes.c`, called from `klog::drill::on_frame`. It uses the host's `gdb` if there is one, and `wire/debug/gdb` if not.

<!-- run: bash "$BLUEPRINT_ROOT/2-core/06-linux-networking-and-profiling/gate/run.sh" "$PWD" -->

~~~bash
bash /path/to/Blueprint/2-core/06-linux-networking-and-profiling/gate/run.sh "$PWD"
~~~

Run it from the repository root, as in lesson 14. It ends with the frame it found:

~~~text
tcp: split frames, corrupt header refusal, HTTP bounds, and span ancestry passed
unix: split frames, corrupt header refusal, HTTP bounds, and span ancestry passed
tcp: split frames, corrupt header refusal, HTTP bounds, and span ancestry passed
unix: split frames, corrupt header refusal, HTTP bounds, and span ancestry passed
core core: sum_bytes (bytes=0x0, len=10) at native/sum_bytes.c:7
~~~

## Check it

From the core files alone, without the source open, say for each drill: the signal, the thread, the first frame in your own code, and the value that was wrong. For the watchpoint, say which two lines wrote the counter for one connection. Explain why the stripped binary's core gave `??` and what brought the names back.

## If it goes wrong

- **No `core` file after a crash.** Check `ulimit -c` in the shell that started the program (the subshell's `ulimit -c unlimited` only applies inside it), and `cat /proc/sys/kernel/core_pattern`. A pattern starting with `|` sends the core to another program. See step 1.
- **`??` frames.** gdb doesn't have a file the process used: the exact binary, its debug info, or the host's libraries. Check build IDs with `eu-unstrip -n --core core`.
- **`ptrace: Operation not permitted` when attaching.** Attach through `../debug/gdb`, which has `SYS_PTRACE`. On a host gdb, `ptrace_scope` 1 lets you attach only to your own children.
- **The watchpoint never fires.** Check that `frame function` selected `run`. If the binary was rebuilt with changes, the name in `watch.gdb` must match `bt` exactly.

**Explain it:** What's in a core file, and what isn't? Why does gdb need the exact binary, not one built from the same source? What did `-g` add, and what did `strip` take away? Why did one panic cost a connection and the other the whole process? Why did 139 and 134 mean different signals? How does a hardware watchpoint differ from a breakpoint, and why can't you have many? Why did reading past a buffer fault 6.5 MB later instead of right away? When would you attach to a live process, and when would you rather take a core with `gcore`?

**Read.** The GDB manual: [*Examining the Stack*](https://sourceware.org/gdb/current/onlinedocs/gdb.html/Stack.html), [*Setting Watchpoints*](https://sourceware.org/gdb/current/onlinedocs/gdb.html/Set-Watchpoints.html), and [*Debugging Information in Separate Files*](https://sourceware.org/gdb/current/onlinedocs/gdb.html/Separate-Debug-Files.html). `man 5 core`. The py-spy [README](https://github.com/benfred/py-spy).

Optional: [Ask who is ready, or hear when it's done](16-ask-who-is-ready-or-hear-when-its-done.md), on the loops below every async runtime.
