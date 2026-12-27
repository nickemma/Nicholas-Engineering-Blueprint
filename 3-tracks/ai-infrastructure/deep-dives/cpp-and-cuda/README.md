# Deep dive · C++ and CUDA for reading AI infrastructure

> Optional, recommended before [Serving and scaling models](../../02-serving-and-scaling-models/README.md) lesson 13 · Time: about 4 weeks at 12–15 hours a week · Needs [C for Rust programmers](../../../../2-core/deep-dives/c-for-rust-programmers/README.md) and [Core 06 lesson 15](../../../../2-core/06-linux-networking-and-profiling/lessons/15-debug-a-native-crash-with-gdb-and-core-dumps.md) · Status: ready

## What you'll build

Enough C++ to read, debug and extend the code under AI infrastructure. You'll step through llama.cpp and PyTorch's own C++ in gdb, and find the cause of a real `std::terminate` from the Blueprint's CI. Then you'll write an RMSNorm operator for PyTorch in C++ and CUDA, check it against a Python reference, profile it on an NVIDIA T4, free in Google Colab, and write it again in Triton.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| # | Lesson | What you'll build and check |
|---|---|---|
| 01 | [From C to C++](lessons/01-from-c-to-cpp.md) | The C deep dive's buffer as a class that frees itself, built with CMake; destructors watched in gdb; a generated copy caught by ASan |
| 02 | [Ownership in C++](lessons/02-ownership-in-cpp.md) | `unique_ptr`, `shared_ptr` and move semantics beside Rust's `Box`, `Arc` and moves |
| 03 | [Templates, lambdas and exceptions](lessons/03-templates-lambdas-and-exceptions.md) | A dispatch macro like PyTorch's, and `std::terminate` from a joinable thread |
| 04 | [llama.cpp with CMake](lessons/04-llama-cpp-with-cmake.md) | A Debug build, one forward pass on CPU stopped in ggml's RMSNorm, and your RMSNorm checked against it bit for bit |
| 05 | [Tensors in C++](lessons/05-tensors-in-cpp.md) | `TensorImpl`, `StorageImpl`, `intrusive_ptr` and strides from Python, C++ and gdb; a kernel that ignores strides |
| 06 | [The dispatcher](lessons/06-the-dispatcher.md) | `torch.add` from Python through dispatch keys, autograd and a DispatchStub to the CPU kernel; a kernel replaced at run time |
| 07 | [The distributed teardown abort](lessons/07-the-distributed-teardown-abort.md) | The Blueprint CI's one-in-a-hundred abort at exit, forced every time with gdb's scheduler-locking, traced to a Gloo thread meeting Python's shutdown, and fixed |
| 08 | [RMSNorm as a PyTorch operator](lessons/08-rmsnorm-as-a-pytorch-operator.md) | `torch.ops.lab.rms_norm` built with `cpp_extension`, a float64 reference and a check across dtypes and layouts, vLLM's kernel read beside yours, and the module's [gate](gate/README.md) |
| 09 | [CUDA memory](lessons/09-cuda-memory.md) | An RMSNorm CUDA kernel with a warp-shuffle block reduction, compiled and read as machine code without a GPU, registered under `CUDA`; on the T4, checked and timed against a thread-per-row kernel that reads memory uncoalesced |
| 10 | [Streams, late errors and the sanitizer](lessons/10-streams-late-errors-and-the-sanitizer.md) | PyTorch's CUDA error path read; on the T4, an out-of-bounds read traced from an innocent `y.sum()` to its line with `CUDA_LAUNCH_BLOCKING` and `memcheck`, and a missing barrier caught by `racecheck` |
| 11 | [Profile it](lessons/11-profile-it.md) | Traffic, intensity and sectors per request predicted on paper; on the T4, an Nsight Systems timeline, Nsight Compute counters and the GPU's clocks, each prediction checked, and one good explanation tested and dropped |
| 12 | [The same kernel in Triton](lessons/12-the-same-kernel-in-triton.md) | RMSNorm as a Triton operator, checked on the CPU with the interpreter; compiled for the T4 without a GPU and read stage by stage beside your CUDA kernel, down to 16-byte loads, butterfly shuffles and approximate square roots; on the T4, checked, timed at two row lengths and counted |
| 13 | [Fit the GPU runs into one session](lessons/13-fit-the-gpu-runs-into-one-session.md) | Every GPU step of lessons 09–12 as one script, with the planted bugs as patches checked by a dry run first; a pinned setup for Google Colab; one session, the results downloaded, and a report setting each prediction beside its measurement |

## The gate

The [automated gate](gate/README.md) builds your RMSNorm operator's CPU kernel from lesson 08 with `torch.utils.cpp_extension`, and compares it with a float64 reference: 144 value cases across three dtypes, six shapes, four memory layouts and two `eps` values, plus edge cases and six calls that must raise an error. A copy with a planted bug, `x` in place of `x.contiguous()`, must fail. It needs only a CPU. The GPU lessons' results come from your Colab session in lesson 13, set beside your predictions in its report.

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Read a C++ stack trace from PyTorch or llama.cpp, name who owns an object, and build a C++ project with CMake. |
| Intermediate | Step through real C++ in gdb, explain a sanitizer report in terms of a broken lifetime, write a PyTorch operator with a CPU and a CUDA kernel, and check it against a reference. |
| Senior | Turn a kernel's machine code and profiler counters into predictions before measuring, find a late or racy GPU error from its evidence, and judge what Triton generated against hand-written CUDA. |

## Practice

- [Exercise](exercises.md). Debug a tokenizer vocabulary that loses short words after it grows: reproduce it, find the cause with ASan and gdb watchpoints, prove it with a test, fix it, and write the postmortem.
- [Self-check](self-check.md). Explain each lesson from memory, then rebuild the block reduction, the operator's registration and one call's path from memory.
