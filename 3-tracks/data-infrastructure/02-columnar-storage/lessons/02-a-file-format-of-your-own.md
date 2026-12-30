# 02 A file format of your own

## The problem

One file for each column is hard to handle. Copy a table and forget one file, and you have garbage. Write to six files and die halfway, and the first four have more rows than the last two. You want one file that holds everything, says what's in it, and lets a reader pick out a single column without touching the rest.

And it has to say *no*. A file that was cut off by a crash, or has a flipped bit, must give an error. If it gives a plausible number instead, you've built something dangerous.

## The mental model

~~~text
"COL1" │ group 0: job, tenant, kind, ... │ group 1: job, tenant, ... │ footer │ length, CRC, "COL1"
~~~

- **A chunk** is one column's values for a certain range of rows. It's the smallest thing that you read.
- **A row group** is that range, for instance 100,000 rows. Without groups, a writer would have to hold the whole table in memory, because column 2 can't start before column 1 has ended.
- **The footer** lists the columns, the groups, and where each chunk is. A reader starts there.
- **It's at the end, because the writer only knows it at the end.** A disk can go back and fill in a header. A network stream or an object store can't. As a gift, an unfinished file has no footer, so it can't be mistaken for a finished one.

## The pattern

Data first, then a description of it, then the length of the description. A reader works backwards: the last twelve bytes, the footer, and then only the chunks that it needs.

## Build it

### Step 1. Bytes, with care

Reading bytes that somebody else wrote means that every length may be a lie. So all reading goes through one small type that never reads beyond the end. Create `colfile/src/bytes.rs`:

<!-- file: colfile/src/bytes.rs -->
~~~rust
//! Take numbers and texts from a slice of bytes, and never more than there are.
use std::io::{Error, ErrorKind, Result};

pub fn bad(what: impl Into<String>) -> Error {
    Error::new(ErrorKind::InvalidData, what.into())
}

pub struct Take<'a>(pub &'a [u8]);

impl<'a> Take<'a> {
    pub fn bytes(&mut self, n: usize) -> Result<&'a [u8]> {
        let (taken, rest) = self.0.split_at_checked(n).ok_or_else(|| bad(format!("{n} bytes wanted, {} left", self.0.len())))?;
        self.0 = rest;
        Ok(taken)
    }

    pub fn u8(&mut self) -> Result<u8> {
        Ok(self.bytes(1)?[0])
    }

    pub fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.bytes(4)?.try_into().unwrap()))
    }

    pub fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.bytes(8)?.try_into().unwrap()))
    }

    pub fn i64(&mut self) -> Result<i64> {
        Ok(self.u64()? as i64)
    }

    pub fn text(&mut self) -> Result<&'a str> {
        let length = self.u32()? as usize;
        std::str::from_utf8(self.bytes(length)?).map_err(|_| bad("a text isn't UTF-8"))
    }
}

pub fn put_text(out: &mut Vec<u8>, text: &str) {
    out.extend((text.len() as u32).to_le_bytes());
    out.extend(text.as_bytes());
}
~~~

### Step 2. A column as bytes

Create `colfile/src/encode.rs`. It's plain for now, and lesson 03 makes it small:

<!-- file: colfile/src/encode.rs -->
~~~rust
//! One column's values as bytes, and back.
//!
//! nulls: 0, or 1 and one bit for each row | the values that are known, one after the other
use crate::bytes::{Take, bad};
use crate::column::{Column, Texts, Type, Values};
use std::io::Result;

pub fn encode(column: &Column) -> Vec<u8> {
    let mut out = vec![column.valid.is_some() as u8];
    if let Some(valid) = &column.valid {
        let mut bits = vec![0u8; valid.len().div_ceil(8)];
        valid.iter().enumerate().for_each(|(i, &v)| bits[i / 8] |= (v as u8) << (i % 8));
        out.extend(bits);
    }
    let known = (0..column.len()).filter(|&i| column.is_valid(i));
    match &column.values {
        Values::Int(v) => ints(&known.map(|i| v[i]).collect::<Vec<_>>(), &mut out),
        Values::Float(v) => known.for_each(|i| out.extend(v[i].to_le_bytes())),
        Values::Text(v) => texts(&known.map(|i| v.get(i)).collect(), &mut out),
    }
    out
}

pub fn decode(kind: Type, rows: usize, bytes: &[u8]) -> Result<Column> {
    let mut from = Take(bytes);
    let valid = match from.u8()? {
        0 => None,
        1 => {
            let bits = from.bytes(rows.div_ceil(8))?;
            Some((0..rows).map(|i| bits[i / 8] >> (i % 8) & 1 == 1).collect::<Vec<bool>>())
        }
        other => return Err(bad(format!("nulls: {other}"))),
    };
    let known = valid.as_ref().map_or(rows, |valid| valid.iter().filter(|&&v| v).count());
    let values = match kind {
        Type::Int => Values::Int(spread(take_ints(&mut from, known)?, &valid)),
        Type::Float => {
            let bytes = from.bytes(known * 8)?;
            Values::Float(spread(bytes.as_chunks().0.iter().map(|&b| f64::from_le_bytes(b)).collect(), &valid))
        }
        Type::Text => Values::Text(spread_texts(take_texts(&mut from, known)?, &valid)),
    };
    Ok(Column { values, valid })
}

/// Puts the known values into their places, with zeros between them.
fn spread<T: Copy + Default>(known: Vec<T>, valid: &Option<Vec<bool>>) -> Vec<T> {
    let Some(valid) = valid else { return known };
    let mut next = known.into_iter();
    valid.iter().map(|&v| if v { next.next().unwrap() } else { T::default() }).collect()
}

fn spread_texts(known: Texts, valid: &Option<Vec<bool>>) -> Texts {
    let Some(valid) = valid else { return known };
    let (mut next, mut end) = (known.ends.iter(), 0);
    let ends = valid.iter().map(|&v| { if v { end = *next.next().unwrap(); } end }).collect();
    Texts { ends, all: known.all }
}

pub fn ints(values: &[i64], out: &mut Vec<u8>) {
    values.iter().for_each(|v| out.extend(v.to_le_bytes()));
}

pub fn take_ints(from: &mut Take, n: usize) -> Result<Vec<i64>> {
    Ok(from.bytes(n * 8)?.as_chunks().0.iter().map(|&b| i64::from_le_bytes(b)).collect())
}

/// The lengths, and then all letters.
pub fn texts(values: &Texts, out: &mut Vec<u8>) {
    ints(&values.iter().map(|t| t.len() as i64).collect::<Vec<_>>(), out);
    out.extend(values.all.as_bytes());
}

pub fn take_texts(from: &mut Take, n: usize) -> Result<Texts> {
    let mut end = 0;
    let ends: Vec<u32> = take_ints(from, n)?.into_iter().map(|length| { end += length as u32; end }).collect();
    let all = std::str::from_utf8(from.bytes(end as usize)?).map_err(|_| bad("a text isn't UTF-8"))?.to_string();
    Ok(Texts { ends, all })
}
~~~

An unknown value takes one bit and nothing else. In our events, two thirds of all `units` aren't known, so they take 21 bits on average and not 64.

### Step 3. The file

Create `colfile/src/file.rs`:

<!-- file: colfile/src/file.rs -->
~~~rust
//! The file: chunks, then a footer that says where they are.
//!
//! "COL1" | chunks | footer | footer's length (4), its CRC (4), "COL1"
use crate::bytes::{Take, bad, put_text};
use crate::column::{Column, Type};
use crate::encode::{decode, encode};
use std::fs::File;
use std::io::{Result, Write};
use std::os::unix::fs::FileExt;

const MAGIC: &[u8; 4] = b"COL1";
const TAIL: u64 = 16 * 1024; // the first read takes this much from the end, and usually that's the whole footer

/// Anything that you can read a range of bytes from.
pub trait Source: Send + Sync {
    fn size(&self) -> Result<u64>;
    fn read_at(&self, offset: u64, length: usize) -> Result<Vec<u8>>;
}

impl Source for File {
    fn size(&self) -> Result<u64> {
        Ok(self.metadata()?.len())
    }

    fn read_at(&self, offset: u64, length: usize) -> Result<Vec<u8>> {
        let mut bytes = vec![0; length];
        self.read_exact_at(&mut bytes, offset)?;
        Ok(bytes)
    }
}

impl Source for Vec<u8> {
    fn size(&self) -> Result<u64> {
        Ok(self.len() as u64)
    }

    fn read_at(&self, offset: u64, length: usize) -> Result<Vec<u8>> {
        Take(&self[offset as usize..]).bytes(length).map(<[u8]>::to_vec)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Chunk {
    pub offset: u64,
    pub length: u32,
    pub crc: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    pub rows: u32,
    pub chunks: Vec<Chunk>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Footer {
    pub schema: Vec<(String, Type)>,
    pub groups: Vec<Group>,
}

impl Footer {
    fn to_bytes(&self) -> Vec<u8> {
        let mut out = (self.schema.len() as u32).to_le_bytes().to_vec();
        for (name, kind) in &self.schema {
            put_text(&mut out, name);
            out.push(*kind as u8);
        }
        out.extend((self.groups.len() as u32).to_le_bytes());
        for group in &self.groups {
            out.extend(group.rows.to_le_bytes());
            for chunk in &group.chunks {
                out.extend(chunk.offset.to_le_bytes());
                out.extend(chunk.length.to_le_bytes());
                out.extend(chunk.crc.to_le_bytes());
            }
        }
        out
    }

    fn from_bytes(bytes: &[u8]) -> Result<Footer> {
        let (mut from, mut footer) = (Take(bytes), Footer::default());
        for _ in 0..from.u32()? {
            let name = from.text()?.to_string();
            let kind = *[Type::Int, Type::Float, Type::Text].get(from.u8()? as usize).ok_or_else(|| bad("an unknown type"))?;
            footer.schema.push((name, kind));
        }
        for _ in 0..from.u32()? {
            let rows = from.u32()?;
            let chunks = footer.schema.iter().map(|_| Ok(Chunk { offset: from.u64()?, length: from.u32()?, crc: from.u32()? })).collect::<Result<_>>()?;
            footer.groups.push(Group { rows, chunks });
        }
        Ok(footer)
    }
}

pub struct Writer<W: Write> {
    out: W,
    at: u64,
    footer: Footer,
}

impl<W: Write> Writer<W> {
    pub fn new(mut out: W, schema: &[(&str, Type)]) -> Result<Writer<W>> {
        out.write_all(MAGIC)?;
        let schema = schema.iter().map(|&(name, kind)| (name.to_string(), kind)).collect();
        Ok(Writer { out, at: MAGIC.len() as u64, footer: Footer { schema, groups: vec![] } })
    }

    /// Writes one row group.
    pub fn write(&mut self, columns: &[Column]) -> Result<()> {
        assert_eq!(columns.iter().map(Column::kind).collect::<Vec<_>>(), self.footer.schema.iter().map(|s| s.1).collect::<Vec<_>>());
        assert!(columns.iter().all(|c| c.len() == columns[0].len()), "columns of different lengths");
        let mut chunks = vec![];
        for column in columns {
            let bytes = encode(column);
            self.out.write_all(&bytes)?;
            chunks.push(Chunk { offset: self.at, length: bytes.len() as u32, crc: crc32fast::hash(&bytes) });
            self.at += bytes.len() as u64;
        }
        self.footer.groups.push(Group { rows: columns[0].len() as u32, chunks });
        Ok(())
    }

    /// Without this, it's not a file that anybody can open.
    pub fn finish(mut self) -> Result<W> {
        let footer = self.footer.to_bytes();
        self.out.write_all(&footer)?;
        self.out.write_all(&(footer.len() as u32).to_le_bytes())?;
        self.out.write_all(&crc32fast::hash(&footer).to_le_bytes())?;
        self.out.write_all(MAGIC)?;
        self.out.flush()?;
        Ok(self.out)
    }
}

pub struct Reader {
    source: Box<dyn Source>,
    pub footer: Footer,
}

impl Reader {
    pub fn open(source: impl Source + 'static) -> Result<Reader> {
        let size = source.size()?;
        let tail = source.read_at(size - TAIL.min(size), TAIL.min(size) as usize)?;
        let Some((body, end)) = tail.split_last_chunk::<12>() else { return Err(bad("too short")) };
        let mut end = Take(end);
        let (length, crc) = (end.u32()? as u64, end.u32()?);
        if end.0 != MAGIC {
            return Err(bad("no COL1 at the end: not a finished file"));
        }
        let start = size.checked_sub(12 + length).ok_or_else(|| bad("the footer is longer than the file"))?;
        let bytes = match body.len().checked_sub(length as usize) {
            Some(before) => body[before..].to_vec(),
            None => source.read_at(start, length as usize)?, // a long footer needs a second read
        };
        if crc32fast::hash(&bytes) != crc {
            return Err(bad("the footer is damaged"));
        }
        Ok(Reader { source: Box::new(source), footer: Footer::from_bytes(&bytes)? })
    }

    pub fn column(&self, name: &str) -> Result<usize> {
        self.footer.schema.iter().position(|(n, _)| n == name).ok_or_else(|| bad(format!("no column {name}")))
    }

    /// The values of one column in one row group.
    pub fn read(&self, group: usize, column: usize) -> Result<Column> {
        let (rows, chunk) = (self.footer.groups[group].rows, &self.footer.groups[group].chunks[column]);
        let bytes = self.source.read_at(chunk.offset, chunk.length as usize)?;
        if crc32fast::hash(&bytes) != chunk.crc {
            return Err(bad(format!("group {group}, column {}: damaged", self.footer.schema[column].0)));
        }
        decode(self.footer.schema[column].1, rows as usize, &bytes)
    }
}
~~~

- **`Source`** is all that a reader needs from the outside world: a size, and a range of bytes. A file has that, and so does a `Vec<u8>` in a test. In Part 04, an object store will have it too.
- **One read from the end** gets the last twelve bytes and, nearly always, the whole footer. On a disk that hardly matters. Over a network, each round trip counts.
- **`finish` takes `self`**, so after it nobody can write another group. And a writer that's dropped without `finish` leaves a file that nobody can open.

<!-- edit: colfile/Cargo.toml -->
~~~toml
[lints]
~~~
~~~toml
[dependencies]
crc32fast = "1.5"

[lints]
~~~

You wrote a CRC by hand in the core. This crate uses the CPU's own instructions for it.

<!-- edit: colfile/src/lib.rs -->
~~~rust
pub mod column;
pub mod data;
~~~
~~~rust
pub mod bytes;
pub mod column;
pub mod data;
pub mod encode;
pub mod file;
~~~

### Step 4. A tool to look at it

Create `colfile/src/bin/col.rs`. It'll grow with the format:

<!-- file: colfile/src/bin/col.rs -->
~~~rust
//! Write, describe and read column files.
use colfile::column::Values;
use colfile::data::{SCHEMA, events};
use colfile::file::{Reader, Writer};
use std::fs::File;
use std::io::{BufWriter, Result};

const GROUP: u64 = 100_000;

fn write(path: &str, rows: u64) -> Result<()> {
    let mut writer = Writer::new(BufWriter::new(File::create(path)?), &SCHEMA)?;
    for start in (0..rows).step_by(GROUP as usize) {
        writer.write(&events(start..rows.min(start + GROUP)))?;
    }
    writer.finish()?.get_ref().sync_all()
}

/// Bytes and bits per value of each column.
fn info(path: &str) -> Result<()> {
    let reader = Reader::open(File::open(path)?)?;
    let rows: u64 = reader.footer.groups.iter().map(|g| g.rows as u64).sum();
    println!("{rows} rows in {} groups, {} bytes", reader.footer.groups.len(), std::fs::metadata(path)?.len());
    for (c, (name, _)) in reader.footer.schema.iter().enumerate() {
        let bytes: u64 = reader.footer.groups.iter().map(|g| g.chunks[c].length as u64).sum();
        println!("{name:10} {bytes:>12} bytes {:>7.2} bits per value", bytes as f64 * 8.0 / rows as f64);
    }
    Ok(())
}

fn sum(path: &str, name: &str) -> Result<i64> {
    let reader = Reader::open(File::open(path)?)?;
    let (column, mut sum) = (reader.column(name)?, 0);
    for group in 0..reader.footer.groups.len() {
        let Values::Int(values) = reader.read(group, column)?.values else { panic!("{name} has no numbers") };
        sum += values.iter().sum::<i64>(); // an unknown value is a zero here
    }
    Ok(sum)
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["write", path, rows] => write(path, rows.parse().expect("a number of rows")),
        ["info", path] => info(path),
        ["sum", path, column] => sum(path, column).map(|sum| println!("{sum}")),
        _ => panic!("usage: col write FILE ROWS | info FILE | sum FILE COLUMN"),
    }
}
~~~

<!-- run: cargo build -q --release && mkdir -p data && target/release/col write data/events.col 10000000 && target/release/col info data/events.col && target/release/col sum data/events.col units -->

~~~bash
cargo build -q --release
mkdir -p data && target/release/col write data/events.col 10000000
target/release/col info data/events.col
target/release/col sum data/events.col units
~~~

~~~text
$ cargo build -q --release
$ mkdir -p data && target/release/col write data/events.col 10000000
$ target/release/col info data/events.col
10000000 rows in 100 groups, 673248121 bytes
job            80000100 bytes   64.00 bits per value
tenant        180000100 bytes  144.00 bits per value
kind          146654272 bytes  117.32 bits per value
type          159733421 bytes  127.79 bits per value
happened       80000100 bytes   64.00 bits per value
units          26850044 bytes   21.48 bits per value
$ target/release/col sum data/events.col units
151066320
~~~

The same sum as before. Now look at what it reads. `pread64` is the call behind `read_exact_at`, and its last two numbers are the length and the place in the file:

~~~bash
strace -P data/events.col -e trace=pread64 -o data/trace target/release/col sum data/events.col units
grep -oE '[0-9]+, [0-9]+\) += [0-9]+' data/trace | head -3
awk -F'= ' '/^pread/ { sum += $NF } END { printf "%.1f MB in %d reads\n", sum / 1e6, NR }' data/trace
~~~

~~~text
$ strace -P data/events.col -e trace=pread64 -o data/trace target/release/col sum data/events.col units
strace: Requested path "data/events.col" resolved into "/home/ada/table-lab/data/events.col"
151066320
$ grep -oE '[0-9]+, [0-9]+\) += [0-9]+' data/trace | head -3
16384, 673231737) = 16384
267789, 6462730) = 267789
268621, 13195599) = 268621
$ awk -F'= ' '/^pread/ { sum += $NF } END { printf "%.1f MB in %d reads\n", sum / 1e6, NR }' data/trace
26.9 MB in 102 reads
~~~

One read at the end for the footer, and then one for each group. Out of 673 MB, the reader touched only the 27 that it was asked for.

## Break it

**Cut it off.** What a crash leaves behind:

<!-- run: head -c 200000000 data/events.col > data/cut.col && { target/release/col sum data/cut.col units || true; } -->

~~~bash
head -c 200000000 data/events.col > data/cut.col
target/release/col sum data/cut.col units || true
~~~

~~~text
$ head -c 200000000 data/events.col > data/cut.col
$ target/release/col sum data/cut.col units || true
Error: Custom { kind: InvalidData, error: "no COL1 at the end: not a finished file" }
~~~

**Flip one bit** in the middle of a chunk:

<!-- run: cp data/events.col data/flipped.col && printf '\377' | dd of=data/flipped.col bs=1 seek=6600000 conv=notrunc status=none && { target/release/col sum data/flipped.col units || true; } && target/release/col sum data/flipped.col job -->

~~~bash
cp data/events.col data/flipped.col
printf '\377' | dd of=data/flipped.col bs=1 seek=6600000 conv=notrunc status=none
target/release/col sum data/flipped.col units || true
target/release/col sum data/flipped.col job
~~~

~~~text
$ cp data/events.col data/flipped.col
$ printf '\377' | dd of=data/flipped.col bs=1 seek=6600000 conv=notrunc status=none
$ target/release/col sum data/flipped.col units || true
Error: Custom { kind: InvalidData, error: "group 0, column units: damaged" }
$ target/release/col sum data/flipped.col job
16666661666667
~~~

The damaged column refuses. The other one works, because nobody looked at the damaged bytes. Is that good? It's a decision: a CRC for each chunk, and not one for the file, means that you only pay for checking what you read, and only hear about damage that you touch.

Take out the check in `read`, and the first command prints a number. It's wrong, and nothing on the screen says so.

## Check it

Create `colfile/tests/roundtrip.rs`. It writes random columns and expects them back:

<!-- file: colfile/tests/roundtrip.rs -->
~~~rust
use colfile::column::{Column, Texts, Type, Values};
use colfile::data::mix;
use colfile::file::{Reader, Writer};

/// Random numbers, the same in every run.
pub struct Dice(pub u64);

impl Dice {
    pub fn below(&mut self, n: u64) -> u64 {
        self.0 += 1;
        mix(self.0) % n
    }
}

/// A column with a random shape: constant, sorted, small, huge, with and without unknown values.
pub fn random(dice: &mut Dice, kind: Type, rows: usize) -> Column {
    let (shape, nulls) = (dice.below(6), dice.below(3));
    let mut sorted = 0;
    let numbers: Vec<i64> = (0..rows)
        .map(|_| match shape {
            0 => 7,
            1 => { sorted += dice.below(50) as i64; sorted }
            2 => dice.below(10) as i64 - 5,
            3 => mix(dice.below(1 << 40)) as i64,
            4 => if dice.below(50) == 0 { i64::MIN } else { i64::MAX },
            _ => (dice.below(1 << 20) as i64) << 20,
        })
        .collect();
    let valid: Vec<bool> = (0..rows).map(|_| nulls == 0 || dice.below(nulls + 1) > 0).collect();
    let known = |i: usize| valid[i];
    let values = match kind {
        Type::Int => Values::Int((0..rows).map(|i| if known(i) { numbers[i] } else { 0 }).collect()),
        Type::Float => Values::Float((0..rows).map(|i| if known(i) { numbers[i] as f64 / 7.0 } else { 0.0 }).collect()),
        Type::Text => {
            let texts: Vec<String> = numbers.iter().map(|n| if n % 5 == 0 { String::new() } else { format!("é{n}") }).collect();
            Values::Text((0..rows).map(|i| if known(i) { texts[i].as_str() } else { "" }).collect::<Texts>())
        }
    };
    Column { values, valid: Some(valid) }.tidy()
}

#[test]
fn what_goes_in_comes_out() {
    let (mut dice, schema) = (Dice(1), [("a", Type::Int), ("b", Type::Text), ("c", Type::Float), ("d", Type::Int)]);
    for _ in 0..300 {
        let sizes: Vec<usize> = (0..dice.below(4)).map(|_| 1 + dice.below(300) as usize).collect();
        let groups: Vec<Vec<Column>> = sizes.iter().map(|&n| schema.iter().map(|s| random(&mut dice, s.1, n)).collect()).collect();
        let mut writer = Writer::new(vec![], &schema).unwrap();
        groups.iter().for_each(|group| writer.write(group).unwrap());
        let reader = Reader::open(writer.finish().unwrap()).unwrap();
        assert_eq!(reader.footer.groups.len(), groups.len());
        for (g, group) in groups.iter().enumerate() {
            (0..schema.len()).for_each(|c| assert_eq!(&reader.read(g, c).unwrap(), &group[c]));
        }
    }
}

#[test]
fn every_flipped_byte_is_noticed() {
    let mut writer = Writer::new(vec![], &[("a", Type::Int), ("b", Type::Text)]).unwrap();
    writer.write(&[random(&mut Dice(5), Type::Int, 40), random(&mut Dice(6), Type::Text, 40)]).unwrap();
    let good = writer.finish().unwrap();
    for at in 4..good.len() {
        let mut bytes = good.clone();
        bytes[at] ^= 0x10;
        let noticed = Reader::open(bytes).and_then(|r| r.read(0, 0).and_then(|_| r.read(0, 1))).is_err();
        assert!(noticed, "byte {at} of {}", good.len());
    }
}
~~~

<!-- run: set -o pipefail && cargo test -q 2>&1 | grep 'test result: ok. 2' -->

~~~bash
cargo test -q 2>&1 | grep 'test result: ok. 2'
~~~

~~~text
$ cargo test -q 2>&1 | grep 'test result: ok. 2'
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.09s
~~~

**Explain it:** Why is the footer at the end? Why are there row groups, and what would be bad about very small ones? What does a reader do first, second and third? Which damage does it notice, and which not? Why does the first read take 16 KB if it only needs 12 bytes?

**Read.** The [Parquet file format](https://parquet.apache.org/docs/file-format/), the first page with its picture. Which of its parts do you have, and what is there between a column chunk and the values that you haven't got yet?

The file has 673 MB, more than the rows had. A length of 8 bytes for each text that has 8 letters: that can't be right. Lesson 03 makes it small.
