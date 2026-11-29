# 01 Memory layout is an interface

> Module: Rust for systems · Time: ~5 h · Builds on: [Core 04](../../04-rust-foundations/README.md). Continue the `klog` package.

<!-- continue: ../../04-rust-foundations -->

## The problem

There's a shortcut every systems programmer is tempted by at least once. You have a struct with a sequence number, a kind and a length, and bytes arriving from the network or another process in that order. Why decode field by field when you could just treat the bytes **as** the struct? In C it's one cast: `struct header *h = (struct header *)buffer;`.

It works on your machine. Then the other side is compiled for a different CPU, or by a different compiler, or someone adds a field, and the numbers come out wrong, or the program crashes on an address it isn't allowed to read. The bug is that a struct's layout in memory is **not** a format. It's a set of decisions made by a compiler for one target, with gaps (padding) it inserts for speed, and rules (alignment) about which addresses a value may start at.

This module connects Rust to C (lesson 03), to other threads (lessons 04–07) and, in Core 06, to Go across a socket. Every one of those boundaries is about bytes and who agreed to what. This lesson measures the decisions the compiler makes, so you know which ones you can rely on.

## The mental model

~~~text
 #[repr(C)] struct Header { kind: u8, sequence: u64, length: u32 }      in memory, on x86-64

 offset:  0    1                    8                            16             20          24
          ┌────┬────────────────────┬────────────────────────────┬──────────────┬───────────┐
          │kind│  padding (7 bytes) │ sequence (8, must start at │ length (4)   │ padding   │
          │    │  never written     │ a multiple of 8)           │              │ (4)       │
          └────┴────────────────────┴────────────────────────────┴──────────────┴───────────┘
          13 bytes of data in 24 bytes of memory

 on the wire (klog's own format, Core 04):  exactly the bytes the format names, little-endian, no gaps
~~~

Two rules make the gaps:

- **Alignment.** A `u64` must start at an address that's a multiple of 8, a `u32` at a multiple of 4. CPUs load aligned values in one step, and some CPUs can't load misaligned ones at all. Rust treats a misaligned reference as undefined behaviour on every CPU.
- **Size is a multiple of alignment.** So that in an array of `Header`s, every element's `sequence` is aligned too, the struct is padded at the end.

## The pattern

**Memory layout is for one program; wire formats are agreements.** Measure layout on the target when you need to know it (for C interop, `#[repr(C)]`, then check). Never send it: encode each field explicitly into a format with a fixed byte order and no padding, as `klog` already does, and decode from bytes at any address.

## Build it

### Step 1: Sizes and alignment of the basic types

`std::mem::size_of::<T>()` is how many bytes a `T` takes, and `align_of::<T>()` is the multiple its address must be. Create `drills/sizes.rs`:

<!-- file: drills/sizes.rs -->
~~~rust
use std::mem::{align_of, size_of};

fn show<T>(name: &str) {
    println!("{name:<12} size {:>2}  align {}", size_of::<T>(), align_of::<T>());
}

fn main() {
    show::<u8>("u8");
    show::<u16>("u16");
    show::<u32>("u32");
    show::<u64>("u64");
    show::<bool>("bool");
    show::<char>("char");
    show::<&u8>("&u8");
    show::<&[u8]>("&[u8]");
    show::<Option<&u8>>("Option<&u8>");
    show::<Option<u64>>("Option<u64>");
}
~~~

`show::<u8>(...)` picks the type parameter with the turbofish from Core 04 lesson 04, since nothing else in the call says what `T` is.

~~~bash
bash drills/run.sh drills/sizes.rs
~~~

<!-- run: bash drills/run.sh drills/sizes.rs | grep -qx 'Option<&u8>  size  8  align 8' -->

~~~text
u8           size  1  align 1
u16          size  2  align 2
u32          size  4  align 4
u64          size  8  align 8
bool         size  1  align 1
char         size  4  align 4
&u8          size  8  align 8
&[u8]        size 16  align 8
Option<&u8>  size  8  align 8
Option<u64>  size 16  align 8
~~~

Three of these are worth a second look:

- `char` is 4 bytes: a Rust `char` holds any Unicode character, not one byte.
- `&[u8]` is 16 bytes: a pointer **and** a length, the drawing from Core 04 lesson 01.
- `Option<&u8>` is still 8 bytes, but `Option<u64>` is 16. A reference can never be null, so Rust uses the null address to mean `None`, with no extra tag. Every `u64` value is valid, so `Option<u64>` needs a separate tag, padded to 8. Layout is something the compiler is clever about, and so it isn't something you can guess.

These numbers are for 64-bit x86 and ARM. On a 32-bit target, references are 4 bytes.

### Step 2: Measure a C-compatible struct

Keep your finished Core 04 package and continue in it. Create `src/bin/layout.rs`:

<!-- file: src/bin/layout.rs -->
~~~rust
use std::mem::{align_of, offset_of, size_of};

#[repr(C)]
struct Header {
    kind: u8,
    sequence: u64,
    length: u32,
}

fn main() {
    println!(
        "size={} align={}",
        size_of::<Header>(),
        align_of::<Header>()
    );
    println!(
        "kind={} sequence={} length={}",
        offset_of!(Header, kind),
        offset_of!(Header, sequence),
        offset_of!(Header, length)
    );
    let sequence = 0x0102_0304_0506_0708u64;
    println!("sequence on wire: {:02x?}", sequence.to_le_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn representation_respects_field_order_and_alignment() {
        assert_eq!(offset_of!(Header, kind), 0);
        assert_eq!(offset_of!(Header, sequence) % align_of::<u64>(), 0);
        assert!(offset_of!(Header, length) >= offset_of!(Header, sequence) + size_of::<u64>());
        assert_eq!(size_of::<Header>() % align_of::<Header>(), 0);
    }
}
~~~

- `#[repr(C)]` asks for C's layout rules: fields in the order written, each placed at the next address that suits its alignment. Lesson 03's C code needs exactly that.
- `offset_of!(Header, sequence)` is where a field starts, measured from the start of the struct.
- `0x0102_0304_0506_0708u64.to_le_bytes()` is the same number as it would go on the wire in `klog`'s little-endian format.
- The test checks **relationships** (aligned, in order, size a multiple of alignment) rather than exact numbers, so it would still pass on a target with different sizes.

~~~bash
cargo run --quiet --bin layout
~~~

<!-- run: cargo run --quiet --bin layout | grep -qx 'kind=0 sequence=8 length=16' -->

~~~text
size=24 align=8
kind=0 sequence=8 length=16
sequence on wire: [08, 07, 06, 05, 04, 03, 02, 01]
~~~

That's the drawing at the top: `kind` at 0, seven bytes of padding, `sequence` at 8, `length` at 16, four more bytes of padding to reach 24, a multiple of 8. Thirteen bytes of data take twenty-four of memory.

### Step 3: Let Rust choose

Without `#[repr(C)]`, Rust promises nothing about field order. Create `drills/reorder.rs` with the same fields twice:

<!-- file: drills/reorder.rs -->
~~~rust
use std::mem::{offset_of, size_of};

#[repr(C)]
struct AsWritten {
    kind: u8,
    sequence: u64,
    length: u32,
}

struct RustChooses {
    kind: u8,
    sequence: u64,
    length: u32,
}

fn main() {
    println!(
        "repr(C):    size {:>2}  kind {:>2} sequence {:>2} length {:>2}",
        size_of::<AsWritten>(),
        offset_of!(AsWritten, kind),
        offset_of!(AsWritten, sequence),
        offset_of!(AsWritten, length)
    );
    println!(
        "repr(Rust): size {:>2}  kind {:>2} sequence {:>2} length {:>2}",
        size_of::<RustChooses>(),
        offset_of!(RustChooses, kind),
        offset_of!(RustChooses, sequence),
        offset_of!(RustChooses, length)
    );
}
~~~

~~~bash
bash drills/run.sh drills/reorder.rs
~~~

<!-- run: bash drills/run.sh drills/reorder.rs | grep -q 'repr(Rust): size 16' -->

~~~text
repr(C):    size 24  kind  0 sequence  8 length 16
repr(Rust): size 16  kind 12 sequence  0 length  8
~~~

Rust moved `sequence` to the front and `kind` to the end, and saved 8 bytes. That's the default because it's usually what you want. It's also why the default layout can never be an interface: the order can differ between compiler versions, and even between two structs with the same fields. Any time bytes leave your program (to C, a file, a socket), either use `#[repr(C)]` deliberately or don't depend on layout at all.

**Your turn.** Keep `#[repr(C)]` and get the size down to 16 bytes yourself, by choosing the field order. Put it in `drills/repacked.rs` and print the size and offsets.

<details>
<summary>Hint</summary>

Order the fields from the largest alignment to the smallest. Then nothing needs padding until the end.

</details>

<details>
<summary>The answer</summary>

<!-- file: drills/repacked.rs -->
~~~rust
use std::mem::{offset_of, size_of};

#[repr(C)]
struct Repacked {
    sequence: u64,
    length: u32,
    kind: u8,
}

fn main() {
    println!(
        "size {}  sequence {} length {} kind {}",
        size_of::<Repacked>(),
        offset_of!(Repacked, sequence),
        offset_of!(Repacked, length),
        offset_of!(Repacked, kind)
    );
}
~~~

</details>

~~~bash
bash drills/run.sh drills/repacked.rs
~~~

<!-- run: bash drills/run.sh drills/repacked.rs | grep -qx 'size 16  sequence 0 length 8 kind 12' -->

~~~text
size 16  sequence 0 length 8 kind 12
~~~

Three bytes of padding remain at the end (13 to 16), because the size must still be a multiple of 8.

### Step 4: Why you can't read bytes as a struct

Bytes from a socket or a file land in a `[u8]` buffer, and a `u8` array only promises alignment 1. Create `drills/misaligned.rs`:

<!-- file: drills/misaligned.rs -->
~~~rust
fn main() {
    let buffer = [0u8; 16];
    for start in [0, 1, 4, 8] {
        let address = buffer[start..].as_ptr() as usize;
        println!("buffer[{start}..] starts at an address that is {} past a multiple of 8", address % 8);
    }
    let wire = [9u8, 8, 7, 6, 5, 4, 3, 2, 1];
    let sequence = u64::from_le_bytes(wire[1..9].try_into().unwrap());
    println!("u64 read from offset 1: {sequence:#018x}");
    println!("native byte order on this machine: {:02x?}", 0x0102_0304_u32.to_ne_bytes());
}
~~~

`as_ptr() as usize` turns an address into a plain number, so you can do arithmetic on it.

~~~bash
bash drills/run.sh drills/misaligned.rs
~~~

<!-- run: bash drills/run.sh drills/misaligned.rs | grep -qx 'u64 read from offset 1: 0x0102030405060708' -->

~~~text
buffer[0..] starts at an address that is 0 past a multiple of 8
buffer[1..] starts at an address that is 1 past a multiple of 8
buffer[4..] starts at an address that is 4 past a multiple of 8
buffer[8..] starts at an address that is 0 past a multiple of 8
u64 read from offset 1: 0x0102030405060708
native byte order on this machine: [04, 03, 02, 01]
~~~

The buffer happened to start on a multiple of 8 this time, but nothing promised it, and a frame starting at offset 1 of a buffer never will. Casting `&buffer[1..]` to a `&Header` would create a reference to a `u64` at a misaligned address. That's **undefined behaviour** in Rust: the compiler is allowed to assume it never happens, so the program may do anything, even when it seems to work. It also has two more problems. The bytes may hold values that aren't valid for a field (a `bool` that's `7`). And the machine's native byte order, little-endian here (`[04, 03, 02, 01]`), may not be the sender's.

`u64::from_le_bytes` has none of those problems. It copies 8 bytes from **any** address into a properly aligned `u64`, in a byte order you chose, and every bit pattern is a valid `u64`. That's what Core 04's decoder does, and why lesson 02 can parse frames that start anywhere in a buffer. Lesson 07 runs Miri, a tool that does detect a misaligned read when it happens.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. Add a field `flags: u16` after `kind` in the `repr(C)` `Header`. Predict the new offsets and size before running it.
2. A teammate proposes sending `Header` to a Go service by writing its 24 bytes with `std::slice::from_raw_parts`. Give three reasons the Go side could read wrong values.

<details>
<summary>Answers</summary>

1. `kind` 0, `flags` 2 (a `u16` aligns to 2, so 1 byte of padding comes first), `sequence` 8, `length` 16, size 24. The new field fits in what used to be padding.
2. The padding bytes are uninitialised and carry no meaning; the field offsets depend on the compiler and target; and the byte order is the sender's native order, not one the format chose. Go would also have to agree on every one of those for each platform. Encoding each field with `to_le_bytes` avoids all three.

</details>

This proves you can measure and predict a struct's layout and explain why it isn't a wire format. It doesn't make any `unsafe` code safe: lesson 03 is where layout meets a real C function, and you write down what must be true for the call to be sound.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Your offsets differ from these | A different target (32-bit, another ABI) | Expected. The test checks relationships, not exact numbers |
| ``cannot find macro `offset_of` in this scope`` | It isn't imported | `use std::mem::offset_of;` |
| A struct is bigger than its fields add up to | Padding for alignment | Order fields from largest alignment to smallest, if it matters |
| Values read from a buffer are wrong on another machine | Native byte order or layout used as a format | Encode and decode each field with `to_le_bytes` / `from_le_bytes` |
| A crash or wrong value only on some CPUs after casting bytes to a struct | Misaligned or invalid data behind a reference | Don't cast. Copy fields out of the bytes |

Read more: [The Rust Reference, type layout](https://doc.rust-lang.org/reference/type-layout.html), and the [`std::mem` documentation](https://doc.rust-lang.org/std/mem/index.html).
