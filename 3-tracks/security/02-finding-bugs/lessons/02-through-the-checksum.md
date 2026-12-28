# 02 Through the checksum

## The problem

The jobs don't arrive alone. They come in the frames from [Rust foundations](../../../../2-core/04-rust-foundations/lessons/06-bytes-framing-and-checksums.md): a length, two checksums, and then the job. And your colleague has added a feature: squeezed payloads, for pictures with large plain areas.

Your fuzzer has a problem with that. It changes one byte, the checksum no longer fits, and the frame is refused. Every input dies at the door, a hundred thousand times a second. Attackers don't have this problem. They calculate the checksum.

## The mental model

- **A checksum isn't a lock.** It finds accidents. Anybody can calculate it for any bytes they like. So everything behind it is as open to an attacker as the front door, but your fuzzer can't get there.
- **Professional fuzzers read comparisons.** When the code compares four bytes with a fixed value, the compiler can report both sides. The fuzzer then puts the value it has seen into the input. That breaks last lesson's wall.
- **But a checksum isn't a fixed value.** It depends on all other bytes. Copy the right one into the input, and the next small change makes it wrong again.
- **So help the fuzzer.** Let it change the part that matters, and then repair the rest: *mutate, then seal*.

## The pattern

Ask what stops most of your inputs. If it's something that an attacker can calculate, calculate it, too.

## Build it

### Step 1. The new feature

First, one line from the last lesson's questions. This sum can no longer overflow, whatever the length is:

<!-- edit: intake/src/lib.rs -->
~~~rust
    if *at + length > input.len() {
~~~
~~~rust
    if length > input.len() - *at {
~~~

And here's your colleague's work. Read it as a reviewer again, before you go on:

<!-- edit: intake/src/lib.rs -->
~~~rust
pub fn decode(input: &[u8]) -> Result<Job, Refused> {
~~~
~~~rust
/// Pairs of a count and a byte: 5 a 2 b is aaaaabb. Pictures with large plain areas get much smaller.
fn unsqueeze(input: &[u8]) -> Result<Vec<u8>, Refused> {
    let (mut out, mut at) = (Vec::new(), 0);
    while at < input.len() {
        let count = number(input, &mut at)? as usize;
        let byte = *input.get(at).ok_or(Refused::CutOff)?;
        at += 1;
        out.resize(out.len() + count, byte);
    }
    Ok(out)
}

pub fn decode(input: &[u8]) -> Result<Job, Refused> {
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
            tag => return Err(Refused::UnknownField(tag)),
~~~
~~~rust
            4 => job.payload = unsqueeze(bytes)?,
            tag => return Err(Refused::UnknownField(tag)),
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    #[test]
    fn reads_a_long_payload() {
~~~
~~~rust
    #[test]
    fn reads_a_squeezed_payload() {
        assert_eq!(decode(b"SY\x01\x01\x01a\x04\x04\x05a\x02b").unwrap().payload, b"aaaaabb");
        assert_eq!(decode(b"SY\x01\x01\x01a\x04\x01\x05"), Err(Refused::CutOff));
    }

    #[test]
    fn reads_a_long_payload() {
~~~

<!-- run: cargo test -q -p intake --lib -->

~~~bash
cargo test -q -p intake --lib
~~~

~~~text
$ cargo test -q -p intake --lib

running 7 tests
.......
test result: ok. 7 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
~~~

### Step 2. The professional tool

You met `cargo-fuzz` in [Rust for systems](../../../../2-core/05-rust-for-systems/lessons/07-verify-the-systems-code.md#step-6-fuzz-the-parser). Under it works **libFuzzer**, which is part of LLVM. It's your loop from lesson 01, with ten years of work in it. If you don't have it any more:

~~~bash
rustup toolchain install nightly-2026-03-25 --profile minimal --component miri,rust-src
cargo +nightly-2026-03-25 install cargo-fuzz --version 0.13.1 --locked
~~~

The fuzz targets get a package of their own. Our workspace leaves it alone, because it needs another compiler:

<!-- edit: Cargo.toml -->
~~~toml
members = ["intake", "fuzzer"]
~~~
~~~toml
members = ["intake", "fuzzer"]
exclude = ["klog", "fuzz"]
~~~

<!-- file: fuzz/Cargo.toml -->
~~~toml
[package]
name = "hunt-fuzz"
version = "0.0.0"
edition = "2024"
publish = false

[package.metadata]
cargo-fuzz = true

[dependencies]
libfuzzer-sys = "=0.4.10"
intake = { path = "../intake" }
klog = { path = "../klog" }

[[bin]]
name = "wire"
path = "fuzz_targets/wire.rs"
test = false
doc = false
bench = false

[workspace]
~~~

The target does what the server does with bytes from the network. It has no `assert`, so it only finds what breaks:

<!-- file: fuzz/fuzz_targets/wire.rs -->
~~~rust
#![no_main]
//! What arrives from the network: frames, and a job in each.
use klog::frame_cursor::FrameCursor;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|bytes: &[u8]| {
    let mut frames = FrameCursor::new(bytes);
    while let Ok(Some(payload)) = frames.next_frame() {
        let _ = intake::decode(payload);
    }
});
~~~

And a short script, because nobody remembers all the options:

<!-- file: hunt.sh -->
~~~bash
#!/usr/bin/env bash
# hunt.sh TARGET [OPTIONS]: run cargo-fuzz, and print only the lines that matter. The whole output is in hunt.log.
set -uo pipefail
cd "$(dirname "$0")"
target=$1; shift
mkdir -p "fuzz/corpus/$target"
cargo +nightly-2026-03-25 fuzz run "$target" -- -max_len=256 -malloc_limit_mb=256 -print_final_stats=0 "$@" > hunt.log 2>&1
code=$?
grep -aE '^error|INITED|DONE|ERROR|panicked|^SUMMARY' hunt.log | cut -c1-150
[[ $code = 0 ]] && echo "nothing found" || echo "exit $code"
~~~

`-malloc_limit_mb=256` says that a decoder which wants 256 MB at once is broken, even if it would get them.

<!-- run: chmod +x hunt.sh && printf '%s\n' target/ crash hunt.log fuzz/artifacts/ > .gitignore -->

~~~bash
chmod +x hunt.sh
printf '%s\n' target/ crash hunt.log fuzz/artifacts/ > .gitignore
./hunt.sh wire -seed=1 -runs=3000000
~~~

~~~text
$ chmod +x hunt.sh
$ printf '%s\n' target/ crash hunt.log fuzz/artifacts/ > .gitignore
$ ./hunt.sh wire -seed=1 -runs=3000000
#2	INITED cov: 24 ft: 24 corp: 1/1b exec/s: 0 rss: 33Mb
#3000000	DONE   cov: 50 ft: 50 corp: 3/29b lim: 256 exec/s: 200000 rss: 274Mb
nothing found
~~~

Three million inputs, and `cov: 50`. The number stands still after a few seconds. **That's the most important number of a fuzzer.** "It ran all night and found nothing" means nothing, if it stood at the door all night.

### Step 3. Seal it again

libFuzzer lets us replace the function that changes an input. Ours lets libFuzzer change only the job, and then writes a new header for it, with the same function that an honest sender uses:

<!-- edit: fuzz/fuzz_targets/wire.rs -->
~~~rust
use klog::frame_cursor::FrameCursor;
use libfuzzer_sys::fuzz_target;
~~~
~~~rust
use klog::frame_cursor::FrameCursor;
use klog::record::{HEADER_LEN, encode_header};
use libfuzzer_sys::{fuzz_mutator, fuzz_target, fuzzer_mutate};
~~~

<!-- append: fuzz/fuzz_targets/wire.rs -->
~~~rust
// Change the job, and then seal it. One time in eight, leave the frame damaged: that code wants to be tested, too.
fuzz_mutator!(|data: &mut [u8], size: usize, max_size: usize, seed: u32| {
    if max_size <= HEADER_LEN || seed % 8 == 0 {
        return fuzzer_mutate(data, size, max_size);
    }
    let old = size.saturating_sub(HEADER_LEN);
    let new = fuzzer_mutate(&mut data[HEADER_LEN..], old, max_size - HEADER_LEN);
    let header = encode_header(&data[HEADER_LEN..HEADER_LEN + new]).expect("max_size is far below the largest frame");
    data[..HEADER_LEN].copy_from_slice(&header);
    HEADER_LEN + new
});
~~~

~~~bash
./hunt.sh wire -seed=1 -runs=3000000
~~~

~~~text
$ ./hunt.sh wire -seed=1 -runs=3000000
#3	INITED cov: 48 ft: 48 corp: 2/28b exec/s: 0 rss: 34Mb
==2467254== ERROR: libFuzzer: out-of-memory (malloc(303758482))
SUMMARY: libFuzzer: out-of-memory
exit 1
~~~

It's through the door in no time, and it finds something big. This isn't a panic. libFuzzer stops the program because it asked for 303,758,482 bytes in one piece. How large was the input?

~~~bash
ls -l fuzz/artifacts/wire/ | awk 'NR == 2 {print $5, "bytes"}'
~~~

~~~text
$ ls -l fuzz/artifacts/wire/ | awk 'NR == 2 {print $5, "bytes"}'
143 bytes
~~~

And most of these bytes are junk. When we let it run with other seeds, one input asked for 2.9 terabytes. It's called a **decompression bomb**. "Repeat this byte a billion times" is a short sentence, and `unsqueeze` believes it. Did you see it in the review? On Linux it's even worse than a panic: if the memory runs out, the kernel kills the whole process, and all other customers' requests die with it.

### Step 4. Repair it

A limit belongs *before* the work, not after it:

<!-- edit: intake/src/lib.rs -->
~~~rust
/// Pairs of a count and a byte: 5 a 2 b is aaaaabb. Pictures with large plain areas get much smaller.
~~~
~~~rust
/// No payload may be larger, squeezed or not.
const LARGEST: usize = 1024 * 1024;

/// Pairs of a count and a byte: 5 a 2 b is aaaaabb. Pictures with large plain areas get much smaller.
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
        out.resize(out.len() + count, byte);
~~~
~~~rust
        if count > LARGEST - out.len() {
            return Err(Refused::TooLarge);
        }
        out.resize(out.len() + count, byte);
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    NoPriority,
}
~~~
~~~rust
    NoPriority,
    TooLarge,
}
~~~

<!-- edit: intake/src/lib.rs -->
~~~rust
    #[test]
    fn reads_a_long_payload() {
~~~
~~~rust
    #[test]
    fn refuses_a_bomb() {
        let bomb = b"SY\x01\x01\x01a\x04\x06\xff\xff\xff\xff\x7fx"; // 34 billion times x
        assert_eq!(decode(bomb), Err(Refused::TooLarge));
        let two = b"SY\x01\x01\x01a\x04\x08\x80\x80\x40x\x80\x80\x40x"; // each one alone would be allowed
        assert_eq!(decode(two), Err(Refused::TooLarge));
    }

    #[test]
    fn reads_a_long_payload() {
~~~

<!-- run: cargo test -q -p intake --lib -->

~~~bash
cargo test -q -p intake --lib
~~~

~~~text
$ cargo test -q -p intake --lib

running 8 tests
........
test result: ok. 8 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
~~~

~~~bash
./hunt.sh wire -seed=1 -runs=2000000
~~~

~~~text
$ ./hunt.sh wire -seed=1 -runs=2000000
#87	INITED cov: 194 ft: 405 corp: 67/2120b exec/s: 0 rss: 38Mb
#2000000	DONE   cov: 205 ft: 727 corp: 183/10891b lim: 256 exec/s: 51282 rss: 463Mb
nothing found
~~~

Compare `cov` with step 2: 50 there, 205 here. With fewer inputs, it has now been nearly everywhere.

### Step 5. Keep what it has learned

The corpus is worth more than the hours it took. It's a set of small inputs that together reach everything the fuzzer has ever reached. Tomorrow's hunt starts there, and not at zero. Make it as small as possible first:

~~~bash
ls fuzz/corpus/wire | wc -l
cargo +nightly-2026-03-25 fuzz cmin wire > /dev/null 2>&1
ls fuzz/corpus/wire | wc -l
./hunt.sh wire -runs=0
~~~

~~~text
$ ls fuzz/corpus/wire | wc -l
284
$ cargo +nightly-2026-03-25 fuzz cmin wire > /dev/null 2>&1
$ ls fuzz/corpus/wire | wc -l
171
$ ./hunt.sh wire -runs=0
#172	INITED cov: 205 ft: 727 corp: 166/9564b exec/s: 0 rss: 49Mb
#172	DONE   cov: 205 ft: 727 corp: 166/9564b lim: 256 exec/s: 0 rss: 49Mb
nothing found
~~~

`-runs=0` tries only what's in the corpus. That takes a second, so it can run on each change of the code. Put the corpus into Git. The long hunt runs at night, somewhere else.

## Break it

"We don't need all this. We'll give it a good example." Many people say that, and good examples do help. So take the sealing out, and start with a perfect frame, with a squeezed payload in it. The bug is back in, too:

~~~bash
rm -rf /tmp/unsealed && mkdir /tmp/unsealed && cp -r Cargo.toml hunt.sh intake klog fuzzer fuzz /tmp/unsealed && cd /tmp/unsealed
sed -i '/^\/\/ Change the job/,$d; s/{fuzz_mutator, fuzz_target, fuzzer_mutate}/fuzz_target/; /HEADER_LEN, encode_header/d' fuzz/fuzz_targets/wire.rs
sed -i 's/if count > LARGEST - out.len() {/if false {/' intake/src/lib.rs
rm -rf fuzz/corpus/wire && mkdir -p fuzz/corpus/wire
python3 - <<'EOF'
import struct
def crc32c(data):
    crc = 0xffffffff
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = crc >> 1 ^ (0x82f63b78 if crc & 1 else 0)
    return crc ^ 0xffffffff
job = b"SY\x01\x01\x06resize\x04\x04\x05a\x02b\x03\x01\x07"
head = struct.pack("<II", len(job), crc32c(job))
open("fuzz/corpus/wire/good", "wb").write(head + struct.pack("<I", crc32c(head)) + job)
EOF
./hunt.sh wire -seed=1 -runs=800000
~~~

~~~text
$ rm -rf /tmp/unsealed && mkdir /tmp/unsealed && cp -r Cargo.toml hunt.sh intake klog fuzzer fuzz /tmp/unsealed && cd /tmp/unsealed
$ sed -i '/^\/\/ Change the job/,$d; s/{fuzz_mutator, fuzz_target, fuzzer_mutate}/fuzz_target/; /HEADER_LEN, encode_header/d' fuzz/fuzz_targets/wire.rs
$ sed -i 's/if count > LARGEST - out.len() {/if false {/' intake/src/lib.rs
$ rm -rf fuzz/corpus/wire && mkdir -p fuzz/corpus/wire
$ python3 - <<'EOF'
import struct
def crc32c(data):
    crc = 0xffffffff
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = crc >> 1 ^ (0x82f63b78 if crc & 1 else 0)
    return crc ^ 0xffffffff
job = b"SY\x01\x01\x06resize\x04\x04\x05a\x02b\x03\x01\x07"
head = struct.pack("<II", len(job), crc32c(job))
open("fuzz/corpus/wire/good", "wb").write(head + struct.pack("<I", crc32c(head)) + job)
EOF
$ ./hunt.sh wire -seed=1 -runs=800000
#2	INITED cov: 93 ft: 93 corp: 1/32b exec/s: 0 rss: 34Mb
#800000	DONE   cov: 102 ft: 374 corp: 18/2262b lim: 256 exec/s: 88888 rss: 382Mb
nothing found
~~~

It starts much higher, because the good example shows it the way. And then it learns nearly nothing. Each change breaks the seal, so it can only look at what the example already does. The bomb is only a few bytes away, and it's never found. We tried it with three seeds and 40 seconds each, and it was the same each time.

(The twelve lines of Python are all that an attacker needs for the checksum.)

## Check it

1. In step 2, the coverage stands still. What else could be the reason, apart from a checksum? Name two.
2. Our mutator leaves one frame in eight damaged. What would we never test without that?
3. The limit is 1 MiB, and a job of 12 bytes can still make the server fill all of it. Is that all right?

<details><summary>Answers</summary>

1. For example: the target stops early because something isn't set up, like a missing configuration. The format needs a certain length, and `-max_len` is too small. Or everything has been reached, because the code is small. Look at *which* code hasn't been reached before you decide: `cargo fuzz coverage` shows it line by line.
2. The refusals: wrong checksums, lengths that are too large, frames that were cut off. That code also reads bytes from strangers.
3. It depends on how many arrive at the same time. A thousand of them need 1 GB. So a limit for each job isn't enough: you also need one for all jobs together, and a queue that refuses when it's full. You built one in [Go services](../../../../2-core/01-go-runtime-and-reliable-services/README.md).

</details>

**Explain it:** Why doesn't a checksum stop an attacker, and what would? How does libFuzzer get through a comparison with a fixed value, and why doesn't that help with a CRC? What do you say when somebody tells you "we've fuzzed it for a week"?

**Read.** The [libFuzzer documentation](https://llvm.org/docs/LibFuzzer.html), above all the parts on corpora and on value profiles. Then the chapter on [structure-aware fuzzing](https://rust-fuzz.github.io/book/cargo-fuzz/structure-aware-fuzzing.html) in the Rust Fuzz Book, which leads to the next lesson.
