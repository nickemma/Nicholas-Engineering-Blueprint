# 06 Bytes, framing, and checksums

> Module: Rust foundations · Time: ~6 h · Builds on: 05

## The problem

A log file is just a long row of bytes. Nothing in it says where one record ends and the next begins. Write `job 7 done` and then `job 8 done`, and a reader sees `job 7 donejob 8 done`. Now add the failures a log really meets:

- The power goes out halfway through an append, and the file ends in the middle of a record.
- A disk or a cable flips one bit, years later. The file looks fine and holds a different number than you wrote.
- A damaged length field says the next record is 4 GiB long, and a naive reader tries to allocate 4 GiB to hold it.

Databases and message brokers all solve this the same way, which is why it's worth learning once properly: in front of every record goes a small fixed-size **header** with the record's length and a **checksum** of its bytes. In this lesson you build `klog`'s record format and a decoder that never trusts a byte it hasn't checked.

## The mental model

~~~text
 one record ("frame") = 12-byte header + payload

 offset:  0           4               8               12          12+len
          ┌───────────┬───────────────┬───────────────┬─────────────┐
          │ length    │ payload CRC   │ header CRC    │ payload     │
          │ u32, LE   │ of the payload│ of bytes 0..8 │ len bytes   │
          └───────────┴───────────────┴───────────────┴─────────────┘
           how much     did the payload  did the length or        the data
           follows      change?          payload CRC change?

 records sit back to back:  [hdr|payload][hdr|payload][hdr|payload]...
~~~

The decoder works in a fixed order and stops at the first problem:

1. Are 12 bytes there? If not, the frame is **incomplete**.
2. Does the header CRC match bytes 0–8? If not, the header is **damaged**: don't believe the length.
3. Is the length at most 1 MiB? If not, refuse it before allocating anything.
4. Are `length` more bytes there? If not, the frame is **incomplete**.
5. Does the payload CRC match? If not, the payload is **damaged**.

The difference between "incomplete" and "damaged" matters a great deal. In lesson 08, an incomplete frame at the end of the file is safe to cut off, because it's an append that never finished. A damaged one is evidence that something went wrong, and must never be cut.

## The pattern

**Check before you trust.** Verify the header before using its length, cap the length before allocating, and verify the payload before handing it to anyone. When the bytes are already in memory, return the payload as a borrowed slice, with no copy.

## Build it

### Step 1: Bytes and byte order

A `u32` is four bytes, and there are two ways to lay them out. Create `drills/bytes.rs`:

<!-- file: drills/bytes.rs -->
~~~rust
fn main() {
    let len: u32 = 3;
    println!("3 little-endian:          {:02x?}", len.to_le_bytes());
    println!("3 big-endian:             {:02x?}", len.to_be_bytes());
    let check: u32 = 0xE306_9283;
    println!("0xE3069283 little-endian: {:02x?}", check.to_le_bytes());
    let back = u32::from_le_bytes([0x83, 0x92, 0x06, 0xe3]);
    println!("read back:                {back:#010x}");
    println!("'j' 'o' 'b' as bytes:     {:02x?}", b"job");
}
~~~

~~~bash
bash drills/run.sh drills/bytes.rs
~~~

<!-- run: bash drills/run.sh drills/bytes.rs | grep -qxF '3 little-endian:          [03, 00, 00, 00]' -->

~~~text
3 little-endian:          [03, 00, 00, 00]
3 big-endian:             [00, 00, 00, 03]
0xE3069283 little-endian: [83, 92, 06, e3]
read back:                0xe3069283
'j' 'o' 'b' as bytes:     [6a, 6f, 62]
~~~

- `u8` is one byte, 0 to 255, and a byte array like `[u8; 4]` is four of them. `{:02x?}` prints each byte as two hex digits.
- **Little-endian** puts the least significant byte first; **big-endian** puts it last. x86 and ARM CPUs are little-endian, so `klog` stores numbers that way. Network protocols are traditionally big-endian. A file format has to pick one and say so, or a reader on another machine gets a different number.
- `to_le_bytes` and `from_le_bytes` convert in each direction. `0xE306_9283` is a hex literal; the `_` is only for readability, like `12_u64` in lesson 04.
- `b"job"` is the bytes of the text, which is all a payload is to `klog`: it never needs to know what they mean.

### Step 2: A checksum

A **checksum** is a small number computed from data. Change any bit of the data and the checksum almost certainly changes. `klog` uses **CRC-32C**, a 32-bit cyclic redundancy check that catches all one-bit flips and all bursts of damage up to 32 bits long, and that modern CPUs can compute in hardware. It detects accidents. It's not a security measure: anyone who changes the data on purpose can recompute the checksum. (Storage track 04 adds the cryptographic version.)

Create `src/crc.rs`:

<!-- file: src/crc.rs -->
~~~rust
//! CRC-32C (Castagnoli), the checksum used by many storage systems to
//! detect damaged bytes. A checksum can't repair damage or stop someone
//! who rewrites both the data and its checksum; it only detects accidents.

/// The Castagnoli polynomial, bit-reversed, as the table algorithm needs.
const POLYNOMIAL: u32 = 0x82F6_3B78;

/// A table of 256 precomputed values, built once at compile time, so the
/// checksum processes a whole byte per step instead of one bit.
const TABLE: [u32; 256] = build_table();

const fn build_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 1 == 1 {
                (crc >> 1) ^ POLYNOMIAL
            } else {
                crc >> 1
            };
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
}

/// Returns the CRC-32C of data.
pub fn crc32c(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &byte in data {
        crc = TABLE[((crc ^ byte as u32) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_check_value() {
        // Every CRC-32C implementation must give this for "123456789".
        assert_eq!(crc32c(b"123456789"), 0xE306_9283);
    }

    #[test]
    fn empty_input() {
        assert_eq!(crc32c(b""), 0);
    }

    #[test]
    fn one_changed_bit_changes_the_checksum() {
        let mut data = b"job 7 completed".to_vec();
        let before = crc32c(&data);
        data[4] ^= 0b0000_0001;
        assert_ne!(crc32c(&data), before);
    }
}
~~~

Add it to `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod crc;
~~~

You don't need to derive CRC maths to use it well, but you should be able to read every line:

- `//!` is a doc comment for the module itself, rather than for the item below it.
- `const` values are computed when compiling. `const fn build_table()` is a function the compiler can run at compile time, so the 256-entry table is baked into the program and costs nothing at startup. (Inside a `const fn`, Rust allows `while` but not yet `for`, which is why the loops look old-fashioned.)
- The bit operators: `&` is AND, `^` is XOR, `>>` shifts right, and `!` on an integer flips every bit. `crc & 1 == 1` tests the lowest bit.
- `crc32c` starts from all ones (`!0u32`), mixes in each byte with one table lookup, and flips all the bits at the end. Those are the conventions of the CRC-32C standard. They're why the empty input gives `0` and `"123456789"` gives the published check value.
- `as usize` turns the table index into the type Rust uses for indexing. Rust indexes only with `usize`.

~~~bash
cargo test crc
~~~

<!-- run: cargo test --quiet crc 2>&1 | grep -q '3 passed' -->

~~~text
running 3 tests
test crc::tests::empty_input ... ok
test crc::tests::known_check_value ... ok
test crc::tests::one_changed_bit_changes_the_checksum ... ok

test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 11 filtered out; finished in 0.00s
~~~

`known_check_value` is the important one. `0xE3069283` for `"123456789"` is the value every CRC-32C implementation in the world agrees on. If it passes, your checksum matches theirs, so files `klog` writes can be checked by other tools. `b"...".to_vec()` copies a byte literal into a `Vec<u8>` the test can change; `data[4] ^= 0b0000_0001` flips one bit of byte 4 (`0b` is a binary literal).

### Step 3: Encode a header

Create `src/record.rs` with the error type and the encoder:

<!-- file: src/record.rs -->
~~~rust
use std::fmt;

use crate::crc::crc32c;

pub const HEADER_LEN: usize = 12;
pub const MAX_PAYLOAD: usize = 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum RecordError {
    Incomplete,
    TooLarge(usize),
    HeaderChecksum,
    PayloadChecksum,
}

impl fmt::Display for RecordError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Incomplete => write!(f, "incomplete frame"),
            Self::TooLarge(n) => write!(f, "payload length {n} exceeds {MAX_PAYLOAD}"),
            Self::HeaderChecksum => write!(f, "header checksum mismatch"),
            Self::PayloadChecksum => write!(f, "payload checksum mismatch"),
        }
    }
}

impl std::error::Error for RecordError {}

// The header is written separately from its payload so the writer
// can accept a borrowed payload without assembling a second copy.
pub fn encode_header(payload: &[u8]) -> Result<[u8; HEADER_LEN], RecordError> {
    if payload.len() > MAX_PAYLOAD {
        return Err(RecordError::TooLarge(payload.len()));
    }
    let mut bytes = [0; HEADER_LEN];
    bytes[..4].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    bytes[4..8].copy_from_slice(&crc32c(payload).to_le_bytes());
    let guard = crc32c(&bytes[..8]);
    bytes[8..].copy_from_slice(&guard.to_le_bytes());
    Ok(bytes)
}
~~~

Add it to `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod record;
~~~

- `use crate::crc::crc32c;` reaches the function by its path from the top of this library (`crate`), the same way `src/bin` programs use `klog::...`.
- `MAX_PAYLOAD` is 1 MiB. Checking it first also makes the `as u32` cast safe: 1 MiB fits easily, so the cast can't silently drop high bits the way lesson 03's multiplication wrapped.
- `[0; HEADER_LEN]` is an array of 12 zero bytes. `bytes[..4]` is the slice of its first four, and `copy_from_slice` fills it. The two lengths must be equal, or it panics, so every range here is exactly four bytes.
- The header CRC covers bytes 0–8, the length **and** the payload CRC. So damage to either one is caught before the decoder believes it.
- The function returns the header only, not header plus payload. The writer in lesson 07 writes the two one after the other, so it never has to copy the payload into a new buffer.

Create `src/bin/frame-demo.rs` to see a real header:

<!-- file: src/bin/frame-demo.rs -->
~~~rust
fn main() {
    let payload = b"job";
    let header = klog::record::encode_header(payload).expect("a small record fits");
    println!("header: {header:02x?}");
    println!("payload: {payload:02x?}");
}
~~~

`expect` is `unwrap` with a message, for a failure that would be a bug: three bytes always fit.

~~~bash
cargo run --quiet --bin frame-demo
~~~

<!-- run: cargo run --quiet --bin frame-demo | grep -qxF 'header: [03, 00, 00, 00, 11, 78, 63, d6, 38, 9d, 96, 4c]' -->

~~~text
header: [03, 00, 00, 00, 11, 78, 63, d6, 38, 9d, 96, 4c]
payload: [6a, 6f, 62]
~~~

Read it with the drawing: `03 00 00 00` is the length 3, little-endian. `11 78 63 d6` is the payload's CRC, `0xd6637811`. `38 9d 96 4c` is the CRC of those first eight bytes. Then come the three payload bytes, `j`, `o`, `b`. This is exactly what lesson 07 will put on disk.

### Step 4: Decode, checking everything

**Your turn.** Add the decoder to `src/record.rs`, after `encode_header`, as three functions:

- `parse_header(bytes: &[u8; HEADER_LEN]) -> Result<Header, RecordError>` checks the header CRC, then the length cap, and returns a `Header` with the length and the stored payload CRC. Declare `Header` as a struct with fields `len: usize` and `checksum: u32`.
- `verify(header: &Header, payload: &[u8]) -> Result<(), RecordError>` checks the payload CRC. `()`, "nothing", is the `Ok` value when there's no answer to return, only success.
- `decode(input: &[u8]) -> Result<(&[u8], usize), RecordError>` decodes the first frame in `input`. It returns the payload, borrowed from `input`, and the offset where the next frame starts. A missing byte anywhere is `Incomplete`.

`parse_header`, `verify` and `Header` are for this library's own use (lesson 07's scanner calls them), so mark them `pub(crate)`: visible anywhere in this crate, but not to users of the library. Then add the tests from the answer.

<details>
<summary>Hint 1</summary>

Don't index with `input[..HEADER_LEN]`: that panics when the input is short (step 5 shows it). `input.get(..HEADER_LEN)` returns an `Option<&[u8]>`, `None` when the range doesn't fit, and `.ok_or(RecordError::Incomplete)?` turns that into an early return.

</details>

<details>
<summary>Hint 2</summary>

`get` gives you a `&[u8]`, but `parse_header` takes a `&[u8; 12]`, an array of known length. `bytes.try_into()` converts, and fails only if the length is wrong, which `get` has already ruled out, so `.unwrap()` is safe there. The same trick reads a `u32`: `u32::from_le_bytes(bytes[8..].try_into().unwrap())`. Return the struct with `Ok(Header { len, checksum })`: when a variable has the same name as the field, you can write it once.

</details>

<details>
<summary>The answer</summary>

The whole file:

<!-- file: src/record.rs -->
~~~rust
use std::fmt;

use crate::crc::crc32c;

pub const HEADER_LEN: usize = 12;
pub const MAX_PAYLOAD: usize = 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum RecordError {
    Incomplete,
    TooLarge(usize),
    HeaderChecksum,
    PayloadChecksum,
}

impl fmt::Display for RecordError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Incomplete => write!(f, "incomplete frame"),
            Self::TooLarge(n) => write!(f, "payload length {n} exceeds {MAX_PAYLOAD}"),
            Self::HeaderChecksum => write!(f, "header checksum mismatch"),
            Self::PayloadChecksum => write!(f, "payload checksum mismatch"),
        }
    }
}

impl std::error::Error for RecordError {}

// The header is written separately from its payload so the writer
// can accept a borrowed payload without assembling a second copy.
pub fn encode_header(payload: &[u8]) -> Result<[u8; HEADER_LEN], RecordError> {
    if payload.len() > MAX_PAYLOAD {
        return Err(RecordError::TooLarge(payload.len()));
    }
    let mut bytes = [0; HEADER_LEN];
    bytes[..4].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    bytes[4..8].copy_from_slice(&crc32c(payload).to_le_bytes());
    let guard = crc32c(&bytes[..8]);
    bytes[8..].copy_from_slice(&guard.to_le_bytes());
    Ok(bytes)
}

pub(crate) struct Header {
    pub len: usize,
    checksum: u32,
}

pub(crate) fn parse_header(bytes: &[u8; HEADER_LEN]) -> Result<Header, RecordError> {
    let guard = u32::from_le_bytes(bytes[8..].try_into().unwrap());
    if crc32c(&bytes[..8]) != guard {
        return Err(RecordError::HeaderChecksum);
    }
    let len = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    if len > MAX_PAYLOAD {
        return Err(RecordError::TooLarge(len));
    }
    let checksum = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
    Ok(Header { len, checksum })
}

pub(crate) fn verify(header: &Header, payload: &[u8]) -> Result<(), RecordError> {
    if crc32c(payload) != header.checksum {
        return Err(RecordError::PayloadChecksum);
    }
    Ok(())
}

pub fn decode(input: &[u8]) -> Result<(&[u8], usize), RecordError> {
    let bytes = input.get(..HEADER_LEN).ok_or(RecordError::Incomplete)?;
    let header = parse_header(bytes.try_into().unwrap())?;
    let end = HEADER_LEN + header.len;
    let payload = input.get(HEADER_LEN..end).ok_or(RecordError::Incomplete)?;
    verify(&header, payload)?;
    Ok((payload, end))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(payload: &[u8]) -> Vec<u8> {
        let mut out = encode_header(payload).unwrap().to_vec();
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn a_view_borrows_only_one_payload() {
        let mut bytes = frame(b"hello");
        bytes.extend_from_slice(&frame(b"world"));
        let (payload, next) = decode(&bytes).unwrap();
        assert_eq!(payload, b"hello");
        assert_eq!(payload.as_ptr(), bytes[HEADER_LEN..].as_ptr());
        assert_eq!(decode(&bytes[next..]).unwrap().0, b"world");
    }

    #[test]
    fn every_incomplete_cut_is_detected() {
        let bytes = frame(b"hello");
        for cut in 0..bytes.len() {
            assert_eq!(decode(&bytes[..cut]), Err(RecordError::Incomplete));
        }
    }

    #[test]
    fn damage_in_header_and_payload_is_detected() {
        let mut bytes = frame(b"hello");
        bytes[0] ^= 1;
        assert_eq!(decode(&bytes), Err(RecordError::HeaderChecksum));
        bytes[0] ^= 1;
        bytes[HEADER_LEN] ^= 1;
        assert_eq!(decode(&bytes), Err(RecordError::PayloadChecksum));
    }

    #[test]
    fn payload_cap_and_empty_records() {
        assert_eq!(decode(&frame(b"")).unwrap().0, b"");
        let oversized = vec![0; MAX_PAYLOAD + 1];
        assert_eq!(
            encode_header(&oversized),
            Err(RecordError::TooLarge(oversized.len()))
        );

        let mut header = [0; HEADER_LEN];
        header[..4].copy_from_slice(&((MAX_PAYLOAD + 1) as u32).to_le_bytes());
        let guard = crc32c(&header[..8]);
        header[8..].copy_from_slice(&guard.to_le_bytes());
        assert_eq!(decode(&header), Err(RecordError::TooLarge(oversized.len())));
    }
}
~~~

</details>

~~~bash
cargo test record
~~~

<!-- run: cargo test --quiet record 2>&1 | grep -q '4 passed' -->

~~~text
running 4 tests
test record::tests::a_view_borrows_only_one_payload ... ok
test record::tests::damage_in_header_and_payload_is_detected ... ok
test record::tests::every_incomplete_cut_is_detected ... ok
test record::tests::payload_cap_and_empty_records ... ok

test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 14 filtered out; finished in 0.00s
~~~

Each test pins down one promise of the format:

- `a_view_borrows_only_one_payload`: two frames back to back. The payload's address is inside `bytes`, as with `first_word` in lesson 02, so nothing was copied. The returned offset finds the second frame.
- `every_incomplete_cut_is_detected`: every way to cut a frame short (0 to 16 of its 17 bytes) gives `Incomplete`, never a panic and never a wrong payload.
- `damage_in_header_and_payload_is_detected`: one flipped bit in the length is caught by the header CRC, and one in the payload by the payload CRC. Each is flipped back before the next check.
- `payload_cap_and_empty_records`: an empty payload is a valid record. A payload over the cap is refused by the encoder. And a **well-formed** header claiming 1 MiB + 1 is refused by the decoder before anything is read. That last case is the "4 GiB allocation" attack from the top of the lesson.

### Step 5: Why `get` and not indexing

Indexing a slice past its end doesn't return an error: it panics. Create `drills/slicing.rs`, a decoder that trusts the length:

<!-- file: drills/slicing.rs -->
~~~rust
fn payload(input: &[u8], len: usize) -> &[u8] {
    &input[12..12 + len]
}

fn main() {
    let short = [0u8; 14];
    println!("{:?}", payload(&short, 5));
}
~~~

~~~bash
bash drills/run.sh drills/slicing.rs
~~~

<!-- run: bash drills/run.sh drills/slicing.rs 2>&1 | grep -qF 'range end index 17 out of range for slice of length 14' -->

~~~text
thread 'main' (64) panicked at drills/slicing.rs:2:11:
range end index 17 out of range for slice of length 14
~~~

Rust checks every index, so this can never read past the end of the buffer. In C it would read whatever memory came next. But a panic is still a crash, and a log reader that crashes on a short file is useless for exactly the case it exists to handle: the half-written last record. `get` turns "out of range" into a value, `None`, that `decode` reports as `Incomplete`. Use indexing only where the range is already proven to fit, as the `try_into().unwrap()` lines do.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

In the `job` frame from step 3, predict which error `decode` returns when you flip the lowest bit of byte 0 (the length), byte 4 (the stored payload CRC), byte 8 (the header CRC itself), and byte 12 (the payload). Then check by writing a test that flips each one.

<details>
<summary>Answers, from a real run</summary>

~~~text
flip length             -> Err(HeaderChecksum)
flip stored payload crc -> Err(HeaderChecksum)
flip header guard       -> Err(HeaderChecksum)
flip payload            -> Err(PayloadChecksum)
~~~

The first three are all caught by the header CRC, which covers the length and the stored payload CRC, and is itself compared against them. Only damage to the payload gets as far as the payload CRC. That's the design: a damaged length is never trusted, even if it happens to point somewhere plausible.

</details>

This proves the decoder tells complete, incomplete and damaged frames apart for any cut and any single flipped bit. It doesn't prove anything about files. Nothing has touched a disk yet, and whether a frame survives a crash depends on how it's written, which is lesson 07.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `known_check_value` fails, and so do the other checksum tests | The CRC differs from the standard: wrong polynomial, start value or final flip | Compare with the code: reflected polynomial `0x82F6_3B78`, start `!0`, finish with `!crc` |
| `copy_from_slice: source slice length (8) does not match destination slice length (4)` | Copying a `u64` (8 bytes) into a 4-byte field | Convert to `u32` first, after checking it fits |
| `range end index ... out of range for slice of length ...` | Indexing past the end of a short input | Use `.get(range)` and handle `None` |
| ``unresolved import `crate::crc` `` | `src/lib.rs` doesn't declare the module | Add `pub mod crc;` to `src/lib.rs` |
| A test sees `HeaderChecksum` where you expected `PayloadChecksum` | The flipped byte is inside the header (offsets 0 to 11) | Payload bytes start at offset 12 (`HEADER_LEN`) |
| Lengths read back wrong on another machine | Mixed byte orders | Use `to_le_bytes`/`from_le_bytes` everywhere |

Read more: [The Rust Programming Language](https://doc.rust-lang.org/book/), appendix [B Operators](https://doc.rust-lang.org/book/appendix-02-operators.html), and the [`u32` documentation](https://doc.rust-lang.org/std/primitive.u32.html) for `to_le_bytes`, `from_le_bytes` and `checked_*`.
