# 00 Before you start

Your tests check what you thought of. The bugs are in what you didn't think of. In this module you'll look for them on purpose: with a machine that tries millions of inputs, with tools that watch every byte of memory, and with your own eyes. Then you close each hole, and leave a test behind.

You need Rust and C from [Rust for systems](../../../../2-core/05-rust-for-systems/README.md). You'll use the frame parser and the C code that you wrote there. [Threat modelling](../../01-threat-modelling/README.md) told you *where* to look. This module is about *how*.

**[The rules](../../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too.** Everything you attack is yours and runs on your own machine. You'll find bugs, show what they do, and repair them. You won't write exploits: this track is about defence.

## Set up the lab

Copy your Rust code, so that the finished module stays as it is:

<!-- continue: ../../../../2-core/05-rust-for-systems into klog -->

~~~bash
mkdir ~/hunt-lab && cd ~/hunt-lab
cp -r ~/blueprint/klog .      # wherever your module's directory is
rm -rf klog/target
git init -q
~~~

<!-- file: .gitignore -->
~~~text
target/
crash
~~~

Check that it still works:

<!-- run: rustc --version && cargo test -q --lib --manifest-path klog/Cargo.toml && gcc --version | head -1 && readelf --version | head -1 -->

~~~bash
rustc --version
cargo test -q --lib --manifest-path klog/Cargo.toml
gcc --version | head -1
readelf --version | head -1
~~~

~~~text
$ rustc --version
rustc 1.100.1 (20ddd0171 2026-11-25)
$ cargo test -q --lib --manifest-path klog/Cargo.toml

running 24 tests
........................
test result: ok. 24 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s

$ gcc --version | head -1
gcc (Ubuntu 13.3.0-6ubuntu2~24.04.2) 13.3.0
$ readelf --version | head -1
GNU readelf (GNU Binutils for Ubuntu) 2.42
~~~

`readelf` shows what's written in a program's file. If it's missing, install `binutils`.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. With the same seed and the same compiler, the fuzzer finds the same inputs as ours. Times will differ.

[Lesson 01](01-a-fuzzer-of-your-own.md) begins with a piece of code that has passed its review and all its tests.
