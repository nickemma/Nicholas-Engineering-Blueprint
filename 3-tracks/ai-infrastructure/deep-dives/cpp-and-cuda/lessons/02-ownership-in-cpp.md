# 02 Ownership in C++

## The problem

Lesson 01's buffer can't be copied, so it can't go anywhere either. A function can't return one, and a `std::vector` can't hold them. Rust gets around this by **moving**: assigning a `Vec` hands its heap memory to the new owner, and the compiler stops you using the old name. C++ copies by default and moves only when you ask for it. Even then, the old object is still there afterwards, and its destructor still runs.

Most of the C++ under PyTorch is about ownership: who owns a tensor's memory, a CUDA stream or a model's weights, and when it's freed. This lesson builds the three tools you'll see everywhere: moves, `std::unique_ptr` and `std::shared_ptr`.

## The mental model

A **move** in C++ is a function you write, or let the compiler write: the move constructor `T(T&&)` and the move assignment `operator=(T&&)`. `T&&` is an "rvalue reference", a reference to an object that's about to be thrown away. `std::move(x)` doesn't move anything. It's a cast that says "treat `x` as throwaway", so the move functions get picked. After a move, `x` still exists and still gets destroyed, so the move must leave it in a state where destroying it is harmless.

| Rust | C++ | Owners | Size |
|---|---|---|---|
| `Box<T>` | `std::unique_ptr<T>` | one; can be moved, not copied | one pointer |
| `Arc<T>` | `std::shared_ptr<T>` | many; each copy adds one to a count | two pointers: the object and a control block with the counts |
| `&T` and borrows | references, `std::span`, raw pointers | none; nothing checks they're still valid | |

The last row is the difference that matters. Rust checks that a borrow doesn't outlive what it borrows. C++ doesn't, so a view into something that has since been freed compiles fine.

## The pattern

Make one object own each resource. Give it moves that leave the source empty. Lend out views only while nothing can free what they point at.

## Build it

### Step 1. Move by hand

Declare the two move operations in `include/byte_buffer.hpp`, after the deleted copies. `noexcept` is a promise that they don't throw. `std::vector` checks for it: when it grows, it moves elements to the new storage only if their move can't throw.

<!-- edit: include/byte_buffer.hpp -->
~~~cpp
    ByteBuffer& operator=(const ByteBuffer&) = delete;
~~~
~~~cpp
    ByteBuffer& operator=(const ByteBuffer&) = delete;

    // Moving hands the bytes to a new owner and leaves this one empty.
    ByteBuffer(ByteBuffer&& other) noexcept;
    ByteBuffer& operator=(ByteBuffer&& other) noexcept;
~~~

Define them in `src/byte_buffer.cpp`. `std::exchange(x, v)` sets `x` to `v` and returns the old value, so each member is taken and reset in one step. Move assignment frees what this buffer held before taking over the other's bytes.

<!-- edit: src/byte_buffer.cpp -->
~~~cpp
#include <cstring>
~~~
~~~cpp
#include <cstring>
#include <utility>
~~~

<!-- edit: src/byte_buffer.cpp -->
~~~cpp
ByteBuffer::~ByteBuffer() { delete[] data_; }
~~~
~~~cpp
ByteBuffer::~ByteBuffer() { delete[] data_; }

ByteBuffer::ByteBuffer(ByteBuffer&& other) noexcept
    : data_(std::exchange(other.data_, nullptr)),
      size_(std::exchange(other.size_, 0)),
      capacity_(std::exchange(other.capacity_, 0)) {}

ByteBuffer& ByteBuffer::operator=(ByteBuffer&& other) noexcept {
    if (this != &other) {
        delete[] data_;
        data_ = std::exchange(other.data_, nullptr);
        size_ = std::exchange(other.size_, 0);
        capacity_ = std::exchange(other.capacity_, 0);
    }
    return *this;
}
~~~

Test it in `tests/buffer_test.cpp`. A local returned from a function is moved, not copied. `emplace_back(8)` builds a new buffer inside the vector, and the vector may have to grow to fit it.

<!-- edit: tests/buffer_test.cpp -->
~~~cpp
#include <string_view>
~~~
~~~cpp
#include <string_view>
#include <utility>
#include <vector>
~~~

<!-- edit: tests/buffer_test.cpp -->
~~~cpp
int main() {
~~~
~~~cpp
static lab::ByteBuffer make_job() {
    lab::ByteBuffer buffer(4);
    buffer.append(bytes_of("job"));
    return buffer;  // moved out, not copied
}

static void moves_leave_the_source_empty() {
    lab::ByteBuffer first = make_job();
    lab::ByteBuffer second = std::move(first);
    CHECK(second.size() == 3);
    CHECK(first.size() == 0 && first.capacity() == 0 && first.view().empty());

    std::vector<lab::ByteBuffer> all;
    all.push_back(std::move(second));
    all.emplace_back(8);  // constructed in place from the argument 8
    CHECK(all.size() == 2 && all[0].size() == 3);

    first = std::move(all[0]);
    CHECK(first.size() == 3 && all[0].size() == 0);
    CHECK(lab::sum(first.view()) == 106 + 111 + 98);
}

int main() {
~~~

<!-- edit: tests/buffer_test.cpp -->
~~~cpp
    doubles_capacity();
    std::puts("buffer: 3 checks passed");
~~~
~~~cpp
    doubles_capacity();
    moves_leave_the_source_empty();
    std::puts("buffer: 4 checks passed");
~~~

<!-- run: cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Debug && cmake --build build && ./build/buffer_test -->

~~~bash
./tools/lab cmake --build build
./tools/lab ./build/buffer_test
~~~

~~~text
$ ./tools/lab cmake --build build
ninja: no work to do.
$ ./tools/lab ./build/buffer_test
buffer: 4 checks passed
~~~

**Break it.** In the move constructor, take the pointer but forget to clear it: change `data_(std::exchange(other.data_, nullptr))` to `data_(other.data_)`. Run the tests under ASan, keeping only the frames that matter:

~~~bash
./tools/lab cmake -S . -B build-asan -G Ninja -DCMAKE_BUILD_TYPE=Debug -DLAB_ASAN=ON > /dev/null
./tools/lab cmake --build build-asan --target buffer_test > /dev/null
./tools/lab ./build-asan/buffer_test 2>&1 | grep -E '^\S|#[0-3] '
~~~

~~~text
$ ./tools/lab cmake -S . -B build-asan -G Ninja -DCMAKE_BUILD_TYPE=Debug -DLAB_ASAN=ON > /dev/null
$ ./tools/lab cmake --build build-asan --target buffer_test > /dev/null
$ ./tools/lab ./build-asan/buffer_test 2>&1 | grep -E '^\S|#[0-3] '
=================================================================
==1==ERROR: AddressSanitizer: attempting double-free on 0x5020000000b0 in thread T0:
    #0 0x72e07c06c1f8 in operator delete[](void*) ../../../../src/libsanitizer/asan/asan_new_delete.cpp:155
    #1 0x5915fcbd3133 in lab::ByteBuffer::operator=(lab::ByteBuffer&&) /home/ada/cxx-lab/src/byte_buffer.cpp:21
    #2 0x5915fcbccbec in moves_leave_the_source_empty /home/ada/cxx-lab/tests/buffer_test.cpp:65
    #3 0x5915fcbcced7 in main /home/ada/cxx-lab/tests/buffer_test.cpp:74
0x5020000000b0 is located 0 bytes inside of 4-byte region [0x5020000000b0,0x5020000000b4)
freed by thread T0 here:
    #0 0x72e07c06c1f8 in operator delete[](void*) ../../../../src/libsanitizer/asan/asan_new_delete.cpp:155
    #1 0x5915fcbd2ac5 in lab::ByteBuffer::~ByteBuffer() /home/ada/cxx-lab/src/byte_buffer.cpp:12
    #2 0x5915fcbd244f in void std::destroy_at<lab::ByteBuffer>(lab::ByteBuffer*) (/home/ada/cxx-lab/build-asan/buffer_test+0x1744f) (BuildId: 7be3703e275db6f44b3fe59980e0c9fc8d6d37e9)
    #3 0x5915fcbd289d in void std::__relocate_object_a<lab::ByteBuffer, lab::ByteBuffer, std::allocator<lab::ByteBuffer> >(lab::ByteBuffer*, lab::ByteBuffer*, std::allocator<lab::ByteBuffer>&) (/home/ada/cxx-lab/build-asan/buffer_test+0x1789d) (BuildId: 7be3703e275db6f44b3fe59980e0c9fc8d6d37e9)
previously allocated by thread T0 here:
    #0 0x72e07c06b6c8 in operator new[](unsigned long) ../../../../src/libsanitizer/asan/asan_new_delete.cpp:98
    #1 0x5915fcbd28cd in lab::ByteBuffer::ByteBuffer(unsigned long) /home/ada/cxx-lab/src/byte_buffer.cpp:10
    #2 0x5915fcbcc471 in make_job /home/ada/cxx-lab/tests/buffer_test.cpp:49
    #3 0x5915fcbcc6e3 in moves_leave_the_source_empty /home/ada/cxx-lab/tests/buffer_test.cpp:55
SUMMARY: AddressSanitizer: double-free ../../../../src/libsanitizer/asan/asan_new_delete.cpp:155 in operator delete[](void*)
==1==ABORTING
~~~

No `CHECK` failed before the crash, because the old buffer's size and capacity were still reset, so it *looked* empty. The bug is in the "freed by" stack: `std::__relocate_object_a` and `std::destroy_at`. When `emplace_back(8)` grew the vector, the vector moved your buffer to new storage and destroyed the old element. That element still held the pointer, so its destructor freed the bytes the new element was using. The second free came at line 65, when `first = std::move(all[0])` freed them again. You never wrote either of those calls. A container that moves your objects behind your back is ordinary C++, so a move has to leave its source owning nothing. Put the `std::exchange` back.

### Step 2. Let unique_ptr own the bytes

`std::unique_ptr<std::byte[]>` owns an array and calls `delete[]` in its own destructor, so `ByteBuffer` needs no destructor. A `unique_ptr` can't be copied, so a class that holds one can't be copied either, and the `= delete` lines aren't needed. `std::make_unique_for_overwrite` allocates without zeroing, like `new std::byte[n]`. Try letting the compiler write the moves too, with `= default`. Replace `include/byte_buffer.hpp`:

<!-- file: include/byte_buffer.hpp -->
~~~cpp
#pragma once

#include <cstddef>
#include <cstdint>
#include <memory>
#include <span>

namespace lab {

// Owns a growable run of bytes through a unique_ptr, which frees them.
// unique_ptr can't be copied, so neither can ByteBuffer.
class ByteBuffer {
public:
    explicit ByteBuffer(std::size_t capacity = 0);

    ByteBuffer(ByteBuffer&& other) noexcept = default;
    ByteBuffer& operator=(ByteBuffer&& other) noexcept = default;

    // Copies bytes in, growing if needed. If growing fails, it throws
    // std::bad_alloc and the buffer keeps its old contents.
    void append(std::span<const std::byte> bytes);

    std::span<const std::byte> view() const { return {data_.get(), size_}; }
    std::size_t size() const { return size_; }
    std::size_t capacity() const { return capacity_; }

private:
    std::unique_ptr<std::byte[]> data_;
    std::size_t size_ = 0;
    std::size_t capacity_ = 0;
};

std::uint64_t sum(std::span<const std::byte> bytes);

}  // namespace lab
~~~

Replace `src/byte_buffer.cpp`. Assigning a new `unique_ptr` to `data_` frees the old array, so `append` no longer calls `delete[]`.

<!-- file: src/byte_buffer.cpp -->
~~~cpp
#include "byte_buffer.hpp"

#include <algorithm>
#include <cstring>
#include <utility>

namespace lab {

ByteBuffer::ByteBuffer(std::size_t capacity)
    : data_(capacity ? std::make_unique_for_overwrite<std::byte[]>(capacity) : nullptr),
      capacity_(capacity) {}

void ByteBuffer::append(std::span<const std::byte> bytes) {
    if (bytes.size() > capacity_ - size_) {
        std::size_t wanted = std::max(size_ + bytes.size(), capacity_ * 2);
        auto grown = std::make_unique_for_overwrite<std::byte[]>(wanted);  // may throw
        if (size_ > 0) {
            std::memcpy(grown.get(), data_.get(), size_);
        }
        data_ = std::move(grown);  // frees the old bytes
        capacity_ = wanted;
    }
    if (!bytes.empty()) {
        std::memcpy(data_.get() + size_, bytes.data(), bytes.size());
    }
    size_ += bytes.size();
}

std::uint64_t sum(std::span<const std::byte> bytes) {
    std::uint64_t total = 0;
    for (std::byte b : bytes) {
        total += std::to_integer<std::uint64_t>(b);
    }
    return total;
}

}  // namespace lab
~~~

~~~bash
./tools/lab cmake --build build > /dev/null
./tools/lab ./build/buffer_test; echo "exit $?"
~~~

~~~text
$ ./tools/lab cmake --build build > /dev/null
$ ./tools/lab ./build/buffer_test; echo "exit $?"
/home/ada/cxx-lab/tests/buffer_test.cpp:58: CHECK(first.size() == 0 && first.capacity() == 0 && first.view().empty()) failed
exit 1
~~~

A generated move moves each member in turn. Moving a `unique_ptr` empties it, but moving a `std::size_t` copies it. So the moved-from buffer says it holds 3 bytes at a null pointer, and anything that reads its `view()` would crash. That's why the test checks the moved-from state.

Write the moves yourself, but let `unique_ptr` do the freeing. In `include/byte_buffer.hpp`:

<!-- edit: include/byte_buffer.hpp -->
~~~cpp
    ByteBuffer(ByteBuffer&& other) noexcept = default;
    ByteBuffer& operator=(ByteBuffer&& other) noexcept = default;
~~~
~~~cpp
    // Moving hands the bytes to a new owner and leaves this one empty.
    // The generated moves would move data_ but copy size_ and capacity_.
    ByteBuffer(ByteBuffer&& other) noexcept;
    ByteBuffer& operator=(ByteBuffer&& other) noexcept;
~~~

In `src/byte_buffer.cpp`, before `append`. Assigning to `data_` frees whatever this buffer held, so there's no `delete[]` and no self-assignment check: assigning a `unique_ptr` to itself is safe.

<!-- edit: src/byte_buffer.cpp -->
~~~cpp
void ByteBuffer::append(
~~~
~~~cpp
ByteBuffer::ByteBuffer(ByteBuffer&& other) noexcept
    : data_(std::move(other.data_)),
      size_(std::exchange(other.size_, 0)),
      capacity_(std::exchange(other.capacity_, 0)) {}

ByteBuffer& ByteBuffer::operator=(ByteBuffer&& other) noexcept {
    data_ = std::move(other.data_);  // frees whatever this one held
    size_ = std::exchange(other.size_, 0);
    capacity_ = std::exchange(other.capacity_, 0);
    return *this;
}

void ByteBuffer::append(
~~~

<!-- run: cmake --build build && ./build/buffer_test && cmake -S . -B build-asan -G Ninja -DCMAKE_BUILD_TYPE=Debug -DLAB_ASAN=ON && cmake --build build-asan && ctest --test-dir build-asan --output-on-failure -->

~~~bash
./tools/lab cmake --build build
./tools/lab ctest --test-dir build-asan --output-on-failure
~~~

~~~text
$ ./tools/lab cmake --build build
ninja: no work to do.
$ ./tools/lab ctest --test-dir build-asan --output-on-failure
Internal ctest changing into directory: /home/ada/cxx-lab/build-asan
Test project /home/ada/cxx-lab/build-asan
    Start 1: buffer
1/1 Test #1: buffer ...........................   Passed    0.02 sec

100% tests passed, 0 tests failed out of 1

Total Test time (real) =   0.02 sec
~~~

The class now has no destructor and no `delete`, but it still frees every byte exactly once. That's the usual shape of good C++: the resource is in a member that already knows how to release it, and the class only adds the rules that are its own.

### Step 3. Share with shared_ptr

Create `src/sharing.cpp`. `std::make_shared` allocates the object and its counts together. Copying a `shared_ptr` adds an owner, and the object is freed when the count reaches zero.

<!-- file: src/sharing.cpp -->
~~~cpp
// shared_ptr is C++'s Arc: several owners, and a count that frees the
// object when the last owner goes away.
#include "byte_buffer.hpp"

#include <cstdio>
#include <memory>

struct Model {
    lab::ByteBuffer weights{1024};
    ~Model() { std::puts("model freed"); }
};

int main() {
    auto model = std::make_shared<Model>();
    std::printf("owners: %ld\n", model.use_count());
    {
        std::shared_ptr<Model> worker = model;  // a copy is another owner
        std::printf("owners: %ld\n", model.use_count());
    }
    std::printf("owners: %ld\n", model.use_count());

    auto solo = std::make_unique<Model>();
    std::printf("sizeof unique_ptr %zu, shared_ptr %zu\n", sizeof solo, sizeof model);
    model.reset();  // the last owner lets go
    std::puts("end of main");
}
~~~

Add it to the end of `CMakeLists.txt`:

<!-- append: CMakeLists.txt -->
~~~cmake
add_executable(sharing src/sharing.cpp)
target_link_libraries(sharing PRIVATE bytes)
~~~

<!-- run: cmake --build build && ./build/sharing -->

Run it, then stop at line 19, the closing brace of `worker`'s block, while two owners exist, and look inside:

~~~bash
./tools/lab cmake --build build
./tools/lab ./build/sharing
./tools/lab gdb -q -batch -ex 'break sharing.cpp:19' -ex run -ex 'p model' -ex 'p worker' \
  -ex 'p model._M_refcount._M_pi' -ex 'p *model._M_refcount._M_pi' build/sharing
~~~

~~~text
$ ./tools/lab cmake --build build
ninja: no work to do.
$ ./tools/lab ./build/sharing
owners: 1
owners: 2
owners: 1
sizeof unique_ptr 8, shared_ptr 16
model freed
end of main
model freed
$ ./tools/lab gdb -q -batch -ex 'break sharing.cpp:19' -ex run -ex 'p model' -ex 'p worker' -ex 'p model._M_refcount._M_pi' -ex 'p *model._M_refcount._M_pi' build/sharing
Breakpoint 1 at 0x134a: file /home/ada/cxx-lab/src/sharing.cpp, line 19.
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".

Breakpoint 1, main () at /home/ada/cxx-lab/src/sharing.cpp:19
19	    }
$1 = std::shared_ptr<Model> (use count 2, weak count 0) = {get() = 0x55555556e2c0}
$2 = std::shared_ptr<Model> (use count 2, weak count 0) = {get() = 0x55555556e2c0}
$3 = (std::_Sp_counted_base<(__gnu_cxx::_Lock_policy)2> *) 0x55555556e2b0
$4 = {<std::_Mutex_base<(__gnu_cxx::_Lock_policy)2>> = {<No data fields>}, _vptr._Sp_counted_base = 0x55555555ac98 <vtable for std::_Sp_counted_ptr_inplace<Model, std::allocator<void>, (__gnu_cxx::_Lock_policy)2>+16>, _M_use_count = 2, _M_weak_count = 1}
~~~

- The count follows the owners: 1, 2 while `worker` exists, then 1. `model.reset()` drops the last owner, so the first "model freed" comes before "end of main". The second is `solo`, freed when `main` ends.
- A `unique_ptr` is one pointer, 8 bytes. A `shared_ptr` is two: the object, and a **control block** holding the counts.
- gdb's pretty-printer shows `use count 2`. The raw control block is at `…e2b0`, 16 bytes before the object at `…e2c0`. That's `make_shared` putting both in one allocation (`_Sp_counted_ptr_inplace`). The raw `_M_weak_count` is 1, not 0, because libstdc++ counts "any strong owners exist" as one extra weak reference, and the pretty-printer subtracts it.
- The counts change with atomic instructions, so threads can share a `shared_ptr` safely, like `Arc`. That has a cost, which is why PyTorch uses its own `intrusive_ptr`, with the count inside the object. You'll see it in lesson 05.

## Break it

Hold a view across a change to the thing it views. At the end of `main` in `src/sharing.cpp`, add:

~~~cpp
    lab::ByteBuffer log(4);
    const char text[] = "jobs";
    log.append(std::as_bytes(std::span(text, 4)));
    auto view = log.view();
    log.append(std::as_bytes(std::span(text, 4)));  // grows: new bytes, old freed
    std::printf("sum %lu\n", lab::sum(view));
~~~

~~~bash
./tools/lab cmake --build build-asan --target sharing > /dev/null
./tools/lab ./build-asan/sharing 2>&1 | grep -E '^(==1==ERROR|READ|0x|freed|previously|SUMMARY)|#[0-7] ' | grep -vE '(libc.so.6|_start )'
~~~

~~~text
$ ./tools/lab cmake --build build-asan --target sharing > /dev/null
$ ./tools/lab ./build-asan/sharing 2>&1 | grep -E '^(==1==ERROR|READ|0x|freed|previously|SUMMARY)|#[0-7] ' | grep -vE '(libc.so.6|_start )'
==1==ERROR: AddressSanitizer: heap-use-after-free on address 0x502000000010 at pc 0x5829909f24d5 bp 0x7ffcd5101bd0 sp 0x7ffcd5101bc0
READ of size 1 at 0x502000000010 thread T0
    #0 0x5829909f24d4 in lab::sum(std::span<std::byte const, 18446744073709551615ul>) /home/ada/cxx-lab/src/byte_buffer.cpp:43
    #1 0x5829909e8a55 in main /home/ada/cxx-lab/src/sharing.cpp:32
0x502000000010 is located 0 bytes inside of 4-byte region [0x502000000010,0x502000000014)
freed by thread T0 here:
    #0 0x7f05267051f8 in operator delete[](void*) ../../../../src/libsanitizer/asan/asan_new_delete.cpp:155
    #1 0x5829909ec822 in std::enable_if<std::is_convertible<std::byte (*) [], std::byte (*) []>::value, void>::type std::default_delete<std::byte []>::operator()<std::byte>(std::byte*) const /usr/include/c++/13/bits/unique_ptr.h:140
    #2 0x5829909f4026 in std::__uniq_ptr_impl<std::byte, std::default_delete<std::byte []> >::reset(std::byte*) /usr/include/c++/13/bits/unique_ptr.h:211
    #3 0x5829909f33cc in std::__uniq_ptr_impl<std::byte, std::default_delete<std::byte []> >::operator=(std::__uniq_ptr_impl<std::byte, std::default_delete<std::byte []> >&&) /usr/include/c++/13/bits/unique_ptr.h:191
    #4 0x5829909f2831 in std::__uniq_ptr_data<std::byte, std::default_delete<std::byte []>, true, true>::operator=(std::__uniq_ptr_data<std::byte, std::default_delete<std::byte []>, true, true>&&) /usr/include/c++/13/bits/unique_ptr.h:243
    #5 0x5829909f292b in std::unique_ptr<std::byte [], std::default_delete<std::byte []> >::operator=(std::unique_ptr<std::byte [], std::default_delete<std::byte []> >&&) /usr/include/c++/13/bits/unique_ptr.h:685
    #6 0x5829909f1f0c in lab::ByteBuffer::append(std::span<std::byte const, 18446744073709551615ul>) /home/ada/cxx-lab/src/byte_buffer.cpp:32
    #7 0x5829909e8a01 in main /home/ada/cxx-lab/src/sharing.cpp:31
previously allocated by thread T0 here:
    #0 0x7f05267046c8 in operator new[](unsigned long) ../../../../src/libsanitizer/asan/asan_new_delete.cpp:98
    #1 0x5829909f2d75 in std::__detail::_MakeUniq<std::byte []>::__array std::make_unique_for_overwrite<std::byte []>(unsigned long) /usr/include/c++/13/bits/unique_ptr.h:1120
    #2 0x5829909f0c49 in lab::ByteBuffer::ByteBuffer(unsigned long) /home/ada/cxx-lab/src/byte_buffer.cpp:10
    #3 0x5829909e8808 in main /home/ada/cxx-lab/src/sharing.cpp:27
SUMMARY: AddressSanitizer: heap-use-after-free /home/ada/cxx-lab/src/byte_buffer.cpp:43 in lab::sum(std::span<std::byte const, 18446744073709551615ul>)
~~~

`view` pointed at the first 4-byte array. The second `append` needed 8 bytes, allocated a new array, and the `unique_ptr` assignment at line 32 freed the old one, six frames deep in the library. Then `sum` read the freed bytes. In Rust this doesn't compile: `log.view()` would borrow `log`, and `append` needs `&mut log` while the borrow is alive. C++ has no borrow checker, so any view (a `span`, a raw pointer, an iterator, a tensor's `data_ptr()`) is only valid until the next thing that might reallocate. Remove the lines.

## Check it

Both builds pass all four checks. You can say what a move must do to its source, why the generated move was wrong for this class, and where the shared count lives.

**Explain it:** What does `std::move` actually do? Why must a moved-from object still be safe to destroy? Why did the vector free your bytes in the first Break it, when you never asked it to? What does `noexcept` on a move change for `std::vector`? When is `= default` right for a move, and when is it wrong? What's in a `shared_ptr`'s control block, and why is it 16 bytes before the object here? Which Rust rule would have rejected the second Break it?

**Read.** cppreference, [*Move constructors*](https://en.cppreference.com/w/cpp/language/move_constructor), [*std::unique_ptr*](https://en.cppreference.com/w/cpp/memory/unique_ptr) and [*std::shared_ptr*](https://en.cppreference.com/w/cpp/memory/shared_ptr). Herb Sutter, [*GotW #91: Smart Pointer Parameters*](https://herbsutter.com/2013/06/05/gotw-91-solution-smart-pointer-parameters/).
