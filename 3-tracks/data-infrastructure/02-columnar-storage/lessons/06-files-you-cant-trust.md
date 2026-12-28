# 06 Files you can't trust

## The problem

One program has written your files, and the same program has read them. That hides two kinds of mistakes.

The first: writer and reader can be wrong *together*, and all tests pass. A format that only one program understands is not a format yet.

The second: sooner or later a file comes from somewhere else. A customer uploads one. A machine writes half of one. Somebody makes one on purpose. Reading a file means doing what it says: "take 4 billion values", "go to byte 9,000,000,000". How often does your reader ask back?

## The mental model

- **A format is its description**, not your program. Someone who has only the description must be able to write a reader.
- **A checksum finds accidents, not attacks.** It says that the bytes are the ones that were written. Whoever writes a nasty file calculates a fine checksum for it.
- **Every number from a file is a claim.** It may be used as a size, a position, or an index only after a check against something you know: how long the file is, how many rows were promised, or a limit that you set.
- **A hostile file may cost an error, and nothing else.** No crash, no gigabytes, no endless loop, and no wrong answer. In a server that runs many queries, one bad file must not end the others.

## The pattern

Describe the format, limits included. Check claims where they're read. Then let a program make thousands of bad files, because you won't think of all of them.

## Build it

### Step 1. Write it down

Create `FORMAT.md` in the lab. Everything in it is a decision that you've made in the last four lessons:

<!-- file: FORMAT.md -->
~~~~markdown
# COL1, the format of a `.col` file

All numbers are little-endian. *Text* means: length (u32), then that many bytes of UTF-8. CRC means CRC-32 (IEEE), as in zip and gzip.

    "COL1" | chunks | footer | length of the footer (u32) | CRC of the footer (u32) | "COL1"

**Footer:** number of columns (u32), and for each: name (text), type (u8: 0 int, 1 float, 2 text). Then the number of row groups (u32), and for each: rows (u32), and for each column: offset (u64), length (u32), CRC (u32), low (value), high (value), length of the Bloom filter (u32).
A *value* is a kind (u8) and its content: 0 nothing, 1 int (i64), 2 float (f64), 3 text. Low and high may be missing. No value in the chunk is smaller than low, or larger than high.

**Chunk:** nulls (u8). If it's 1, one bit for each row follows, lowest bit first, 1 for a known value. Then the known values, by type:

- float: f64 each.
- int: *ints*.
- text: 0, the lengths as *ints*, and all bytes. Or 4, the number of different texts (u32), their lengths as *ints*, their bytes, and for each value the number of its text as *ints*.

**Ints:** how (u8), and then

- 0 plain: i64 each.
- 1 packed: low (i64), width (u8), and value - low in `width` bits each. Bit 0 of value 0 is the lowest bit of the first byte.
- 2 delta: first (i64), low (i64), width (u8), and each difference to the value before it, minus low, packed. There's one difference less than values.
- 3 runs: number of runs (u32), the value of each as *ints*, the length of each as *ints*. These two are never runs themselves.

**Bloom filter:** directly after its chunk. See `skip.rs`. A reader may ignore it.

**Limits:** at most 1,048,576 rows in a group. Width is at most 56. A run is at least 1 long.
~~~~

The limits are new. You'll see in a moment why a format needs them.

### Step 2. A second reader

Now put the Rust code away, and write a reader from this page. We do it in Python, which gets you something else, too: Arrow. It's the format in memory that most data tools share. What you give to Arrow, DuckDB can query.

<!-- file: pyproject.toml -->
~~~toml
[project]
name = "table-lab"
version = "0.1.0"
requires-python = ">=3.14"
dependencies = ["duckdb==2.0.1", "numpy>=2.3", "pyarrow==27.0.0"]

[tool.uv]
package = false
~~~

<!-- file: py/colfile.py -->
~~~python
"""Reads .col files. Written from FORMAT.md, without looking at the Rust code."""
import struct
import zlib

import numpy as np
import pyarrow as pa


class Take:
    def __init__(self, data):
        self.data, self.at = memoryview(data), 0

    def bytes(self, n):
        if n < 0 or self.at + n > len(self.data):
            raise ValueError(f"{n} bytes wanted, {len(self.data) - self.at} left")
        self.at += n
        return self.data[self.at - n : self.at]

    def number(self, form):
        return struct.unpack("<" + form, self.bytes(struct.calcsize("<" + form)))[0]

    def text(self):
        return str(self.bytes(self.number("I")), "utf-8")

    def value(self):
        kind = self.number("B")
        return None if kind == 0 else self.text() if kind == 3 else self.number({1: "q", 2: "d"}[kind])


def unpack(take, n, width):
    if width > 56:
        raise ValueError(f"a width of {width} bits")
    data = np.frombuffer(bytes(take.bytes((n * width + 7) // 8)) + bytes(8), np.uint8)
    bits = np.arange(n, dtype=np.int64) * width
    window = np.zeros(n, np.uint64)
    for k in range(8):
        window |= data[(bits >> 3) + k].astype(np.uint64) << np.uint64(8 * k)
    return (window >> (bits & 7).astype(np.uint64) & np.uint64((1 << width) - 1)).astype(np.int64)


def ints(take, n):
    how = take.number("B")
    if how == 0:
        return np.frombuffer(take.bytes(8 * n), "<i8")
    if how == 1:
        low, width = take.number("q"), take.number("B")
        return unpack(take, n, width) + low
    if how == 2:
        first, low, width = take.number("q"), take.number("q"), take.number("B")
        return np.cumsum(np.concatenate([[first], unpack(take, n - 1, width) + low])) if n else np.zeros(0, np.int64)
    if how == 3:
        runs = take.number("I")
        values, lengths = ints(take, runs), ints(take, runs)
        if lengths.sum() != n:
            raise ValueError(f"runs of {lengths.sum()} values in a column of {n}")
        return np.repeat(values, lengths)
    raise ValueError(f"ints written in the unknown way {how}")


def plain_texts(take, n):
    ends = np.concatenate([[0], np.cumsum(ints(take, n))]).astype(np.int32)
    return pa.StringArray.from_buffers(n, pa.py_buffer(ends), pa.py_buffer(bytes(take.bytes(int(ends[-1])))))


def column(kind, rows, data):
    take = Take(data)
    valid = np.ones(rows, bool)
    if take.number("B"):
        valid = np.unpackbits(np.frombuffer(take.bytes((rows + 7) // 8), np.uint8), bitorder="little")[:rows].astype(bool)
    known = int(valid.sum())
    place = np.cumsum(valid) - 1  # the number of the known value that belongs to each row
    if kind == 2 and take.number("B") == 4:
        different = plain_texts(take, take.number("I"))
        codes = ints(take, known)
        return pa.DictionaryArray.from_arrays(pa.array(codes[place] if known else place, pa.int32(), mask=~valid), different)
    if kind == 2:
        return plain_texts(take, known).take(pa.array(place, mask=~valid))
    values = ints(take, known) if kind == 0 else np.frombuffer(take.bytes(8 * known), "<f8")
    return pa.array(values[place] if known else place, pa.int64() if kind == 0 else pa.float64(), mask=~valid)


class File:
    def __init__(self, path):
        self.file = open(path, "rb")
        self.file.seek(-12, 2)
        end = self.file.tell()
        length, crc, magic = struct.unpack("<II4s", self.file.read(12))
        self.file.seek(end - length)
        take = Take(self.file.read(length))
        if magic != b"COL1" or zlib.crc32(take.data) != crc:
            raise ValueError("not a COL1 file, or a damaged one")
        self.schema = [(take.text(), take.number("B")) for _ in range(take.number("I"))]
        self.groups = [(take.number("I"), [self.chunk(take) for _ in self.schema]) for _ in range(take.number("I"))]

    @staticmethod
    def chunk(take):
        return {"offset": take.number("Q"), "length": take.number("I"), "crc": take.number("I"), "low": take.value(), "high": take.value(), "bloom": take.number("I")}

    def read(self, group, name):
        rows, chunks = self.groups[group]
        at = [n for n, _ in self.schema].index(name)
        self.file.seek(chunks[at]["offset"])
        data = self.file.read(chunks[at]["length"])
        if zlib.crc32(data) != chunks[at]["crc"]:
            raise ValueError(f"group {group}, column {name}: damaged")
        return column(self.schema[at][1], rows, data)

    def table(self, names=None):
        texts = pa.dictionary(pa.int32(), pa.string())  # one group may have a dictionary, and the next one not
        types = {name: (pa.int64(), pa.float64(), texts)[kind] for name, kind in self.schema if not names or name in names}
        fit = lambda values: values.dictionary_encode() if values.type == pa.string() else values
        parts = [pa.table({name: fit(self.read(g, name)) for name in types}) for g in range(len(self.groups))]
        return pa.concat_tables([pa.schema(types.items()).empty_table(), *parts]).unify_dictionaries()
~~~

There's no Python loop over values. `unpack` does what your Rust does, eight bytes around each value, but with whole arrays at once. And a dictionary stays a dictionary: Arrow has the same idea.

And a small program that asks DuckDB:

<!-- file: py/ask.py -->
~~~python
"""Asks DuckDB about a .col file: ask.py FILE SQL. The table is called events."""
import sys

import duckdb

import colfile

events = colfile.File(sys.argv[1]).table()
events.validate(full=True)
print(duckdb.sql(sys.argv[2]))
~~~

Do the two readers agree? Ask DuckDB something about the file, with nothing between them but your 100 lines, and compare one number with the Rust tool:

<!-- run: uv sync -q && uv run -q python py/ask.py data/events.col "SELECT sum(units) FROM events" && cargo build -q --release && target/release/col sum data/events.col units && uv run -q python py/ask.py data/events.col "SELECT tenant, count(*) AS jobs, sum(units) AS units FROM events WHERE type = 'finished' GROUP BY ALL ORDER BY units DESC LIMIT 3" -->

~~~bash
uv sync -q
uv run -q python py/ask.py data/events.col "SELECT sum(units) FROM events"
cargo build -q --release && target/release/col sum data/events.col units
uv run -q python py/ask.py data/events.col "SELECT tenant, count(*) AS jobs, sum(units) AS units FROM events WHERE type = 'finished' GROUP BY ALL ORDER BY units DESC LIMIT 3"
~~~

~~~text
$ uv sync -q
$ uv run -q python py/ask.py data/events.col "SELECT sum(units) FROM events"
┌────────────┐
│ sum(units) │
│   int128   │
├────────────┤
│  151066320 │
└────────────┘

$ cargo build -q --release && target/release/col sum data/events.col units
151066320
$ uv run -q python py/ask.py data/events.col "SELECT tenant, count(*) AS jobs, sum(units) AS units FROM events WHERE type = 'finished' GROUP BY ALL ORDER BY units DESC LIMIT 3"
┌────────────┬────────┬──────────┐
│   tenant   │  jobs  │  units   │
│  varchar   │ int64  │  int128  │
├────────────┼────────┼──────────┤
│ tenant-000 │ 546228 │ 25803641 │
│ tenant-001 │ 142108 │  6661256 │
│ tenant-002 │  99786 │  4705534 │
└────────────┴────────┴──────────┘
~~~

A database from another team reads your file format. That's what the page is worth.

### Step 3. A machine that makes bad files

Before you go on, look through `take_ints` in `encode.rs`, and note each place where a number from the file is used without a question. How many do you find?

The test takes good chunks, changes a few bytes, and reads them. Three outcomes are fine: an error, the right column, or a wrong column of the right length. (Whoever makes the file may put any values into it.) A panic isn't fine, and neither is a request for a huge amount of memory. Create `colfile/tests/hostile.rs`:

<!-- file: colfile/tests/hostile.rs -->
~~~rust
//! Files that somebody made to hurt us. Every checksum in them is right, since a checksum can be calculated by anybody.
use colfile::column::{Column, Texts, Type, Values};
use colfile::data::mix;
use colfile::encode::{decode, encode};
use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::BTreeMap;
use std::sync::Mutex;

const MOST: usize = 256 << 20;

/// Passes everything on, but refuses to give out more than 256 MB at once.
struct Limited;

unsafe impl GlobalAlloc for Limited {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.size() > MOST { std::ptr::null_mut() } else { unsafe { System.alloc(layout) } }
    }
    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        unsafe { System.dealloc(at, layout) }
    }
}

#[global_allocator]
static MEMORY: Limited = Limited;

static PANICS: Mutex<BTreeMap<String, u32>> = Mutex::new(BTreeMap::new());

/// Columns that together use every encoding.
fn samples() -> Vec<Column> {
    let texts = |f: fn(u64) -> String| Column::new(Values::Text((0..300).map(f).collect::<Vec<_>>().iter().map(String::as_str).collect::<Texts>()));
    vec![
        Column::ints((0..300).map(|i| Some(mix(i) as i64))),
        Column::ints((0..300).map(|i| (i % 7 > 0).then_some(mix(i) as i64 % 1000))),
        Column::ints((0..300).map(|i| Some(i * 1_000_000 + mix(i as u64) as i64 % 50))),
        Column::ints((0..300).map(|i| Some(i / 40))),
        Column::new(Values::Float((0..300).map(|i| i as f64 / 3.0).collect())),
        texts(|i| format!("größe-{}", mix(i))),
        texts(|i| format!("größe-{}", mix(i) % 5)),
    ]
}

/// Changes one to three places. Extreme numbers find more than random ones.
fn damage(bytes: &mut Vec<u8>, seed: u64) {
    for change in 0..=mix(seed) % 3 {
        let dice = |k: u64| mix(mix(seed + change * 7919) + k);
        let at = if dice(0) % 2 == 0 { dice(1) as usize % bytes.len().min(40) } else { dice(1) as usize % bytes.len() };
        let new = match dice(2) % 8 {
            0 => vec![0],
            1 => vec![1],
            2 => vec![3],
            3 => vec![57 + dice(3) as u8 % 8],
            4 => vec![0xFF; 4],
            5 => vec![0xFF; 8],
            6 => vec![0, 0, 0, 0x80],
            _ => vec![dice(3) as u8],
        };
        bytes.splice(at..(at + new.len()).min(bytes.len()), new);
    }
    if mix(seed + 1).is_multiple_of(10) {
        bytes.truncate(mix(seed + 2) as usize % bytes.len() + 1);
    }
}

#[test]
fn a_hostile_chunk_is_an_error_or_a_column() {
    std::panic::set_hook(Box::new(|info| {
        let (at, what) = (info.location().unwrap(), info.payload_as_str().unwrap_or("?"));
        let what = what.split(|c: char| c.is_ascii_digit() || c == '\n').next().unwrap(); // the same panic with other numbers counts as one
        *PANICS.lock().unwrap().entry(format!("{}:{}: {what}", at.file(), at.line())).or_default() += 1;
    }));
    let good: Vec<(Type, Vec<u8>)> = samples().iter().map(|c| (c.kind(), encode(c))).collect();
    for seed in 0..100_000u64 {
        let (kind, mut bytes) = good[seed as usize % good.len()].clone();
        damage(&mut bytes, seed);
        let _ = std::panic::catch_unwind(|| {
            if let Ok(column) = decode(kind, 300, &bytes) {
                assert_eq!(column.len(), 300, "rows");
                (0..300).for_each(|i| { std::hint::black_box(column.get(i)); });
            }
        });
    }
    let _ = std::panic::take_hook();
    let panics = PANICS.lock().unwrap();
    panics.iter().for_each(|(what, times)| println!("{times:6} x {what}"));
    assert!(panics.is_empty(), "{} different panics", panics.len());
}
~~~

- **The allocator** stands between the program and the system, and refuses more than 256 MB at once. Without it, a laptop with enough memory would hide the problem.
- **`damage`** likes extreme numbers, and likes the first 40 bytes, because that's where the counts are.

~~~bash
cargo test -q --test hostile 2>&1 | grep -E '^memory|signal'
~~~

~~~text
$ cargo test -q --test hostile 2>&1 | grep -E '^memory|signal'
memory allocation of 17179869184 bytes failed
  process didn't exit successfully: `/home/ada/table-lab/target/debug/build/colfile/ef1c86f8def9f51b/out/hostile-ef1c86f8def9f51b --quiet` (signal: 6, SIGABRT: process abort signal)
~~~

<!-- run: ! cargo test -q --test hostile -->

16 GB, for a chunk of a few hundred bytes. And that's not a panic: Rust **ends the process** if there's no memory. In a server, all other queries die with it.

It comes from the runs. Their number is a `u32` from the file, and `Vec::with_capacity` believes it. A column of `n` values can't have more than `n` runs. And there's more here: a run's length may be negative or enormous, and runs inside runs could go on until the stack is full:

<!-- edit: colfile/src/encode.rs -->
~~~rust
            let runs = from.u32()? as usize;
            let (each, lengths) = (take_ints(from, runs)?, take_ints(from, runs)?);
            each.iter().zip(&lengths).for_each(|(&v, &length)| values.extend(std::iter::repeat_n(v, length as usize)));
~~~
~~~rust
            let runs = from.u32()? as usize;
            if runs > n {
                return Err(bad(format!("{runs} runs for {n} values")));
            }
            let mut part = || if from.0.first() == Some(&how) { Err(bad("runs inside runs")) } else { take_ints(from, runs) };
            for (value, length) in part()?.into_iter().zip(part()?) {
                let fits = usize::try_from(length).is_ok_and(|length| length <= n - values.len());
                if !fits {
                    return Err(bad(format!("a run of {length} doesn't fit into {n} values")));
                }
                values.extend(std::iter::repeat_n(value, length as usize));
            }
~~~

~~~bash
cargo test -q --test hostile 2>&1 | grep -E '^memory|signal'
~~~

~~~text
$ cargo test -q --test hostile 2>&1 | grep -E '^memory|signal'
memory allocation of 34359736360 bytes failed
  process didn't exit successfully: `/home/ada/table-lab/target/debug/build/colfile/ef1c86f8def9f51b/out/hostile-ef1c86f8def9f51b --quiet` (signal: 6, SIGABRT: process abort signal)
~~~

<!-- run: ! cargo test -q --test hostile -->

Another one, twice as large. The size of a dictionary is also a claim:

<!-- edit: colfile/src/encode.rs -->
~~~rust
            let count = from.u32()? as usize;
            let different
~~~
~~~rust
            let count = from.u32()? as usize;
            if count > n {
                return Err(bad(format!("{count} different texts in {n} rows")));
            }
            let different
~~~

~~~bash
cargo test -q --test hostile 2>&1 | grep -E ' x '
~~~

~~~text
$ cargo test -q --test hostile 2>&1 | grep -E ' x '
  1592 x colfile/src/column.rs:24: index out of bounds: the len is
   568 x colfile/src/column.rs:25: end byte index
   307 x colfile/src/column.rs:25: index out of bounds: the len is
  1182 x colfile/src/encode.rs:219: attempt to add with overflow
   661 x colfile/src/pack.rs:33: attempt to shift left with overflow
  1230 x colfile/tests/hostile.rs:77: assertion `left == right` failed: rows
~~~

<!-- run: ! cargo test -q --test hostile -->

Now the test lives long enough to make a list. Compare it with your own from before. Take each one, and say what the file claimed:

- **A text ends in the middle of a letter.** `ö` is two bytes. All bytes together are fine UTF-8, but one length points between the two. Note *where* it panics: not in the decoder, but in `get`, much later, in the code of someone who trusted the column.
- **An index out of bounds.** Text number 5, in a dictionary of 5.
- **An addition that overflows.** The lengths add up to more than 4 GB. This panics only in a debug build. With `--release` it silently wraps around.
- **A shift that overflows.** A width of 64 bits or more. Widths from 57 to 63 are worse: they give wrong numbers without any panic.
- **`rows`.** The runs were shorter than the column, and nobody noticed. The next columns' values would stand beside the wrong rows.

<!-- edit: colfile/src/encode.rs -->
~~~rust
            unpack(from.bytes(bytes_for(n, width))?, n, width, |v| values.push(low.wrapping_add(v as i64)));
~~~
~~~rust
            unpack(from.bytes(bytes_for(n, narrow(width)?))?, n, width, |v| values.push(low.wrapping_add(v as i64)));
~~~

<!-- edit: colfile/src/encode.rs -->
~~~rust
            unpack(from.bytes(bytes_for(steps, width))?, steps, width, |d| {
~~~
~~~rust
            unpack(from.bytes(bytes_for(steps, narrow(width)?))?, steps, width, |d| {
~~~

<!-- edit: colfile/src/encode.rs -->
~~~rust
        _ => return Err(bad(format!("numbers written in the unknown way {how}"))),
    }
    Ok(values)
}
~~~
~~~rust
        _ => return Err(bad(format!("numbers written in the unknown way {how}"))),
    }
    if values.len() != n {
        return Err(bad(format!("{} values instead of {n}", values.len())));
    }
    Ok(values)
}

fn narrow(width: u32) -> Result<u32> {
    if width <= WIDEST { Ok(width) } else { Err(bad(format!("a width of {width} bits"))) }
}
~~~

<!-- edit: colfile/src/encode.rs -->
~~~rust
            Ok(take_ints(from, n)?.into_iter().map(|code| different.get(code as usize)).collect())
~~~
~~~rust
            let codes = take_ints(from, n)?;
            match codes.iter().find(|&&code| code < 0 || code >= count as i64) {
                Some(code) => Err(bad(format!("text number {code} of {count}"))),
                None => Ok(codes.into_iter().map(|code| different.get(code as usize)).collect()),
            }
~~~

<!-- edit: colfile/src/encode.rs -->
~~~rust
    let mut end = 0;
    let ends: Vec<u32> = take_ints(from, n)?.into_iter().map(|length| { end += length as u32; end }).collect();
    let all = std::str::from_utf8(from.bytes(end as usize)?).map_err(|_| bad("a text isn't UTF-8"))?.to_string();
    Ok(Texts { ends, all })
~~~
~~~rust
    let (mut end, mut ends) = (0u32, Vec::with_capacity(n));
    for length in take_ints(from, n)? {
        end = u32::try_from(length).ok().and_then(|length| end.checked_add(length)).ok_or_else(|| bad(format!("a text of {length} bytes")))?;
        ends.push(end);
    }
    let all = std::str::from_utf8(from.bytes(end as usize)?).map_err(|_| bad("a text isn't UTF-8"))?.to_string();
    if ends.iter().any(|&end| !all.is_char_boundary(end as usize)) {
        return Err(bad("a text ends inside a letter"));
    }
    Ok(Texts { ends, all })
~~~

One more hole is left, and this test can't see it, because it always asks for 300 rows. Think: a column where all values are equal has a width of 0. How many bytes do four billion of them take? *None.* No check against the length of the file can help, and here a dictionary makes it a real attack: four billion copies of one long text. So the number of rows needs a **limit**, and that's why `FORMAT.md` has one. A file that's harmless to store and enormous to read is called a *decompression bomb*.

The dictionary is still dangerous inside the limit: a million rows of one 4 kB text are 4 GB. Count before you copy:

<!-- edit: colfile/src/encode.rs -->
~~~rust
                None => Ok(codes.into_iter().map(|code| different.get(code as usize)).collect()),
~~~
~~~rust
                None if codes.iter().map(|&code| different.get(code as usize).len()).sum::<usize>() > MOST_TEXT => Err(bad("too much text in one column")),
                None => Ok(codes.into_iter().map(|code| different.get(code as usize)).collect()),
~~~

<!-- edit: colfile/src/encode.rs -->
~~~rust
pub fn encode(column: &Column) -> Vec<u8> {
~~~
~~~rust
pub const MOST_ROWS: usize = 1 << 20; // in a group
pub const MOST_TEXT: usize = 256 << 20; // bytes, in one column of a group

pub fn encode(column: &Column) -> Vec<u8> {
~~~

<!-- edit: colfile/src/encode.rs -->
~~~rust
    let mut from = Take(bytes);
    let valid = match from.u8()? {
~~~
~~~rust
    if rows > MOST_ROWS {
        return Err(bad(format!("{rows} rows in a group")));
    }
    let mut from = Take(bytes);
    let valid = match from.u8()? {
~~~

### Step 4. The footer

The footer has claims as well: a chunk at byte 9 billion, with a length of 4 GB. They can all be checked when the file is opened, because then you know its size. In `file.rs`:

<!-- edit: colfile/src/file.rs -->
~~~rust
        Ok(Reader { source: Box::new(source), footer: Footer::from_bytes(&bytes)? })
~~~
~~~rust
        let footer = Footer::from_bytes(&bytes)?;
        for chunk in footer.groups.iter().flat_map(|group| &group.chunks) {
            let end = chunk.offset.checked_add(chunk.length as u64 + chunk.bloom as u64);
            if end.is_none_or(|end| end > start) {
                return Err(bad("a chunk reaches past the end"));
            }
        }
        Ok(Reader { source: Box::new(source), footer })
~~~

The writer must keep the limits too, or it makes files that nobody can read:

<!-- edit: colfile/src/file.rs -->
~~~rust
        assert!(columns.iter().all(|c| c.len() == columns[0].len()), "columns of different lengths");
~~~
~~~rust
        assert!(columns.iter().all(|c| c.len() == columns[0].len()), "columns of different lengths");
        assert!(columns[0].len() <= MOST_ROWS, "too many rows for one group");
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
use crate::encode::{decode, encode};
~~~
~~~rust
use crate::encode::{MOST_ROWS, decode, encode};
~~~

And a test that damages the footer, and then seals it with a right checksum:

<!-- append: colfile/tests/hostile.rs -->
~~~rust
#[test]
fn a_hostile_footer_is_an_error_or_a_file() {
    let (columns, names) = (samples(), ["a", "b", "c", "d", "e", "f", "g"]);
    let schema: Vec<_> = names.into_iter().zip(columns.iter().map(Column::kind)).collect();
    let mut writer = Writer::new(vec![], &schema).unwrap().bloom("a").bloom("g");
    writer.write(&columns).unwrap();
    writer.write(&columns).unwrap();
    let good = writer.finish().unwrap();
    let body = good.len() - 12 - u32::from_le_bytes(good[good.len() - 12..][..4].try_into().unwrap()) as usize;
    let mut opened = 0;
    for seed in 0..50_000 {
        let mut footer = good[body..good.len() - 12].to_vec();
        damage(&mut footer, seed);
        let end = [(footer.len() as u32).to_le_bytes(), crc32fast::hash(&footer).to_le_bytes(), *b"COL1"].concat();
        let Ok(reader) = Reader::open([&good[..body], &footer, &end].concat()) else { continue };
        opened += 1;
        for group in 0..reader.footer.groups.len() {
            for column in 0..reader.footer.schema.len() {
                let _ = reader.may_equal(group, column, &Value::Int(7));
                let _ = reader.read(group, column);
            }
        }
    }
    assert!(opened > 1_000, "only {opened} files could be opened, so this tests little");
}
~~~

<!-- edit: colfile/tests/hostile.rs -->
~~~rust
use colfile::column::{Column, Texts, Type, Values};
use colfile::data::mix;
use colfile::encode::{decode, encode};
~~~
~~~rust
use colfile::column::{Column, Texts, Type, Value, Values};
use colfile::data::mix;
use colfile::encode::{decode, encode};
use colfile::file::{Reader, Writer};
~~~

The last line of the test matters. A fuzz test whose files are all refused at the door is green, and tests nothing.

<!-- run: set -o pipefail && cargo test -q --test hostile 2>&1 | grep 'test result' -->

~~~bash
cargo test -q --test hostile 2>&1 | grep 'test result'
~~~

~~~text
$ cargo test -q --test hostile 2>&1 | grep 'test result'
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.06s
~~~

150,000 bad inputs, and not one crash. That doesn't prove there's no such file. A real fuzzer, like `cargo-fuzz`, watches which lines of your program run, and looks for inputs that reach new ones. It's in the [exercises](../exercises.md).

## Break it

A green test may be blind. Take away one of the checks, and see whether the test finds out. Try the one for letters:

<!-- run: cp colfile/src/encode.rs /tmp/encode.rs && sed -i 's/if ends.iter().any(|&end| !all.is_char_boundary(end as usize))/if false/' colfile/src/encode.rs && ! cargo test -q --test hostile > /tmp/hostile.txt 2>&1 && grep ' x ' /tmp/hostile.txt && cp /tmp/encode.rs colfile/src/encode.rs -->

~~~bash
cp colfile/src/encode.rs /tmp/encode.rs
sed -i 's/if ends.iter().any(|&end| !all.is_char_boundary(end as usize))/if false/' colfile/src/encode.rs
! cargo test -q --test hostile > /tmp/hostile.txt 2>&1
grep ' x ' /tmp/hostile.txt
cp /tmp/encode.rs colfile/src/encode.rs
~~~

~~~text
$ cp colfile/src/encode.rs /tmp/encode.rs
$ sed -i 's/if ends.iter().any(|&end| !all.is_char_boundary(end as usize))/if false/' colfile/src/encode.rs
$ ! cargo test -q --test hostile > /tmp/hostile.txt 2>&1
$ grep ' x ' /tmp/hostile.txt
   542 x colfile/src/column.rs:25: end byte index
$ cp /tmp/encode.rs colfile/src/encode.rs
~~~

Do the same with the check for *runs inside runs*:

<!-- run: sed -i 's/if from.0.first() == Some(&how)/if false/' colfile/src/encode.rs && cargo test -q --test hostile 2>&1 | grep 'test result' && cp /tmp/encode.rs colfile/src/encode.rs -->

~~~bash
sed -i 's/if from.0.first() == Some(&how)/if false/' colfile/src/encode.rs
cargo test -q --test hostile 2>&1 | grep 'test result'
cp /tmp/encode.rs colfile/src/encode.rs
~~~

~~~text
$ sed -i 's/if from.0.first() == Some(&how)/if false/' colfile/src/encode.rs
$ cargo test -q --test hostile 2>&1 | grep 'test result'
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.72s
$ cp /tmp/encode.rs colfile/src/encode.rs
~~~

Green. This one is blind. Five bytes open another level of runs, and a stack is full after some ten thousand levels, but the test only has chunks of a few hundred bytes. So the test needs a chunk that's made for this:

<!-- append: colfile/tests/hostile.rs -->
~~~rust
#[test]
fn runs_inside_runs_are_refused() {
    let level = [3, 1, 0, 0, 0]; // runs, and there's one
    let bytes = [&[0][..], &level.repeat(200_000)].concat();
    assert!(decode(Type::Int, 1, &bytes).is_err());
}
~~~

<!-- run: sed -i 's/if from.0.first() == Some(&how)/if false/' colfile/src/encode.rs && ! cargo test -q --test hostile runs > /tmp/hostile.txt 2>&1 && grep overflowed /tmp/hostile.txt && cp /tmp/encode.rs colfile/src/encode.rs -->

~~~bash
sed -i 's/if from.0.first() == Some(&how)/if false/' colfile/src/encode.rs
! cargo test -q --test hostile runs > /tmp/hostile.txt 2>&1
grep overflowed /tmp/hostile.txt
cp /tmp/encode.rs colfile/src/encode.rs
~~~

~~~text
$ sed -i 's/if from.0.first() == Some(&how)/if false/' colfile/src/encode.rs
$ ! cargo test -q --test hostile runs > /tmp/hostile.txt 2>&1
$ grep overflowed /tmp/hostile.txt
thread 'runs_inside_runs_are_refused' (3381780) has overflowed its stack
$ cp /tmp/encode.rs colfile/src/encode.rs
~~~

That also ends the whole process. Every check needs a test that turns red without it. Otherwise somebody will tidy it away one day.

There's one lie that no check at reading finds: **the statistics**. If the footer says that the largest value is 10, and it's 1,000, the reader skips the group, and never sees that it was lied to. Programs with a bug have written such files. The Parquet readers for Java still have a list of [versions whose statistics they ignore](https://issues.apache.org/jira/browse/PARQUET-251). So a file from outside is checked once, completely, when it comes in. After that you can trust its footer.

## Check it

<!-- run: set -o pipefail && cargo test -q 2>&1 | grep -E 'test result: ok. [23]' && uv run -q python py/ask.py data/events.col "SELECT count(*) FROM events" | grep 10000000 -->

~~~bash
cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
uv run -q python py/ask.py data/events.col "SELECT count(*) FROM events" | grep 10000000
~~~

~~~text
$ cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.70s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.17s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.11s
$ uv run -q python py/ask.py data/events.col "SELECT count(*) FROM events" | grep 10000000
│     10000000 │
~~~

**Explain it:** What does a checksum say, and what not? Which three things can you check a claim against? Why does a format need limits, and which attack do they stop? Why's running out of memory worse than a panic? What must a fuzz test show, besides being green?

**Read.** The Arrow project's [*Security considerations*](https://arrow.apache.org/docs/format/Security.html). Which of the checks that they ask for does `validate(full=True)` do, and what would DuckDB do without it?

You've now built most of what's in a real format. Lesson 07 opens one.
