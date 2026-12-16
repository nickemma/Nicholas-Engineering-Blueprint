# 01 From C to C++

## The problem

In the C deep dive, every `byte_buffer` needed a matching `byte_buffer_free`, on every path out of every function. Forget one on an early return and you leak; call it twice and you corrupt the heap. The contract lived in a comment, and the compiler couldn't check it.

Rust solved that with `Drop`: the compiler runs cleanup when a value's owner goes out of scope. C++ had the same idea first, and calls it **RAII** (resource acquisition is initialisation): a constructor acquires, the destructor releases, and the compiler calls the destructor at the end of the scope. PyTorch's tensors, CUDA streams, locks and file handles all work this way. Once you can see destructors running, most of the C++ you'll read stops being mysterious.

## The mental model

A C++ **class** is a C struct with functions attached, and the compiler calls two of them for you. The **constructor** runs when an object comes into existence. The **destructor** (`~Name`) runs when it goes away, which for a local variable is the closing brace of its scope. Destructors run in reverse order of construction, on *every* way out: falling off the end, `return`, or an exception.

A **reference** (`T&`) is another name for an existing object. Unlike a pointer, it can't be null and can't be pointed somewhere else later. `const T&` is C++'s `&T`: you can read but not change it.

## The pattern

Put each resource in a class whose destructor releases it. Decide what copying means. For a sole owner, copying would mean two destructors freeing one allocation, so forbid it.

## Build it

### Step 1. A buffer that frees itself

This is the C deep dive's buffer again, but the class owns its memory. `new std::byte[n]` is C++'s `malloc` for an array; `delete[]` is its `free`. `std::span<const std::byte>` is a pointer and a length that travel together, the same idea as Rust's `&[u8]`. The two `= delete` lines remove the copy operations the compiler would otherwise generate.

Create `include/byte_buffer.hpp`.

<!-- file: include/byte_buffer.hpp -->
~~~cpp
#pragma once

#include <cstddef>
#include <cstdint>
#include <span>

namespace lab {

// Owns a growable run of bytes. Its destructor frees them, so no caller
// has to remember a destroy call, on any path out of a scope.
class ByteBuffer {
public:
    explicit ByteBuffer(std::size_t capacity = 0);
    ~ByteBuffer();

    // One owner per allocation: a copy would free the same bytes twice.
    ByteBuffer(const ByteBuffer&) = delete;
    ByteBuffer& operator=(const ByteBuffer&) = delete;

    // Copies bytes in, growing if needed. If growing fails, it throws
    // std::bad_alloc and the buffer keeps its old contents.
    void append(std::span<const std::byte> bytes);

    std::span<const std::byte> view() const { return {data_, size_}; }
    std::size_t size() const { return size_; }
    std::size_t capacity() const { return capacity_; }

private:
    std::byte* data_ = nullptr;
    std::size_t size_ = 0;
    std::size_t capacity_ = 0;
};

std::uint64_t sum(std::span<const std::byte> bytes);

}  // namespace lab
~~~

Create `src/byte_buffer.cpp`. In the constructor, the list after `:` initialises members before the body runs. In `append`, the new allocation happens first. If `new` throws `std::bad_alloc`, nothing has changed yet. That's the C deep dive's "failed growth keeps the old buffer", but now the language enforces the order.

<!-- file: src/byte_buffer.cpp -->
~~~cpp
#include "byte_buffer.hpp"

#include <algorithm>
#include <cstring>

namespace lab {

ByteBuffer::ByteBuffer(std::size_t capacity)
    : data_(capacity ? new std::byte[capacity] : nullptr), capacity_(capacity) {}

ByteBuffer::~ByteBuffer() { delete[] data_; }

void ByteBuffer::append(std::span<const std::byte> bytes) {
    if (bytes.size() > capacity_ - size_) {
        std::size_t wanted = std::max(size_ + bytes.size(), capacity_ * 2);
        auto* grown = new std::byte[wanted];  // may throw; nothing changed yet
        if (size_ > 0) {
            std::memcpy(grown, data_, size_);
        }
        delete[] data_;
        data_ = grown;
        capacity_ = wanted;
    }
    if (!bytes.empty()) {
        std::memcpy(data_ + size_, bytes.data(), bytes.size());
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

### Step 2. Tests and a demonstration

Create `tests/buffer_test.cpp`. `bytes_of` views a string's bytes as `std::byte`s. The `"\0ok"sv` literal is a `string_view` that keeps its embedded zero, which a plain `"\0ok"` would end at.

<!-- file: tests/buffer_test.cpp -->
~~~cpp
#include "byte_buffer.hpp"

#include <cstdio>
#include <cstdlib>
#include <string_view>

#define CHECK(cond)                                                        \
    do {                                                                   \
        if (!(cond)) {                                                     \
            std::fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__,    \
                         __LINE__, #cond);                                 \
            std::exit(1);                                                  \
        }                                                                  \
    } while (0)

static std::span<const std::byte> bytes_of(std::string_view text) {
    return std::as_bytes(std::span(text.data(), text.size()));
}

static void starts_empty() {
    lab::ByteBuffer buffer;
    CHECK(buffer.size() == 0);
    CHECK(buffer.capacity() == 0);
    CHECK(buffer.view().empty());
    buffer.append({});
    CHECK(buffer.size() == 0);
}

static void grows_and_keeps_every_byte() {
    lab::ByteBuffer buffer(2);
    buffer.append(bytes_of("job"));
    CHECK(buffer.capacity() >= 3);
    using namespace std::literals;
    buffer.append(bytes_of("\0ok"sv));  // an embedded zero is just a byte
    CHECK(buffer.size() == 6);
    CHECK(lab::sum(buffer.view()) == 106 + 111 + 98 + 0 + 111 + 107);
}

static void doubles_capacity() {
    lab::ByteBuffer buffer(4);
    buffer.append(bytes_of("abcd"));
    buffer.append(bytes_of("e"));
    CHECK(buffer.capacity() == 8);
}

int main() {
    starts_empty();
    grows_and_keeps_every_byte();
    doubles_capacity();
    std::puts("buffer: 3 checks passed");
}
~~~

Create `src/scopes.cpp`. `Noisy` prints when it's made and when it's dropped, so you can see the order.

<!-- file: src/scopes.cpp -->
~~~cpp
// Shows when C++ runs destructors: at the end of every scope, in reverse
// order of construction, on every path out, including an early return.
#include "byte_buffer.hpp"

#include <cstdio>

struct Noisy {
    const char* name;
    explicit Noisy(const char* n) : name(n) { std::printf("make %s\n", name); }
    ~Noisy() { std::printf("drop %s\n", name); }
};

// A reference is another name for an existing object: never null, never
// reseated. `const` means this function can't change it.
static void report(const lab::ByteBuffer& buffer) {
    std::printf("buffer holds %zu bytes\n", buffer.size());
}

static int parse(bool fail_early) {
    Noisy outer("outer");
    {
        Noisy inner("inner");
        if (fail_early) {
            return -1;  // inner, then outer, are dropped on the way out
        }
    }
    Noisy last("last");
    return 0;
}

int main() {
    lab::ByteBuffer buffer(16);
    report(buffer);
    std::puts("-- normal path");
    parse(false);
    std::puts("-- early return");
    parse(true);
    std::puts("-- end of main");
}
~~~

### Step 3. Build with CMake

Make built the C deep dive. Most C++ projects, llama.cpp and PyTorch included, use **CMake**. It doesn't build anything itself. It reads `CMakeLists.txt` and writes build files for another tool, here **Ninja**, which runs the compiler. `target_include_directories(... PUBLIC include)` means "anything that links `bytes` also gets `include/` on its header path". That's how CMake passes settings between targets.

Create `CMakeLists.txt`.

<!-- file: CMakeLists.txt -->
~~~cmake
cmake_minimum_required(VERSION 3.28)
project(cxx_lab LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
# Writes build/compile_commands.json: the exact compiler command per file.
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

add_compile_options(-Wall -Wextra -Werror)
option(LAB_ASAN "Build with AddressSanitizer and UBSan" OFF)
if(LAB_ASAN)
  add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer)
  add_link_options(-fsanitize=address,undefined)
endif()

add_library(bytes src/byte_buffer.cpp)
target_include_directories(bytes PUBLIC include)

add_executable(buffer_test tests/buffer_test.cpp)
target_link_libraries(buffer_test PRIVATE bytes)

add_executable(scopes src/scopes.cpp)
target_link_libraries(scopes PRIVATE bytes)

enable_testing()
add_test(NAME buffer COMMAND buffer_test)
~~~

<!-- run: cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Debug && cmake --build build && ctest --test-dir build --output-on-failure && ./build/scopes -->

~~~bash
./tools/lab cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Debug
./tools/lab cmake --build build
./tools/lab ctest --test-dir build
~~~

~~~text
$ ./tools/lab cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Debug
-- The CXX compiler identification is GNU 13.3.0
-- Detecting CXX compiler ABI info
-- Detecting CXX compiler ABI info - done
-- Check for working CXX compiler: /usr/bin/c++ - skipped
-- Detecting CXX compile features
-- Detecting CXX compile features - done
-- Configuring done (0.3s)
-- Generating done (0.0s)
-- Build files have been written to: /home/ada/cxx-lab/build
$ ./tools/lab cmake --build build
[1/6] Building CXX object CMakeFiles/scopes.dir/src/scopes.cpp.o
[2/6] Building CXX object CMakeFiles/buffer_test.dir/tests/buffer_test.cpp.o
[3/6] Building CXX object CMakeFiles/bytes.dir/src/byte_buffer.cpp.o
[4/6] Linking CXX static library libbytes.a
[5/6] Linking CXX executable buffer_test
[6/6] Linking CXX executable scopes
$ ./tools/lab ctest --test-dir build
Internal ctest changing into directory: /home/ada/cxx-lab/build
Test project /home/ada/cxx-lab/build
    Start 1: buffer
1/1 Test #1: buffer ...........................   Passed    0.00 sec

100% tests passed, 0 tests failed out of 1

Total Test time (real) =   0.01 sec
~~~

The first command **configures**: it finds the compiler and writes `build/`. The second **builds**: Ninja ran six steps, compiling three files and linking a library and two programs. `ctest` runs whatever `add_test` registered.

### Step 4. Look behind the build

CMake hides the compiler command. Ninja can print it. Then list the symbols the library defines (`T`) and needs from elsewhere (`U`), first raw and then demangled with `-C`, and run the demonstration:

~~~bash
./tools/lab ninja -C build -t commands bytes | tail -2
./tools/lab sh -c "nm build/libbytes.a | grep ' T '"
./tools/lab sh -c "nm -C build/libbytes.a | grep -E ' (T|U) '"
./tools/lab ./build/scopes
~~~

~~~text
$ ./tools/lab ninja -C build -t commands bytes | tail -2
/usr/bin/c++  -I/home/ada/cxx-lab/include -g -std=c++20 -Wall -Wextra -Werror -MD -MT CMakeFiles/bytes.dir/src/byte_buffer.cpp.o -MF CMakeFiles/bytes.dir/src/byte_buffer.cpp.o.d -o CMakeFiles/bytes.dir/src/byte_buffer.cpp.o -c /home/ada/cxx-lab/src/byte_buffer.cpp
: && /usr/bin/cmake -E rm -f libbytes.a && /usr/bin/ar qc libbytes.a  CMakeFiles/bytes.dir/src/byte_buffer.cpp.o && /usr/bin/ranlib libbytes.a && :
$ ./tools/lab sh -c "nm build/libbytes.a | grep ' T '"
0000000000000082 T _ZN3lab10ByteBuffer6appendESt4spanIKSt4byteLm18446744073709551615EE
0000000000000000 T _ZN3lab10ByteBufferC1Em
0000000000000000 T _ZN3lab10ByteBufferC2Em
0000000000000054 T _ZN3lab10ByteBufferD1Ev
0000000000000054 T _ZN3lab10ByteBufferD2Ev
000000000000021f T _ZN3lab3sumESt4spanIKSt4byteLm18446744073709551615EE
$ ./tools/lab sh -c "nm -C build/libbytes.a | grep -E ' (T|U) '"
0000000000000082 T lab::ByteBuffer::append(std::span<std::byte const, 18446744073709551615ul>)
0000000000000000 T lab::ByteBuffer::ByteBuffer(unsigned long)
0000000000000000 T lab::ByteBuffer::ByteBuffer(unsigned long)
0000000000000054 T lab::ByteBuffer::~ByteBuffer()
0000000000000054 T lab::ByteBuffer::~ByteBuffer()
000000000000021f T lab::sum(std::span<std::byte const, 18446744073709551615ul>)
                 U operator delete[](void*)
                 U operator new[](unsigned long)
                 U __stack_chk_fail
                 U memcpy
$ ./tools/lab ./build/scopes
buffer holds 0 bytes
-- normal path
make outer
make inner
drop inner
make last
drop last
drop outer
-- early return
make outer
make inner
drop inner
drop outer
-- end of main
~~~

- The compile line is an ordinary `c++` call: `-g` from the Debug build type, `-std=c++20` from `CMAKE_CXX_STANDARD`, and your warning flags. `build/compile_commands.json` holds the same line for every file. Editors and code browsers read it to know how each file was compiled.
- C's `sum_bytes` was a symbol called `sum_bytes`. C++ allows two functions with the same name and different arguments, and the same name in different namespaces, so the compiler **mangles** the name and argument types into the symbol: `_ZN3lab3sumESt4span...` is `lab::sum(std::span<...>)`. gdb, `nm -C` and `c++filt` reverse this. PyTorch backtraces are full of these names, so read the demangled ones.
- Each constructor and destructor appears twice (`C1`/`C2`, `D1`/`D2` in the raw names). With inheritance, C++ needs one version that builds a whole object and one that builds the base part inside a derived one. Here both point at the same address.
- `new[]` and `delete[]` are ordinary functions, `operator new[](unsigned long)`, that the library calls and the C++ runtime provides.
- In the demonstration, both paths through `parse` drop every `Noisy`, in reverse order. The early `return -1` didn't skip a single destructor.

### Step 5. Watch a destructor run

The fourth `Noisy` destroyed is `inner`, on the early-return path. Ask gdb to skip the first three stops, then show who called each destructor:

~~~bash
./tools/lab gdb -q -batch -ex 'break Noisy::~Noisy' -ex 'ignore 1 3' -ex run \
  -ex 'p name' -ex 'bt 2' -ex continue -ex 'p name' -ex 'bt 2' build/scopes
~~~

~~~text
$ ./tools/lab gdb -q -batch -ex 'break Noisy::~Noisy' -ex 'ignore 1 3' -ex run -ex 'p name' -ex 'bt 2' -ex continue -ex 'p name' -ex 'bt 2' build/scopes
Breakpoint 1 at 0x1480: file /home/ada/cxx-lab/src/scopes.cpp, line 10.
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".

Breakpoint 1, Noisy::~Noisy (this=0x7fffffffeb80, __in_chrg=<optimized out>) at /home/ada/cxx-lab/src/scopes.cpp:10
10	    ~Noisy() { std::printf("drop %s\n", name); }
$1 = 0x555555556034 "inner"
#0  Noisy::~Noisy (this=0x7fffffffeb80, __in_chrg=<optimized out>) at /home/ada/cxx-lab/src/scopes.cpp:10
#1  0x00005555555552b2 in parse (fail_early=true) at /home/ada/cxx-lab/src/scopes.cpp:26

Breakpoint 1, Noisy::~Noisy (this=0x7fffffffeb78, __in_chrg=<optimized out>) at /home/ada/cxx-lab/src/scopes.cpp:10
10	    ~Noisy() { std::printf("drop %s\n", name); }
$2 = 0x55555555602e "outer"
#0  Noisy::~Noisy (this=0x7fffffffeb78, __in_chrg=<optimized out>) at /home/ada/cxx-lab/src/scopes.cpp:10
#1  0x00005555555552ec in parse (fail_early=true) at /home/ada/cxx-lab/src/scopes.cpp:29
~~~

The calls come from `parse` at lines 26 and 29. Those aren't the `return` on line 24. They're the closing brace of `inner`'s block and the end of the function. The compiler emits each destructor call once, where its scope ends, and every path out of the scope jumps there. `this` is the address of the object being destroyed. `__in_chrg` is the hidden argument that picks between the two destructor versions from step 4.

## Break it

First, try to copy a buffer. Add these two lines to `main` in `src/scopes.cpp`, after `report(buffer);`, and build:

~~~cpp
    lab::ByteBuffer copy = buffer;
    report(copy);
~~~

~~~bash
./tools/lab cmake --build build --target scopes 2>&1 | grep -E ': (error|note): '
~~~

~~~text
$ ./tools/lab cmake --build build --target scopes 2>&1 | grep -E ': (error|note): '
/home/ada/cxx-lab/src/scopes.cpp:34:28: error: use of deleted function 'lab::ByteBuffer::ByteBuffer(const lab::ByteBuffer&)'
/home/ada/cxx-lab/include/byte_buffer.hpp:17:5: note: declared here
~~~

The `= delete` turned a memory bug into a compile error. Now delete the two `= delete` lines from the header as well, so the compiler generates the copy, and build with the sanitizers on:

~~~bash
./tools/lab cmake -S . -B build-asan -G Ninja -DCMAKE_BUILD_TYPE=Debug -DLAB_ASAN=ON
./tools/lab cmake --build build-asan --target scopes
./tools/lab ./build-asan/scopes 2>&1 | head -24
~~~

~~~text
$ ./tools/lab cmake -S . -B build-asan -G Ninja -DCMAKE_BUILD_TYPE=Debug -DLAB_ASAN=ON
-- The CXX compiler identification is GNU 13.3.0
-- Detecting CXX compiler ABI info
-- Detecting CXX compiler ABI info - done
-- Check for working CXX compiler: /usr/bin/c++ - skipped
-- Detecting CXX compile features
-- Detecting CXX compile features - done
-- Configuring done (0.3s)
-- Generating done (0.0s)
-- Build files have been written to: /home/ada/cxx-lab/build-asan
$ ./tools/lab cmake --build build-asan --target scopes
[1/4] Building CXX object CMakeFiles/scopes.dir/src/scopes.cpp.o
[2/4] Building CXX object CMakeFiles/bytes.dir/src/byte_buffer.cpp.o
[3/4] Linking CXX static library libbytes.a
[4/4] Linking CXX executable scopes
$ ./tools/lab ./build-asan/scopes 2>&1 | head -24
=================================================================
==1==ERROR: AddressSanitizer: attempting double-free on 0x502000000010 in thread T0:
    #0 0x7d94605121f8 in operator delete[](void*) ../../../../src/libsanitizer/asan/asan_new_delete.cpp:155
    #1 0x60cae91efda9 in lab::ByteBuffer::~ByteBuffer() /home/ada/cxx-lab/src/byte_buffer.cpp:11
    #2 0x60cae91ef8c4 in main /home/ada/cxx-lab/src/scopes.cpp:41
    #3 0x7d945f87e1c9  (/lib/x86_64-linux-gnu/libc.so.6+0x2a1c9) (BuildId: 36332baa6d9a6dea0fc8a69c4fabb902da2741ed)
    #4 0x7d945f87e28a in __libc_start_main (/lib/x86_64-linux-gnu/libc.so.6+0x2a28a) (BuildId: 36332baa6d9a6dea0fc8a69c4fabb902da2741ed)
    #5 0x60cae91ef344 in _start (/home/ada/cxx-lab/build-asan/scopes+0x4344) (BuildId: 0381142538dd3d2dc5d9b57e54c157fcc0d06ea7)

0x502000000010 is located 0 bytes inside of 16-byte region [0x502000000010,0x502000000020)
freed by thread T0 here:
    #0 0x7d94605121f8 in operator delete[](void*) ../../../../src/libsanitizer/asan/asan_new_delete.cpp:155
    #1 0x60cae91efda9 in lab::ByteBuffer::~ByteBuffer() /home/ada/cxx-lab/src/byte_buffer.cpp:11
    #2 0x60cae91ef8b5 in main /home/ada/cxx-lab/src/scopes.cpp:41
    #3 0x7d945f87e1c9  (/lib/x86_64-linux-gnu/libc.so.6+0x2a1c9) (BuildId: 36332baa6d9a6dea0fc8a69c4fabb902da2741ed)
    #4 0x7d945f87e28a in __libc_start_main (/lib/x86_64-linux-gnu/libc.so.6+0x2a28a) (BuildId: 36332baa6d9a6dea0fc8a69c4fabb902da2741ed)
    #5 0x60cae91ef344 in _start (/home/ada/cxx-lab/build-asan/scopes+0x4344) (BuildId: 0381142538dd3d2dc5d9b57e54c157fcc0d06ea7)

previously allocated by thread T0 here:
    #0 0x7d94605116c8 in operator new[](unsigned long) ../../../../src/libsanitizer/asan/asan_new_delete.cpp:98
    #1 0x60cae91efbb1 in lab::ByteBuffer::ByteBuffer(unsigned long) /home/ada/cxx-lab/src/byte_buffer.cpp:9
    #2 0x60cae91ef761 in main /home/ada/cxx-lab/src/scopes.cpp:32
    #3 0x7d945f87e1c9  (/lib/x86_64-linux-gnu/libc.so.6+0x2a1c9) (BuildId: 36332baa6d9a6dea0fc8a69c4fabb902da2741ed)
    #4 0x7d945f87e28a in __libc_start_main (/lib/x86_64-linux-gnu/libc.so.6+0x2a28a) (BuildId: 36332baa6d9a6dea0fc8a69c4fabb902da2741ed)
~~~

The generated copy copied the *pointer*, so two objects owned one allocation, and both destructors freed it at the end of `main` (line 41). ASan shows the bad `delete[]`, the first free, and where the bytes were allocated, in the constructor called from line 32. Rust rejects this at compile time because `Vec<u8>` isn't `Copy`. C++ gives you a copy unless you say otherwise, so check every class that owns something for the copy rule. Put both `= delete` lines back, remove the copy, and rebuild.

<!-- run: cmake -S . -B build-asan -G Ninja -DCMAKE_BUILD_TYPE=Debug -DLAB_ASAN=ON && cmake --build build-asan && ctest --test-dir build-asan --output-on-failure -->

## Check it

The tests pass in both builds. You can say why the early return still dropped `inner` and `outer`, where the compiler put those destructor calls, and why `lab::sum` has a longer symbol than C's `sum_bytes`.

**Explain it:** What does a destructor have in common with Rust's `Drop`, and when does each run? Why does destruction happen in reverse order? What is a reference, and how does `const T&` differ from `T*`? What did CMake do, and what did Ninja do? Why does C++ mangle names? Why did the generated copy cause a double free, and what does `= delete` change?

**Read.** cppreference, [*RAII*](https://en.cppreference.com/w/cpp/language/raii) and [*The rule of three/five/zero*](https://en.cppreference.com/w/cpp/language/rule_of_three). The CMake [tutorial, steps 1–3](https://cmake.org/cmake/help/latest/guide/tutorial/index.html).
