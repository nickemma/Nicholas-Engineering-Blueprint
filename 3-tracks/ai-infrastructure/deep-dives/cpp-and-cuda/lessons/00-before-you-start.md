# 00 Before you start

Most of the code under AI infrastructure is C++. PyTorch's tensors and operators, vLLM's kernels, NCCL, llama.cpp and TensorRT-LLM are all C++, or C++ with CUDA. Python is the handle you hold them by. When one of them crashes, hangs or gives a wrong answer, the evidence is in C++ frames, and you have to be able to read them.

This deep dive teaches enough C++ to read that code, debug it, and write small pieces of it. You won't write large C++ programs. The order is:

- **Week 1:** the C++ you need to read real code, compared with the Rust and C you already know: RAII, ownership, templates, exceptions, CMake. Then a real project, llama.cpp, stepped through in gdb.
- **Week 2:** PyTorch's own C++: how a tensor is laid out, how `torch.add` reaches a C++ kernel, and why the Blueprint's CI once saw `terminate called without an active exception`.
- **Weeks 3–4:** your own RMSNorm operator for PyTorch, in C++ for the CPU and in CUDA for the GPU, checked against a Python reference, profiled, and written again in Triton. The GPU lessons run in one session at the end, on the free NVIDIA T4 that Google Colab lends you.

You need [C for Rust programmers](../../../../../2-core/deep-dives/c-for-rust-programmers/README.md) (pointers, ownership contracts, sanitizers, Make) and [Core 06 lesson 15](../../../../../2-core/06-linux-networking-and-profiling/lessons/15-debug-a-native-crash-with-gdb-and-core-dumps.md) (gdb, core files, build IDs). This dive uses both without explaining them again.

## Set up the lab

Every tool runs in one Docker image, so the compiler, debugger and Python on your machine don't matter. Your code stays on your machine in a fresh directory, and the image only runs the tools.

~~~bash
export blueprint=$(pwd)
mkdir -p ~/cxx-lab/tools
cd ~/cxx-lab
~~~

Create `tools/Dockerfile`. `python3-dbg` matters later: it lets gdb read the Python interpreter's own data structures when you debug PyTorch.

<!-- file: tools/Dockerfile -->
~~~dockerfile
# The lab's toolchain: compiler, build tools, debugger, and a Python whose
# debug symbols gdb can read. Code stays on your machine; this image only
# runs the tools.
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      g++ cmake ninja-build gdb elfutils binutils file procps \
      python3 python3-dbg python3-venv python3-dev ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
~~~

Create `tools/lab`. It runs one command in the image, in the current directory, as your own user, so every file it writes belongs to you. `--init` starts a tiny init process first, so your program isn't process 1 in the container. The kernel protects a namespace's process 1 from any signal it hasn't installed a handler for, so a crashing program that was PID 1 couldn't even abort itself. Lesson 03 shows what that looks like. gdb needs `SYS_PTRACE` to control the programs it starts. It also needs to turn off address randomisation, which Docker's default seccomp profile forbids, so the script runs unconfined. That's fine for your own machine, but not for a shared one.

<!-- file: tools/lab -->
~~~sh
#!/bin/sh
# Runs a command in the cxxlab image, in this directory, as you, so the
# files it writes are yours. --init puts a small init process first, so your
# program isn't PID 1, which the kernel shields from signals like SIGABRT.
# SYS_PTRACE and the unconfined seccomp profile let gdb control the programs
# it starts; use them only on your own machine.
set -eu
tty=""
[ -t 0 ] && tty="-t"
exec docker run --rm -i $tty --init --user "$(id -u):$(id -g)" -e HOME=/tmp \
    --cap-add=SYS_PTRACE --security-opt seccomp=unconfined --ulimit core=-1 \
    -v "$PWD:$PWD" -w "$PWD" cxxlab "$@"
~~~

~~~bash
chmod +x tools/lab
docker build -t cxxlab tools
./tools/lab sh -c 'g++ --version | head -1; cmake --version | head -1; ninja --version; gdb --version | head -1; python3 --version'
~~~

~~~text
$ ./tools/lab sh -c 'g++ --version | head -1; cmake --version | head -1; ninja --version; gdb --version | head -1; python3 --version'
g++ (Ubuntu 13.3.0-6ubuntu2~24.04.2) 13.3.0
cmake version 3.28.3
1.11.1
GNU gdb (Ubuntu 15.1-1ubuntu1~24.04.1) 15.1
Python 3.12.3
~~~

<!-- file: .gitignore -->
~~~text
/build/
/build-*/
/.venv/
core
core.[0-9]*
~~~

Create a `.gitignore` with those lines and make the directory a Git repository. Commit as you finish each lesson.

**How this guide works.** Type the code; don't paste it. Commands run through `./tools/lab`. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks with its own toolchain. The GPU lessons can't run in CI. Their outputs come from our own Colab sessions on a T4, on 2026-12-26, and they're marked where they appear.
