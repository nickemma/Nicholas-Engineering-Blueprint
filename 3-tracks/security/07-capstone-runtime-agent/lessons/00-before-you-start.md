# 00 Before you start

In [Detection and response](../../04-detection-and-response/README.md), you built a sensor. It saw how somebody got into the shop, and it told you. But when you read it, it had happened.

This time, you build something that says no. A program inside the kernel knows what each service on a machine may do: which programs it starts, where it connects, where it writes. Everything else is refused, *before* it happens. The rules come from a desk that looks after many machines. And a person signs them, because one day somebody will take over the desk.

~~~text
   a person                    the desk (Go)                      a machine
  ┌──────────┐  signed     ┌────────────────────┐  calls    ┌───────────────────┐
  │ policy   │ ──────────▶ │ first one machine, │ ◀──────── │ the agent (Rust)  │
  │ + key    │             │ then all of them   │           │   rules ▼  ▲ news │
  └──────────┘ ◀────────── └────────────────────┘           │ ─────────────────  │
               what was refused, and who's silent           │ the kernel's half │
                                                            │   shop: yes / no  │
                                                            └───────────────────┘
~~~

It has the same shape as Switchyard: one half makes decisions slowly and for everybody, and the other one carries them out quickly, in the middle of each request. Products of this kind are called *runtime security*, and [Tetragon](https://tetragon.io/), [KubeArmor](https://kubearmor.io/) and [Falco](https://falco.org/) are the ones you'll meet.

This is a capstone. It takes three weeks, and there's less help than before. You need your lab from Part 04, Rust from [Rust for systems](../../../../2-core/05-rust-for-systems/README.md), and Go from the core.

**[The rules](../../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too.** You'll try to get around your own agent, in a virtual machine without a network. Nothing of that belongs on a machine that isn't yours.

## Write the design before you build

Take an evening for it, and one page. [Write the design before you build](../../../design-docs.md) shows you how. Answer these before you look at lesson 01, and don't change your answers later. At the end, you'll write next to them what really happened.

1. What does the kernel do if it doesn't know a service? What if nobody has given it any rules yet?
2. The agent crashes at three in the morning. What may the shop do until somebody wakes up?
3. Somebody has taken over the desk. What's the worst that they can do to your machines?
4. You've forgotten something in a policy. How many machines stop working before you notice?
5. Somebody is in the shop, and the shop runs as root. Which of your answers are still true?

## Set up

You need what Part 04 needed: Docker, Rust 1.100 or newer with `rust-src` and the `musl` target. And Go 1.27 or newer.

~~~bash
mkdir ~/agent-lab && cd ~/agent-lab
~~~

<!-- run: git init -q && git config user.name Ada && git config user.email ada@example.com && printf 'target/\nbin/\nout/\n*.secret\n' > .gitignore -->

~~~bash
git init -q && git config user.name Ada && git config user.email ada@example.com
printf 'target/\nbin/\nout/\n*.secret\n' > .gitignore
~~~

The virtual machine and the shop are the ones from Part 04. If you still have them, copy them:

~~~bash
cp -r ~/watch-lab/{vm,vm.sh,shop} .
~~~

<details><summary>All of these files, if you don't</summary>

<!-- file: vm/Dockerfile -->
~~~dockerfile
# A virtual machine in a container: QEMU, Ubuntu's own kernel, and a file system that fits in memory.
# It also brings bpf-linker, which turns Rust into programs for the kernel. The hash says that it's the file we've tried.
FROM ubuntu:26.04
ADD --checksum=sha256:0e9b2b30f68898177f1cb6f0ecbfa909a82479473a49a0ef66529fd088e3e410 \
    https://github.com/aya-rs/bpf-linker/releases/download/v0.13.0/bpf-linker-x86_64-unknown-linux-musl.tar.zst /tmp/linker.tar.zst
RUN apt-get update && apt-get install -y --no-install-recommends qemu-system-x86 busybox-static cpio zstd \
 && mkdir /linker && tar -x --zstd -C /linker -f /tmp/linker.tar.zst \
 && cd /tmp && apt-get download $(apt-cache depends linux-image-virtual | awk '/Depends: linux-image-[0-9]/{print $2}') \
 && dpkg-deb -x linux-image-*.deb k && cp k/boot/vmlinuz-* /vmlinuz && rm -rf /tmp/* /var/lib/apt/lists/*
RUN mkdir -p /vm/bin /vm/etc /vm/proc /vm/sys /vm/dev /vm/tmp /vm/lab/out /vm/lib64 /vm/lib/x86_64-linux-gnu \
 && cp /bin/busybox /vm/bin/ && cp /bin/dash /vm/bin/sh && cp /lib/x86_64-linux-gnu/libc.so.6 /vm/lib/x86_64-linux-gnu/ && cp /lib64/ld-linux-x86-64.so.2 /vm/lib64/ \
 && printf 'root:x:0:0::/:/bin/sh\nada:x:1000:1000::/tmp:/bin/sh\nshop:x:2000:2000::/tmp:/bin/sh\n' > /vm/etc/passwd \
 && echo 'root:not-a-real-hash' > /vm/etc/shadow && chmod 600 /vm/etc/shadow
COPY init /vm/init
COPY boot.sh /boot.sh
RUN chmod +x /vm/init /boot.sh && cd /vm && find . | cpio -o -H newc 2> /dev/null > /base.cpio && chmod 644 /vmlinuz /base.cpio
ENTRYPOINT ["/boot.sh"]
~~~

<!-- file: vm/init -->
~~~bash
#!/bin/busybox sh
# The first process in the VM. It runs /lab/run, saves what's in /lab/out, and switches the machine off.
/bin/busybox --install /bin 2> /dev/null # each command gets a name of its own, except for sh, which is there already
export PATH=/lab:/bin
mount -t proc proc /proc
mount -t sysfs sys /sys
mount -t devtmpfs dev /dev 2> /dev/null
mount -t securityfs security /sys/kernel/security
mount -t tracefs trace /sys/kernel/tracing
mkdir -p /run
mount -t cgroup2 cgroup /sys/fs/cgroup
ip link set lo up
echo # the firmware leaves its last line open
cd /lab && sh /lab/run
echo $? > /lab/out/status
tar -c -C /lab/out . > /dev/vda
poweroff -f
~~~

<!-- file: vm/boot.sh -->
~~~bash
#!/bin/sh
# In the container: /in has the files for the VM's /lab, and /out gets what the VM leaves in /lab/out. $1: seconds until we give up.
mkdir -p /tmp/root/lab && cp -r /in/. /tmp/root/lab/
(cd /tmp/root && find . | cpio -o -H newc -R 0:0 2> /dev/null) > /tmp/more.cpio
cat /base.cpio /tmp/more.cpio > /tmp/initrd
truncate -s 256M /tmp/disk
accel=tcg cpu=max
[ -w /dev/kvm ] && accel=kvm cpu=host
timeout -s KILL "$1" qemu-system-x86_64 -accel $accel -cpu $cpu -m 1024 -smp 2 -nographic -no-reboot -nic none \
    -kernel /vmlinuz -initrd /tmp/initrd -append "console=ttyS0 quiet panic=-1 rdinit=/init" \
    -drive file=/tmp/disk,format=raw,if=virtio
tar -x -m -C /out -f /tmp/disk
~~~

<!-- file: vm.sh -->
~~~bash
#!/usr/bin/env bash
# vm.sh SCRIPT [FILE...]: boots the VM, runs the script in it as root, and puts what it leaves in /lab/out into out/.
# It ends with the exit status of the script.
set -euo pipefail
script=$1 && shift
lab=$(cd "$(dirname "$0")" && pwd)
docker build -q -t watch-vm "$lab/vm" > /dev/null # takes no time if nothing has changed
in=$(mktemp -d)
trap 'rm -rf "$in"' EXIT
cp "$script" "$in/run"
(($# == 0)) || cp "$@" "$in/"
rm -rf "$lab/out" && mkdir -p "$lab/out"
kvm=()
[[ -w /dev/kvm ]] && kvm=(--device /dev/kvm --group-add "$(stat -c %g /dev/kvm)")
docker run --rm --network none "${kvm[@]}" --user "$(id -u):$(id -g)" \
    -v "$in:/in:ro" -v "$lab/out:/out" watch-vm "${VM_SECONDS:-60}" < /dev/null | tr -d '\r' | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g; s/\x1bc//g' |
    grep -v -E '^(SeaBIOS|iPXE|Booting from|$)|reboot: Power down' || true
[[ -s $lab/out/status ]] || { echo "vm.sh: the VM didn't get to the end" >&2; exit 1; }
status=$(< "$lab/out/status") && rm "$lab/out/status"
exit "$status"
~~~

<!-- file: shop/Cargo.toml -->
~~~toml
[package]
name = "shop"
version = "0.1.0"
edition = "2024"
~~~

<!-- file: shop/src/main.rs -->
~~~rust
//! shop: a small web shop, as you find them everywhere. It's the thing that we watch.
use std::io::{BufRead, BufReader, Result, Write};
use std::net::{TcpListener, TcpStream};
use std::process::Command;

/// decode turns %20 and + back into what they stand for.
fn decode(text: &str) -> String {
    let (mut out, mut rest) = (Vec::new(), text.as_bytes());
    while let Some((&first, after)) = rest.split_first() {
        let hex = after.get(..2).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok());
        let (byte, next) = match (first, hex) {
            (b'%', Some(byte)) => (byte, &after[2..]),
            (b'+', _) => (b' ', after),
            _ => (first, after),
        };
        out.push(byte);
        rest = next;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn report(day: &str) -> Result<String> {
    let out = Command::new("/bin/sh").args(["-c", &format!("cat /srv/orders/{day}-* | wc -l")]).output()?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn order(id: &str) -> Result<String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Ok("that's no order\n".into());
    }
    std::fs::read_to_string(format!("/srv/orders/{id}"))
}

fn answer(mut visitor: TcpStream) -> Result<()> {
    let mut line = String::new();
    BufReader::new(&visitor).read_line(&mut line)?;
    let path = line.split(' ').nth(1).unwrap_or("/");
    let body = match path.split_once('=') {
        Some(("/order?id", id)) => order(id),
        Some(("/report?day", day)) => report(&decode(day)),
        _ => Ok("the shop is open\n".into()),
    }
    .unwrap_or_else(|_| "not found\n".into());
    write!(visitor, "HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len())
}

fn main() -> Result<()> {
    // The settings have the password of the database, and nobody else may read them.
    let settings = std::fs::read_to_string("/srv/settings")?;
    let database = settings.lines().next().unwrap_or("");
    let shop = TcpListener::bind("127.0.0.1:8080")?;
    for visitor in shop.incoming() {
        drop(TcpStream::connect(database)); // is it still there?
        let _ = answer(visitor?);
    }
    Ok(())
}
~~~

<!-- run: chmod +x vm.sh -->

~~~bash
chmod +x vm.sh
~~~

</details>

The settings for the kernel's half are the ones you know, too:

<!-- file: rustfmt.toml -->
~~~toml
max_width = 140
use_small_heuristics = "Max"
~~~

<!-- file: Cargo.toml -->
~~~toml
[workspace]
members = ["agent", "shop", "tries"]
exclude = ["kernel"]
resolver = "3"

[profile.release]
panic = "abort"
strip = true
~~~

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

<!-- run: chmod +x build.sh -->

~~~bash
chmod +x build.sh
~~~

`shop` has a hole, and you know it from Part 04: what a visitor writes into `day` ends up in a shell. In real life, you'd repair that today. But there's always one more hole that you don't know yet. This one plays its part.

Save your design as `DESIGN.md`, and commit it.

**Read.** The kernel's page on [LSM BPF programs](https://docs.kernel.org/bpf/prog_lsm.html). It's short. Then find `security_file_open` in [the list of hooks](https://github.com/torvalds/linux/blob/master/include/linux/lsm_hook_defs.h), and read the names around it. Each of them is a question that the kernel asks before it does something.
