# 00 Before you start

So far, you've kept attackers out. One day, one gets in anyway: through a hole that nobody knew, or with a key that somebody lost. Then the question is how long it takes until you notice, and whether you can say afterwards what happened. In many companies, the answer is "months" and "no".

In this module you'll build the part that notices. A small program runs *inside the Linux kernel* and sees each program that starts, each file that's opened and each connection. You turn that into a record that nobody can quietly change, write rules for it, test the rules like code, and follow an attack from the first alarm to the report.

You need Rust from [Rust for systems](../../../../2-core/05-rust-for-systems/README.md), some Python, some SQL, and [Identity and access](../../03-identity-and-access/README.md). You need no kernel programming. If you've read about system calls in [the foundations](../../../../1-foundations/02-how-the-machine-works/lessons/04-programs-and-processes.md), you know enough to begin.

**[The rules](../../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too.** The attacks in this module run in a virtual machine without a network, against a shop that you've put there yourself.

## A machine that you may break

A program in the kernel can see everything. A mistake there can stop the machine. So yours gets a machine of its own, which lives for three seconds. It's a virtual machine in a container, with Ubuntu's kernel, a few hundred small commands, and no disk and no network.

~~~bash
mkdir ~/watch-lab && cd ~/watch-lab
git init -q
~~~

<!-- file: .gitignore -->
~~~text
target/
bin/
out/
*.db
heads
~~~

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

If your processor can help (`/dev/kvm` is there), the machine starts in about a second. Without it, QEMU imitates the processor, and it takes a few times as long. On WSL, `/dev/kvm` is normally there.

<!-- run: chmod +x vm.sh && printf 'uname -r\nid\ncat /sys/kernel/security/lsm\necho\nls /lab\necho hello > out/hello\n' > /tmp/look.sh && ./vm.sh /tmp/look.sh && cat out/hello -->

~~~bash
chmod +x vm.sh
printf 'uname -r\nid\ncat /sys/kernel/security/lsm\necho\nls /lab\necho hello > out/hello\n' > /tmp/look.sh
./vm.sh /tmp/look.sh
cat out/hello
~~~

~~~text
$ chmod +x vm.sh
$ printf 'uname -r\nid\ncat /sys/kernel/security/lsm\necho\nls /lab\necho hello > out/hello\n' > /tmp/look.sh
$ ./vm.sh /tmp/look.sh
7.0.0-56-generic
uid=0(root) gid=0
lockdown,capability,landlock,yama,apparmor,bpf,ima,evm
out  run
$ cat out/hello
hello
~~~

The first time, Docker builds the image, which downloads about 200 MB. Afterwards, look at the third line: `bpf` is in the list of the kernel's security modules. You'll need that in lesson 03.

The `ADD` line in the image's file is worth a look, too. It brings `bpf-linker`, a program that somebody else has built, and it names its SHA-256. If the file on the server changes one day, your build stops. You'll hear more about that in the next part of this track.

## Rust for the kernel

The part that runs in the kernel is written in Rust, and compiled for a processor that doesn't exist: BPF. That needs the source of Rust's core library, and the other part of your sensor needs a target that brings its own C library:

~~~bash
rustup component add rust-src
rustup target add x86_64-unknown-linux-musl
~~~

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. Times, process numbers and hashes will differ.

[Lesson 01](01-a-program-inside-the-kernel.md) puts your first program into the kernel.
