# 05 Tensors in C++

## The problem

In Python a tensor feels like one thing. In C++ it's three: a small handle, a `TensorImpl` with the shape, and a `StorageImpl` with the bytes. Every PyTorch error about strides, views, "non-contiguous" input or memory that won't free is about how those three fit together, and so is every custom kernel that reads a tensor's memory directly. Lesson 08 writes one of those kernels. This lesson opens a tensor up so you know what it's reading.

You'll look at the same tensors three ways: from Python, from a C++ program built against PyTorch's own headers and libraries, and from gdb inside that program. You'll also read PyTorch's reference counts straight out of memory.

## The mental model

- An **`at::Tensor`** is a single pointer: an `intrusive_ptr` to a **`TensorImpl`**. Copying a tensor copies the pointer and adds 1 to a count. It doesn't copy data.
- A **`TensorImpl`** holds the metadata: sizes, strides, an offset, the dtype and device. It also points to a **`StorageImpl`**.
- A **`StorageImpl`** owns the bytes: a data pointer, a size in bytes, and the allocator that will free them.
- **Strides** say how far to step in memory for each dimension. Element `(i, j)` is at `offset + i * stride[0] + j * stride[1]`, counted in elements. A tensor is **contiguous** when its strides describe plain row-by-row order.
- A **view** (transpose, slice, reshape) is a new `TensorImpl` with different sizes, strides or offset over the **same** `StorageImpl`. No bytes move.
- **`intrusive_ptr`** keeps its reference count inside the object, not in a separate control block like lesson 02's `shared_ptr`. That's what lets a raw `TensorImpl*` from Python be turned back into an owning pointer.

## The pattern

When a kernel reads tensor memory, it must use the strides and the offset, or insist on a contiguous tensor. To learn a library's data structures, compile a small program against its headers with debug info, and let gdb show you the fields.

## Build it

### Step 1. PyTorch in the lab

The lab needs Python and PyTorch. Use PyTorch's CPU-only build, pinned. Create `requirements.txt`:

<!-- file: requirements.txt -->
~~~text
# PyTorch's CPU-only wheels, which leave out the CUDA libraries.
--index-url https://download.pytorch.org/whl/cpu
torch==2.15.0+cpu
numpy==2.5.4
~~~

Make a virtual environment in `.venv`, which lesson 00's `.gitignore` already covers, and install into it. It's about 1 GB once unpacked, and the download takes several minutes:

<!-- run: uv venv -q --python 3.12 .venv && uv pip install -q --python .venv -r requirements.txt -->

~~~bash
./tools/lab python3 -m venv .venv
./tools/lab .venv/bin/pip install -q -r requirements.txt
~~~

~~~bash
./tools/lab .venv/bin/python -c "import torch; print(torch.__version__, torch.version.git_version)"
du -sh .venv
~~~

~~~text
$ ./tools/lab .venv/bin/python -c "import torch; print(torch.__version__, torch.version.git_version)"
2.15.0+cpu d0f2af8b66b20da4baa50644c0cd3f887a2eae2e
$ du -sh .venv
1013M	.venv
~~~

`torch.version.git_version` is the PyTorch commit this wheel was built from. The wheel ships PyTorch's C++ headers, under `.venv/lib/python3.12/site-packages/torch/include`, but not its `.cpp` files. For those, open the repository at that exact commit: `https://github.com/pytorch/pytorch/tree/d0f2af8b66b20da4baa50644c0cd3f887a2eae2e`. Reading `main` instead can show you code your library doesn't have.

### Step 2. Strides from Python

Create `py/views.py`:

<!-- file: py/views.py -->
~~~python
# The tensors src/tensors.cpp makes, seen from Python.
import torch

t = torch.arange(12.0).reshape(3, 4)
tt = t.T
row = t[1]
for name, x in [("t", t), ("tt", tt), ("row", row)]:
    print(f"{name:4} sizes {list(x.shape)} strides {x.stride()} "
          f"offset {x.storage_offset()} contiguous {x.is_contiguous()} "
          f"data {x.data_ptr():#x}")

# Element (i, j) is i * stride(0) + j * stride(1) floats into the storage,
# and arange made each value equal to its position.
i, j = 1, 2
print(f"tt[{i}, {j}] is storage element {i * tt.stride(0) + j * tt.stride(1)}:",
      tt[i, j].item())
print("one storage:", t.untyped_storage().data_ptr()
      == tt.untyped_storage().data_ptr() == row.untyped_storage().data_ptr())
~~~

<!-- run: .venv/bin/python py/views.py -->

~~~bash
./tools/lab .venv/bin/python py/views.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/views.py
t    sizes [3, 4] strides (4, 1) offset 0 contiguous True data 0x9167500
tt   sizes [4, 3] strides (1, 4) offset 0 contiguous False data 0x9167500
row  sizes [4] strides (1,) offset 4 contiguous True data 0x9167510
tt[1, 2] is storage element 9: 9.0
one storage: True
~~~

- `t` is 3 rows of 4. To go down a row, step 4 floats. To go along, step 1. Those are its strides, `(4, 1)`.
- `tt = t.T` is 4 × 3 with the strides swapped, `(1, 4)`, and the **same data pointer**. Nothing moved: `tt` just reads `t`'s bytes in a different order. Its rows aren't laid out one after another in memory, so it's not contiguous.
- `row = t[1]` starts 4 floats in: offset 4, and a data pointer 16 bytes (`0x10`) after `t`'s.
- `tt[1, 2]` is at `1 × 1 + 2 × 4 = 9` floats into the storage, and its value is 9 because `arange` put each number at its own position.

### Step 3. The same tensors from C++

PyTorch's C++ library is called **ATen** ("A Tensor library"), and `at::` is its namespace. Python's `torch.arange` ends up in the same `at::arange` this program calls. Create `src/tensors.cpp`. `row_sums` reads a tensor's memory directly, as a kernel does, and `check_sums` compares it with ATen's own `sum`:

<!-- file: src/tensors.cpp -->
~~~cpp
// A tensor is a handle to a TensorImpl: sizes, strides, an offset, and a
// pointer to a StorageImpl, which owns the bytes. A view is a new TensorImpl
// over the same storage.
#include <ATen/ATen.h>

#include <cstdio>
#include <vector>

static void show(const char* name, const at::Tensor& t) {
    std::printf("%-4s sizes %-7s strides %-7s offset %lld  contiguous %d  data %p\n",
                name, c10::str(t.sizes()).c_str(), c10::str(t.strides()).c_str(),
                static_cast<long long>(t.storage_offset()), t.is_contiguous(),
                t.data_ptr());
}

// Sums each row of a 2-D float tensor by walking its memory: element (i, j)
// is at i * stride(0) + j * stride(1) floats from the first one.
static std::vector<float> row_sums(const at::Tensor& m) {
    TORCH_CHECK(m.dim() == 2 && m.scalar_type() == at::kFloat,
                "row_sums wants a 2-D float tensor");
    const float* p = m.data_ptr<float>();  // already includes the offset
    const int64_t rows = m.size(0), cols = m.size(1);
    std::vector<float> sums(rows);
    for (int64_t i = 0; i < rows; ++i) {
        for (int64_t j = 0; j < cols; ++j) {
            sums[i] += p[i * m.stride(0) + j * m.stride(1)];
        }
    }
    return sums;
}

static void check_sums(const char* name, const at::Tensor& m) {
    const std::vector<float> ours = row_sums(m);
    const at::Tensor theirs = m.sum(1);
    std::printf("%-4s row sums:", name);
    bool same = true;
    for (size_t i = 0; i < ours.size(); ++i) {
        std::printf(" %g", ours[i]);
        same = same && ours[i] == theirs[i].item<float>();
    }
    std::printf("  %s\n", same ? "(same as ATen)" : "(ATen disagrees)");
}

int main() {
    at::Tensor t = at::arange(12, at::kFloat).reshape({3, 4});
    at::Tensor tt = t.t();              // transpose: swaps sizes and strides
    at::Tensor row = t[1];              // row 1: starts 4 floats in
    at::Tensor copy = tt.contiguous();  // new storage, laid out row by row

    show("t", t);
    show("tt", tt);
    show("row", row);
    show("copy", copy);
    check_sums("t", t);
    check_sums("tt", tt);
    std::printf("t's storage has %zu owners\n", t.storage().use_count());
    return 0;  // break here in gdb
}
~~~

The wheel includes CMake files that describe its headers and libraries. `find_package(Torch)` loads them and defines a `torch` target to link against. Add to the end of `CMakeLists.txt`:

<!-- append: CMakeLists.txt -->
~~~cmake
find_package(Torch REQUIRED)
add_executable(tensors src/tensors.cpp)
target_link_libraries(tensors PRIVATE torch)
~~~

CMake has to be told where those files are. `torch.utils.cmake_prefix_path` gives the path, and `CMAKE_PREFIX_PATH` is where `find_package` looks. CMake keeps the setting in `build/CMakeCache.txt`, so you only pass it once:

<!-- run: cmake -B build -DCMAKE_PREFIX_PATH="$(.venv/bin/python -c 'import torch.utils; print(torch.utils.cmake_prefix_path)')" && cmake --build build && ./build/tensors -->

~~~bash
./tools/lab cmake -B build -DCMAKE_PREFIX_PATH="$(./tools/lab .venv/bin/python -c 'import torch.utils; print(torch.utils.cmake_prefix_path)')"
./tools/lab cmake --build build
./tools/lab ./build/tensors
~~~

~~~text
$ ./tools/lab cmake -B build -DCMAKE_PREFIX_PATH="$(./tools/lab .venv/bin/python -c 'import torch.utils; print(torch.utils.cmake_prefix_path)')"
CMake Warning at .venv/lib/python3.12/site-packages/torch/share/cmake/Torch/TorchConfig.cmake:22 (message):
  library kineto not found.
Call Stack (most recent call first):
  .venv/lib/python3.12/site-packages/torch/share/cmake/Torch/TorchConfig.cmake:119 (append_torchlib_if_found)
  CMakeLists.txt:53 (find_package)


-- Found Torch: /home/ada/cxx-lab/.venv/lib/python3.12/site-packages/torch/lib/libtorch.so  
-- Configuring done (0.0s)
-- Generating done (0.0s)
-- Build files have been written to: /home/ada/cxx-lab/build
$ ./tools/lab cmake --build build
[1/2] Building CXX object CMakeFiles/tensors.dir/src/tensors.cpp.o
[2/2] Linking CXX executable tensors
$ ./tools/lab ./build/tensors
t    sizes [3, 4]  strides [4, 1]  offset 0  contiguous 1  data 0x5b44c3ac3180
tt   sizes [4, 3]  strides [1, 4]  offset 0  contiguous 0  data 0x5b44c3ac3180
row  sizes [4]     strides [1]     offset 4  contiguous 1  data 0x5b44c3ac3190
copy sizes [4, 3]  strides [3, 1]  offset 0  contiguous 1  data 0x5b44c3ad5a00
t    row sums: 6 22 38  (same as ATen)
tt   row sums: 12 15 18 21  (same as ATen)
t's storage has 4 owners
~~~

The warning is about Kineto, PyTorch's profiler library, which the wheel builds into `libtorch_cpu.so` instead of shipping as its own file. This program doesn't need it. Compiling `tensors.cpp` takes about 30 seconds, nearly all of it spent reading ATen's headers.

The C++ side agrees with Python: the same strides, the same offset, one data pointer for `t`, `tt` and `row`, and a new one for `copy`, because `contiguous()` had to lay `tt` out row by row in new memory. `row_sums` matches ATen on both `t` and `tt`, because it uses the strides.

Then there's the last line. `t`, `tt` and `row` share the storage: that's three owners. Who's the fourth?

### Step 4. Inside a TensorImpl

Stop at the `return` on line 57 and look at `t`. An `at::Tensor` holds one member, `impl_`, the `intrusive_ptr`, whose raw pointer is `target_`:

~~~bash
./tools/lab gdb -q -batch -ex 'break tensors.cpp:57' -ex run -ex 'p t' -ex 'p *t.impl_.target_' --args ./build/tensors 2>&1 | grep -E '^\$'
~~~

~~~text
$ ./tools/lab gdb -q -batch -ex 'break tensors.cpp:57' -ex run -ex 'p t' -ex 'p *t.impl_.target_' --args ./build/tensors 2>&1 | grep -E '^\$'
$1 = {<at::TensorBase> = {impl_ = {target_ = 0x55555886e340}}, <No data fields>}
$2 = <incomplete type>
~~~

`<incomplete type>`: gdb knows that `TensorImpl` exists, but not what's in it. GCC saves space by writing a class's full debug info only in the object file that holds its **vtable**, the table of its virtual functions. For `TensorImpl` that's inside `libc10.so`, which the wheel ships without debug info. Your program has the class definition from the header, so tell GCC to describe it anyway. Add to the end of `CMakeLists.txt`:

<!-- append: CMakeLists.txt -->
~~~cmake
# GCC writes a class's full debug info only where its vtable is, which for
# TensorImpl is libc10.so. This flag writes it here too, so gdb can show it.
target_compile_options(tensors PRIVATE -femit-class-debug-always)
~~~

<!-- run: cmake --build build && ./build/tensors -->

~~~bash
./tools/lab cmake --build build
~~~

~~~text
$ ./tools/lab cmake --build build
[0/1] Re-running CMake...
CMake Warning at .venv/lib/python3.12/site-packages/torch/share/cmake/Torch/TorchConfig.cmake:22 (message):
  library kineto not found.
Call Stack (most recent call first):
  .venv/lib/python3.12/site-packages/torch/share/cmake/Torch/TorchConfig.cmake:119 (append_torchlib_if_found)
  CMakeLists.txt:53 (find_package)


-- Configuring done (0.0s)
-- Generating done (0.0s)
-- Build files have been written to: /home/ada/cxx-lab/build
[1/2] Building CXX object CMakeFiles/tensors.dir/src/tensors.cpp.o
[2/2] Linking CXX executable tensors
~~~

Now print the fields one at a time. A whole `TensorImpl` printed at once is about 70 lines:

~~~bash
./tools/lab gdb -q -batch -ex 'break tensors.cpp:57' -ex run -ex 'p t.impl_.target_->sizes_and_strides_' -ex 'p tt.impl_.target_->sizes_and_strides_' -ex 'p row.impl_.target_->storage_offset_' -ex 'p t.impl_.target_->data_type_' -ex 'p t.impl_.target_->storage_' -ex 'p tt.impl_.target_->storage_' -ex 'p t.impl_.target_->storage_.storage_impl_.target_->data_ptr_' -ex 'p t.impl_.target_->storage_.storage_impl_.target_->size_bytes_.data_' --args ./build/tensors 2>&1 | grep -E '^\$'
~~~

~~~text
$ ./tools/lab cmake --build build | tail -1
ninja: no work to do.
$ ./tools/lab gdb -q -batch -ex 'break tensors.cpp:57' -ex run -ex 'p t.impl_.target_->sizes_and_strides_' -ex 'p tt.impl_.target_->sizes_and_strides_' -ex 'p row.impl_.target_->storage_offset_' -ex 'p t.impl_.target_->data_type_' -ex 'p t.impl_.target_->storage_' -ex 'p tt.impl_.target_->storage_' -ex 'p t.impl_.target_->storage_.storage_impl_.target_->data_ptr_' -ex 'p t.impl_.target_->storage_.storage_impl_.target_->size_bytes_.data_' --args ./build/tensors 2>&1 | grep -E '^\$'
$1 = {size_ = 2, {outOfLineStorage_ = 0x3, inlineStorage_ = {3, 4, 0, 0, 0, 4, 1, 0, 0, 0}}}
$2 = {size_ = 2, {outOfLineStorage_ = 0x4, inlineStorage_ = {4, 3, 0, 0, 0, 1, 4, 0, 0, 0}}}
$3 = 4
$4 = {index_ = 6}
$5 = {storage_impl_ = {target_ = 0x55555885b970}}
$6 = {storage_impl_ = {target_ = 0x55555885b970}}
$7 = {ptr_ = {data_ = 0x55555885c180, ctx_ = std::unique_ptr<void> = {get() = 0x55555885c180}}, device_ = {type_ = c10::DeviceType::CPU, index_ = -1 '\377'}}
$8 = 48
~~~

- **`$1`, `$2`:** sizes and strides live in one small array, sizes in the first five slots and strides in the next five. That's `{3, 4}` then `{4, 1}` for `t`, and `{4, 3}` then `{1, 4}` for `tt`. Up to five dimensions fit inside the `TensorImpl`. More would go to a separate allocation (`outOfLineStorage_`), which is why it shares space with the array.
- **`$3`:** `row`'s offset, 4.
- **`$4`:** dtype index 6, which is `Float` in PyTorch's list of scalar types.
- **`$5`, `$6`:** `t` and `tt` point at the same `StorageImpl`.
- **`$7`, `$8`:** the storage's data pointer and its size, 48 bytes: 12 floats.

You can read the definitions in the headers the wheel shipped. Here are a few fields of `TensorImpl`, and how `intrusive_ptr` packs its counts:

~~~bash
H=.venv/lib/python3.12/site-packages/torch/include
grep -nE 'struct C10_API TensorImpl :|^  Storage storage_;|^  int64_t storage_offset_ = 0;|^  int64_t numel_ = 1;' $H/c10/core/TensorImpl.h
sed -n '39,43p;61,67p' $H/c10/util/intrusive_ptr.h
~~~

~~~text
$ H=.venv/lib/python3.12/site-packages/torch/include
$ grep -nE 'struct C10_API TensorImpl :|^  Storage storage_;|^  int64_t storage_offset_ = 0;|^  int64_t numel_ = 1;' $H/c10/core/TensorImpl.h
541:struct C10_API TensorImpl : public c10::intrusive_ptr_target {
2933:  Storage storage_;
2970:  int64_t storage_offset_ = 0;
2975:  int64_t numel_ = 1;
$ sed -n '39,43p;61,67p' $H/c10/util/intrusive_ptr.h
constexpr uint64_t kReferenceCountOne = 1;
constexpr uint64_t kWeakReferenceCountOne = (kReferenceCountOne << 32);
constexpr uint64_t kUniqueRef = (kReferenceCountOne | kWeakReferenceCountOne);
// Indicates whether the object has a PyObject wrapper.
constexpr uint64_t kHasPyObject = (uint64_t(1) << 63);
inline uint32_t refcount(uint64_t combined_refcount) {
  return static_cast<uint32_t>(combined_refcount);
}

inline uint32_t weakcount(uint64_t combined_refcount) {
  return static_cast<uint32_t>((combined_refcount & ~kHasPyObject) >> 32);
}
~~~

`TensorImpl` inherits from `intrusive_ptr_target`, which holds one 64-bit `combined_refcount_`: the strong count in the low 32 bits, the weak count above it, and the top bit set when the object has a Python object attached. Now find the fourth owner:

~~~bash
./tools/lab gdb -q -batch -ex 'break tensors.cpp:57' -ex run -ex 'p/x t.impl_.target_->combined_refcount_' -ex 'p/x t.impl_.target_->storage_.storage_impl_.target_->combined_refcount_' -ex 'p *t.impl_.target_->autograd_meta_' -ex 'p *tt.impl_.target_->autograd_meta_' -ex 'p copy.impl_.target_->autograd_meta_' --args ./build/tensors 2>&1 | grep -E '^\$'
~~~

~~~text
$ ./tools/lab gdb -q -batch -ex 'break tensors.cpp:57' -ex run -ex 'p/x t.impl_.target_->combined_refcount_' -ex 'p/x t.impl_.target_->storage_.storage_impl_.target_->combined_refcount_' -ex 'p *t.impl_.target_->autograd_meta_' -ex 'p *tt.impl_.target_->autograd_meta_' -ex 'p copy.impl_.target_->autograd_meta_' --args ./build/tensors 2>&1 | grep -E '^\$'
$1 = std::atomic<unsigned long> = { 0x100000001 }
$2 = std::atomic<unsigned long> = { 0x100000004 }
$3 = {_vptr.AutogradMetaInterface = 0x7ffff7ceb4e0 <vtable for torch::autograd::DifferentiableViewMeta+16>}
$4 = {_vptr.AutogradMetaInterface = 0x7ffff7ceb4e0 <vtable for torch::autograd::DifferentiableViewMeta+16>}
$5 = std::unique_ptr<c10::AutogradMetaInterface> = {get() = 0x0}
~~~

- `t`'s `TensorImpl` is `0x1_00000001`: strong 1, weak 1. Like lesson 02's `shared_ptr`, the weak count starts at 1 while any strong owner exists. The storage has strong 4.
- `t` and `tt` each carry autograd metadata, and gdb names its real type from the vtable pointer: **`DifferentiableViewMeta`**. Autograd records every view's **base**, the tensor it views, so that an in-place change to one can be tracked against the other. `copy` isn't a view, so it has none.
- So the fourth owner is the base. `at::arange(12, at::kFloat)` made a 12-element tensor, `reshape` returned a view of it, and the view holds the base's `TensorImpl` alive, and with it a reference to the storage. You never named that base, but it's there for as long as `t`, `tt` or `row` is. A view of a view, like `tt`, points at the same root base.

### Step 5. Read the counts from Python

Python tensors are the same C++ objects. `t._cdata` is the address of `t`'s `TensorImpl`. Where in it is the count? Ask gdb for the layout, with offsets:

~~~bash
./tools/lab gdb -q -batch -ex 'ptype /o c10::intrusive_ptr_target' ./build/tensors | head -8
~~~

~~~text
$ ./tools/lab gdb -q -batch -ex 'ptype /o c10::intrusive_ptr_target' ./build/tensors | head -8
/* offset      |    size */  type = class c10::intrusive_ptr_target {
/*      8      |       8 */    struct std::atomic<unsigned long> [with _Tp = unsigned long] : public std::__atomic_base<_Tp> {
                                   static const bool is_always_lock_free;

                                   /* total size (bytes):    8 */
                               } combined_refcount_;

                               /* total size (bytes):   16 */
~~~

`combined_refcount_` is 8 bytes in, after the 8-byte vtable pointer. Python's `ctypes` can read 8 bytes at any address. Create `py/refcounts.py`:

<!-- file: py/refcounts.py -->
~~~python
# Reads the reference counts inside a TensorImpl and a StorageImpl. _cdata is
# the C++ object's address; its 64-bit count is 8 bytes in, after the vtable
# pointer. Reading raw memory like this is only safe while the object is alive.
import ctypes

import torch


def counts(address):
    word = ctypes.c_uint64.from_address(address + 8).value
    strong = word & 0xFFFFFFFF
    weak = (word >> 32) & 0x7FFFFFFF
    return f"{word:#018x}  strong {strong}  weak {weak}  python object {word >> 63}"


t = torch.arange(12.0).reshape(3, 4)
storage = t.untyped_storage()
print("t's TensorImpl  ", counts(t._cdata))
print("its StorageImpl ", counts(storage._cdata))

u = t  # a second Python name for the same Python object
print("after u = t     ", counts(t._cdata))

tt, row = t.T, t[1]
print("after two views ", counts(storage._cdata))
print("t._base:", t._base, "| tt._base is t._base:", tt._base is t._base)
~~~

<!-- run: .venv/bin/python py/refcounts.py -->

~~~bash
./tools/lab .venv/bin/python py/refcounts.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/refcounts.py
t's TensorImpl   0x8000000100000001  strong 1  weak 1  python object 1
its StorageImpl  0x8000000100000003  strong 3  weak 1  python object 1
after u = t      0x8000000100000001  strong 1  weak 1  python object 1
after two views  0x8000000100000005  strong 5  weak 1  python object 1
t._base: tensor([ 0.,  1.,  2.,  3.,  4.,  5.,  6.,  7.,  8.,  9., 10., 11.]) | tt._base is t._base: True
~~~

- The top bit is set: this `TensorImpl` has a Python object attached, the `torch.Tensor` you're holding. The `StorageImpl` has one too, `storage`.
- The storage's strong count is 3: the base, `t`, and the Python `storage` object.
- `u = t` changes nothing in C++. Python counts references to its own object separately. There's still one Python object, holding one C++ reference.
- Two views add two `TensorImpl`s and two storage references. `t._base` is the base from step 4, and `tt` has the same one.

## Break it

Make `row_sums` ignore the strides, as if every tensor were contiguous. In `src/tensors.cpp`:

<!-- edit: src/tensors.cpp -->
~~~cpp
            sums[i] += p[i * m.stride(0) + j * m.stride(1)];
~~~
~~~cpp
            sums[i] += p[i * cols + j];
~~~

~~~bash
./tools/lab cmake --build build 2>/dev/null | tail -1
./tools/lab ./build/tensors | grep 'row sums'
~~~

~~~text
$ ./tools/lab cmake --build build 2>/dev/null | tail -1
[2/2] Linking CXX executable tensors
$ ./tools/lab ./build/tensors | grep 'row sums'
t    row sums: 6 22 38  (same as ATen)
tt   row sums: 3 12 21 30  (ATen disagrees)
~~~

`t` is still right, which is how this bug survives testing. `tt` reads the storage in plain order, `0 1 2 | 3 4 5 | …`, not down `t`'s columns. No crash, just wrong numbers. A real kernel avoids this one of two ways: it uses the strides, or it checks `is_contiguous()` and refuses, or calls `.contiguous()` first, which copies. Lesson 08's operator does the second. Put the strides back:

<!-- edit: src/tensors.cpp -->
~~~cpp
            sums[i] += p[i * cols + j];
~~~
~~~cpp
            sums[i] += p[i * m.stride(0) + j * m.stride(1)];
~~~

<!-- run: cmake --build build && ./build/tensors -->

## Check it

`./build/tensors` shows both row sums matching ATen, and you can say who owns `t`'s storage.

**Explain it:** What are the three objects behind one `at::Tensor`, and which one owns the bytes? What are strides, and what makes a tensor contiguous? Why does a transpose cost nothing? Where is `row`'s first element, and how does `data_ptr()` account for it? Why did gdb show `<incomplete type>`, and what did the fix change? Where does `intrusive_ptr` keep its count, and why does that matter for Python? Who was the fourth owner of the storage? Why did `u = t` not change the C++ count? What goes wrong when a kernel ignores strides, and what are the two ways to avoid it?

**Read.** Edward Yang, [*PyTorch internals*](http://blog.ezyang.com/2019/05/pytorch-internals/) (2019): tensors, strides, storage and the dispatcher, which lesson 06 traces. In your wheel's headers: `c10/core/TensorImpl.h`, `c10/core/StorageImpl.h` and `c10/util/intrusive_ptr.h`.
