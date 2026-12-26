# 00 Before you start

Use Linux with Rust 1.89+, Cargo and Python 3.11+. WSL 2 works, and it's what the reference used. It assumes you've finished these:

- [Rust foundations](../../../../2-core/04-rust-foundations/README.md), for the `klog` crate and its frames. You build on it here.
- [A Rust storage engine](../../03-rust-storage-engine/README.md), for publishing files by rename and thinking in crashes.
- [Event streams](../../../shared-units/event-streams/README.md), for topics, partitions, offsets and consumer groups, seen from the outside. In this module you build the inside.

## Setup card

You need two small programs to look under the surface:

~~~bash
sudo apt install strace xxd
~~~

From the Blueprint checkout, save its absolute path. Set `KLOG_DIR` to the directory where you finished the Core 04 crate, and copy it into a new workspace:

~~~bash
export BLUEPRINT_ROOT="$PWD"
export KLOG_DIR="$HOME/klog"
mkdir -p "$HOME/switchyard-streams/klog" && cd "$HOME/switchyard-streams"
cp "$KLOG_DIR/Cargo.toml" "$KLOG_DIR/Cargo.lock" klog/
cp -R "$KLOG_DIR/src" klog/
git init; printf 'target/\n' > .gitignore
rustc --version && cargo --version && strace --version | head -1
~~~

<!-- continue: ../../../../2-core/04-rust-foundations into klog -->

You need strace 5.3 or newer. Older ones don't know the option `--seccomp-bpf`, and without it some traces here take minutes instead of seconds.

Everything runs as local processes and writes to temporary directories. You don't need Docker, root or a network, except for Cargo's downloads.

## How the module fits together

~~~text
switchyard-streams/
├── klog/       your crate from Core 04: only its frames and checksums are used
├── lab/        scripts that make a disk slow, kill a server, or put a worker to sleep
└── stream/     Rust: the library, and four programs
    ├── dump    looks into a log's files          (lesson 02)
    ├── logd    the server                        (lessons 03 to 06)
    ├── logc    writes, reads and joins groups    (lessons 03 to 06)
    └── meter   turns reports into a bill         (lesson 08)
~~~

Many lessons end by breaking something on purpose. Commit after each lesson, and `git restore .` brings you back.

Start with [Cut the log into segments](01-cut-the-log-into-segments.md).
