# 02 Borrow a frame from the input

> Module: Rust for systems · Time: ~6 h · Builds on: 01

## The problem

A network connection doesn't deliver messages. It delivers bytes, in whatever chunks the kernel has ready. One `read` might return three whole frames and half of a fourth. The next might return the other half and nothing else. A reader that assumes "one read, one frame" works perfectly in testing on loopback, and then breaks under load, when chunks stop lining up with frames.

There's a second, quieter cost. The simple way to hand each frame to the rest of the program is to copy its payload into a new `Vec`. On a data plane handling hundreds of thousands of frames a second, that's hundreds of thousands of allocations and copies, doing nothing but moving bytes that are already in memory.

In Core 06 you'll put `klog` frames on a socket between Go and Rust. This lesson builds the piece that reads them: a **cursor** that walks a buffer frame by frame, hands out each payload as a borrow of the buffer (no copy), and, when the buffer ends partway through a frame, leaves those bytes alone so the caller can add the next read to them.

## The mental model

~~~text
 caller's buffer (owned by the caller):
 ┌────────────┬─────────┬────────────┬────────┬─────────────┐
 │ header 12  │ "ready" │ header 12  │ "done" │ header 7 of │   ← the next read will
 └────────────┴─────────┴────────────┴────────┴─────────────┘     complete this one
               ▲ first   ▲            ▲ second ▲ remaining
               payload: a borrow       payload  (Ok(None): wait for more bytes)

 FrameCursor<'a> { remaining: &'a [u8] }
   holds a borrow of the caller's buffer, owns nothing, and only moves forward
   each payload it returns is &'a [u8]: valid for as long as the BUFFER, not the cursor
~~~

## The pattern

**Advance only past a complete, verified frame.** A cursor borrows the caller's bytes. On a complete frame it returns the payload as a borrow and moves past it. On an incomplete one it returns "not yet" and doesn't move, so the caller can append more bytes and try again. On a corrupt one it returns the error and doesn't move, so the caller can see exactly where the damage starts.

## Build it

### Step 1: A struct that holds a borrow

Core 04 lesson 05 noted that a struct can hold a borrow, with a lifetime on the struct itself. A cursor is exactly that. Before writing the real one, see the trap such a struct sets. Create `drills/cursor_tied.rs`, a cursor that hands out the input two bytes at a time:

<!-- file: drills/cursor_tied.rs -->
~~~rust
struct Cursor<'a> {
    rest: &'a [u8],
}

impl<'a> Cursor<'a> {
    fn next_pair(&mut self) -> Option<&[u8]> {
        if self.rest.len() < 2 {
            return None;
        }
        let (pair, rest) = self.rest.split_at(2);
        self.rest = rest;
        Some(pair)
    }
}

fn main() {
    let bytes = [1, 2, 3, 4];
    let mut cursor = Cursor { rest: &bytes };
    let first = cursor.next_pair().unwrap();
    let second = cursor.next_pair().unwrap();
    println!("{first:?} {second:?}");
}
~~~

- `struct Cursor<'a> { rest: &'a [u8] }` declares that a `Cursor` holds a borrow valid for some lifetime `'a`, so a `Cursor` can't outlive the bytes it points at.
- `impl<'a> Cursor<'a>` writes methods for a cursor with any lifetime `'a`.

~~~bash
bash drills/run.sh drills/cursor_tied.rs
~~~

<!-- run: bash drills/expect-error.sh drills/cursor_tied.rs E0499 -->

~~~text
error[E0499]: cannot borrow `cursor` as mutable more than once at a time
  --> drills/cursor_tied.rs:20:18
   |
19 |     let first = cursor.next_pair().unwrap();
   |                 ------ first mutable borrow occurs here
20 |     let second = cursor.next_pair().unwrap();
   |                  ^^^^^^ second mutable borrow occurs here
21 |     println!("{first:?} {second:?}");
   |                ----- first borrow later used here
~~~

The bytes are fine, so why does keeping `first` stop you calling `next_pair` again? Look at the signature: `fn next_pair(&mut self) -> Option<&[u8]>`. There's one input reference, `&mut self`, so lifetime elision ties the output to **it**. The compiler reads that as "the pair borrows from the cursor", so while `first` is alive, the cursor counts as mutably borrowed, and a second `&mut` call is refused (Core 04 lesson 02's rule 3).

But that's not true: the pair borrows from `bytes`, which the cursor only points at. Say so. Create `drills/cursor_input.rs`, identical except for the return type:

<!-- file: drills/cursor_input.rs -->
~~~rust
struct Cursor<'a> {
    rest: &'a [u8],
}

impl<'a> Cursor<'a> {
    fn next_pair(&mut self) -> Option<&'a [u8]> {
        if self.rest.len() < 2 {
            return None;
        }
        let (pair, rest) = self.rest.split_at(2);
        self.rest = rest;
        Some(pair)
    }
}

fn main() {
    let bytes = [1, 2, 3, 4];
    let mut cursor = Cursor { rest: &bytes };
    let first = cursor.next_pair().unwrap();
    let second = cursor.next_pair().unwrap();
    println!("{first:?} {second:?}");
}
~~~

~~~bash
bash drills/run.sh drills/cursor_input.rs
~~~

<!-- run: bash drills/run.sh drills/cursor_input.rs | grep -qxF '[1, 2] [3, 4]' -->

~~~text
[1, 2] [3, 4]
~~~

`-> Option<&'a [u8]>` says the result borrows from the **input** (`'a`), not from the cursor. Now any number of payloads can be alive at once, each valid as long as `bytes` is. Writing the lifetime that's really true, instead of the one elision guesses, is the whole skill here.

### Step 2: The frame cursor

Create `src/frame_cursor.rs`:

<!-- file: src/frame_cursor.rs -->
~~~rust
use crate::record::{self, RecordError};

pub struct FrameCursor<'a> {
    remaining: &'a [u8],
}

impl<'a> FrameCursor<'a> {
    pub fn new(input: &'a [u8]) -> Self {
        Self { remaining: input }
    }

    pub fn next_frame(&mut self) -> Result<Option<&'a [u8]>, RecordError> {
        match record::decode(self.remaining) {
            Ok((payload, used)) => {
                self.remaining = &self.remaining[used..];
                Ok(Some(payload))
            }
            Err(RecordError::Incomplete) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn remaining(&self) -> &'a [u8] {
        self.remaining
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(payload: &[u8]) -> Vec<u8> {
        let mut bytes = record::encode_header(payload).unwrap().to_vec();
        bytes.extend_from_slice(payload);
        bytes
    }

    #[test]
    fn reads_multiple_frames_without_copying_the_payloads() {
        let mut bytes = frame(b"ready");
        bytes.extend(frame(b"done"));
        let mut cursor = FrameCursor::new(&bytes);
        let first = cursor.next_frame().unwrap().unwrap();
        let second = cursor.next_frame().unwrap().unwrap();
        assert_eq!((first, second), (b"ready".as_slice(), b"done".as_slice()));
        assert_eq!(first.as_ptr(), bytes[record::HEADER_LEN..].as_ptr());
        assert!(cursor.next_frame().unwrap().is_none());
    }

    #[test]
    fn preserves_incomplete_or_corrupt_input() {
        let mut bytes = frame(b"payload");
        for cut in 0..bytes.len() {
            let mut cursor = FrameCursor::new(&bytes[..cut]);
            assert_eq!(cursor.next_frame(), Ok(None));
            assert_eq!(cursor.remaining(), &bytes[..cut]);
        }
        bytes[0] ^= 1;
        let mut cursor = FrameCursor::new(&bytes);
        assert_eq!(cursor.next_frame(), Err(RecordError::HeaderChecksum));
        assert_eq!(cursor.remaining(), bytes);
    }
}
~~~

Register the module in `src/lib.rs`:

<!-- append: src/lib.rs -->
~~~rust
pub mod frame_cursor;
~~~

- `next_frame` returns `Result<Option<&'a [u8]>, RecordError>`, which spells out three outcomes: `Ok(Some(payload))`, a frame; `Ok(None)`, not enough bytes yet; and `Err(error)`, a damaged frame.
- It reuses Core 04's `record::decode`, which already tells `Incomplete` apart from damage. The cursor only turns `Incomplete` into "not yet".
- `self.remaining` changes in exactly one place: after a successful decode, `&self.remaining[used..]` moves past the frame. On `Ok(None)` and on `Err` it stays where it was. That's the pattern.
- `remaining()` lets the caller see what's left, both to keep a partial frame for the next read and to report where damage starts.

### Step 3: Prove it borrows, and never skips bytes

~~~bash
cargo test frame_cursor --lib
~~~

<!-- run: cargo test --quiet frame_cursor::tests --lib -->

~~~text
running 2 tests
test frame_cursor::tests::preserves_incomplete_or_corrupt_input ... ok
test frame_cursor::tests::reads_multiple_frames_without_copying_the_payloads ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 18 filtered out; finished in 0.00s
~~~

- `reads_multiple_frames_without_copying_the_payloads` holds `first` and `second` at the same time, which only works because of step 1's `'a`. Then it checks that `first.as_ptr()` is the address 12 bytes into `bytes`: the payload **is** part of the buffer. The `.as_slice()` calls turn the byte-string literals into slices, so the pair of results can be compared in one `assert_eq!`.
- `preserves_incomplete_or_corrupt_input` cuts one frame at every length and checks the cursor says `Ok(None)` **and** hasn't moved. Then it damages the header and checks for the error, again without moving.

### Step 4: Feed it partial reads

The cursor handles one buffer. A real reader keeps a buffer, appends each read to it, takes out every complete frame, and keeps the rest. Here's that loop on its own, with a tiny made-up format (a length byte, then the payload) so it runs anywhere. Create `drills/chunks.rs`:

<!-- file: drills/chunks.rs -->
~~~rust
// A tiny format for this drill: one length byte, then that many payload bytes.
fn parse(buffer: &[u8]) -> Option<(&[u8], usize)> {
    let len = *buffer.first()? as usize;
    let payload = buffer.get(1..1 + len)?;
    Some((payload, 1 + len))
}

fn main() {
    let stream = [3, b'a', b'b', b'c', 2, b'h', b'i', 4, b'j', b'o', b'b', b's'];
    let mut buffer = Vec::new();
    for chunk in stream.chunks(5) {
        buffer.extend_from_slice(chunk);
        println!("read {} bytes, buffer holds {}", chunk.len(), buffer.len());
        let mut used = 0;
        while let Some((payload, n)) = parse(&buffer[used..]) {
            println!("  frame {:?}", String::from_utf8_lossy(payload));
            used += n;
        }
        buffer.drain(..used);
        println!("  kept {} bytes for the next read", buffer.len());
    }
}
~~~

- `stream.chunks(5)` pretends the stream arrives five bytes at a time, as a socket might deliver it.
- `while let Some(...) = ...` loops for as long as the pattern matches: here, while there's another complete frame.
- `buffer.drain(..used)` removes the bytes of the frames already handled from the front of the buffer, keeping the partial frame at the end.

~~~bash
bash drills/run.sh drills/chunks.rs
~~~

<!-- run: bash drills/run.sh drills/chunks.rs | grep -qx '  frame "jobs"' -->

~~~text
read 5 bytes, buffer holds 5
  frame "abc"
  kept 1 bytes for the next read
read 5 bytes, buffer holds 6
  frame "hi"
  kept 3 bytes for the next read
read 2 bytes, buffer holds 5
  frame "jobs"
  kept 0 bytes for the next read
~~~

The first read held one whole frame and the first byte of the next. That byte was kept, and the second read completed `hi`. No chunk lined up with a frame, and every frame came out whole.

Notice the order inside the loop: every `payload` is used (printed) **before** `buffer.drain` runs. `drain` changes the buffer, and a payload is a borrow of it, so lesson 02 of Core 04 applies. Try draining each frame's bytes inside the `while let`, **before** printing its payload, and the compiler refuses with E0502, "cannot borrow `buffer` as mutable because it is also borrowed as immutable": the payload would be pointing into bytes that just moved. The same rule holds with the real cursor: finish with the payloads (or copy the ones you need to keep) before you compact or grow the buffer. In a real reader, also **cap** the buffer. A peer that sends a header and then nothing would otherwise make it wait, holding memory, forever. Core 06 adds that limit.

Run the lesson's checks:

~~~bash
cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet
~~~

<!-- run: cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings && cargo test --quiet -->

## Check it

1. A caller does `let p = cursor.next_frame()?.unwrap(); bytes.push(0);` and then uses `p`. What does the compiler say, and what could go wrong at run time if it didn't?
2. A peer sends one byte at a time. How many times is `next_frame` called for one 17-byte frame, and how many times does it return `Ok(None)`?
3. Why does `next_frame` leave `remaining` unchanged on a checksum error, instead of skipping ahead?

<details>
<summary>Answers</summary>

1. It refuses (E0502): `bytes` can't be changed while `p` borrows it. If it allowed it, `push` could move the vector's buffer to a bigger allocation, and `p` would point at freed memory.
2. If the caller tries after every byte, 17 times, and 16 of them return `Ok(None)`. That's why real readers read bigger chunks, and why the header is checked before the payload is waited for.
3. After damage, there's no trustworthy length, so "the next frame" can't be found. Not moving lets the caller report the exact offset and stop. Skipping would mean guessing, and maybe treating garbage as frames.

</details>

This proves the cursor returns every complete frame without copying, and never moves past bytes it couldn't verify. It doesn't decide **how much** to buffer, or what to do with a peer that stalls. Those are network questions, in Core 06.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `cannot borrow cursor as mutable more than once at a time` when holding two payloads | The return type borrows from `&mut self` (elision) | Return `&'a [u8]`, the input's lifetime |
| `cannot borrow ... as mutable because it is also borrowed as immutable` at `drain`, `push` or `extend` | A payload borrow is still in use | Finish with the payloads, or copy them out, before changing the buffer |
| The same partial bytes come back over and over | The caller retries without reading more | Read more bytes, or report a truncated stream at end of file |
| Frames are missing after a damaged one | The caller skipped past an error | Stop at the error; the bytes after it can't be trusted to line up |
| Memory grows while a peer is idle | Unbounded buffering of a partial frame | Cap the buffer (Core 06) |

Read more: [The Rust Programming Language](https://doc.rust-lang.org/book/), chapter [10.3](https://doc.rust-lang.org/book/ch10-03-lifetime-syntax.html), section "Lifetime annotations in struct definitions".
