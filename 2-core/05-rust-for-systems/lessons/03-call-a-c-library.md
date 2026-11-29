# 03 Call a C library through a checked boundary

> Module: Rust for systems · Time: ~7 h · Builds on: 02

## The problem

Infrastructure is full of C: compression libraries, cryptography, kernel interfaces, a checksum someone tuned in assembly fifteen years ago. Rewriting all of it in Rust isn't an option, so Rust has to call it. And C knows nothing about Rust's rules.

C's idea of "some bytes" is a pointer to the first one, and nothing else. How many there are is a separate number the caller passes, and the C code believes it. Pass a length that's one too big and C reads a byte that isn't yours. It doesn't crash; it returns a slightly wrong answer, or, in the famous Heartbleed bug in OpenSSL, it returns your server's private memory to whoever asked. The compiler checks none of it.

This lesson builds the pattern that keeps that risk in one place: a small C function, compiled and linked by Cargo, called through a Rust function whose **signature** makes the dangerous mistakes impossible for its callers, with the one `unsafe` call inside it justified line by line.

## The mental model

~~~text
 Rust caller:   sum(&data[2..5])               safe: a slice always knows its length
                      │
                      ▼  the wrapper splits the slice into the two things C understands
 Rust wrapper:  unsafe { sum_bytes(ptr, len) }      ← the only place a mistake can happen
                      │
 ─────────────────────┼─────────────── the C ABI: how arguments travel between languages
                      ▼
 C:             uint64_t sum_bytes(const uint8_t *bytes, size_t len)
                reads bytes[0] .. bytes[len-1], trusting len completely

 build:  native/sum_bytes.c ──cc──▶ sum_bytes.o ──ar──▶ libswitchyard_native.a ──▶ linked into klog
~~~

## The pattern

**Keep `unsafe` small, private and justified.** Declare the foreign function privately. Wrap it in a safe function that takes Rust types, derives the pointer and length from them so they can't disagree, and calls C before the borrow ends. Above the `unsafe` block, write a `SAFETY:` comment listing every condition the call relies on, and check the C code against each one.

## Build it

### Step 1: Read the C, and compile it by hand

Create `native/sum_bytes.c`:

<!-- file: native/sum_bytes.c -->
~~~c
#include <stddef.h>
#include <stdint.h>

uint64_t sum_bytes(const uint8_t *bytes, size_t len) {
    uint64_t sum = 0;
    for (size_t i = 0; i < len; ++i) {
        sum += bytes[i];
    }
    return sum;
}
~~~

Read it as the code you're about to trust:

- `const uint8_t *bytes` is a pointer to bytes that the function promises not to change (`const`). It carries no length.
- `size_t len` is the count, an unsigned integer the size of a pointer, the same as Rust's `usize` on the platforms this course uses. `uint64_t` is Rust's `u64`.
- The loop reads `bytes[0]` up to `bytes[len - 1]` and nothing else. When `len` is 0, it reads nothing at all, so even an odd pointer is never touched. The function keeps no copy of the pointer after it returns.

A C compiler turns this into an **object file** of machine code. Compile it yourself once, so the build script in step 2 isn't magic. The `-std=c11` flag picks the C standard, `-Wall -Wextra` turn on most warnings, and `-Werror` makes every warning an error:

~~~bash
cc -std=c11 -Wall -Wextra -Werror -fPIC -c native/sum_bytes.c -o /tmp/sum_bytes.o
nm /tmp/sum_bytes.o
~~~

<!-- run: out=$(mktemp -d) && trap 'rm -rf "$out"' EXIT && cc -std=c11 -Wall -Wextra -Werror -fPIC -c native/sum_bytes.c -o "$out/s.o" && nm "$out/s.o" | grep -q ' T sum_bytes' -->

~~~text
0000000000000000 T sum_bytes
~~~

`nm` lists the **symbols** in the object file: names that the linker can connect. `T` means `sum_bytes` is a function defined here, in the code ("text") section. That name is all Rust will have to go on. C has no namespaces or overloading, so a function's symbol is just its name.

Why `-Werror`? Here's the most common C loop mistake. Create `drills/signed.c`:

<!-- file: drills/signed.c -->
~~~c
#include <stddef.h>
#include <stdint.h>

uint64_t sum_bytes(const uint8_t *bytes, size_t len) {
    uint64_t sum = 0;
    for (int i = 0; i < len; ++i) {
        sum += bytes[i];
    }
    return sum;
}
~~~

~~~bash
cc -std=c11 -Wall -Wextra -Werror -fPIC -c drills/signed.c -o /tmp/signed.o
~~~

<!-- run: out=$(mktemp -d) && trap 'rm -rf "$out"' EXIT && ! cc -std=c11 -Wall -Wextra -Werror -fPIC -c drills/signed.c -o "$out/s.o" 2>/dev/null -->

~~~text
drills/signed.c: In function 'sum_bytes':
drills/signed.c:6:23: error: comparison of integer expressions of different signedness: 'int' and 'size_t' {aka 'long unsigned int'} [-Werror=sign-compare]
    6 |     for (int i = 0; i < len; ++i) {
      |                       ^
cc1: all warnings being treated as errors
~~~

An `int` counter can't count past about 2 billion. On a larger buffer it overflows, which is undefined behaviour in C. Without `-Werror` that's a warning scrolling past in a build log. With it, the build stops.

### Step 2: Let Cargo build and link the C

A **build script**, `build.rs` at the top of the package, is a Rust program Cargo compiles and runs **before** building your crate. It can compile other languages and tell Cargo what to link. Create `build.rs`:

<!-- file: build.rs -->
~~~rust
use std::env;
use std::path::PathBuf;
use std::process::Command;

fn check(command: &mut Command) {
    let result = command.status().expect("start native build command");
    assert!(result.success(), "native command failed: {command:?}");
}

fn main() {
    println!("cargo:rerun-if-changed=native/sum_bytes.c");
    for key in ["CC", "AR", "SWITCHYARD_C_ASAN"] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo output directory"));
    let object = out.join("sum_bytes.o");
    let archive = out.join("libswitchyard_native.a");
    let mut compiler = Command::new(env::var_os("CC").unwrap_or_else(|| "cc".into()));
    compiler.args(["-std=c11", "-Wall", "-Wextra", "-Werror", "-fPIC"]);
    if env::var("SWITCHYARD_C_ASAN").as_deref() == Ok("1") {
        compiler.args(["-fsanitize=address", "-fno-omit-frame-pointer"]);
    }
    check(
        compiler
            .args(["-c", "native/sum_bytes.c", "-o"])
            .arg(&object),
    );
    check(
        Command::new(env::var_os("AR").unwrap_or_else(|| "ar".into()))
            .arg("crs")
            .arg(&archive)
            .arg(&object),
    );
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=switchyard_native");
}
~~~

- A build script talks to Cargo by printing lines that start with `cargo:`. `rerun-if-changed` and `rerun-if-env-changed` say when to run it again, so it doesn't recompile the C on every build.
- `OUT_DIR` is a scratch directory Cargo gives the script for generated files.
- It runs your C compiler (the `CC` variable, or `cc`) with the same flags as step 1, then `ar crs` packs the object into a **static library**, a `.a` archive of object files.
- `rustc-link-search` says where to look for libraries, and `rustc-link-lib=static=switchyard_native` says to link `libswitchyard_native.a` into the program.
- `SWITCHYARD_C_ASAN=1` adds AddressSanitizer flags to the C build. Lesson 07 uses it.
- `check` panics if a command fails, and a panic in a build script stops the build with its message.

~~~bash
cargo build
find target -name 'libswitchyard_native.a'
~~~

<!-- run: cargo build --quiet && find target -name 'libswitchyard_native.a' | grep -q . -->

~~~text
   Compiling klog v0.1.0 (/home/ada/blueprint/klog)
    Finished `dev` profile [unoptimized + debuginfo] target(s) in 1.11s
target/debug/build/klog/c02132c886d7185b/out/libswitchyard_native.a
~~~

The hash in the path will differ. The archive exists, but nothing in Rust uses it yet.

### Step 3: Declare the function, and wrap it

Create `src/native.rs`:

<!-- file: src/native.rs -->
~~~rust
unsafe extern "C" {
    fn sum_bytes(bytes: *const u8, len: usize) -> u64;
}

pub fn sum(data: &[u8]) -> u64 {
    // SAFETY: the slice guarantees len readable bytes through this call.
    // C respects that bound, reads only, and does not retain the pointer.
    unsafe { sum_bytes(data.as_ptr(), data.len()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c_matches_the_rust_sum_at_the_slice_bounds() {
        let data = [255, 0, 12, 17, 254, 3];
        for lo in 0..=data.len() {
            for hi in lo..=data.len() {
                let input = &data[lo..hi];
                assert_eq!(sum(input), input.iter().map(|&n| u64::from(n)).sum());
            }
        }
    }
}
~~~

Register the module in `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod native;
~~~

- `unsafe extern "C" { fn sum_bytes(bytes: *const u8, len: usize) -> u64; }` **declares** a function defined somewhere else, using C's calling convention (`"C"`). Rust can't check the declaration against the C code. The block is marked `unsafe` because you are promising the signature is right.
- `*const u8` is a **raw pointer**: an address with no lifetime, no length and no guarantee it points at anything. Creating one is safe. Reading through one isn't.
- The declaration has no `pub`, so nothing outside this module can call C directly. The only door is `sum`.
- `unsafe { ... }` is where you take responsibility for things the compiler can't check. It doesn't turn checks off for the code inside. It allows a short list of extra operations, including calling a foreign function and following a raw pointer, and makes you the one who guarantees them.
- `data.as_ptr()` and `data.len()` both come from the **same** slice, so they can't disagree, and the slice is borrowed for the whole call, so the bytes can't be freed or moved while C reads them. That's the `SAFETY:` comment, in words a reviewer can check against the C.

~~~bash
cargo test native --lib
~~~

<!-- run: cargo test --quiet native::tests --lib -->

~~~text
running 1 test
test native::tests::c_matches_the_rust_sum_at_the_slice_bounds ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 20 filtered out; finished in 0.00s
~~~

The test compares C with a Rust sum on every sub-slice of a six-byte array, `lo..hi` for all `lo <= hi`, so every start, every end and every empty slice. `u64::from(n)` widens a byte without any chance of loss, which is why it's preferred to `as` here. Callers of `sum` can't get the length wrong: there's no length to pass.

### Step 4: When the link step fails

Comment out the `rustc-link-lib` line in `build.rs` and run the tests again, then restore it:

~~~text
error: linking with `cc` failed: exit status: 1
  = note: some arguments are omitted. use `--verbose` to show all linker arguments
  = note: rust-lld: error: undefined symbol: sum_bytes
          >>> referenced by native.rs:8 (src/native.rs:8)
          >>>               /home/ada/blueprint/klog/target/debug/build/klog/eaec852d8bb6f914/out/klog-eaec852d8bb6f914.eom2ezjq7zl3mjr298s1jkomn.18ipf4s.rcgu.o:(klog::native::sum)
          collect2: error: ld returned 1 exit status
~~~

Everything compiled, and the **linker** stopped: `src/native.rs:8` calls a symbol called `sum_bytes`, and no library it was told about defines one. "Undefined symbol" always means the same three things to check: is the library built (step 2's `find`), is it named in a `rustc-link-lib` line, and does the symbol name in `nm` match the Rust declaration exactly?

### Step 5: `unsafe` compiles, runs, and can still be wrong

The wrapper is only as good as its `SAFETY` reasoning. Here's what happens when the reasoning is wrong, in pure Rust, so it runs anywhere. Create `drills/one_past.rs`, a sum that trusts a separate length the way C does:

<!-- file: drills/one_past.rs -->
~~~rust
fn sum(data: &[u8], len: usize) -> u64 {
    let mut total = 0;
    for i in 0..len {
        // SAFETY: none. This trusts `len` instead of the slice, which is the bug.
        total += u64::from(unsafe { *data.as_ptr().add(i) });
    }
    total
}

fn main() {
    let memory = [1u8, 2, 3, 200, 200, 200];
    let data = &memory[..3];
    println!("correct length: {}", sum(data, data.len()));
    println!("one too many:   {}", sum(data, data.len() + 1));
}
~~~

`data.as_ptr().add(i)` moves a raw pointer forward `i` elements, and `*` reads through it, both allowed only inside `unsafe`.

~~~bash
bash drills/run.sh drills/one_past.rs
~~~

<!-- run: bash drills/run.sh drills/one_past.rs | grep -qx 'one too many:   206' -->

~~~text
correct length: 6
one too many:   206
~~~

No crash, no warning, no panic: just 206 instead of 6, because the fourth byte read belongs to `memory`, not to `data`. A safe slice index would have panicked (Core 04 lesson 06). This is a small Heartbleed: the wrong length leaked a neighbour's byte into the answer. Ordinary tests only catch it if they happen to check the exact value. Lesson 07 runs tools built for exactly this, Miri and AddressSanitizer, which stop at the first out-of-bounds read. That's also why the real `sum` takes no length.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. `sum(&[])` passes C a pointer to no bytes at all. Which property of the C code makes that safe?
2. A new version of the C library keeps the pointer and reads it later, from another thread, to compute statistics. Which part of the `SAFETY` comment becomes false, and what could the C code read?
3. Why is `sum_bytes` declared without `pub`?

<details>
<summary>Answers</summary>

1. With `len` equal to 0, the loop body never runs, so the pointer is never followed. Rust gives an empty slice a non-null, aligned pointer that may not point at any real bytes, and the C code never reads through it.
2. "does not retain the pointer". The Rust borrow ends when `sum` returns, so the caller may free or reuse that buffer, and C would later read whatever is there then: freed memory, or other data. The wrapper would need to hand C an owned copy, with a way to free it.
3. So that the only way to reach it is through `sum`, which can't pass a mismatched pointer and length. If it were public, every caller would be an `unsafe` call site to review.

</details>

This proves the wrapper is correct for every sub-slice of a small buffer, and that the link and compile steps fail loudly. It doesn't prove the C code is free of out-of-bounds reads on inputs the test didn't try, or that the Rust declaration matches the C signature. Lesson 07 runs the C under AddressSanitizer, which checks every read the tests do make.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `rust-lld: error: undefined symbol: sum_bytes` | The library isn't linked, or the name differs | Check the `rustc-link-lib` line, the archive's location, and `nm` |
| `native command failed: ...` from the build script | The C compiler or `ar` failed, often a `-Werror` warning | Run the `cc` command from step 1 by hand and read the warning |
| `error: failed to run custom build command for klog` | The build script panicked | Read the panic message under it; `cargo build -vv` shows the script's full output |
| `cc: command not found` | No C toolchain | Install `build-essential` (Ubuntu) or the Xcode command-line tools (macOS) |
| ``call to unsafe function `sum_bytes` is unsafe and requires unsafe block`` | Calling the foreign function directly | Call it only inside the wrapper's `unsafe` block |
| Results are wrong only for some inputs | The declared types don't match the C (`u32` for `size_t`, for example) | Match the C types exactly: `size_t` is `usize`, `uint64_t` is `u64` |

Read more: [The Rustonomicon, FFI](https://doc.rust-lang.org/nomicon/ffi.html), [The Rust Programming Language, chapter 20.1 Unsafe Rust](https://doc.rust-lang.org/book/ch20-01-unsafe-rust.html), and [The Cargo Book, build scripts](https://doc.rust-lang.org/cargo/reference/build-scripts.html).
