# 04 llama.cpp with CMake

## The problem

So far every line of C++ in this module has been yours. AI infrastructure is mostly code you didn't write: a runtime like llama.cpp, a framework like PyTorch, a kernel library. When one of them gives a wrong number, or is slow, or crashes, you need to build it yourself with debug info, run it on a model small enough to step through, and stop it in the one function you care about.

This lesson does that with llama.cpp. You'll build it from source in Debug, run a 1 MB language model on the CPU, look at the graph of operations one token goes through, and stop in gdb inside ggml's RMSNorm, the normalisation every Llama-style layer starts with. Then you'll write your own RMSNorm and check it against the row ggml just computed. Lesson 08 turns that RMSNorm into a PyTorch operator.

## The mental model

- **llama.cpp** is a C++ program and library that runs language models. Underneath it is **ggml**, a tensor library in C and C++. llama.cpp describes the model as a graph of ggml operations, and a ggml **backend** (CPU, CUDA, Metal and others) runs the graph.
- A **graph** is the list of operations for one forward pass. Each node is one operation, like `RMS_NORM` or `MUL_MAT`, with its input tensors and output shape. llama.cpp builds the graph, then ggml computes the nodes in order.
- The CPU backend splits each node's work across a **thread pool**: with 4 threads, thread `ith` takes rows `ith`, `ith + 4`, and so on. The main thread is one of the workers.
- A backend can **fuse** nodes: compute two operations in one pass, so the intermediate result never goes to memory. The code that runs isn't always the code the graph names.
- **RMSNorm** rescales each row of activations so its root mean square is 1, then multiplies by a learned weight: `y = x / sqrt(mean(x²) + eps) * w`. `eps` is a small constant that keeps the division safe when a row is all zeros.

## The pattern

To debug code you didn't write: pin a version, build it in Debug, use the smallest input that still goes down the same path, find the operation in the graph, and break where it's computed. Before you trust a breakpoint, read the backtrace to check which code path you're actually in.

## Build it

### Step 1. Get llama.cpp at a pinned release

llama.cpp tags a numbered build, like `b13331`, many times a day. Pin one so your line numbers match this guide. `--depth 1` fetches only that commit, which is still about 250 MB:

~~~bash
git clone --depth 1 --branch b13331 https://github.com/ggml-org/llama.cpp third_party/llama.cpp
~~~

It's someone else's code, and the model is a download, so keep both out of your repository. Add to the end of `.gitignore`:

<!-- append: .gitignore -->
~~~text
/third_party/
/models/
~~~

Check what you have:

~~~bash
git -C third_party/llama.cpp describe --tags
git -C third_party/llama.cpp log -1 --format='%h %cs'
~~~

~~~text
$ git -C third_party/llama.cpp describe --tags
b13331
$ git -C third_party/llama.cpp log -1 --format='%h %cs'
9a576d6 2026-12-15
~~~

### Step 2. A Debug build

Configure it with your lab's tools. The source is in `third_party/llama.cpp`, and the build goes to `build-llama`, which `.gitignore` already covers:

- `CMAKE_BUILD_TYPE=Debug`: `-g` and no optimisation, so every line and local variable is there for gdb.
- `GGML_NATIVE=OFF`: build for a common x86 feature set (AVX2), not just this machine's CPU, so the build behaves the same everywhere. On a CPU without AVX2, leave this option out.
- `GGML_OPENMP=OFF`: use ggml's own thread pool. With OpenMP, the worker threads start inside `libgomp`, which has no debug info here.
- The other three options skip HTTPS downloads, the tests and the server, which this lesson doesn't need.

~~~bash
./tools/lab cmake -S third_party/llama.cpp -B build-llama -G Ninja -DCMAKE_BUILD_TYPE=Debug -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DLLAMA_OPENSSL=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_SERVER=OFF | tail -3
./tools/lab cmake --build build-llama --target llama-simple llama-eval-callback | tail -1
ls -lh build-llama/bin | grep -v '^l'
./tools/lab sh -c "ldd build-llama/bin/llama-simple | grep -E 'llama|ggml'"
~~~

~~~text
$ ./tools/lab cmake -S third_party/llama.cpp -B build-llama -G Ninja -DCMAKE_BUILD_TYPE=Debug -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DLLAMA_OPENSSL=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_SERVER=OFF | tail -3
CMAKE_BUILD_TYPE=Debug
-- Configuring done (1.3s)
-- Generating done (0.2s)
-- Build files have been written to: /home/ada/cxx-lab/build-llama
$ ./tools/lab cmake --build build-llama --target llama-simple llama-eval-callback | tail -1
[153/153] Linking CXX executable bin/llama-eval-callback
$ ls -lh build-llama/bin | grep -v '^l'
total 155M
-rwxr-xr-x 1 ada ada 5.0M Dec 15 03:36 libggml-base.so.1.2.0
-rwxr-xr-x 1 ada ada 4.8M Dec 15 03:37 libggml-cpu.so.1.2.0
-rwxr-xr-x 1 ada ada 731K Dec 15 03:37 libggml.so.1.2.0
-rwxr-xr-x 1 ada ada  81M Dec 15 03:38 libllama-common.so.1.1.1
-rwxr-xr-x 1 ada ada  64M Dec 15 03:38 libllama.so.1.1.1
-rwxr-xr-x 1 ada ada 765K Dec 15 03:38 llama-eval-callback
-rwxr-xr-x 1 ada ada 145K Dec 15 03:38 llama-simple
$ ./tools/lab sh -c "ldd build-llama/bin/llama-simple | grep -E 'llama|ggml'"
	libllama.so.1 => /home/ada/cxx-lab/build-llama/bin/libllama.so.1 (0x000078398c000000)
	libggml.so.1 => /home/ada/cxx-lab/build-llama/bin/libggml.so.1 (0x000078398d12e000)
	libggml-cpu.so.1 => /home/ada/cxx-lab/build-llama/bin/libggml-cpu.so.1 (0x000078398bc00000)
	libggml-base.so.1 => /home/ada/cxx-lab/build-llama/bin/libggml-base.so.1 (0x000078398ba8e000)
~~~

`--target` builds just two programs and what they need: 153 steps instead of about 280. That took under two minutes on 16 cores, so expect longer on a laptop. The `CMAKE_BUILD_TYPE=Debug` line above the `tail` output is CMake echoing your setting on stderr.

`llama-simple` is 145 KB: about 240 lines of example code. The work happens in the shared libraries it loads: `libllama` (models, tokenizer, graph building), `libggml-base` (tensors and graphs), and `libggml-cpu` (the CPU backend). `libllama` is 64 MB because a Debug build keeps all its debug info.

### Step 3. A model small enough to step through

`stories260K` is a Llama-style model with 260 thousand parameters, trained on children's stories. llama.cpp's own server tests use it. It's 1.2 MB, with 5 layers and 64 numbers per token, so a whole forward pass takes milliseconds even in Debug.

~~~bash
mkdir -p models
curl -fL -o models/stories260K.gguf https://huggingface.co/ggml-org/models/resolve/main/tinyllamas/stories260K.gguf
~~~

Check that you got the file this guide used, then run it. `-n 16` generates 16 tokens. llama.cpp logs to stderr, so `2>/dev/null` leaves just the text:

~~~bash
echo "270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d  models/stories260K.gguf" | sha256sum -c
ls -lh models
./tools/lab ./build-llama/bin/llama-simple -m models/stories260K.gguf -n 16 "Once upon a time" 2>/dev/null; echo
~~~

~~~text
$ echo "270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d  models/stories260K.gguf" | sha256sum -c
models/stories260K.gguf: OK
$ ls -lh models
total 1.2M
-rw-r--r-- 1 ada ada 1.2M Dec 15 03:31 stories260K.gguf
~~~

~~~text
$ ./tools/lab ./build-llama/bin/llama-simple -m models/stories260K.gguf -n 16 "Once upon a time" 2>/dev/null; echo
<s> Once upon a time, there was a little girl named Lily. She loved to play
~~~

`<s>` is the start-of-text token the tokenizer put in front of your prompt. The prompt is 5 tokens with it.

### Step 4. The graph one forward pass runs

`llama-eval-callback` runs the same model but prints every graph node as it's computed, with its inputs, its output shape and some of its values. Save it all and look at the start of layer 0. `-n 1` stops after the prompt's forward pass and one new token:

~~~bash
./tools/lab ./build-llama/bin/llama-eval-callback -m models/stories260K.gguf -p "Once upon a time" -n 1 > build-llama/graph.txt 2>&1
grep -oE '(embd|[A-Za-z_]+-0) = \(f32\) +[A-Z_]+\(.*' build-llama/graph.txt | head -7
sed -n '/ norm-0 = /,/sum =/p' build-llama/graph.txt | head -11
grep -c ' RMS_NORM(' build-llama/graph.txt
~~~

~~~text
$ ./tools/lab ./build-llama/bin/llama-eval-callback -m models/stories260K.gguf -p "Once upon a time" -n 1 > build-llama/graph.txt 2>&1
$ grep -oE '(embd|[A-Za-z_]+-0) = \(f32\) +[A-Z_]+\(.*' build-llama/graph.txt | head -7
embd = (f32)   GET_ROWS(token_embd.weight{64, 512, 1, 1}, inp_tokens{5, 1, 1, 1}}) = {64, 5, 1, 1}
norm-0 = (f32)   RMS_NORM(embd{64, 5, 1, 1}, }) = {64, 5, 1, 1}
attn_norm-0 = (f32)        MUL(norm-0{64, 5, 1, 1}, blk.0.attn_norm.weight{64, 1, 1, 1}}) = {64, 5, 1, 1}
Qcur-0 = (f32)    MUL_MAT(blk.0.attn_q.weight{64, 64, 1, 1}, attn_norm-0{64, 5, 1, 1}}) = {64, 5, 1, 1}
Qcur-0 = (f32)    RESHAPE(Qcur-0{64, 5, 1, 1}, }) = {8, 8, 5, 1}
Qcur-0 = (f32)       ROPE(Qcur-0{8, 8, 5, 1}, inp_pos{5, 1, 1, 1}}) = {8, 8, 5, 1}
Vcur-0 = (f32)    MUL_MAT(blk.0.attn_v.weight{64, 32, 1, 1}, attn_norm-0{64, 5, 1, 1}}) = {32, 5, 1, 1}
$ sed -n '/ norm-0 = /,/sum =/p' build-llama/graph.txt | head -11
common_debug_cb_eval:                   norm-0 = (f32)   RMS_NORM(embd{64, 5, 1, 1}, }) = {64, 5, 1, 1}
    [
        [
            [     -0.4519,      -1.8636,       2.1560,    ...,       1.2446,      -1.0864,       0.1368  ],
            [      0.0121,      -0.5798,       0.1069,    ...,       0.5592,      -0.3247,      -2.0674  ],
            [      0.7546,      -0.6850,      -0.1612,    ...,      -0.5180,      -0.1604,      -1.8914  ],
            [      0.2847,      -0.3335,       0.7316,    ...,      -0.0618,       0.3758,       1.0960  ],
            [     -1.3678,       0.2181,       0.0930,    ...,      -1.0204,       0.4947,      -0.1746  ],
        ],
    ]
    sum = -4.806195
$ grep -c ' RMS_NORM(' build-llama/graph.txt
11
~~~

ggml writes shapes with the fastest-changing dimension first, so `{64, 5, 1, 1}` is 5 rows of 64: one row per token. Read the nodes in order:

- `embd`: `GET_ROWS` picks each token's row from the 512 × 64 embedding table.
- `norm-0`: `RMS_NORM` normalises each of the 5 rows.
- `attn_norm-0`: `MUL` multiplies by layer 0's 64 learned weights. RMSNorm is these two nodes together.
- `Qcur-0`, `Vcur-0`: matrix multiplies make the attention queries and values, and `ROPE` adds position information.

There are 11 `RMS_NORM`s: two per layer, one before attention and one before the feed-forward network, times 5 layers, plus one at the end before the output.

### Step 5. Stop inside RMSNorm

Find the ggml code for that node. The CPU backend's operations are in `ggml/src/ggml-cpu/ops.cpp`:

~~~bash
sed -n '4283,4299p' third_party/llama.cpp/ggml/src/ggml-cpu/ops.cpp
~~~

~~~text
$ sed -n '4283,4299p' third_party/llama.cpp/ggml/src/ggml-cpu/ops.cpp
    // TODO: optimize
    for (int64_t i03 = 0; i03 < ne03; i03++) {
        for (int64_t i02 = 0; i02 < ne02; i02++) {
            for (int64_t i01 = ith; i01 < ne01; i01 += nth) {
                const float * x = (float *) ((char *) src0->data + i01*nb01 + i02*nb02 + i03*nb03);

                ggml_float sum = 0.0;
                // worth switching to explicit SIMD?
                for (int64_t i00 = 0; i00 < ne00; i00++) {
                    sum += (ggml_float)(x[i00] * x[i00]);
                }

                const float mean  = sum/ne00;
                const float scale = 1.0f/sqrtf(mean + eps);

                // if you hit this, likely you got an inf somewhere earlier
                assert(scale > 0.0f);
~~~

Each thread takes every `nth` row, starting at its own `ith`. For each row it sums the squares (`ggml_float` is a `double`), divides by the row length `ne00`, and computes `scale`. Line 4299 runs just after `scale` is known. Break there.

`ops.cpp` is in `libggml-cpu`, which isn't loaded until the program starts, so gdb can't place the breakpoint yet. `set breakpoint pending on` tells it to place the breakpoint when the library loads; in an interactive session gdb would ask you. `set filename-display basename` shortens the paths in frames:

~~~bash
./tools/lab gdb -q -batch -ex 'set breakpoint pending on' -ex 'set filename-display basename' -ex 'break ops.cpp:4299' -ex run -ex 'info threads' -ex 'p dst_rms_norm->name' -ex 'p dst->name' -ex 'p ne00' -ex 'p eps' -ex 'p sum' -ex 'p mean' -ex 'p scale' -ex 'thread 1' -ex bt --args ./build-llama/bin/llama-simple -m models/stories260K.gguf -n 1 "Once upon a time" 2>/dev/null
~~~

~~~text
$ ./tools/lab gdb -q -batch -ex 'set breakpoint pending on' -ex 'set filename-display basename' -ex 'break ops.cpp:4299' -ex run -ex 'info threads' -ex 'p dst_rms_norm->name' -ex 'p dst->name' -ex 'p ne00' -ex 'p eps' -ex 'p sum' -ex 'p mean' -ex 'p scale' -ex 'thread 1' -ex bt --args ./build-llama/bin/llama-simple -m models/stories260K.gguf -n 1 "Once upon a time" 2>/dev/null
Breakpoint 1 (ops.cpp:4299) pending.
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
[New Thread 0x7ffff4e166c0 (LWP 20)]
[New Thread 0x7ffff46156c0 (LWP 21)]
[New Thread 0x7ffff3e146c0 (LWP 22)]
[Switching to Thread 0x7ffff3e146c0 (LWP 22)]

Thread 4 "llama-simple" hit Breakpoint 1.2, ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)1> (params=0x7ffff3e13e50, dst_rms_norm=0x7ffff6327620, dst_fused=0x7ffff6327790) at ops.cpp:4299
4299	                assert(scale > 0.0f);
  Id   Target Id                                     Frame 
  1    Thread 0x7ffff6ce1740 (LWP 17) "llama-simple" ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)1> (params=0x7fffffffdab0, dst_rms_norm=0x7ffff6327620, dst_fused=0x7ffff6327790) at ops.cpp:4299
  2    Thread 0x7ffff4e166c0 (LWP 20) "llama-simple" ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)1> (params=0x7ffff4e15e50, dst_rms_norm=0x7ffff6327620, dst_fused=0x7ffff6327790) at ops.cpp:4299
  3    Thread 0x7ffff46156c0 (LWP 21) "llama-simple" ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)1> (params=0x7ffff4614e50, dst_rms_norm=0x7ffff6327620, dst_fused=0x7ffff6327790) at ops.cpp:4299
* 4    Thread 0x7ffff3e146c0 (LWP 22) "llama-simple" ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)1> (params=0x7ffff3e13e50, dst_rms_norm=0x7ffff6327620, dst_fused=0x7ffff6327790) at ops.cpp:4299
$1 = "norm-0", '\000' <repeats 57 times>
$2 = "attn_norm-0", '\000' <repeats 52 times>
$3 = 64
$4 = 9.99999975e-06
$5 = 3.0445660147815943
$6 = 0.0475713424
$7 = 4.58439112
[Switching to thread 1 (Thread 0x7ffff6ce1740 (LWP 17))]
#0  ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)1> (params=0x7fffffffdab0, dst_rms_norm=0x7ffff6327620, dst_fused=0x7ffff6327790) at ops.cpp:4299
4299	                assert(scale > 0.0f);
#0  ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)1> (params=0x7fffffffdab0, dst_rms_norm=0x7ffff6327620, dst_fused=0x7ffff6327790) at ops.cpp:4299
#1  0x00007ffff6b214dc in ggml_compute_forward_rms_norm_mul_fused (params=0x7fffffffdab0, dst_rms_norm=0x7ffff6327620, dst_mul=0x7ffff6327790) at ops.cpp:4402
#2  0x00007ffff6a354d6 in ggml_cpu_try_fuse_ops (cgraph=0x5555555f97c0, node_n=4, params=0x7fffffffdab0, cplan=0x7fffffffdd70) at ggml-cpu.c:3290
#3  0x00007ffff6a3561f in ggml_graph_compute_thread (data=0x5555555fbbc0) at ggml-cpu.c:3341
#4  0x00007ffff6a361c3 in ggml_graph_compute (cgraph=0x5555555f97c0, cplan=0x7fffffffdd70) at ggml-cpu.c:3651
#5  0x00007ffff6a37be7 in ggml_backend_cpu_graph_compute (backend=0x5555555c3690, cgraph=0x5555555f97c0) at ggml-cpu.cpp:190
#6  0x00007ffff7e9b1eb in ggml_backend_graph_compute_async (backend=0x5555555c3690, cgraph=0x5555555f97c0) at ggml-backend.cpp:823
#7  0x00007ffff7ea1f11 in ggml_backend_sched_compute_splits (sched=0x5555555f3ce0) at ggml-backend.cpp:2398
#8  0x00007ffff7ea33d7 in ggml_backend_sched_graph_compute_async (sched=0x5555555f3ce0, graph=0x7ffff631c030) at ggml-backend.cpp:2686
#9  0x00007ffff78a7ac0 in llama_context::graph_compute (this=0x5555555b1fc0, gf=0x7ffff631c030, batched=true) at llama-context.cpp:3237
#10 0x00007ffff78a0dda in llama_context::process_ubatch (this=0x5555555b1fc0, ubatch=..., gtype=LLM_GRAPH_TYPE_DEFAULT, mctx=0x5555556366c0, ret=@0x7fffffffe2b0: 65676217) at llama-context.cpp:1936
#11 0x00007ffff78a3267 in llama_context::decode (this=0x5555555b1fc0, batch_inp=...) at llama-context.cpp:2460
#12 0x00007ffff78ae447 in llama_process (ctx=0x5555555b1fc0, type=LLAMA_PROCESS_TYPE_DECODE, batch=0x5555556022a0) at llama-context.cpp:5284
#13 0x00005555555595f8 in main (argc=6, argv=0x7fffffffec98) at simple.cpp:186
~~~

Which thread reaches the breakpoint first varies from run to run, so your thread number may differ. Read it from the top:

- **All four threads are in RMSNorm**, each on its own rows. The main thread, thread 1, is one of the workers. 4 is llama.cpp's default thread count.
- **It's not the plain RMSNorm.** The function is `ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)1>`: a template, like lesson 03's, instantiated with fuse op 1, `GGML_RMS_NORM_FUSE_OP_MUL`. `dst_rms_norm` is `norm-0` and `dst` is `attn_norm-0`. The CPU backend fused the two graph nodes from step 4 into one pass that writes `x * scale * w` straight into `attn_norm-0`, and `norm-0` is never written. Frame 2, `ggml_cpu_try_fuse_ops`, made that choice.
- **The numbers check out:** `sum / 64 = 0.04757`, and `1 / sqrt(0.04757 + 0.00001) = 4.584`. `eps` is `1e-05` stored as a float, which is why it prints as `9.99999975e-06`.
- **The backtrace is the whole path of one forward pass**, read upwards: `main` calls `llama_process` (`simple.cpp:186`), then `llama_context::decode`, which splits the batch into micro-batches (`process_ubatch`). Its `graph_compute` hands the graph to ggml's scheduler (`ggml_backend_sched_*`), which picks a backend for each part. The CPU backend's `ggml_graph_compute` runs the nodes on the thread pool.

Now ask ggml not to fuse, with an environment variable the CPU backend reads at start-up. `set environment` sets it for the program gdb runs:

~~~bash
./tools/lab gdb -q -batch -ex 'set environment GGML_CPU_DISABLE_FUSION 1' -ex 'set breakpoint pending on' -ex 'set filename-display basename' -ex 'break ops.cpp:4299' -ex run -ex 'bt 3' -ex 'p dst->name' --args ./build-llama/bin/llama-simple -m models/stories260K.gguf -n 1 "Once upon a time" 2>/dev/null | grep -E '^#|^\$'
~~~

~~~text
$ ./tools/lab gdb -q -batch -ex 'set environment GGML_CPU_DISABLE_FUSION 1' -ex 'set breakpoint pending on' -ex 'set filename-display basename' -ex 'break ops.cpp:4299' -ex run -ex 'bt 3' -ex 'p dst->name' --args ./build-llama/bin/llama-simple -m models/stories260K.gguf -n 1 "Once upon a time" 2>/dev/null | grep -E '^#|^\$'
#0  ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)0> (params=0x7ffff3e13e50, dst_rms_norm=0x7ffff6327620, dst_fused=0x0) at ops.cpp:4299
#1  0x00007ffff6b213d4 in ggml_compute_forward_rms_norm (params=0x7ffff3e13e50, dst=0x7ffff6327620) at ops.cpp:4374
#2  0x00007ffff6a32e1e in ggml_compute_forward (params=0x7ffff3e13e50, tensor=0x7ffff6327620) at ggml-cpu.c:2050
$1 = "norm-0", '\000' <repeats 57 times>
~~~

The same breakpoint, but now in instantiation `0`, reached through plain `ggml_compute_forward`, and writing `norm-0`. One graph, two code paths. `llama-eval-callback` takes the unfused one too, because it reads every node's output, so `norm-0` has to exist. This is why you read the backtrace before reasoning about a breakpoint: the build, the backend, an environment variable or a debugging tool can change which code runs.

### Step 6. Your own RMSNorm

Write the same computation for one row. Create `include/rms_norm.hpp`:

<!-- file: include/rms_norm.hpp -->
~~~cpp
#pragma once

#include <cstddef>

namespace lab {

// RMSNorm over one row of n values, the way ggml's CPU backend does it:
//   y[i] = x[i] / sqrt(mean(x * x) + eps) * w[i]
void rms_norm(const float* x, const float* w, float* y, std::size_t n, float eps);

}  // namespace lab
~~~

Create `src/rms_norm.cpp`. It sums in `double`, like ggml:

<!-- file: src/rms_norm.cpp -->
~~~cpp
#include "rms_norm.hpp"

#include <cmath>

namespace lab {

void rms_norm(const float* x, const float* w, float* y, std::size_t n, float eps) {
    // Square in float, add in double: ggml does the same (its ggml_float is a
    // double), so a long row doesn't lose small squares to rounding.
    double sum = 0.0;
    for (std::size_t i = 0; i < n; ++i) {
        sum += static_cast<double>(x[i] * x[i]);
    }
    const float mean = static_cast<float>(sum / static_cast<double>(n));
    const float scale = 1.0f / std::sqrt(mean + eps);
    for (std::size_t i = 0; i < n; ++i) {
        y[i] = x[i] * scale * w[i];
    }
}

}  // namespace lab
~~~

Create `tests/rms_norm_test.cpp`, with three cases small enough to work out by hand:

<!-- file: tests/rms_norm_test.cpp -->
~~~cpp
#include "rms_norm.hpp"

#include <cmath>
#include <cstdio>
#include <cstdlib>

#define CHECK(cond)                                                        \
    do {                                                                   \
        if (!(cond)) {                                                     \
            std::fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__,    \
                         __LINE__, #cond);                                 \
            std::exit(1);                                                  \
        }                                                                  \
    } while (0)

static bool near(float a, float b) { return std::fabs(a - b) < 1e-6f; }

int main() {
    // mean(x * x) = (9 + 16) / 2 = 12.5, so scale = 1 / sqrt(12.5).
    const float x[] = {3.0f, 4.0f};
    const float ones[] = {1.0f, 1.0f};
    float y[2];
    lab::rms_norm(x, ones, y, 2, 0.0f);
    CHECK(near(y[0], 3.0f / std::sqrt(12.5f)));
    CHECK(near(y[1], 4.0f / std::sqrt(12.5f)));

    // The weight scales each position separately.
    const float w[] = {2.0f, 0.5f};
    lab::rms_norm(x, w, y, 2, 0.0f);
    CHECK(near(y[0], 6.0f / std::sqrt(12.5f)));
    CHECK(near(y[1], 2.0f / std::sqrt(12.5f)));

    // eps keeps an all-zero row from dividing by zero.
    const float zeros[] = {0.0f, 0.0f};
    lab::rms_norm(zeros, ones, y, 2, 1e-5f);
    CHECK(y[0] == 0.0f && y[1] == 0.0f);
    std::puts("rms_norm: 5 checks passed");
}
~~~

The real test is ggml's output. Create `src/rms_check.cpp`. It reads three files of raw floats, the input row, the weights and ggml's output, runs yours on the same input, and reports how many values differ:

<!-- file: src/rms_check.cpp -->
~~~cpp
// Compares lab::rms_norm with one row that ggml computed. The three files hold
// raw floats dumped from gdb: the input row, the weight and ggml's output.
#include "rms_norm.hpp"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <stdexcept>
#include <string>
#include <vector>

static std::vector<float> read_floats(const char* path) {
    // Open at the end (ate) so tellg() gives the size, then read from the start.
    std::ifstream in(path, std::ios::binary | std::ios::ate);
    if (!in) {
        throw std::runtime_error(std::string("can't open ") + path);
    }
    std::vector<float> values(static_cast<std::size_t>(in.tellg()) / sizeof(float));
    in.seekg(0);
    in.read(reinterpret_cast<char*>(values.data()), values.size() * sizeof(float));
    return values;
}

int main(int argc, char** argv) {
    if (argc != 5) {
        std::fprintf(stderr, "usage: %s x.bin w.bin y.bin eps\n", argv[0]);
        return 2;
    }
    try {
        const auto x = read_floats(argv[1]);
        const auto w = read_floats(argv[2]);
        const auto theirs = read_floats(argv[3]);
        const float eps = std::stof(argv[4]);
        if (w.size() != x.size() || theirs.size() != x.size()) {
            throw std::runtime_error("the three files differ in length");
        }

        std::vector<float> ours(x.size());
        lab::rms_norm(x.data(), w.data(), ours.data(), x.size(), eps);

        float worst = 0.0f;
        std::size_t differ = 0;
        for (std::size_t i = 0; i < x.size(); ++i) {
            worst = std::fmax(worst, std::fabs(ours[i] - theirs[i]));
            differ += ours[i] != theirs[i];
        }
        std::printf("%zu values: %zu differ, largest difference %g\n", x.size(),
                    differ, worst);
        return differ == 0 ? 0 : 1;
    } catch (const std::exception& err) {
        std::fprintf(stderr, "rms_check: %s\n", err.what());
        return 2;
    }
}
~~~

Add to the end of `CMakeLists.txt`:

<!-- append: CMakeLists.txt -->
~~~cmake
add_library(norms src/rms_norm.cpp)
target_include_directories(norms PUBLIC include)

add_executable(rms_norm_test tests/rms_norm_test.cpp)
target_link_libraries(rms_norm_test PRIVATE norms)
add_test(NAME rms_norm COMMAND rms_norm_test)

add_executable(rms_check src/rms_check.cpp)
target_link_libraries(rms_check PRIVATE norms)
~~~

<!-- run: cmake --build build && ctest --test-dir build --output-on-failure -->

~~~bash
./tools/lab cmake --build build
./tools/lab ctest --test-dir build
~~~

~~~text
$ ./tools/lab cmake --build build
[0/1] Re-running CMake...
-- Configuring done (0.0s)
-- Generating done (0.0s)
-- Build files have been written to: /home/ada/cxx-lab/build
[1/6] Building CXX object CMakeFiles/norms.dir/src/rms_norm.cpp.o
[2/6] Building CXX object CMakeFiles/rms_norm_test.dir/tests/rms_norm_test.cpp.o
[3/6] Linking CXX static library libnorms.a
[4/6] Linking CXX executable rms_norm_test
[5/6] Building CXX object CMakeFiles/rms_check.dir/src/rms_check.cpp.o
[6/6] Linking CXX executable rms_check
$ ./tools/lab ctest --test-dir build
Internal ctest changing into directory: /home/ada/cxx-lab/build
Test project /home/ada/cxx-lab/build
    Start 1: buffer
1/3 Test #1: buffer ...........................   Passed    0.01 sec
    Start 2: stats
2/3 Test #2: stats ............................   Passed    0.01 sec
    Start 3: rms_norm
3/3 Test #3: rms_norm .........................   Passed    0.00 sec

100% tests passed, 0 tests failed out of 3

Total Test time (real) =   0.03 sec
~~~

### Step 7. Check yours against ggml

To compare, you need one row exactly as ggml saw it, and ggml's output for it. gdb can save memory to a file with `dump binary memory FILE START END`. Create `gdb/rms_dump.gdb`. It stops at the same line and saves this thread's input row and the weights. Then `finish` runs until the function returns, by which time this thread has written its output rows, and the script saves the output row:

<!-- file: gdb/rms_dump.gdb -->
~~~text
# Stops in ggml's CPU RMSNorm once the scale for one row is known, saves that
# row's input and weight, lets this thread finish its rows, saves the output.
set breakpoint pending on
set filename-display basename
break ops.cpp:4299
run
# From here on only this thread runs, so finish can't stop in another one.
set scheduler-locking on
delete
printf "thread %d of %d, row %ld of %ld, %ld values, eps %g, scale %g\n", ith, nth, i01, ne01, ne00, eps, scale
set $n = ne00
set $w = (float *) ((char *) src1->data + (i01 % ne11)*nb11)
set $y = (float *) ((char *) dst->data + i01*nb1 + i02*nb2 + i03*nb3)
dump binary memory build-llama/x.bin x x+$n
dump binary memory build-llama/w.bin $w $w+$n
finish
dump binary memory build-llama/y.bin $y $y+$n
kill
~~~

`set scheduler-locking on` matters. Without it, `finish` lets every thread run, and another thread can hit the next RMSNorm first. The `$` names are gdb variables: they keep the row's addresses after `finish` has left the function where `x` and `dst` lived.

~~~bash
./tools/lab gdb -q -batch -x gdb/rms_dump.gdb --args ./build-llama/bin/llama-simple -m models/stories260K.gguf -n 1 "Once upon a time" 2>/dev/null | grep -E '^thread|^ggml|^Thread|^\[Inferior'
ls -l build-llama/*.bin
./tools/lab ./build/rms_check build-llama/x.bin build-llama/w.bin build-llama/y.bin 1e-5; echo "exit $?"
~~~

~~~text
$ ./tools/lab gdb -q -batch -x gdb/rms_dump.gdb --args ./build-llama/bin/llama-simple -m models/stories260K.gguf -n 1 "Once upon a time" 2>/dev/null | grep -E '^thread|^ggml|^Thread|^\[Inferior'
Thread 4 "llama-simple" hit Breakpoint 1.2, ggml_compute_forward_rms_norm_f32<(ggml_rms_norm_fuse_op)1> (params=0x7ffff3e13e50, dst_rms_norm=0x7ffff6327620, dst_fused=0x7ffff6327790) at ops.cpp:4299
thread 3 of 4, row 3 of 5, 64 values, eps 1e-05, scale 4.58439
ggml_compute_forward_rms_norm_mul_fused (params=0x7ffff3e13e50, dst_rms_norm=0x7ffff6327620, dst_mul=0x7ffff6327790) at ops.cpp:4403
[Inferior 1 (process 17) killed]
$ ls -l build-llama/*.bin
-rw-r--r-- 1 ada ada 256 Dec 15 03:39 build-llama/w.bin
-rw-r--r-- 1 ada ada 256 Dec 15 03:39 build-llama/x.bin
-rw-r--r-- 1 ada ada 256 Dec 15 03:39 build-llama/y.bin
$ ./tools/lab ./build/rms_check build-llama/x.bin build-llama/w.bin build-llama/y.bin 1e-5; echo "exit $?"
64 values: 0 differ, largest difference 0
exit 0
~~~

Each file is 256 bytes, 64 floats. All 64 of yours match ggml's bit for bit: same operations, in the same order, at the same precision. Your row may be a different one, since it depends on which thread stopped first. It will still match.

## Break it

**Sum in float.** In `src/rms_norm.cpp`, change the sum to a `float`:

<!-- edit: src/rms_norm.cpp -->
~~~cpp
    double sum = 0.0;
    for (std::size_t i = 0; i < n; ++i) {
        sum += static_cast<double>(x[i] * x[i]);
    }
~~~
~~~cpp
    float sum = 0.0f;
    for (std::size_t i = 0; i < n; ++i) {
        sum += x[i] * x[i];
    }
~~~

~~~bash
./tools/lab cmake --build build | tail -1
./tools/lab ./build/rms_check build-llama/x.bin build-llama/w.bin build-llama/y.bin 1e-5; echo "exit $?"
./tools/lab ctest --test-dir build | grep tests
~~~

~~~text
$ ./tools/lab cmake --build build | tail -1
[4/4] Linking CXX executable rms_check
$ ./tools/lab ./build/rms_check build-llama/x.bin build-llama/w.bin build-llama/y.bin 1e-5; echo "exit $?"
64 values: 61 differ, largest difference 4.76837e-07
exit 1
$ ./tools/lab ctest --test-dir build | grep tests
100% tests passed, 0 tests failed out of 3
~~~

61 of 64 values differ, by at most 4.8e-7, about one step of a float near 1. Your hand tests still pass. Neither version is wrong: a float sum rounds after each add, so it lands on a slightly different `scale`. Two implementations only agree exactly when they do the same operations in the same order at the same precision. A GPU kernel adds in a different order than this loop, so when lesson 08 compares a kernel with a reference, it uses a tolerance instead.

Put the `double` back:

<!-- edit: src/rms_norm.cpp -->
~~~cpp
    float sum = 0.0f;
    for (std::size_t i = 0; i < n; ++i) {
        sum += x[i] * x[i];
    }
~~~
~~~cpp
    double sum = 0.0;
    for (std::size_t i = 0; i < n; ++i) {
        sum += static_cast<double>(x[i] * x[i]);
    }
~~~

<!-- run: cmake --build build && ctest --test-dir build --output-on-failure -->

**A real bug.** Rebuild, then check with the wrong `eps`, as if a config file said `1e-6`:

~~~bash
./tools/lab cmake --build build | tail -1
./tools/lab ./build/rms_check build-llama/x.bin build-llama/w.bin build-llama/y.bin 1e-6; echo "exit $?"
~~~

~~~text
$ ./tools/lab ./build/rms_check build-llama/x.bin build-llama/w.bin build-llama/y.bin 1e-6; echo "exit $?"
64 values: 64 differ, largest difference 0.00032711
exit 1
~~~

Now every value is off, by up to 3.3e-4: about 700 times the rounding difference. Rounding noise is a few steps of a float. A difference far bigger than that is a real difference in the computation, and that's what the tolerance in lesson 08 must catch.

## Check it

`ctest` passes 3 tests, and `rms_check` reports 0 values differ with `eps` `1e-5`. You can stop llama.cpp in any ggml operation and say which code path you're in.

**Explain it:** What is a ggml graph, and what does each node hold? What does `{64, 5, 1, 1}` mean? Why are there 11 `RMS_NORM` nodes? Why does `llama-simple`'s breakpoint land in a fused function when the graph has two separate nodes, and why does `llama-eval-callback` not fuse? Why did gdb need `set breakpoint pending on`? How do the CPU backend's threads split a node's work? What does `set scheduler-locking on` prevent? When do two correct implementations give bit-identical results, and how do you tell rounding noise from a bug?

**Read.** llama.cpp's [build guide](https://github.com/ggml-org/llama.cpp/blob/master/docs/build.md). ggml's CPU operations in `ggml/src/ggml-cpu/ops.cpp`, in your clone. Zhang and Sennrich, [*Root Mean Square Layer Normalization*](https://arxiv.org/abs/1910.07467) (2019), which introduced RMSNorm. The gdb manual on [*All-Stop Mode*](https://sourceware.org/gdb/current/onlinedocs/gdb.html/All_002dStop-Mode.html), which covers scheduler locking.
