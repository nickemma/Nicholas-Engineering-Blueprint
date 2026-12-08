# Exercise · Read binary records in C

This page has one exercise, with no solution code, and a comparison for readers who already write C or C++. Both are optional practice. The deep dive is done when [the gate](gate/README.md) passes.

## Exercise 1: a record reader in C, called from Rust

1. **What you're building:** a separate project with a C library that reads length-prefixed records from input arriving in pieces, a C program and a Rust program that print the same thing, and a safe Rust wrapper between them. It's the lessons' boundary again, with a harder contract: input that stops anywhere, a length you mustn't trust, and a borrowed record that ends at the next call.
2. **The finished result:**
   - **The format.** A record is a two-byte unsigned little-endian payload length, then exactly that many payload bytes. An empty payload is a record. Zero bytes inside a payload are data.
   - **The C library** takes input in pieces of any size, and consumes bytes only up to the end of the record it's reading, so a caller hands it the rest afterwards. A record split across pieces comes out whole. It holds at most one record's payload, and gives it back as a **borrowed** view that ends at the next call; the header says so.
   - **It checks the length before it allocates.** A length above the limit (the reader's argument, at most 65535) is refused as soon as the header's second byte arrives, before any payload is stored, and the reader accepts nothing after that. If storage for a payload can't grow, it says so, and nothing is lost: handing it the same unused bytes again carries on.
   - **When input ends,** it tells three cases apart: between records (fine), inside a header, and inside a payload, with how many bytes had arrived.
   - `recdump [--chunk N] [--max N] [FILE]`, in C, reads FILE or standard input N bytes at a time (4096 by default) with a limit of `--max` (4096 by default), prints each record's length and up to its first 16 bytes in hex, and then a total. If input ends inside a record or a length is too long, it prints what it read, then the error, and exits 1. Bad options exit 2.
   - `recdump-rs`, in Rust, takes the same options and prints the same bytes, through a safe wrapper: no `unsafe` outside the wrapper, an enum for the outcomes, and a record payload that borrows the reader, so a second push while you still hold it doesn't compile.
3. **A sample session:**

   ~~~text
   $ printf '\x00\x00\x05\x00hi\x00hi\x01\x00\xff' > three.bin
   $ recdump three.bin
   record 1: 0 bytes
   record 2: 5 bytes: 68 69 00 68 69
   record 3: 1 byte: ff
   end of input: 3 records, 6 payload bytes
   $ recdump --chunk 1 three.bin
   record 1: 0 bytes
   record 2: 5 bytes: 68 69 00 68 69
   record 3: 1 byte: ff
   end of input: 3 records, 6 payload bytes
   $ recdump-rs --chunk 3 < three.bin
   record 1: 0 bytes
   record 2: 5 bytes: 68 69 00 68 69
   record 3: 1 byte: ff
   end of input: 3 records, 6 payload bytes
   ~~~

   One byte at a time, or three, splits every header and payload, and nothing changes. Now input that stops early, lengths that are too long, and bad options:

   ~~~text
   $ head -c 10 three.bin | recdump; echo "exit status: $?"
   record 1: 0 bytes
   record 2: 5 bytes: 68 69 00 68 69
   recdump: input ends inside record 3's header at byte 9 (1 of 2 bytes)
   exit status: 1
   $ head -c 7 three.bin | recdump-rs; echo "exit status: $?"
   record 1: 0 bytes
   recdump-rs: input ends inside record 2 at byte 2 (3 of 5 payload bytes)
   exit status: 1
   $ head -c 9 three.bin | recdump; echo "exit status: $?"
   record 1: 0 bytes
   record 2: 5 bytes: 68 69 00 68 69
   end of input: 2 records, 5 payload bytes
   exit status: 0
   $ recdump --max 4 three.bin; echo "exit status: $?"
   record 1: 0 bytes
   recdump: record 2 at byte 2: length 5 exceeds the limit of 4
   exit status: 1
   $ printf '\xff\xff' | recdump-rs; echo "exit status: $?"
   recdump-rs: record 1 at byte 0: length 65535 exceeds the limit of 4096
   exit status: 1
   $ : > empty.bin; recdump empty.bin
   end of input: 0 records, 0 payload bytes
   $ recdump --max 70000 three.bin; echo "exit status: $?"
   recdump: --max must be a whole number from 0 to 65535
   exit status: 2
   ~~~

   Cutting after nine bytes is a clean end, because it falls between two records. Last, many records of every size, compared at several chunk sizes:

   ~~~text
   $ python3 -c 'import os,sys; [sys.stdout.buffer.write(len(p).to_bytes(2,"little")+p) for p in (os.urandom(n) for n in range(0,4097,7))]' > many.bin
   $ for c in 1 2 3 7 4096; do cmp <(recdump --chunk $c many.bin) <(recdump-rs --chunk $c many.bin) && echo "chunk $c: same"; done
   chunk 1: same
   chunk 2: same
   chunk 3: same
   chunk 7: same
   chunk 4096: same
   $ recdump many.bin | tail -1
   end of input: 586 records, 1199835 payload bytes
   ~~~
4. **Done when:**
   1. The session above behaves the same on yours.
   2. Your C tests feed a fixture with an empty record and a payload with a zero byte in the middle, in two pieces split at **every** byte, and get the same records each time. They cut the fixture at every byte, and check each cut gives the right end: clean between records, or inside a header or a payload with the right count.
   3. They check the limit on both sides of the bound, and, with an allocator that counts, that a refused length allocated nothing for its payload. With an allocator that fails once, the failed record still completes when the same bytes are pushed again, and every allocation is released.
   4. `ops/check-c.sh` passes in the ordinary, ASan and UBSan builds, as in lesson 04. `cargo test`, `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` are clean, and the Rust tests check the same splits, cuts and limit through the wrapper.
   5. A `compile_fail` doc test shows that holding a payload across the next push doesn't compile. Check it fails for that reason, the borrow, and not a typo, by building the same code as an example first.
   6. On scratch copies, a limit test fails when `>` becomes `>=`, and the failed-allocation test fails when the reader forgets the header it had read. Only the C suite can catch the second: Rust's tests use the normal allocator.
5. **Stretch goal:** a Rust `Iterator` over the records won't work with this reader. Explain why, then write a different Rust API that does, by copying each payload into an owned `Vec<u8>`, and measure what the copy costs on `many.bin`.
6. **Hints:** lessons 02 (a view's pointer and length, and an empty view), 03 (growth that keeps the old storage on failure, and a failing allocator), 04 (the three builds), 05 (the archive built by Cargo, the opaque handle, the empty-view check before `slice::from_raw_parts`, and `compile_fail`), and 07 (the shared fixtures). Hand back how many bytes each call consumed, so the reader never needs to keep bytes that belong to the next record. C buffers standard output when it's a pipe: call `fflush(stdout)` before writing an error, or a piped run shows the error before the records that came first.

## From C or C++ to Rust

Use this comparison alongside [Rust foundations](../../04-rust-foundations/README.md) and [Rust for systems](../../05-rust-for-systems/README.md) if you already write C or C++. Install Rust with rustup if needed, update the stable toolchain, and check the versions in the Core 04 setup. Open the Cargo workspace in your editor with rust-analyzer and verify that diagnostics and go-to-definition work on the first package.

| Compare | Try it in the record reader |
|---|---|
| Primitive types, mutability, conversions and overflow | Choose explicit widths for encoded fields. Compare C integer conversions with Rust checked conversions and checked arithmetic. Test the largest valid length and an overflowing conversion. |
| Control flow, loops, strings, functions and scopes | Parse bytes with a slice cursor. Validate text separately as UTF-8. Compare a C loop with Rust iterator and pattern-matching code using the same fixtures. |
| Structs and methods, tuples and destructuring, enums | Represent the result of a read as a Rust enum with payloads. Destructure a tuple for a decoded length and the remaining input. Compare how the C API conveys the same states. |
| Containers, iterators, moves, borrows, slices, memory management and `Drop` | Compare a C pointer plus length and a C++ RAII owner with a borrowed Rust slice and an owning wrapper. Verify who can free the buffer and when a view expires. |
| Program organization, traits, generics, errors and concurrency | Split decoding and I/O into modules. Use a generic reader and typed errors. Compare passing owned data to a thread with sharing it and explain what `Send` and `Sync` enforce. |
| Native compilation, tool equivalents, tests and benchmarks | Compare Make or CMake build and test targets with Cargo. Run matched benchmarks in optimized builds on the same record sizes and include the cost of crossing the FFI boundary. |

Call the plain C reader from Rust. If your implementation is in C++, expose a C-compatible wrapper with an opaque handle and documented ownership. Convert C++ exceptions to a status at the boundary. Test that allocation and release stay paired and that no borrowed view outlives its owner.

Follow the [C++ record reader build](deep-dives/cpp-record-reader.md) to see those rules exercised by code and compiler checks.
