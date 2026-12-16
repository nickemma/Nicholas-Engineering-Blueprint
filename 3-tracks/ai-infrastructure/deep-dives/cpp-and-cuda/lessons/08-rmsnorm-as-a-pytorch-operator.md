# 08 RMSNorm as a PyTorch operator

## The problem

Lesson 04's `lab::rms_norm` matches ggml bit for bit, but only a C++ program can call it, with raw float pointers and one row at a time. A model needs an operator: something Python calls on tensors of any shape, in float32, float16 or bfloat16, whatever their memory layout, that rejects a bad call with a Python error instead of a crash, and that the dispatcher from lesson 06 can find.

This lesson turns your RMSNorm into that operator, `torch.ops.lab.rms_norm`, built with PyTorch's own extension builder. Then it builds the thing every later lesson leans on: a reference and a check that tell rounding noise from a real bug. Lessons 09 to 12 rewrite this operator for the GPU three times. Each rewrite is only as trustworthy as the check it has to pass.

## The mental model

- A custom operator has two halves. The **schema** declares its name and types once, with `TORCH_LIBRARY`. **Kernels** implement it, one per dispatch key, with `TORCH_LIBRARY_IMPL`. This lesson registers a CPU kernel. Lesson 09 adds a CUDA kernel under the same name, and Python code doesn't change.
- In a schema, `Tensor` is `at::Tensor` in C++, and `float` is a C++ `double`. The dispatcher converts between Python values and these types.
- `torch.utils.cpp_extension.load` writes a `build.ninja` file with the include paths, C++ standard and libraries your PyTorch needs, compiles your source against PyTorch's headers, links it against PyTorch's libraries, and loads the `.so`. Loading runs the library's static initializers, and those are what register the operator.
- `TORCH_CHECK(cond, ...)` throws a C++ exception when `cond` is false. The Python binding catches it and raises a `RuntimeError`. Lesson 03 showed an exception that nothing catches. Here something always does.
- Half and bfloat16 have few bits of precision: about 3 and 2 significant decimal digits. Kernels convert them to float, PyTorch's **opmath** type, before doing any arithmetic, and round back once at the end.
- A **reference** is a slow implementation that is obviously right: here, the formula in float64, rounded once to the input's dtype. A kernel rounds more often than that, so it doesn't always match exactly. The check allows a **tolerance**, measured in **ulps**: units in the last place, the gap between neighbouring values of a dtype.

## The pattern

Before you write a fast kernel, write the slow reference and the check that compares them. Check across dtypes, shapes and memory layouts, not one happy case, and make sure the check fails on a bug you plant on purpose.

## Build it

### Step 1. The operator

Create `csrc/rms_norm_op.cpp`:

<!-- file: csrc/rms_norm_op.cpp -->
~~~cpp
// RMSNorm as a PyTorch operator: lab::rms_norm(x, w, eps) normalises each row
// of x (its last dimension) and multiplies by w. This file holds the schema
// and the CPU kernel. Lesson 09 adds the CUDA kernel under the same name.
#include <ATen/Dispatch.h>
#include <ATen/OpMathType.h>
#include <ATen/Parallel.h>
#include <ATen/core/Tensor.h>
#include <ATen/ops/empty_like.h>
#include <torch/library.h>

#include <cmath>

namespace {

// One row, the same computation as lesson 04's lab::rms_norm, for any
// floating type. Each value is converted to opmath_t (float for float, half
// and bfloat16) before any arithmetic, and the sum of squares is a double.
template <typename scalar_t>
void rms_norm_row(const scalar_t* x, const scalar_t* w, scalar_t* y,
                  int64_t n, double eps) {
    using opmath_t = at::opmath_type<scalar_t>;
    double sum = 0.0;
    for (int64_t i = 0; i < n; ++i) {
        const opmath_t v = static_cast<opmath_t>(x[i]);
        sum += static_cast<double>(v * v);
    }
    const opmath_t mean = static_cast<opmath_t>(sum / static_cast<double>(n));
    const opmath_t scale =
        opmath_t(1) / std::sqrt(mean + static_cast<opmath_t>(eps));
    for (int64_t i = 0; i < n; ++i) {
        // Multiply in opmath_t and round to scalar_t once, as vLLM does.
        y[i] = static_cast<scalar_t>(static_cast<opmath_t>(x[i]) * scale *
                                     static_cast<opmath_t>(w[i]));
    }
}

at::Tensor rms_norm_cpu(const at::Tensor& x, const at::Tensor& w, double eps) {
    TORCH_CHECK(x.dim() >= 1, "rms_norm: x must have at least one dimension");
    const int64_t n = x.size(-1);
    TORCH_CHECK(n > 0, "rms_norm: x's last dimension is empty");
    TORCH_CHECK(w.dim() == 1 && w.size(0) == n, "rms_norm: w must have shape [",
                n, "], got ", w.sizes());
    TORCH_CHECK(w.scalar_type() == x.scalar_type(), "rms_norm: x is ",
                x.scalar_type(), " but w is ", w.scalar_type());
    TORCH_CHECK(eps >= 0.0, "rms_norm: eps must not be negative, got ", eps);

    // The kernel walks raw pointers row by row, so it needs each tensor laid
    // out densely in row-major order. contiguous() returns x itself if it
    // already is, and a packed copy if it isn't.
    const at::Tensor xc = x.contiguous();
    const at::Tensor wc = w.contiguous();
    at::Tensor y = at::empty_like(xc);
    const int64_t rows = xc.numel() / n;

    AT_DISPATCH_FLOATING_TYPES_AND2(
        at::kHalf, at::kBFloat16, x.scalar_type(), "rms_norm_cpu", [&] {
            const scalar_t* xp = xc.const_data_ptr<scalar_t>();
            const scalar_t* wp = wc.const_data_ptr<scalar_t>();
            scalar_t* yp = y.mutable_data_ptr<scalar_t>();
            // Rows are independent: split them across PyTorch's CPU threads.
            at::parallel_for(0, rows, 1, [&](int64_t begin, int64_t end) {
                for (int64_t r = begin; r < end; ++r) {
                    rms_norm_row(xp + r * n, wp, yp + r * n, n, eps);
                }
            });
        });
    return y;
}

}  // namespace

// The schema: the operator's name and types, the same for every backend.
TORCH_LIBRARY(lab, m) {
    m.def("rms_norm(Tensor x, Tensor w, float eps) -> Tensor");
}

// The CPU kernel, filed under the CPU dispatch key.
TORCH_LIBRARY_IMPL(lab, CPU, m) {
    m.impl("rms_norm", &rms_norm_cpu);
}
~~~

- `rms_norm_row` is lesson 04's loop as a template. `at::opmath_type<scalar_t>` is `float` for float, half and bfloat16, so every value is converted before it's squared, and the sum is a `double`, as in ggml. For float32, this is exactly lesson 04's computation.
- `AT_DISPATCH_FLOATING_TYPES_AND2` is the real version of lesson 03's dispatch macro. It switches on the runtime dtype and runs the lambda with `scalar_t` set to the matching C++ type: `float`, `double`, `c10::Half` or `c10::BFloat16`. Any other dtype raises an error that names `"rms_norm_cpu"`.
- `x.contiguous()` is the answer to lesson 05's Break it: the kernel walks raw pointers, so it asks for a densely packed, row-major tensor. If `x` already is one, it costs nothing.
- `at::parallel_for` splits the rows across PyTorch's CPU threads, the way ggml's thread pool did in lesson 04. Each row is computed by one thread, so the result doesn't depend on the thread count.

### Step 2. Build and load it

Create `py/lab_ops.py`. It builds the extension into `build-ext`, which lesson 00's `.gitignore` already covers:

<!-- file: py/lab_ops.py -->
~~~python
"""Build csrc/ into a PyTorch extension, load it, and expose its operator.

The first import compiles; later imports reuse build-ext/ unless a source
file changed.
"""
from pathlib import Path

import torch
from torch.utils.cpp_extension import load

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build-ext"
BUILD.mkdir(exist_ok=True)

# is_python_module=False: the library registers its operator with the
# dispatcher when it loads, so there's no Python module to import.
load(
    name="lab_ops",
    sources=[str(ROOT / "csrc/rms_norm_op.cpp")],
    extra_cflags=["-O2", "-g"],
    build_directory=str(BUILD),
    is_python_module=False,
)


def rms_norm(x: torch.Tensor, w: torch.Tensor, eps: float = 1e-5) -> torch.Tensor:
    return torch.ops.lab.rms_norm(x, w, eps)


if __name__ == "__main__":
    # Lesson 04's hand-worked row: mean(x * x) = 12.5, so y = x / sqrt(12.5).
    x = torch.tensor([[3.0, 4.0], [1.0, -1.0]])
    print(rms_norm(x, torch.ones(2), eps=0.0))
~~~

<!-- run: .venv/bin/python py/lab_ops.py -->

~~~bash
./tools/lab .venv/bin/python py/lab_ops.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/lab_ops.py
tensor([[ 0.8485,  1.1314],
        [ 1.0000, -1.0000]])
~~~

The first run compiles, which takes about 15 seconds. That's lesson 04's hand-worked row, `[3, 4] / sqrt(12.5)`, now through PyTorch. Look at what `load` did:

~~~bash
ls build-ext
grep -E '^(cflags|ldflags)' build-ext/build.ninja
nm -C build-ext/lab_ops.so | grep -E 'TORCH_LIBRARY|_GLOBAL__sub_I'
~~~

~~~text
$ ls build-ext
build.ninja
lab_ops.so
lock
rms_norm_op.o
$ grep -E '^(cflags|ldflags)' build-ext/build.ninja
cflags = -DTORCH_EXTENSION_NAME=lab_ops -DTORCH_API_INCLUDE_EXTENSION_H -isystem /home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/include -isystem /home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/include/torch/csrc/api/include -isystem /usr/include/python3.12 -fPIC -std=c++20 -O2 -g
ldflags = -shared -L/home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/lib -lc10 -ltorch_cpu -ltorch -ltorch_python
$ nm -C build-ext/lab_ops.so | grep -E 'TORCH_LIBRARY|_GLOBAL__sub_I'
00000000000080a0 t _GLOBAL__sub_I_rms_norm_op.cpp
0000000000008210 t TORCH_LIBRARY_init_lab(torch::Library&)
0000000000007ce0 t TORCH_LIBRARY_init_lab(torch::Library&) [clone .cold]
00000000000153e0 b TORCH_LIBRARY_static_init_lab
0000000000008360 t TORCH_LIBRARY_IMPL_init_lab_CPU_1(torch::Library&)
0000000000007d28 t TORCH_LIBRARY_IMPL_init_lab_CPU_1(torch::Library&) [clone .cold]
0000000000015360 b TORCH_LIBRARY_IMPL_static_init_lab_CPU_1
~~~

- `-std=c++20` and the `-isystem` paths come from PyTorch: the headers in your wheel need C++20, the standard your `CMakeLists.txt` has asked for since lesson 01. `-isystem` marks them as system headers, so their warnings don't flood your build.
- The `.so` links against `libc10`, `libtorch_cpu` and the rest from the wheel. It only works with that exact PyTorch, which is why `requirements.txt` pins it.
- `TORCH_LIBRARY` and `TORCH_LIBRARY_IMPL` each expand to a function (`..._init_lab`) and a static object (`..._static_init_lab`, in `.bss`, letter `b`). `_GLOBAL__sub_I_rms_norm_op.cpp` is the static initializer the compiler wrote for this file. It constructs those objects when the library loads, and constructing them calls the functions, which register the schema and the kernel. Nothing in Python calls the C++ code to register it: loading the file is enough.

### Step 3. What the dispatcher sees

Create `py/op_info.py`. It prints the dispatcher's entry for the operator, then makes three bad calls:

<!-- file: py/op_info.py -->
~~~python
"""What the dispatcher knows about lab::rms_norm, and what bad calls raise."""
import torch
from lab_ops import rms_norm

print(torch._C._dispatch_dump("lab::rms_norm"))

bad_calls = {
    "w too short": lambda: rms_norm(torch.randn(2, 8), torch.randn(7)),
    "integer x": lambda: rms_norm(torch.ones(2, 8, dtype=torch.long), torch.ones(8, dtype=torch.long)),
    "meta tensors": lambda: rms_norm(torch.randn(2, 8, device="meta"), torch.randn(8, device="meta")),
}
for what, call in bad_calls.items():
    try:
        call()
        print(f"{what}: no error")
    except RuntimeError as err:  # NotImplementedError is a RuntimeError too
        print(f"{what}: {type(err).__name__}: {str(err).split('. ')[0]}")
~~~

<!-- run: .venv/bin/python py/op_info.py | grep -q '^CPU: registered at' -->

~~~bash
./tools/lab .venv/bin/python py/op_info.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/op_info.py
name: lab::rms_norm
schema: lab::rms_norm(Tensor x, Tensor w, float eps) -> Tensor
debug: registered at /home/ada/cxx-lab/csrc/rms_norm_op.cpp:73
alias analysis kind: FROM_SCHEMA
CPU: registered at /home/ada/cxx-lab/csrc/rms_norm_op.cpp:78 :: (Tensor _0, Tensor _1, float _2) -> Tensor _0 [ boxed unboxed ]

w too short: RuntimeError: rms_norm: w must have shape [8], got [7]
integer x: NotImplementedError: "rms_norm_cpu" not implemented for 'Long'
meta tensors: NotImplementedError: lab::rms_norm: attempted to run this operator with Meta tensors, but there was no fake impl or Meta kernel registered
~~~

- The schema and the CPU kernel are each recorded with the file and line that registered them, as in lesson 06's dump. There's one kernel, under `CPU`.
- `w too short`: your `TORCH_CHECK` threw a `c10::Error` in C++, and the binding raised it in Python as a `RuntimeError`, with your message.
- `integer x`: `AT_DISPATCH` has no case for `Long`, and says so, using the name you gave it.
- `meta tensors`: tensors on the `meta` device have shapes but no data. `torch.compile` uses them to trace a model without running it, and the dispatcher has no kernel for them under `Meta`. Production operators register a "fake" implementation that only computes the output's shape. Lesson 09 fills a different empty slot: `CUDA`.

### Step 4. A reference and a check

Create `py/rms_ref.py`. It's the formula, in float64, rounded once:

<!-- file: py/rms_ref.py -->
~~~python
"""The reference RMSNorm: the formula in float64, rounded once to x's dtype.

It's slow and obviously right, which is the point. Every kernel in this
module is checked against it.
"""
import torch


def rms_norm_ref(x: torch.Tensor, w: torch.Tensor, eps: float) -> torch.Tensor:
    xd, wd = x.double(), w.double()
    mean_sq = xd.pow(2).mean(dim=-1, keepdim=True)
    return (xd / torch.sqrt(mean_sq + eps) * wd).to(x.dtype)
~~~

Create `py/check_rms.py`. It runs both on four shapes, from one value to two batches of five 4096-wide rows, each in three memory layouts, in each of the three dtypes models use:

<!-- file: py/check_rms.py -->
~~~python
"""Check lab::rms_norm against the reference across dtypes, shapes and layouts."""
import sys

import torch
from lab_ops import rms_norm
from rms_ref import rms_norm_ref

DTYPES = (torch.float32, torch.float16, torch.bfloat16)
SHAPES = ((1, 1), (3, 7), (4, 64), (2, 5, 4096))
EPS = 1e-5


def layouts(shape, dtype):
    """The same logical shape in three memory layouts."""
    x = torch.randn(shape).to(dtype)
    yield "row-major", x
    # The last two dimensions stored column by column: x.stride(-1) != 1.
    yield "column-major", x.mT.contiguous().mT
    # Every other value of a row twice as long: a gap between neighbours.
    # Cast before slicing: .to() would return a packed copy.
    yield "every other", torch.randn(*shape[:-1], 2 * shape[-1]).to(dtype)[..., ::2]


def ulps(y, ref):
    """The largest error, in units of the dtype's precision at that value."""
    eps = torch.finfo(y.dtype).eps
    err = (y.double() - ref.double()).abs() / (ref.double().abs() * eps).clamp_min(1e-30)
    return err.max().item()


torch.manual_seed(0)
failed = 0
for dtype in DTYPES:
    worst, cases = 0.0, 0
    for shape in SHAPES:
        w = torch.randn(shape[-1]).to(dtype)
        for layout, x in layouts(shape, dtype):
            y, ref = rms_norm(x, w, EPS), rms_norm_ref(x, w, EPS)
            cases += 1
            try:
                # Default tolerances per dtype: about 11 ulps for float32,
                # 1 for float16 and 2 for bfloat16.
                torch.testing.assert_close(y, ref)
                worst = max(worst, ulps(y, ref))
            except AssertionError as err:
                failed += 1
                mismatched = str(err).splitlines()[2].strip()
                print(f"FAIL {str(dtype)[6:]:8} {str(shape):12} {layout:12} {mismatched}")
    print(f"{str(dtype)[6:]:8} {cases} cases, largest error {worst:.2f} ulp")
sys.exit(1 if failed else 0)
~~~

- `torch.testing.assert_close` picks a tolerance per dtype: 1.3e-6 relative for float32, about 11 ulps; 1e-3 for float16, about 1 ulp; 1.6e-2 for bfloat16, about 2 ulps. It adds a small absolute allowance, 1e-5, for values near zero.
- `column-major` and `every other` are the layouts that would catch a kernel that ignores strides. `every other` casts first and slices after, because `.to()` on a tensor with gaps returns a packed copy, and the check would quietly test the packed layout twice.

<!-- run: .venv/bin/python py/check_rms.py -->

~~~bash
./tools/lab .venv/bin/python py/check_rms.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_rms.py
float32  12 cases, largest error 1.98 ulp
float16  12 cases, largest error 0.84 ulp
bfloat16 12 cases, largest error 0.00 ulp
~~~

Every case passes. In float32, your operator rounds after the square, the multiply by `scale` and the multiply by `w`, so it lands up to 2 ulps from the float64 answer. In float16 and bfloat16, it computes in float and rounds once, so it lands on the same value as the reference, or once in a while on its neighbour, when the exact answer falls almost halfway between two. In bfloat16, every value here matched exactly.

### Step 5. Still bit for bit with ggml

Lesson 04 saved one row of ggml's input, weights and output in `build-llama`. Run the operator on it. Create `py/vs_ggml.py`:

<!-- file: py/vs_ggml.py -->
~~~python
"""Run lab::rms_norm on the row lesson 04 dumped from ggml, and compare bit for bit."""
import sys

import torch
from lab_ops import rms_norm

x, w, theirs = (torch.from_file(f"build-llama/{n}.bin", size=64, dtype=torch.float32)
                for n in ("x", "w", "y"))
ours = rms_norm(x, w, eps=1e-5)
differ = (ours != theirs).sum().item()
print(f"{x.numel()} values: {differ} differ from ggml")
sys.exit(1 if differ else 0)
~~~

~~~bash
./tools/lab .venv/bin/python py/vs_ggml.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/vs_ggml.py
64 values: 0 differ from ggml
~~~

All 64 match. Wrapping the loop in a template, a dispatch macro and a thread pool didn't change one bit of the float32 computation.

### Step 6. Read vLLM's RMSNorm

On the GPU, vLLM's RMSNorm is a CUDA kernel, and lesson 09 writes one like it. Read it now, beside yours. Fetch two files at vLLM's v0.35.0 release:

~~~bash
mkdir -p third_party/vllm
for f in layernorm_kernels.cu torch_bindings.cpp; do curl -sfL -o third_party/vllm/$f https://raw.githubusercontent.com/vllm-project/vllm/v0.35.0/csrc/$f; done
sed -n '368,371p;855p;904p' third_party/vllm/torch_bindings.cpp
sed -n '222,229p' third_party/vllm/layernorm_kernels.cu
~~~

~~~text
$ mkdir -p third_party/vllm
$ for f in layernorm_kernels.cu torch_bindings.cpp; do curl -sfL -o third_party/vllm/$f https://raw.githubusercontent.com/vllm-project/vllm/v0.35.0/csrc/$f; done
$ sed -n '368,371p;855p;904p' third_party/vllm/torch_bindings.cpp
  ops.def(
      "rms_norm(Tensor! result, Tensor input, Tensor? weight, float epsilon) "
      "-> "
      "()");
STABLE_TORCH_LIBRARY_IMPL(_C, CUDA, ops) {
  ops.impl("rms_norm", TORCH_BOX(&rms_norm));
$ sed -n '222,229p' third_party/vllm/layernorm_kernels.cu
void rms_norm(torch::stable::Tensor& out,    // [..., hidden_size]
              torch::stable::Tensor& input,  // [..., hidden_size]
              std::optional<torch::stable::Tensor> weight, double epsilon) {
  STD_TORCH_CHECK(out.is_contiguous());
  if (input.stride(-1) != 1) {
    input = torch::stable::contiguous(input);
  }
  STD_TORCH_CHECK(input.stride(-1) == 1);
~~~

- The same two halves. `ops.def` is the schema and `ops.impl` registers the kernel, under `CUDA`. vLLM's `STABLE_` macros use PyTorch's stable ABI, an interface meant to let one compiled extension work with more than one PyTorch release.
- `Tensor! result ... -> ()`: vLLM's operator returns nothing. The caller passes in the output tensor, and `!` marks it as written to. That saves an allocation on every call, and a Llama-style model calls RMSNorm twice in every layer of every forward pass.
- `Tensor? weight` is optional. `float epsilon` arrives as a `double`, as in yours.
- vLLM asks only that the last dimension be packed, `stride(-1) == 1`, and copies otherwise. The kernel takes the row strides as arguments, so a tensor with gaps between rows doesn't need a copy. Yours copies anything that isn't fully packed. That's simpler, and can cost a copy that vLLM avoids.

Now the kernel's arithmetic:

~~~bash
sed -n '54,75p;90,97p' third_party/vllm/layernorm_kernels.cu
~~~

~~~text
$ sed -n '54,75p;90,97p' third_party/vllm/layernorm_kernels.cu
  auto vec_op = [&variance](const vec_n_t<scalar_t, VEC_SIZE>& vec) {
#pragma unroll
    for (int i = 0; i < VEC_SIZE; ++i) {
      float x = static_cast<float>(vec.val[i]);
      variance += x * x;
    }
  };
  auto scalar_op = [&variance](const scalar_t& val) {
    float x = static_cast<float>(val);
    variance += x * x;
  };
  vllm::vectorize_read_with_alignment<VEC_SIZE>(
      input_row, hidden_size, threadIdx.x, blockDim.x, vec_op, scalar_op);

  using BlockReduce = cub::BlockReduce<float, 1024>;
  __shared__ typename BlockReduce::TempStorage reduceStore;
  variance = BlockReduce(reduceStore).Reduce(variance, CubAddOp{}, blockDim.x);

  if (threadIdx.x == 0) {
    s_variance = rsqrtf(variance / hidden_size + epsilon);
  }
  __syncthreads();
    for (int j = 0; j < VEC_SIZE; j++) {
      float x = static_cast<float>(src1.val[j]);
      if constexpr (HasWeight) {
        float w = static_cast<float>(src2.val[j]);
        dst.val[j] = static_cast<scalar_t>(x * s_variance * w);
      } else {
        dst.val[j] = static_cast<scalar_t>(x * s_variance);
      }
~~~

One CUDA block of threads handles one row. Each thread adds up the squares of its share of the row in a `float`, `variance`. The two lambdas capture it by reference, `[&variance]`, and `vectorize_read_with_alignment` calls `vec_op` on 16 bytes of the row at a time, and `scalar_op` on any values left over at the ends. `cub::BlockReduce` adds the threads' partial sums together, and thread 0 computes the scale with `rsqrtf`, a fast reciprocal square root. `__syncthreads()` makes every thread wait until the scale is written, then each thread writes its share of the output, `static_cast<scalar_t>(x * s_variance * w)`: computed in float and rounded once, like yours. Lesson 09 explains blocks, shared memory and the reduction.

| | Yours | vLLM | ggml (lesson 04) |
|---|---|---|---|
| Sum of squares | `double`, one loop, in order | `float`, one partial sum per thread, then a tree of adds | `double`, one loop, in order |
| Who does a row | one CPU thread | one GPU block of up to 1,024 threads | one CPU thread |
| Weight | multiplied in the same pass | multiplied in the same pass | a separate `MUL` node, fused by the CPU backend |
| Output | a new tensor | written into the caller's tensor | the graph's tensor |

vLLM adds in a different order and with less precision than yours, so its results can differ from yours in the last bit or two. A check that compared kernels bit for bit would fail it, though it isn't wrong. That's why `check_rms.py` uses tolerances, and why it compares every kernel with the float64 reference rather than with another kernel.

### Step 7. Run the gate

The gate is a script in your clone of the Blueprint, and the lab's container can only see the lab directory. In `tools/lab`, mount the clone too, read-only, when `$blueprint` from lesson 00 is set:

<!-- edit: tools/lab -->
~~~sh
    -v "$PWD:$PWD" -w "$PWD" cxxlab "$@"
~~~
~~~sh
    -v "$PWD:$PWD" -w "$PWD" ${blueprint:+-v "$blueprint:$blueprint:ro"} cxxlab "$@"
~~~

`${blueprint:+...}` expands to the text after `+` only if `blueprint` is set and not empty, so the script still works without it. If you've opened a new shell since lesson 00, set it again: `export blueprint=` followed by the path to your clone.

This module's gate checks the operator harder than `check_rms.py`: six shapes up to 64 rows of 8192, four layouts, two values of `eps`, the input left unchanged, all-zero rows, zero rows, the same result on 1 and 4 threads, and six bad calls that must raise. Then it plants a bug in a copy of your source, `x` in place of `x.contiguous()`, and checks that the gate catches it:

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda/gate/run.sh" "$PWD" -->

~~~bash
./tools/lab bash "$blueprint/3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda/gate/run.sh" "$PWD"
~~~

~~~text
$ ./tools/lab bash "$blueprint/3-tracks/ai-infrastructure/deep-dives/cpp-and-cuda/gate/run.sh" "$PWD"
values: 144 cases across 3 dtypes, 6 shapes, 4 layouts, 2 eps
edges: no aliasing, all-zero rows, zero rows, same result on 1 and 4 threads
errors: 6 bad calls raise RuntimeError
negative control: caught a kernel that ignores strides (60 failures)
~~~

The `negative control` line is the one that matters most: a check you've never seen fail could be checking nothing. The 60 failures are the two strided layouts in each dtype, shape (other than 1 × 1, where every layout is the same) and `eps`.

## Break it

**Add up in the input's type.** The squares of half values are half values, so why convert at all? In `csrc/rms_norm_op.cpp`, sum in `scalar_t`:

<!-- edit: csrc/rms_norm_op.cpp -->
~~~cpp
    double sum = 0.0;
    for (int64_t i = 0; i < n; ++i) {
        const opmath_t v = static_cast<opmath_t>(x[i]);
        sum += static_cast<double>(v * v);
    }
~~~
~~~cpp
    scalar_t sum = 0;
    for (int64_t i = 0; i < n; ++i) {
        sum += x[i] * x[i];
    }
~~~

<!-- run: .venv/bin/python py/check_rms.py | grep -q '^FAIL float16' -->

~~~bash
./tools/lab .venv/bin/python py/check_rms.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_rms.py
float32  12 cases, largest error 9.25 ulp
FAIL float16  (4, 64)      every other  Mismatched elements: 1 / 256 (0.4%)
FAIL float16  (2, 5, 4096) row-major    Mismatched elements: 40896 / 40960 (99.8%)
FAIL float16  (2, 5, 4096) column-major Mismatched elements: 40896 / 40960 (99.8%)
FAIL float16  (2, 5, 4096) every other  Mismatched elements: 40887 / 40960 (99.8%)
float16  12 cases, largest error 0.99 ulp
FAIL bfloat16 (2, 5, 4096) row-major    Mismatched elements: 40948 / 40960 (100.0%)
FAIL bfloat16 (2, 5, 4096) column-major Mismatched elements: 40948 / 40960 (100.0%)
FAIL bfloat16 (2, 5, 4096) every other  Mismatched elements: 40957 / 40960 (100.0%)
bfloat16 12 cases, largest error 1.94 ulp
~~~

Float32 still passes, since `scalar_t` is `float` there, but its largest error has grown from 2 ulps to 9, close to the 11 its tolerance allows: a float sum of 4096 squares drifts. Float16 fails every 4096-wide case, with nearly every value wrong, and one 64-wide case. Bfloat16 fails only the 4096-wide rows. A check that used only float32, or only short rows, would have passed this bug. Create `py/sum_squares.py` to see why:

<!-- file: py/sum_squares.py -->
~~~python
"""Add up 4096 squares one at a time, the way a kernel's loop does, in three dtypes."""
import torch

torch.manual_seed(0)
x = torch.randn(4096)
print(f"exact     {x.double().pow(2).sum().item():9.2f}")
for dtype in (torch.float32, torch.float16, torch.bfloat16):
    total = torch.zeros((), dtype=dtype)
    for v in x.to(dtype):
        total += v * v
    # The gap from the total to the next value this dtype can hold.
    gap = (torch.nextafter(total, torch.tensor(float("inf"), dtype=dtype)) - total).item()
    print(f"{str(dtype)[6:]:9} {total.item():9.2f}  (values near it are {gap:g} apart)")
~~~

~~~bash
./tools/lab .venv/bin/python py/sum_squares.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/sum_squares.py
exact       4041.35
float32     4041.35  (values near it are 0.000244141 apart)
float16     3736.00  (values near it are 2 apart)
bfloat16    1960.00  (values near it are 8 apart)
~~~

A float16 total between 2048 and 4096 can only change in steps of 2. Adding a square smaller than 1, half the step, leaves the total where it was, so the total grows more and more slowly. Bfloat16 has fewer bits: between 1024 and 2048 its steps are 8, and it stalls below 2000, less than half the true sum. The scale comes out too big, and every output with it. This is why vLLM writes `float x = static_cast<float>(val)` before it squares anything.

Put the double sum back:

<!-- edit: csrc/rms_norm_op.cpp -->
~~~cpp
    scalar_t sum = 0;
    for (int64_t i = 0; i < n; ++i) {
        sum += x[i] * x[i];
    }
~~~
~~~cpp
    double sum = 0.0;
    for (int64_t i = 0; i < n; ++i) {
        const opmath_t v = static_cast<opmath_t>(x[i]);
        sum += static_cast<double>(v * v);
    }
~~~

<!-- run: .venv/bin/python py/check_rms.py -->

## Check it

`py/check_rms.py` passes 36 cases, `py/vs_ggml.py` reports 0 values differ, and the gate ends with the `negative control` line.

**Explain it:** What are a schema and a kernel, and which macro registers each? What does `float` in a schema become in C++? What runs the registration when the `.so` loads? What does `AT_DISPATCH_FLOATING_TYPES_AND2` generate, and what is `scalar_t` inside it? Why does the kernel call `x.contiguous()`, and what does vLLM do instead? How does a failed `TORCH_CHECK` become a Python `RuntimeError`? Why is the reference float64, and why does the check allow a tolerance? What is an ulp, and why is float32 within 2 of them here while float16 is within 1? Why does summing in float16 go wrong on long rows and mostly get away with it on short ones? Why does a gate need a negative control?

**Read.** PyTorch's tutorial [*Custom C++ and CUDA Operators*](https://docs.pytorch.org/tutorials/advanced/cpp_custom_ops.html). The [`torch.utils.cpp_extension`](https://docs.pytorch.org/docs/stable/cpp_extension.html) reference, for `load`. vLLM's `csrc/layernorm_kernels.cu`, in your `third_party/vllm`. David Goldberg, [*What Every Computer Scientist Should Know About Floating-Point Arithmetic*](https://docs.oracle.com/cd/E19957-01/806-3568/ncg_goldberg.html) (1991), on rounding error and ulps.
