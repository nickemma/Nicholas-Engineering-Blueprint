# Track: ML systems and GPU performance

> About 23 weeks, plus 4 for a deep dive that it starts from · Builds on: the end of the core · Status: ready

## Who it's for

You want to know what runs under the models: the kernels, the compiler, the training job and the inference engine. You'd rather write the thing that makes a model fast than call it.

## Roles it targets

ML Systems Engineer; GPU Performance Engineer; Inference Engineer; ML Compiler Engineer; Distributed Training Engineer. See [career.md](../../career.md).

## Before you start

This track needs no shared units. It needs two things from the AI infrastructure track:

- The [C++ and CUDA deep dive](../ai-infrastructure/deep-dives/cpp-and-cuda/README.md) (4 weeks). Part 01 begins in the lab that you build there. The deep dive needs [C for Rust programmers](../../2-core/deep-dives/c-for-rust-programmers/README.md) (2 weeks), so start with that if C is new to you.
- From [Serving and scaling models](../ai-infrastructure/02-serving-and-scaling-models/README.md), lessons 01, 03 and 10: what a model server does, batching, and training in two processes. Part 04 builds on lesson 10.

**You don't need a GPU.** Every lesson, gate and review lab runs on a laptop's CPU. Triton has an interpreter, CUDA code gets a small stand-in, and several processes play several machines. Five of the six parts have one session for the free T4 on Google Colab, where you check your predictions against a real GPU. The sessions are optional. We ran them on 2026-12-27, and the pages show our numbers beside our predictions, the wrong ones included.

## Parts

| Part | What you learn and build |
|---|---|
| [01 Kernels that use the whole GPU](01-kernels-that-use-the-whole-gpu/README.md) | Matrix multiplication in CUDA, from the slow loop to tiles, shared memory and half precision, with predictions from the data sheet |
| [02 Attention without the big matrix](02-attention-without-the-big-matrix/README.md) | A running softmax, tiled attention in Triton, causal masks, and where wrong numbers come from |
| [03 What a compiler sees](03-what-a-compiler-sees/README.md) | A compiler that records a model and fuses its operations, plugged into `torch.compile`, and compared with XLA and TVM |
| [04 Training on many machines](04-training-on-many-machines/README.md) | A ring all-reduce over TCP, overlapping gradients, a split optimiser, and jobs that survive dead ranks and torn checkpoints |
| [05 Inside an inference engine](05-inside-an-inference-engine/README.md) | Paged keys and values, batches that change at every step, evictions, int8, guessing ahead, and a kernel that reads pages |
| [06 Capstone: your own inference engine](06-capstone-your-own-engine/README.md) | That engine as a server in OpenAI's format, checked through chaos, and compared with llama.cpp and vLLM |

Parts 01–03 and 05 build on each other. Part 04 stands alone, so you can take it whenever you like.
