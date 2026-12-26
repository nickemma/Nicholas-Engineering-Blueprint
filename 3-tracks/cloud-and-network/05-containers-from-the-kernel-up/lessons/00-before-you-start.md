# 00 Before you start

Use Linux on x86-64 with Rust 1.89+, Cargo and Python 3.11+. WSL 2 works too, and it's what the reference used. The code has the few lines that ARM64 needs, but nobody has run it there yet. This module starts a new workspace with a single Rust crate, and you don't need root for anything after this page. It assumes you've finished these:

- [Shipping safely, lesson 01](../../../../2-core/08-shipping-safely/lessons/01-a-container-is-a-process.md), where you made a container with `unshare` and a cgroup by hand. Here you write the program that does it.
- [Rust for systems](../../../../2-core/05-rust-for-systems/README.md), for `unsafe`, calling C, and reading bytes from strangers.
- [Linux, networking and profiling](../../../../2-core/06-linux-networking-and-profiling/README.md), for system calls and `strace`.
- [Networking in depth, lesson 01](../../01-networking-in-depth/lessons/01-calibrate-a-network-you-can-break.md), for network namespaces and `veth` pairs.

## Setup card

These are the only packages, and `slirp4netns` is probably the only one you don't have:

~~~bash
sudo apt install build-essential curl iproute2 jq nftables procps slirp4netns strace xxd
~~~

From the Blueprint checkout, save its absolute path, then make the workspace:

~~~bash
export BLUEPRINT_ROOT="$PWD"
mkdir -p "$HOME/switchyard-runtime" && cd "$HOME/switchyard-runtime"
git init; printf 'target/\nrootfs/\n' > .gitignore
rustc --version && cargo --version && python3 --version
~~~

## Check your machine

Containers need a lot from the kernel, and a few distributions switch parts of it off. Find out now:

~~~bash
uname -r; stat -fc %T /sys/fs/cgroup
unshare -rum sh -c 'hostname box && mount -t tmpfs none /mnt && echo "namespaces: ok"'
systemd-run --user --scope --quiet -p Delegate=yes sh -c 'cat /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/cgroup.controllers'
ls /dev/net/tun; slirp4netns --version | head -1
~~~

~~~text
6.18.58.1-microsoft-standard-WSL2
cgroup2fs
namespaces: ok
cpu memory pids
/dev/net/tun
slirp4netns version 1.2.1
~~~

| Line | What you need |
|---|---|
| Kernel | 5.19 or newer. Lesson 03 reads `memory.peak`, and older kernels don't have it |
| File system of `/sys/fs/cgroup` | `cgroup2fs`. If it says `tmpfs`, your system still uses the old version 1 |
| `namespaces: ok` | See below if there's an error |
| Controllers | `cpu`, `memory` and `pids` at least. More doesn't hurt |
| `/dev/net/tun` and slirp4netns | Lesson 07 needs both |

**`Operation not permitted` or `Permission denied` on Ubuntu 24.04 or newer.** Ubuntu lets everybody make a user namespace, but takes the power away that you'd have in it. That's on purpose: this power has been the first step of many attacks on the kernel. For this module you have to allow it:

~~~bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
~~~

It lasts until the next restart. Set it back to `1` when you stop working, above all on a machine that others use too.

**`Failed to connect to bus`.** There's no systemd session for your user. Log in directly instead of using `su`. On WSL, put `systemd=true` under `[boot]` in `/etc/wsl.conf`, and run `wsl --shutdown` in Windows.

## What you'll download

Lessons 05 to 08 pull `alpine:3.22` (4 MB) and `redis:7-alpine` (about 17 MB) from Docker Hub, without an account. Everything else, the tests and the gate included, runs without a network once Cargo has fetched the crates.

| What | How much |
|---|---|
| Images, downloaded and unpacked | under 100 MB |
| Cargo's build directory | up to 2 GB |
| One full test run | about 20 seconds |

## How the module fits together

~~~text
switchyard-runtime/
├── lab/       two scripts: a small root file system, and a part of the cgroup tree
├── rootfs/    what the first one makes (not committed)
└── runbox/    Rust: the library, and the program rb
~~~

`rb` does one thing: it runs one container and ends with it. The capstone that follows starts many of them, on several nodes, and keeps them alive.

You'll write into a program that can start other programs, so keep one habit from the first day: only run images that you'd also run without a container. The locks come in lesson 08, and even then they're yours, and not reviewed by anybody else.

Start with [Start a process in its own world](01-start-a-process-in-its-own-world.md).
