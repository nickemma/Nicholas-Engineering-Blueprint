# 01 Rows and columns on disk

## The problem

Ten million events, and one question: how much work was done in total? The answer needs one number from each event. If events are stored one after the other, those numbers lie 60 bytes apart, and to get at them you have to read everything in between: customers, kinds, times. You read 500 megabytes to add up 80.

A faster loop doesn't help. The loop isn't what takes the time.

## The mental model

- **A disk and a CPU both work in blocks.** You can't read 8 bytes. You read a page of 4,096 from the disk, and a cache line of 64 from memory. If only 8 of them are useful, the rest was carried for nothing.
- **Row layout:** all values of a row together. Good for "show me job 17", and for adding one row at the end.
- **Column layout:** all values of a column together. Good for "add up this column of all rows". Bad for a single row, which is now spread over as many places as there are columns.
- A question about many rows usually touches *few* columns. A question about few rows usually touches *all* columns. That's why there are two kinds of databases.

## The pattern

Before you make a loop faster, count the bytes that it has to touch.

## Build it

### Step 1. Columns in memory

This type will be with you for the next three modules. A column has values of one type, and maybe a list that says which of them are known. Create `colfile/src/column.rs`:

<!-- file: colfile/src/column.rs -->
~~~rust
//! Columns in memory: all values of one type, next to each other.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Type {
    Int,
    Float,
    Text,
}

/// Many texts in one long string. Text i ends where `ends[i]` says, and starts where the one before it ends.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Texts {
    pub ends: Vec<u32>,
    pub all: String,
}

impl Texts {
    pub fn push(&mut self, text: &str) {
        self.all.push_str(text);
        self.ends.push(u32::try_from(self.all.len()).expect("less than 4 GB of text in a column"));
    }

    pub fn get(&self, i: usize) -> &str {
        let start = if i == 0 { 0 } else { self.ends[i - 1] };
        &self.all[start as usize..self.ends[i] as usize]
    }

    pub fn len(&self) -> usize {
        self.ends.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ends.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = &str> {
        (0..self.len()).map(|i| self.get(i))
    }
}

impl<'a> FromIterator<&'a str> for Texts {
    fn from_iter<I: IntoIterator<Item = &'a str>>(texts: I) -> Texts {
        let mut found = Texts::default();
        texts.into_iter().for_each(|text| found.push(text));
        found
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Values {
    Int(Vec<i64>),
    Float(Vec<f64>),
    Text(Texts),
}

/// `valid[i]` is false if value i isn't known. Then `values` has a zero or an empty text in its place.
#[derive(Clone, Debug, PartialEq)]
pub struct Column {
    pub values: Values,
    pub valid: Option<Vec<bool>>,
}

/// One value, looked at on its own.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Cell<'a> {
    Null,
    Int(i64),
    Float(f64),
    Text(&'a str),
}

impl Column {
    pub fn new(values: Values) -> Column {
        Column { values, valid: None }
    }

    /// Integers of which some aren't known.
    pub fn ints(cells: impl IntoIterator<Item = Option<i64>>) -> Column {
        let (values, valid): (Vec<i64>, Vec<bool>) = cells.into_iter().map(|c| (c.unwrap_or(0), c.is_some())).unzip();
        Column { values: Values::Int(values), valid: Some(valid) }.tidy()
    }

    /// Drops `valid` if everything is known.
    pub fn tidy(mut self) -> Column {
        if self.valid.as_ref().is_some_and(|valid| valid.iter().all(|&v| v)) {
            self.valid = None;
        }
        self
    }

    pub fn kind(&self) -> Type {
        match self.values {
            Values::Int(_) => Type::Int,
            Values::Float(_) => Type::Float,
            Values::Text(_) => Type::Text,
        }
    }

    pub fn len(&self) -> usize {
        match &self.values {
            Values::Int(v) => v.len(),
            Values::Float(v) => v.len(),
            Values::Text(v) => v.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn is_valid(&self, i: usize) -> bool {
        self.valid.as_ref().is_none_or(|valid| valid[i])
    }

    pub fn get(&self, i: usize) -> Cell<'_> {
        if !self.is_valid(i) {
            return Cell::Null;
        }
        match &self.values {
            Values::Int(v) => Cell::Int(v[i]),
            Values::Float(v) => Cell::Float(v[i]),
            Values::Text(v) => Cell::Text(v.get(i)),
        }
    }
}
~~~

`Texts` is worth a look. A `Vec<String>` would be simpler. But each `String` is an allocation of its own somewhere in memory, plus 24 bytes that point to it. Ten million short texts would be ten million small islands. Here they're one long string and a list of ends.

### Step 2. Events by the million

Create `colfile/src/data.rs`. Every row is computed from its number alone, so any part of the data can be made at any time, and it's always the same:

<!-- file: colfile/src/data.rs -->
~~~rust
//! Switchyard's job events, by the million. Row i is the same on every machine.
use crate::column::{Column, Texts, Type, Values};
use std::ops::Range;

pub const SCHEMA: [(&str, Type); 6] =
    [("job", Type::Int), ("tenant", Type::Text), ("kind", Type::Text), ("type", Type::Text), ("happened", Type::Int), ("units", Type::Int)];
pub const TENANTS: u64 = 200;
const START: i64 = 1_793_491_200_000_000; // 2026-11-01, in microseconds since 1970

/// Mixes the bits of a number (SplitMix64), so that neighbours look unrelated.
pub fn mix(n: u64) -> u64 {
    let mut z = n.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// Three events for each job: submitted, started, and finished or (one in 25) failed.
pub fn events(rows: Range<u64>) -> Vec<Column> {
    let names: Vec<String> = (0..TENANTS).map(|t| format!("tenant-{t:03}")).collect();
    let (mut job, mut happened, mut units) = (vec![], vec![], vec![]);
    let (mut tenant, mut kind, mut what) = (Texts::default(), Texts::default(), Texts::default());
    for row in rows {
        let (number, luck) = (row / 3, mix(row / 3));
        let share = (luck % 10_000) as f64 / 10_000.0;
        let (name, most) = [("checksum", 20), ("compress", 60), ("sort", 200)][(luck >> 16) as usize % 3];
        let (work, failed) = (1 + (luck >> 24) as i64 % most, (luck >> 40).is_multiple_of(25));
        let submitted = START + number as i64 * 50_000 + (luck >> 48) as i64 % 40_000;
        let started = submitted + 50_000 + (luck >> 32) as i64 % 2_000_000;
        job.push(number as i64);
        tenant.push(&names[(share * share * share * TENANTS as f64) as usize]); // a few large customers, many small ones
        kind.push(name);
        let (state, at, paid) = match row % 3 {
            0 => ("submitted", submitted, None),
            1 => ("started", started, None),
            _ if failed => ("failed", started + work * 1_100_000, None),
            _ => ("finished", started + work * 1_100_000, Some(work)),
        };
        what.push(state);
        happened.push(at);
        units.push(paid);
    }
    let int = |v| Column::new(Values::Int(v));
    let text = |v| Column::new(Values::Text(v));
    vec![int(job), text(tenant), text(kind), text(what), int(happened), Column::ints(units)]
}
~~~

<!-- file: colfile/src/lib.rs -->
~~~rust
//! A small columnar file format.
pub mod column;
pub mod data;
~~~

### Step 3. The same rows, stored in two ways

Create `colfile/src/bin/layouts.rs`:

<!-- file: colfile/src/bin/layouts.rs -->
~~~rust
//! The same events as rows and as columns, and one question to both.
//!
//! usage: layouts write ROWS | layouts rows | layouts columns | layouts one-row N
use colfile::column::{Cell, Column};
use colfile::data::{SCHEMA, events};
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write};

const TEXT: usize = 12; // every text gets this much room, so that every row has the same size
const ROW: usize = 3 * 8 + 3 * TEXT;

/// Eight bytes for a number, twelve for a text. An unknown number is -1.
fn put(out: &mut impl Write, column: &Column, i: usize) -> io::Result<()> {
    match column.get(i) {
        Cell::Int(n) => out.write_all(&n.to_le_bytes()),
        Cell::Text(t) => write!(out, "{t:TEXT$}"),
        _ => out.write_all(&(-1i64).to_le_bytes()),
    }
}

fn write(rows: u64) -> io::Result<()> {
    std::fs::create_dir_all("data")?;
    let mut by_row = BufWriter::new(File::create("data/events.rows")?);
    let mut by_column = SCHEMA.iter().map(|(name, _)| Ok(BufWriter::new(File::create(format!("data/{name}.column"))?))).collect::<io::Result<Vec<_>>>()?;
    for start in (0..rows).step_by(100_000) {
        let columns = events(start..rows.min(start + 100_000));
        for i in 0..columns[0].len() {
            columns.iter().try_for_each(|column| put(&mut by_row, column, i))?;
        }
        for (out, column) in by_column.iter_mut().zip(&columns) {
            (0..column.len()).try_for_each(|i| put(out, column, i))?;
        }
    }
    by_row.flush()?;
    by_column.iter_mut().try_for_each(|out| out.flush())
}

/// Adds up the number at `at` of every piece of `size` bytes, if it's known.
fn total(path: &str, size: usize, at: usize) -> io::Result<i64> {
    let (mut file, mut piece, mut sum) = (BufReader::with_capacity(1 << 20, File::open(path)?), vec![0; size], 0);
    while file.read_exact(&mut piece).is_ok() {
        let units = i64::from_le_bytes(piece[at..at + 8].try_into().unwrap());
        sum += units.max(0);
    }
    Ok(sum)
}

fn main() -> io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let number = || args[1].parse::<u64>().expect("a number");
    match args[0].as_str() {
        "write" => write(number())?,
        "rows" => println!("{}", total("data/events.rows", ROW, ROW - 8)?),
        "columns" => println!("{}", total("data/units.column", 8, 0)?),
        "one-row" => {
            // Every column has the row in another file.
            for (name, kind) in SCHEMA {
                let size = if kind == colfile::column::Type::Text { TEXT } else { 8 };
                let (mut file, mut piece) = (File::open(format!("data/{name}.column"))?, vec![0; size]);
                file.seek(SeekFrom::Start(number() * size as u64))?;
                file.read_exact(&mut piece)?;
                match size {
                    TEXT => println!("{name} {}", String::from_utf8_lossy(&piece).trim()),
                    _ => println!("{name} {}", i64::from_le_bytes(piece.try_into().unwrap())),
                }
            }
        }
        other => panic!("what's {other}?"),
    }
    Ok(())
}
~~~

<!-- run: cargo build -q --release && target/release/layouts write 10000000 && ls -l data | awk 'NR > 1 { print $5, $9 }' -->

~~~bash
cargo build -q --release
target/release/layouts write 10000000
ls -l data | awk 'NR > 1 { print $5, $9 }'
~~~

~~~text
$ cargo build -q --release
$ target/release/layouts write 10000000
$ ls -l data | awk 'NR > 1 { print $5, $9 }'
600000000 events.rows
80000000 happened.column
80000000 job.column
120000000 kind.column
120000000 tenant.column
11308 trace
120000000 type.column
80000000 units.column
~~~

### Step 4. Count the bytes

Both programs run the same loop, `total`, and must give the same answer. Before you look: how many bytes will each of them read?

~~~bash
for layout in rows columns; do
  strace -e trace=read -o data/trace target/release/layouts $layout
  awk -v l=$layout -F'= ' '/^read/ { sum += $NF } END { printf "%s: %.0f MB in %d reads\n", l, sum / 1e6, NR }' data/trace
done
~~~

~~~text
$ for layout in rows columns; do
  strace -e trace=read -o data/trace target/release/layouts $layout
  awk -v l=$layout -F'= ' '/^read/ { sum += $NF } END { printf "%s: %.0f MB in %d reads\n", l, sum / 1e6, NR }' data/trace
done
151066320
rows: 600 MB in 580 reads
151066320
columns: 80 MB in 84 reads
~~~

<!-- run: test "$(target/release/layouts rows)" = "$(target/release/layouts columns)" -->

Seven and a half times as much, for the same sum. Now the time. The files are in the page cache, because we've just written them. So first, this is the time *without* any disk:

~~~bash
time target/release/layouts rows
time target/release/layouts columns
~~~

~~~text
$ time target/release/layouts rows
151066320

real	0m0.279s
user	0m0.048s
sys	0m0.231s
$ time target/release/layouts columns
151066320

real	0m0.073s
user	0m0.043s
sys	0m0.031s
~~~

The bytes still have to go from the kernel to your program, and through its caches. Now let the kernel forget the files, so that they must come from the disk. `vmtouch` would do it, and so does one line of Python:

~~~bash
forget() { python3 -c "import os, sys; [os.posix_fadvise(os.open(f, os.O_RDONLY), 0, 0, os.POSIX_FADV_DONTNEED) for f in sys.argv[1:]]" "$@"; }
sync; forget data/events.rows; time target/release/layouts rows
forget data/units.column; time target/release/layouts columns
~~~

~~~text
$ forget() { python3 -c "import os, sys; [os.posix_fadvise(os.open(f, os.O_RDONLY), 0, 0, os.POSIX_FADV_DONTNEED) for f in sys.argv[1:]]" "$@"; }
$ sync; forget data/events.rows; time target/release/layouts rows
151066320

real	0m0.610s
user	0m0.052s
sys	0m0.554s
$ forget data/units.column; time target/release/layouts columns
151066320

real	0m0.151s
user	0m0.078s
sys	0m0.070s
~~~

A fast laptop disk reads a few gigabytes a second. In Part 04 the files will be on object storage, where you may get a hundred megabytes a second, and pay for each request. There the same factor decides between one second and eight.

## Break it

Now the other question. "Show me row 7,000,000":

~~~bash
strace -c -e trace=openat,read,lseek target/release/layouts one-row 7000000 2>&1 | grep -E 'job|tenant|units|openat|read|lseek'
~~~

~~~text
$ strace -c -e trace=openat,read,lseek target/release/layouts one-row 7000000 2>&1 | grep -E 'job|tenant|units|openat|read|lseek'
job 2333333
tenant tenant-000
units -1
 41.60    0.000250          25        10           openat
 39.77    0.000239          21        11           read
 18.64    0.000112          18         6           lseek
~~~

<!-- run: target/release/layouts one-row 7000000 | grep -q '^job 2333333$' -->

Six files, and a seek and a read in each, for a single row. In the row file it would be one read of 60 bytes. With a web shop's orders, that would be every request. So don't conclude that columns are better. They're better for *questions about many rows*. PostgreSQL stores rows, DuckDB stores columns, and many companies run both and copy from one to the other. That copy is the pipeline that you built in the last module.

Changes are the other weak point. To change one job's `kind` you'd have to change one value in the middle of a column. Once the columns are compressed, that means rewriting it. So column files are nearly always written once and never changed. In Part 04 you'll see how a table can change nevertheless.

## Check it

Add a test to `colfile/src/data.rs`. Everything that follows relies on rows that don't depend on how you cut them:

<!-- append: colfile/src/data.rs -->
~~~rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::column::Cell;

    #[test]
    fn a_row_is_the_same_however_you_cut() {
        let (all, late) = (events(0..3_000), events(1_000..3_000));
        for (a, b) in all.iter().zip(&late) {
            (0..2_000).for_each(|i| assert_eq!(a.get(i + 1_000), b.get(i)));
        }
    }

    #[test]
    fn only_finished_jobs_have_units() {
        let columns = events(0..30_000);
        for i in 0..columns[0].len() {
            assert_eq!(columns[3].get(i) == Cell::Text("finished"), columns[5].get(i) != Cell::Null);
        }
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
~~~

**Explain it:** Why does reading a column take less time even if nothing comes from the disk? Which question is slower with columns? Why is a column file rarely changed in place? What does `Texts` save compared with a `Vec<String>`?

**Read.** Daniel Abadi and others, [*The Design and Implementation of Modern Column-Oriented Database Systems*](https://stratos.seas.harvard.edu/files/stratos/files/columnstoresfntdbs.pdf) (2013), chapter 1, the introduction. Figure 1.1 has this lesson in one picture. Which third layout do they mention for updates?

One file for each column gets clumsy with 200 columns and a thousand files a day. Lesson 02 puts them all into one, and still reads only what it needs.
