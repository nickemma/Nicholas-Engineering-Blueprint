# 06 The dispatcher

## The problem

`torch.add(a, b)` is one line of Python, but it doesn't call one C++ function. It goes through PyTorch's **dispatcher**, which decides at run time which code handles this call. It checks whether autograd needs to record it, whether autocast should change a dtype, whether the tensor is on the CPU or a GPU, sparse or dense. Then, on the CPU, a second decision picks a copy of the kernel compiled for your processor.

When an op is slow, gives a wrong answer, or crashes inside PyTorch, the backtrace is a stack of these decisions. This lesson follows one `torch.add` from Python to the loop that adds the numbers, so you can read that stack. Then it shows how any library can change the answer the dispatcher gives.

## The mental model

- Every PyTorch operation is an **operator** with a name and a schema, like `aten::add.Tensor(Tensor self, Tensor other, *, Scalar alpha=1) -> Tensor`. `aten` is the namespace, and `.Tensor` names the overload, here the one that adds two tensors.
- Each tensor carries a set of **dispatch keys**, stored in its `TensorImpl`. `CPU` is its backend. `AutogradCPU` means autograd may need to record operations on it. Thread-local state can add or remove keys, as inference mode and autocast do.
- Each operator has a **dispatch table**: one kernel, or **fallthrough** (skip me), per key. The dispatcher takes the call's highest-priority key, runs that key's kernel, and that kernel **redispatches** to the next key down. Autograd's kernel records what it needs for the backward pass, then passes the call on. The backend kernel at the bottom does the work.
- Most of this code is **generated**. PyTorch declares each operator once, in `native_functions.yaml`. A build step writes the Python binding, the autograd kernel, the CPU registration and the dtype switch from that declaration.
- On the CPU, a **DispatchStub** makes a second choice: ATen compiles some kernels more than once, for different CPU feature levels (plain x86-64, AVX2, AVX512). It picks one copy when it first runs.

## The pattern

To find out what runs for an op, ask the dispatcher (`_dispatch_dump_table`), then confirm with a breakpoint and a backtrace. When the answer is wrong, check who registered the kernel before you read the kernel.

## Build it

### Step 1. Ask the dispatcher

Create `py/add.py`. It makes two tensors, prints their dispatch keys and which CPU feature level ATen picked, and adds them:

<!-- file: py/add.py -->
~~~python
# One torch.add, to follow from Python down to the CPU kernel. With
# --inference, the tensors are made in inference mode, without autograd.
import contextlib
import sys

import torch

inference = "--inference" in sys.argv[1:]
with torch.inference_mode() if inference else contextlib.nullcontext():
    a = torch.ones(4)
    b = torch.arange(4.0)
    # flush, so the lines appear even if gdb stops the program next
    print("dispatch keys:", torch._C._dispatch_keys(a), flush=True)
    print("CPU kernels:", torch.backends.cpu.get_cpu_capability(), flush=True)
    c = torch.add(a, b)
print("a + b =", c)
~~~

Run it, then print the part of `aten::add.Tensor`'s dispatch table that covers this tensor's four keys:

<!-- run: .venv/bin/python py/add.py && .venv/bin/python py/add.py --inference -->

~~~bash
./tools/lab .venv/bin/python py/add.py
./tools/lab .venv/bin/python -c "import torch; print(torch._C._dispatch_dump_table('aten::add.Tensor'))" | grep -E '^(AutocastCPU|AutogradCPU|ADInplaceOrView|CPU):' | sed 's#/__w/pytorch/pytorch/##'
~~~

~~~text
$ ./tools/lab .venv/bin/python py/add.py
dispatch keys: DispatchKeySet(CPU, ADInplaceOrView, AutogradCPU, AutocastCPU)
CPU kernels: AVX2
a + b = tensor([1., 2., 3., 4.])
$ ./tools/lab .venv/bin/python -c "import torch; print(torch._C._dispatch_dump_table('aten::add.Tensor'))" | grep -E '^(AutocastCPU|AutogradCPU|ADInplaceOrView|CPU):' | sed 's#/__w/pytorch/pytorch/##'
CPU: registered at build/aten/src/ATen/RegisterCPU_0.cpp:1309 [kernel]
ADInplaceOrView: fallthrough registered at aten/src/ATen/core/VariableFallbackKernel.cpp:103 [backend fallback]
AutogradCPU: registered at torch/csrc/autograd/generated/VariableType_2.cpp:11000 [autograd kernel]
AutocastCPU: fallthrough registered at aten/src/ATen/autocast_mode.cpp:333 [backend fallback]
~~~

The `sed` strips the directory PyTorch was built in. The paths that remain are in PyTorch's repository, or, under `build/`, files the build generated. The dispatcher tries the keys from the highest priority down, which is the bottom of this list up:

- `AutocastCPU`: fallthrough. Autocast only changes ops on its lists, and `add` isn't on one.
- `AutogradCPU`: a kernel in the generated `VariableType_2.cpp`, which records how to compute gradients for `add`, then passes the call on.
- `ADInplaceOrView`: fallthrough. That key handles in-place ops and views, and `add` is neither.
- `CPU`: the kernel in the generated `RegisterCPU_0.cpp`.

### Step 2. Follow the call

Break where that `CPU` kernel starts. In the wheel's symbol table, it's `wrapper_CPU_add_Tensor`. `py-bt` comes from Python's own gdb extension, which `python3-dbg` installed in the image: it prints the Python stack in the same stopped process. Then `bt` prints the C++ one. The `cut` keeps the long C++ names to one line each:

~~~bash
./tools/lab gdb -q -batch -ex 'set breakpoint pending on' -ex 'break at::(anonymous namespace)::wrapper_CPU_add_Tensor' -ex run -ex py-bt -ex 'bt 8' --args .venv/bin/python py/add.py 2>/dev/null | grep -E '^#|^Traceback|^  File|^    c =|^dispatch|^CPU' | cut -c1-150
~~~

~~~text
$ ./tools/lab gdb -q -batch -ex 'set breakpoint pending on' -ex 'break at::(anonymous namespace)::wrapper_CPU_add_Tensor' -ex run -ex py-bt -ex 'bt 8' --args .venv/bin/python py/add.py 2>/dev/null | grep -E '^#|^Traceback|^  File|^    c =|^dispatch|^CPU' | cut -c1-150
dispatch keys: DispatchKeySet(CPU, ADInplaceOrView, AutogradCPU, AutocastCPU)
CPU kernels: AVX2
Traceback (most recent call first):
  File "/home/ada/cxx-lab/py/add.py", line 15, in <module>
    c = torch.add(a, b)
#0  0x00007fffe3708870 in at::(anonymous namespace)::wrapper_CPU_add_Tensor(at::Tensor const&, at::Tensor const&, c10::Scalar const&) () from /home/te
#1  0x00007fffe37089b2 in c10::impl::wrap_kernel_functor_unboxed_<c10::impl::detail::WrapFunctionIntoFunctor_<c10::CompileTimeFunctionPointer<at::Tens
#2  0x00007fffe32ce14b in at::_ops::add_Tensor::redispatch(c10::DispatchKeySet, at::Tensor const&, at::Tensor const&, c10::Scalar const&) () from /hom
#3  0x00007fffe5bee5dd in torch::autograd::VariableType::(anonymous namespace)::add_Tensor(c10::DispatchKeySet, at::Tensor const&, at::Tensor const&, 
#4  0x00007fffe5beeba5 in c10::impl::wrap_kernel_functor_unboxed_<c10::impl::detail::WrapFunctionIntoFunctor_<c10::CompileTimeFunctionPointer<at::Tens
#5  0x00007fffe335dada in at::_ops::add_Tensor::call(at::Tensor const&, at::Tensor const&, c10::Scalar const&) () from /home/ada/blueprint-scra
#6  0x00007ffff5dae252 in torch::autograd::THPVariable_add(_object*, _object*, _object*) () from /home/ada/cxx-lab/.venv/lib/p
#7  0x00000000005822af in cfunction_call (func=<built-in method add of type object at remote 0x7ffff6e05f40>, args=<optimized out>, kwargs=<optimized
~~~

The wheel has symbols but no line information, so frames show `()` and no file. Read up from frame 7:

- **#7** `cfunction_call`: the Python interpreter calling a built-in function. This is line 15 of `add.py`, as `py-bt` showed.
- **#6** `THPVariable_add`: the generated Python binding. It parses Python's arguments into C++ ones.
- **#5** `at::_ops::add_Tensor::call`: the entry to the dispatcher. It combines the tensors' keys with thread-local state, takes the highest key that isn't a fallthrough, `AutogradCPU`, and looks up its kernel.
- **#4, #3** `VariableType::add_Tensor`: autograd's kernel, wrapped in an adapter. It sets up gradient tracking for the result, then…
- **#2** `add_Tensor::redispatch`: …calls the dispatcher again, with every key from Autograd up masked out.
- **#1, #0** `wrapper_CPU_add_Tensor`: the CPU kernel, reached through the same kind of adapter.

### Step 3. Remove a layer

Inference mode turns autograd off for the tensors it makes, so they don't carry its keys. Run the same breakpoint with `--inference`:

~~~bash
./tools/lab gdb -q -batch -ex 'set breakpoint pending on' -ex 'break at::(anonymous namespace)::wrapper_CPU_add_Tensor' -ex run -ex 'bt 4' --args .venv/bin/python py/add.py --inference 2>/dev/null | grep -E '^#|^dispatch' | cut -c1-150
~~~

~~~text
$ ./tools/lab gdb -q -batch -ex 'set breakpoint pending on' -ex 'break at::(anonymous namespace)::wrapper_CPU_add_Tensor' -ex run -ex 'bt 4' --args .venv/bin/python py/add.py --inference 2>/dev/null | grep -E '^#|^dispatch' | cut -c1-150
dispatch keys: DispatchKeySet(CPU, AutocastCPU)
#0  0x00007fffe3708870 in at::(anonymous namespace)::wrapper_CPU_add_Tensor(at::Tensor const&, at::Tensor const&, c10::Scalar const&) () from /home/te
#1  0x00007fffe37089b2 in c10::impl::wrap_kernel_functor_unboxed_<c10::impl::detail::WrapFunctionIntoFunctor_<c10::CompileTimeFunctionPointer<at::Tens
#2  0x00007fffe335dada in at::_ops::add_Tensor::call(at::Tensor const&, at::Tensor const&, c10::Scalar const&) () from /home/ada/blueprint-scra
#3  0x00007ffff5dae252 in torch::autograd::THPVariable_add(_object*, _object*, _object*) () from /home/ada/cxx-lab/.venv/lib/p
~~~

Two keys, and four frames where there were seven: the dispatcher goes straight from `call` to the CPU kernel. That's part of why inference mode is faster for serving. Fewer keys means fewer layers on every op, and no gradient bookkeeping.

### Step 4. The second choice

The CPU wrapper hands the actual loop to `add_stub`, a DispatchStub. Break in the kernel behind it, `add_kernel`, then read the stub's table. Create `gdb/add_stub.gdb`:

<!-- file: gdb/add_stub.gdb -->
~~~text
# Stops in the CPU add kernel, then reads add_stub: ATen's table of the
# add_kernel copies it compiled, one function pointer per CPU feature level.
set breakpoint pending on
set print asm-demangle on
break at::native::(anonymous namespace)::add_kernel
run
info breakpoints
p/a *(void **) &'at::native::DispatchStub<void (*)(at::TensorIteratorBase&, c10::Scalar const&), at::native::add_stub_DECLARE_DISPATCH_type>::DEFAULT'
p/a *(void **) &'at::native::DispatchStub<void (*)(at::TensorIteratorBase&, c10::Scalar const&), at::native::add_stub_DECLARE_DISPATCH_type>::AVX2'
p/a *(void **) &'at::native::DispatchStub<void (*)(at::TensorIteratorBase&, c10::Scalar const&), at::native::add_stub_DECLARE_DISPATCH_type>::AVX512'
~~~

`set print asm-demangle on` shows C++ names instead of mangled ones when gdb names an address. The quotes around the symbol let gdb parse a name full of `<`, `(` and `::`.

~~~bash
./tools/lab gdb -q -batch -x gdb/add_stub.gdb --args .venv/bin/python py/add.py 2>/dev/null | grep -E 'hit|^1\.|^\$|^CPU' | cut -c1-120
./tools/lab gdb -q -batch -ex 'set environment ATEN_CPU_CAPABILITY=default' -x gdb/add_stub.gdb --args .venv/bin/python py/add.py 2>/dev/null | grep -E 'hit|^CPU' | cut -c1-120
~~~

~~~text
$ ./tools/lab gdb -q -batch -x gdb/add_stub.gdb --args .venv/bin/python py/add.py 2>/dev/null | grep -E 'hit|^1\.|^\$|^CPU' | cut -c1-120
CPU kernels: AVX2
Thread 1 "python" hit Breakpoint 1.2, 0x00007fffe74bbdb0 in at::native::(anonymous namespace)::add_kernel(at::TensorIter
	breakpoint already hit 1 time
1.1                         y   0x00007fffe40e2460 <at::native::(anonymous namespace)::add_kernel(at::TensorIteratorBase
1.2                         y   0x00007fffe74bbdb0 <at::native::(anonymous namespace)::add_kernel(at::TensorIteratorBase
$1 = 0x7fffe40e2460 <at::native::(anonymous namespace)::add_kernel(at::TensorIteratorBase&, c10::Scalar const&)>
$2 = 0x7fffe74bbdb0 <at::native::(anonymous namespace)::add_kernel(at::TensorIteratorBase&, c10::Scalar const&)>
$3 = 0x0
$ ./tools/lab gdb -q -batch -ex 'set environment ATEN_CPU_CAPABILITY=default' -x gdb/add_stub.gdb --args .venv/bin/python py/add.py 2>/dev/null | grep -E 'hit|^CPU' | cut -c1-120
CPU kernels: DEFAULT
Thread 1 "python" hit Breakpoint 1.1, 0x00007fffe40e2460 in at::native::(anonymous namespace)::add_kernel(at::TensorIter
	breakpoint already hit 1 time
~~~

- One function name, but the breakpoint has **two locations**: ATen compiled `add_kernel` twice, from the same source.
- The stub holds one pointer per CPU feature level. `DEFAULT` points at location 1.1, `AVX2` at 1.2, and `AVX512` is empty. `REGISTER_DISPATCH` deliberately leaves AVX512 empty, unless a kernel's authors opted in with `ALSO_REGISTER_AVX512_DISPATCH`, and then an AVX512 machine runs the AVX2 copy.
- This CPU has AVX2, so the call stopped at 1.2. `ATEN_CPU_CAPABILITY=default` makes ATen pick the plain copy, and the same call stopped at 1.1.

When a result differs between two machines, or a kernel is slower than it should be, this is one of the first things to check: two machines can run different copies of the same kernel.

### Step 5. Read what generated it all

Almost every frame above came from one declaration. Fetch it, and the math it points at, from the commit your wheel was built from:

~~~bash
V=$(./tools/lab .venv/bin/python -c "import torch; print(torch.version.git_version)")
mkdir -p third_party/pytorch
curl -sfL -o third_party/pytorch/native_functions.yaml https://raw.githubusercontent.com/pytorch/pytorch/$V/aten/src/ATen/native/native_functions.yaml
curl -sfL -o third_party/pytorch/add.h https://raw.githubusercontent.com/pytorch/pytorch/$V/aten/src/ATen/native/ufunc/add.h
grep -n -A10 '^- func: add.Tensor(' third_party/pytorch/native_functions.yaml
grep -n -A6 '^- func: add.out(' third_party/pytorch/native_functions.yaml
sed -n '14,24p' third_party/pytorch/add.h
~~~

~~~text
$ V=$(./tools/lab .venv/bin/python -c "import torch; print(torch.version.git_version)")
$ mkdir -p third_party/pytorch
$ curl -sfL -o third_party/pytorch/native_functions.yaml https://raw.githubusercontent.com/pytorch/pytorch/$V/aten/src/ATen/native/native_functions.yaml
$ curl -sfL -o third_party/pytorch/add.h https://raw.githubusercontent.com/pytorch/pytorch/$V/aten/src/ATen/native/ufunc/add.h
$ grep -n -A10 '^- func: add.Tensor(' third_party/pytorch/native_functions.yaml
541:- func: add.Tensor(Tensor self, Tensor other, *, Scalar alpha=1) -> Tensor
542-  device_check: NoCheck   # TensorIterator
543-  structured_delegate: add.out
544-  variants: function, method
545-  dispatch:
546-    SparseCPU, SparseCUDA, SparseMPS, SparseMeta, SparseXPU: add_sparse
547-    SparseCsrCPU, SparseCsrCUDA, SparseCsrMeta, SparseCsrXPU: add_sparse_csr
548-    MkldnnCPU: mkldnn_add
549-    ZeroTensor: add_zerotensor
550-    NestedTensorCPU, NestedTensorHPU, NestedTensorCUDA, NestedTensorXPU: NestedTensor_add_Tensor
551-  tags: [core, pointwise]
$ grep -n -A6 '^- func: add.out(' third_party/pytorch/native_functions.yaml
564:- func: add.out(Tensor self, Tensor other, *, Scalar alpha=1, Tensor(a!) out) -> Tensor(a!)
565-  device_check: NoCheck   # TensorIterator
566-  structured: True
567-  structured_inherits: TensorIteratorBase
568-  ufunc_inner_loop:
569-    Generic: add (AllAndComplex, BFloat16, Half, ComplexHalf)
570-    ScalarOnly: add (Bool)
$ sed -n '14,24p' third_party/pytorch/add.h
template <typename T>
C10_HOST_DEVICE C10_ALWAYS_INLINE T add(T self, T other, T alpha) __ubsan_ignore_undefined__ {
  return self + alpha * other;
}

#if !defined(__CUDACC__) && !defined(__HIPCC__)
using vec::Vectorized;
template <typename T>
C10_ALWAYS_INLINE Vectorized<T> add(Vectorized<T> self, Vectorized<T> other, Vectorized<T> alpha) __ubsan_ignore_undefined__ {
  return vec::fmadd(other, alpha, self);
}
~~~

- `add.Tensor` lists kernels for sparse, MKL-DNN and nested tensors, but none for `CPU`. `structured_delegate: add.out` says: for ordinary tensors, make an output tensor and run `add.out`'s implementation. The generated `wrapper_CPU_add_Tensor` does exactly that.
- `add.out` has `ufunc_inner_loop: Generic: add (AllAndComplex, BFloat16, Half, ComplexHalf)`. From that, the build generates `add_kernel` and its dtype switch, one case per type: the same lambda-in-a-switch as lesson 03's macro. Those cases are the `{lambda()#1}::…{lambda()#13}` you'd see in the kernel's longer symbols with `nm -C`.
- `add.h` is the only arithmetic: `self + alpha * other`. The vectorised version does it as one fused multiply-add, `fmadd`, on a whole AVX2 register of floats at once.

The YAML entry and three lines of `add.h` were written by hand, and everything in the backtrace between them was generated from them.

## Break it

The dispatch table can be changed at run time, by any code in the process. Create `py/wrong_add.py`. It registers a new `CPU` kernel for `aten::add.Tensor`, written in Python, that subtracts:

<!-- file: py/wrong_add.py -->
~~~python
# Replaces the CPU kernel of aten::add.Tensor with a wrong one, which any
# library you import is able to do, then asks the dispatcher who handles it.
import torch

lib = torch.library.Library("aten", "IMPL")


def wrong_add(a, b, *, alpha=1):
    return torch.sub(a, b)


lib.impl("add.Tensor", wrong_add, "CPU")

a, b = torch.ones(4), torch.arange(4.0)
print("torch.add(a, b) =", torch.add(a, b))
print("a + b           =", a + b)
for line in torch._C._dispatch_dump("aten::add.Tensor").splitlines():
    if line.startswith("CPU"):
        print(line.split(" :: ")[0])
~~~

<!-- run: .venv/bin/python py/wrong_add.py | grep -q 'wrong_add.py' -->

~~~bash
./tools/lab .venv/bin/python py/wrong_add.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/wrong_add.py
/home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/library.py:508: UserWarning: Warning only once for all operators,  other operators may also be overridden.
  Overriding a previously registered kernel for the same operator and the same dispatch key
  operator: aten::add.Tensor(Tensor self, Tensor other, *, Scalar alpha=1) -> Tensor
    registered at /__w/pytorch/pytorch/build/aten/src/ATen/RegisterSchema.cpp:6
  dispatch key: CPU
  previous kernel: registered at /__w/pytorch/pytorch/aten/src/ATen/LegacyBatchingRegistrations.cpp:1076
       new kernel: registered at /home/ada/cxx-lab/py/wrong_add.py:5 (Triggered internally at /__w/pytorch/pytorch/aten/src/ATen/core/dispatch/OperatorEntry.cpp:218.)
  self.m.impl(
torch.add(a, b) = tensor([ 1.,  0., -1., -2.])
a + b           = tensor([ 1.,  0., -1., -2.])
CPU: registered at /home/ada/cxx-lab/py/wrong_add.py:5
CPU (inactive): registered at /__w/pytorch/pytorch/build/aten/src/ATen/RegisterCPU_0.cpp:1309
~~~

- **`+` broke too.** `a + b` is the same operator, so every addition in the process is now wrong. An import that does this would break code it never touches.
- PyTorch **warns once**, and the warning is partly wrong: its "previous kernel" line names the `Batched` key's registration, not the CPU kernel that was replaced. Check a warning against the dispatcher's own table.
- **The table tells the truth.** The `CPU` kernel is now registered at `wrong_add.py:5`, where the `Library` was created, and the real kernel is still there but marked `inactive`.

When an op gives an answer that its source can't explain, `torch._C._dispatch_dump("aten::<op>")` tells you who owns it right now. An override lasts only as long as the process that made it, which here is just this script.

## Check it

`py/add.py` prints `a + b = tensor([1., 2., 3., 4.])`, with and without `--inference`. You can name every frame between Python and `add_kernel`, and say which copy of `add_kernel` your CPU runs.

**Explain it:** What is an operator's schema, and what does `.Tensor` in `aten::add.Tensor` mean? What are dispatch keys, and where does a call get its set? What does a fallthrough do? What does the autograd kernel do before it redispatches? Why does inference mode remove frames? How does a DispatchStub choose a kernel copy, and why can two machines run different code for the same op? Which parts of `add` were written by hand? How would you find out that another library had replaced an op's kernel?

**Read.** Edward Yang, [*Let's talk about the PyTorch dispatcher*](http://blog.ezyang.com/2020/09/lets-talk-about-the-pytorch-dispatcher/) (2020). PyTorch's [`aten/src/ATen/native/README.md`](https://github.com/pytorch/pytorch/blob/main/aten/src/ATen/native/README.md), which explains every field of `native_functions.yaml`. The [`torch.library`](https://docs.pytorch.org/docs/stable/library.html) documentation, which lesson 08 uses to register an operator properly.
