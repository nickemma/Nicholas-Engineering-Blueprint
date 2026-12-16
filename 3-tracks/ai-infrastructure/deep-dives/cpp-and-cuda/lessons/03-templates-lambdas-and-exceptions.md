# 03 Templates, lambdas and exceptions

## The problem

Open almost any PyTorch kernel and you'll find a macro, `AT_DISPATCH_FLOATING_TYPES`, wrapped around a lambda, wrapped around a template. A tensor's element type is only known at run time, but fast code has to know it at compile time, so PyTorch writes each kernel once as a template and uses a macro to pick the right copy. Once you can see through those three layers, the kernels underneath are ordinary loops.

The same code reports errors with **exceptions**, and C++ has one way out that skips them all: `std::terminate`, which aborts the process. The Blueprint's own CI once died with `terminate called without an active exception`. This lesson builds a small version of each, and gets the same message from a simpler cause. Lesson 07 tracks down the CI's.

## The mental model

- A **template** is a recipe the compiler fills in for each type it's used with. `mean_of<float>` and `mean_of<double>` become two separate functions in the object file, the way Rust generics are monomorphised.
- A **lambda**, `[&] { ... }`, is an unnamed object with an `operator()`. `[&]` means it captures the variables it uses by reference. It's Rust's closure.
- A **macro** is text substitution before the compiler even starts. A debugger shows the whole macro as one source line.
- An **exception** unwinds the stack, running destructors, until a `catch` takes it. Some situations can't be unwound and call `std::terminate` instead: an exception escaping a `noexcept` function, an exception with no `catch` anywhere, or a `std::thread` destroyed while its thread still runs. `std::terminate` prints a message and calls `abort()`.

## The pattern

Read a dispatch from the outside in: the macro turns a run-time type into `scalar_t`, the lambda captures the arguments, and the template does the work. When a process aborts, find `std::terminate` in the backtrace and read the frame below it: that's what C++ couldn't handle.

## Build it

### Step 1. A dtype and a dispatch macro

Create `include/dtype.hpp`. The macro is a simplified `AT_DISPATCH_FLOATING_TYPES`: a lambda that switches on the dtype, defines `scalar_t` for the case it picks, and calls the lambda you passed. `__VA_ARGS__` is "whatever arguments came after `NAME`", which is your lambda. An unsupported dtype throws, with the same wording as PyTorch's error.

<!-- file: include/dtype.hpp -->
~~~cpp
#pragma once

#include <stdexcept>
#include <string>

namespace lab {

// The element type of a run of numbers, known only at run time, like a
// PyTorch tensor's dtype.
enum class DType { Float32, Float64, Int32 };

inline const char* name(DType dtype) {
    switch (dtype) {
        case DType::Float32: return "Float";
        case DType::Float64: return "Double";
        case DType::Int32: return "Int";
    }
    return "?";
}

}  // namespace lab

// Turns a run-time dtype into a compile-time type, the way PyTorch's
// AT_DISPATCH_FLOATING_TYPES does. Inside the lambda, scalar_t is the C++
// type that matches the dtype, so one template body serves every type.
#define LAB_DISPATCH_FLOATING_TYPES(DTYPE, NAME, ...)                       \
    [&] {                                                                   \
        switch (DTYPE) {                                                    \
            case ::lab::DType::Float32: {                                   \
                using scalar_t = float;                                     \
                return __VA_ARGS__();                                       \
            }                                                               \
            case ::lab::DType::Float64: {                                   \
                using scalar_t = double;                                    \
                return __VA_ARGS__();                                       \
            }                                                               \
            default:                                                        \
                throw std::invalid_argument(std::string("\"") + NAME +      \
                                            "\" not implemented for '" +    \
                                            ::lab::name(DTYPE) + "'");      \
        }                                                                   \
    }()
~~~

Create `include/stats.hpp`.

<!-- file: include/stats.hpp -->
~~~cpp
#pragma once

#include <cstddef>

#include "dtype.hpp"

namespace lab {

// The mean of n numbers of the given dtype starting at data. Throws
// std::invalid_argument for a dtype it doesn't support.
double mean(const void* data, std::size_t n, DType dtype);

}  // namespace lab
~~~

Create `src/stats.cpp`. `mean_of` is a function template, and `T` is filled in at each use. `static` keeps it private to this file.

<!-- file: src/stats.cpp -->
~~~cpp
#include "stats.hpp"

namespace lab {

// One body, compiled once for each type it's used with.
template <typename T>
static double mean_of(const T* values, std::size_t n) {
    double total = 0;
    for (std::size_t i = 0; i < n; ++i) {
        total += static_cast<double>(values[i]);
    }
    return n == 0 ? 0.0 : total / static_cast<double>(n);
}

double mean(const void* data, std::size_t n, DType dtype) {
    return LAB_DISPATCH_FLOATING_TYPES(dtype, "mean", [&] {
        return mean_of(static_cast<const scalar_t*>(data), n);
    });
}

}  // namespace lab
~~~

Create `tests/stats_test.cpp`. It checks both supported types and an empty input, and that `Int32` throws `std::invalid_argument` with PyTorch's wording.

<!-- file: tests/stats_test.cpp -->
~~~cpp
#include "stats.hpp"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <stdexcept>

#define CHECK(cond)                                                        \
    do {                                                                   \
        if (!(cond)) {                                                     \
            std::fprintf(stderr, "%s:%d: CHECK(%s) failed\n", __FILE__,    \
                         __LINE__, #cond);                                 \
            std::exit(1);                                                  \
        }                                                                  \
    } while (0)

int main() {
    const float f[] = {1.5f, 2.5f, 3.5f};
    const double d[] = {1.0, 2.0};
    CHECK(lab::mean(f, 3, lab::DType::Float32) == 2.5);
    CHECK(lab::mean(d, 2, lab::DType::Float64) == 1.5);
    CHECK(lab::mean(d, 0, lab::DType::Float64) == 0.0);

    const int i[] = {1, 2, 3};
    try {
        lab::mean(i, 3, lab::DType::Int32);
        CHECK(!"Int32 should have thrown");
    } catch (const std::invalid_argument& err) {
        CHECK(std::strcmp(err.what(), "\"mean\" not implemented for 'Int'") == 0);
    }
    std::puts("stats: 4 checks passed");
}
~~~

Add to the end of `CMakeLists.txt`:

<!-- append: CMakeLists.txt -->
~~~cmake
add_library(stats src/stats.cpp)
target_include_directories(stats PUBLIC include)

add_executable(stats_test tests/stats_test.cpp)
target_link_libraries(stats_test PRIVATE stats)
add_test(NAME stats COMMAND stats_test)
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
[1/4] Building CXX object CMakeFiles/stats_test.dir/tests/stats_test.cpp.o
[2/4] Building CXX object CMakeFiles/stats.dir/src/stats.cpp.o
[3/4] Linking CXX static library libstats.a
[4/4] Linking CXX executable stats_test
$ ./tools/lab ctest --test-dir build
Internal ctest changing into directory: /home/ada/cxx-lab/build
Test project /home/ada/cxx-lab/build
    Start 1: buffer
1/2 Test #1: buffer ...........................   Passed    0.00 sec
    Start 2: stats
2/2 Test #2: stats ............................   Passed    0.00 sec

100% tests passed, 0 tests failed out of 2

Total Test time (real) =   0.01 sec
~~~

Ninja re-ran CMake on its own, because `CMakeLists.txt` changed.

### Step 2. See what the compiler made of it

List the functions in the library, then look at `src/stats.cpp` after the preprocessor, which is exactly what the compiler reads. `-E` stops after preprocessing, and `-P` drops the line markers:

~~~bash
./tools/lab sh -c "nm -C build/libstats.a | grep -E ' [Tt] '"
./tools/lab sh -c "g++ -std=c++20 -E -P -Iinclude src/stats.cpp | tail -28"
~~~

~~~text
$ ./tools/lab sh -c "nm -C build/libstats.a | grep -E ' [Tt] '"
0000000000000313 T lab::mean(void const*, unsigned long, lab::DType)
0000000000000417 t double lab::mean_of<double>(double const*, unsigned long)
0000000000000373 t double lab::mean_of<float>(float const*, unsigned long)
000000000000005c t lab::mean(void const*, unsigned long, lab::DType)::{lambda()#1}::operator()() const
000000000000002e t lab::mean(void const*, unsigned long, lab::DType)::{lambda()#1}::operator()() const::{lambda()#2}::operator()() const
0000000000000000 t lab::mean(void const*, unsigned long, lab::DType)::{lambda()#1}::operator()() const::{lambda()#1}::operator()() const
$ ./tools/lab sh -c "g++ -std=c++20 -E -P -Iinclude src/stats.cpp | tail -28"
}
namespace lab {
enum class DType { Float32, Float64, Int32 };
inline const char* name(DType dtype) {
    switch (dtype) {
        case DType::Float32: return "Float";
        case DType::Float64: return "Double";
        case DType::Int32: return "Int";
    }
    return "?";
}
}
namespace lab {
double mean(const void* data, std::size_t n, DType dtype);
}
namespace lab {
template <typename T>
static double mean_of(const T* values, std::size_t n) {
    double total = 0;
    for (std::size_t i = 0; i < n; ++i) {
        total += static_cast<double>(values[i]);
    }
    return n == 0 ? 0.0 : total / static_cast<double>(n);
}
double mean(const void* data, std::size_t n, DType dtype) {
    return [&] { switch (dtype) { case ::lab::DType::Float32: { using scalar_t = float; return [&] { return mean_of(static_cast<const scalar_t*>(data), n); }(); } case ::lab::DType::Float64: { using scalar_t = double; return [&] { return mean_of(static_cast<const scalar_t*>(data), n); }(); } default: throw std::invalid_argument(std::string("\"") + "mean" + "\" not implemented for '" + ::lab::name(dtype) + "'"); } }();
}
}
~~~

- One template, **two functions**: `mean_of<double>` and `mean_of<float>`, one per case in the switch. Lowercase `t` means local to the file, which is what `static` asked for. A template used with ten dtypes is compiled ten times, which is one reason PyTorch takes so long to build.
- The lambdas are functions too, with compiler-made names: `{lambda()#1}` is the macro's outer lambda, and the two inner ones are your lambda, compiled once per `scalar_t`.
- The macro turned into one long line: a lambda containing a switch, and in each case a `using scalar_t = ...;` and a call to your lambda. That's the whole trick. A dtype read at run time picks the case, and each case was compiled for its own type.

### Step 3. Catch the exception where it's thrown

A `catch` far away tells you *that* something threw, not where. gdb can stop at the `throw` itself. In libstdc++ every throw goes through `__cxa_throw`:

~~~bash
./tools/lab gdb -q -batch -ex 'catch throw' -ex run -ex 'bt 5' build/stats_test
~~~

~~~text
$ ./tools/lab gdb -q -batch -ex 'catch throw' -ex run -ex 'bt 5' build/stats_test
Catchpoint 1 (throw)
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".

Catchpoint 1 (exception thrown), 0x00007ffff7df535a in __cxa_throw () from /lib/x86_64-linux-gnu/libstdc++.so.6
#0  0x00007ffff7df535a in __cxa_throw () from /lib/x86_64-linux-gnu/libstdc++.so.6
#1  0x000055555555694b in operator() (__closure=0x7fffffffeb50) at /home/ada/cxx-lab/src/stats.cpp:16
#2  0x0000555555556a5f in lab::mean (data=0x7fffffffeb94, n=3, dtype=lab::DType::Int32) at /home/ada/cxx-lab/src/stats.cpp:16
#3  0x00005555555565cb in main () at /home/ada/cxx-lab/tests/stats_test.cpp:26
~~~

Frames 1 and 2 are the macro's lambda and `lab::mean`, and both point at `stats.cpp:16`. That's the line where the macro is *used*: a debugger can't step through a macro, so all of it is one line. When a PyTorch backtrace stops on an `AT_DISPATCH` line, the code that ran is the lambda you'll find inside it.

### Step 4. A thread nobody joined

A `std::thread` starts running in its constructor. Before the `std::thread` object is destroyed, you must either `join()` it (wait for it to finish) or `detach()` it (let it run on, unowned). If you do neither, its destructor calls `std::terminate`. Create `src/worker.cpp`:

<!-- file: src/worker.cpp -->
~~~cpp
// A std::thread must be joined (or detached) before it's destroyed. If it
// isn't, its destructor calls std::terminate, which aborts the process.
#include <chrono>
#include <cstdio>
#include <cstring>
#include <thread>

static void flush_logs() {
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    std::puts("logs flushed");
}

int main(int argc, char** argv) {
    bool forget = argc > 1 && std::strcmp(argv[1], "--forget-join") == 0;
    std::thread flusher(flush_logs);
    std::puts("main finished its work");
    if (!forget) {
        flusher.join();  // wait for the thread to end
    }
    return 0;  // flusher's destructor runs here
}
~~~

Add to the end of `CMakeLists.txt`. `Threads::Threads` adds whatever your platform needs for threads.

<!-- append: CMakeLists.txt -->
~~~cmake
find_package(Threads REQUIRED)
add_executable(worker src/worker.cpp)
target_link_libraries(worker PRIVATE Threads::Threads)
~~~

<!-- run: cmake --build build && ./build/worker -->

Run it joined, then not joined, then read the core:

~~~bash
./tools/lab cmake --build build
./tools/lab ./build/worker; echo "exit $?"
./tools/lab ./build/worker --forget-join; echo "exit $?"
./tools/lab gdb -q -batch -ex 'bt' -ex 'info threads' build/worker core
~~~

~~~text
$ ./tools/lab cmake --build build
ninja: no work to do.
$ ./tools/lab ./build/worker; echo "exit $?"
main finished its work
logs flushed
exit 0
$ ./tools/lab ./build/worker --forget-join; echo "exit $?"
terminate called without an active exception
exit 134
$ ./tools/lab gdb -q -batch -ex 'bt' -ex 'info threads' build/worker core
[New LWP 7]
[New LWP 8]
[Thread debugging using libthread_db enabled]
Using host libthread_db library "/lib/x86_64-linux-gnu/libthread_db.so.1".
Core was generated by `./build/worker --forget-join'.
Program terminated with signal SIGABRT, Aborted.
#0  0x000070e2d92148fc in pthread_kill () from /lib/x86_64-linux-gnu/libc.so.6
[Current thread is 1 (Thread 0x70e2d9088740 (LWP 7))]
#0  0x000070e2d92148fc in pthread_kill () from /lib/x86_64-linux-gnu/libc.so.6
#1  0x000070e2d91bb27e in raise () from /lib/x86_64-linux-gnu/libc.so.6
#2  0x000070e2d919e8ff in abort () from /lib/x86_64-linux-gnu/libc.so.6
#3  0x000070e2d945bff5 in ?? () from /lib/x86_64-linux-gnu/libstdc++.so.6
#4  0x000070e2d94710da in ?? () from /lib/x86_64-linux-gnu/libstdc++.so.6
#5  0x000070e2d945ba55 in std::terminate() () from /lib/x86_64-linux-gnu/libstdc++.so.6
#6  0x00005a369e7eb4e7 in std::__terminate () at /usr/include/x86_64-linux-gnu/c++/13/bits/c++config.h:322
#7  std::thread::~thread (this=0x7ffd76629580, __in_chrg=<optimized out>) at /usr/include/c++/13/bits/std_thread.h:173
#8  0x00005a369e7eb3b6 in main (argc=2, argv=0x7ffd766296c8) at /home/ada/cxx-lab/src/worker.cpp:21
  Id   Target Id                     Frame 
* 1    Thread 0x70e2d9088740 (LWP 7) 0x000070e2d92148fc in pthread_kill () from /lib/x86_64-linux-gnu/libc.so.6
  2    Thread 0x70e2d90876c0 (LWP 8) 0x000070e2d92628df in clock_nanosleep () from /lib/x86_64-linux-gnu/libc.so.6
~~~

That's the CI's message exactly, and its exit status: 134 is 128 + 6, SIGABRT. Read the stack upwards from your own code:

- `main` at `worker.cpp:21`, the closing brace, where `flusher`'s destructor ran.
- `std::thread::~thread`: the thread was still joinable, so it called `std::__terminate`.
- `std::terminate()`, then two `??` frames inside `libstdc++`. That's the default terminate handler, which printed the message. The image has no debug info for `libstdc++`. Ubuntu runs a debuginfod server that serves debug files by build ID, but when this guide was written it answered 404 for these builds. Missing library symbols are normal, so read around them.
- `abort()`, `raise` and `pthread_kill`: the same three frames as Core 06 lesson 15's Rust abort.

`info threads` shows the flusher still asleep in `clock_nanosleep`, mid-way through its 100 ms. That's why it was still joinable. The CI failure had a different cause: a thread that was still running when Python shut down, which ended it from inside. Lesson 07 shows how that becomes the same message.

### Step 5. Let the destructor join

The fix is RAII again. C++20's `std::jthread` joins in its destructor, so "forgot to join" can't happen. In `src/worker.cpp`:

<!-- edit: src/worker.cpp -->
~~~cpp
// isn't, its destructor calls std::terminate, which aborts the process.
~~~
~~~cpp
// isn't, its destructor calls std::terminate, which aborts the process.
// std::jthread joins in its own destructor, so forgetting can't abort.
~~~

<!-- edit: src/worker.cpp -->
~~~cpp
    std::thread flusher(flush_logs);
~~~
~~~cpp
    std::jthread flusher(flush_logs);
~~~

<!-- run: cmake --build build && ./build/worker --forget-join -->

~~~bash
./tools/lab cmake --build build
./tools/lab ./build/worker --forget-join; echo "exit $?"
~~~

~~~text
$ ./tools/lab cmake --build build
[1/2] Building CXX object CMakeFiles/worker.dir/src/worker.cpp.o
[2/2] Linking CXX executable worker
$ ./tools/lab ./build/worker --forget-join; echo "exit $?"
main finished its work
logs flushed
exit 0
~~~

`main` now waits at its closing brace for the flusher, and the logs get flushed.

## Break it

Lesson 00 put `--init` in `tools/lab`. Here's why. Go back to `std::thread` for a moment and run the abort with a plain `docker run`, with no init process, so `worker` is process 1 in its container:

~~~bash
docker run --rm --user "$(id -u):$(id -g)" --ulimit core=-1 -v "$PWD:$PWD" -w "$PWD" cxxlab ./build/worker --forget-join; echo "exit $?"
./tools/lab gdb -q -batch -ex 'bt 3' build/worker core 2>&1 | grep -E 'terminated|^#'
~~~

~~~text
$ docker run --rm --user "$(id -u):$(id -g)" --ulimit core=-1 -v "$PWD:$PWD" -w "$PWD" cxxlab ./build/worker --forget-join; echo "exit $?"
terminate called without an active exception
exit 139
$ ./tools/lab gdb -q -batch -ex 'bt 3' build/worker core 2>&1 | grep -E 'terminated|^#'
Program terminated with signal SIGSEGV, Segmentation fault.
#0  0x00007fa2196149a2 in abort () from /lib/x86_64-linux-gnu/libc.so.6
#0  0x00007fa2196149a2 in abort () from /lib/x86_64-linux-gnu/libc.so.6
#1  0x00007fa2198d1ff5 in ?? () from /lib/x86_64-linux-gnu/libstdc++.so.6
#2  0x00007fa2198e70da in ?? () from /lib/x86_64-linux-gnu/libstdc++.so.6
~~~

Same message, but the process died of **SIGSEGV**, inside `abort()`. The kernel won't deliver a signal to a PID namespace's first process unless that process has installed a handler for it, so the SIGABRT that `abort()` sent itself was dropped. glibc's `abort()` doesn't give up: it falls back to an instruction that always faults. That's the one signal that can't be ignored. Containers are often started this way, so if a container's crash looks like a segfault in `abort`, it's an abort, and its process was PID 1. Put `std::jthread` back.

## Check it

Both tests pass, and `worker --forget-join` exits 0. You can explain the abort from the core alone: which object's destructor called `std::terminate`, and why.

**Explain it:** How many functions does one template become, and when? What does `[&]` capture, and what would go wrong if the lambda outlived those variables? What does a dispatch macro turn a run-time dtype into? Why does gdb show a whole macro as one line? What's the difference between an exception and `std::terminate`? Name three things that call `std::terminate`. Why did the unjoined thread abort, and what does `std::jthread` change? Why did the same abort show up as a segfault when the program was PID 1?

**Read.** cppreference, [*Templates*](https://en.cppreference.com/w/cpp/language/templates), [*Lambda expressions*](https://en.cppreference.com/w/cpp/language/lambda), [*std::terminate*](https://en.cppreference.com/w/cpp/error/terminate) and [*std::jthread*](https://en.cppreference.com/w/cpp/thread/jthread). PyTorch's [`Dispatch.h`](https://github.com/pytorch/pytorch/blob/main/aten/src/ATen/Dispatch.h), which defines the real `AT_DISPATCH_FLOATING_TYPES`.
