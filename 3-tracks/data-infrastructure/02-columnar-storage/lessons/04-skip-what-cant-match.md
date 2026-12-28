# 04 Skip what can't match

## The problem

"How many jobs were submitted between 9 and 10?" Your reader opens only the column `happened`, which is good. Then it reads all of it, two days, to keep one hour. It could have known after a glance that most groups begin after ten.

The fastest way to read something is not to. For that, the file must say what's *not* in a chunk.

## The mental model

- Next to each chunk, the footer notes its **smallest and largest value**. If you look for 9 to 10 o'clock and the chunk ends at 8, skip it. This is called a *zone map*, or min/max statistics.
- It can only say **"certainly not here"** or "maybe". Maybe costs you a read. A wrong "certainly not" costs you rows, without any error.
- It only helps if **values that are close lie together**. In a file sorted by time, an hour is in a few groups. If each group has some of every customer, then every group says "maybe" to every customer.
- A table can only be sorted one way. For the other columns there's the **Bloom filter**: a few bits per value that answer "is exactly this value in here?" with "certainly not" or "probably". It can't answer "between".

## The pattern

Sort by what people filter by. Add a Bloom filter for the ids they look up. Leave the rest alone, because every note costs space too.

## Build it

### Step 1. A value that owns itself

`Cell` borrows from a column. The footer needs values that stand on their own, and so will the query engine. Append to `colfile/src/column.rs`:

<!-- append: colfile/src/column.rs -->
~~~rust
/// Like a cell, but it owns its text.
#[derive(Clone, Debug, PartialEq, PartialOrd)]
pub enum Value {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
}

impl From<Cell<'_>> for Value {
    fn from(cell: Cell) -> Value {
        match cell {
            Cell::Null => Value::Null,
            Cell::Int(v) => Value::Int(v),
            Cell::Float(v) => Value::Float(v),
            Cell::Text(v) => Value::Text(v.to_string()),
        }
    }
}

impl Column {
    /// The rows with these numbers, in this order.
    pub fn take(&self, rows: &[u32]) -> Column {
        let valid = self.valid.as_ref().map(|valid| rows.iter().map(|&r| valid[r as usize]).collect());
        let values = match &self.values {
            Values::Int(v) => Values::Int(rows.iter().map(|&r| v[r as usize]).collect()),
            Values::Float(v) => Values::Float(rows.iter().map(|&r| v[r as usize]).collect()),
            Values::Text(v) => Values::Text(rows.iter().map(|&r| v.get(r as usize)).collect()),
        };
        Column { values, valid }.tidy()
    }

    /// The numbers of the rows, sorted by this column. Rows with equal values keep their order.
    pub fn order(&self) -> Vec<u32> {
        let mut rows: Vec<u32> = (0..self.len() as u32).collect();
        match &self.values {
            Values::Int(v) => rows.sort_by_key(|&r| v[r as usize]),
            Values::Float(v) => rows.sort_by(|&a, &b| v[a as usize].total_cmp(&v[b as usize])),
            Values::Text(v) => rows.sort_by_key(|&r| v.get(r as usize)),
        }
        rows
    }
}
~~~

### Step 2. The smallest and the largest

Create `colfile/src/skip.rs`:

<!-- file: colfile/src/skip.rs -->
~~~rust
//! What a file knows about a chunk without reading it. It may say "maybe" too often. It must never say "no" wrongly.
use crate::bytes::{Take, bad, put_text};
use crate::column::{Cell, Column, Value, Values};
use crate::data::mix;
use std::io::Result;

const LONGEST: usize = 32; // longer texts would make the footer big

/// Bounds for all known values. None: there's no bound, so it can't be used to skip.
pub fn bounds(column: &Column) -> (Option<Value>, Option<Value>) {
    let known = || (0..column.len()).filter(|&i| column.is_valid(i));
    match &column.values {
        Values::Int(v) => (known().map(|i| v[i]).min().map(Value::Int), known().map(|i| v[i]).max().map(Value::Int)),
        Values::Float(v) => {
            if known().any(|i| v[i].is_nan()) {
                return (None, None); // NaN is neither smaller nor larger than anything
            }
            let by = |a: &f64, b: &f64| a.total_cmp(b);
            (known().map(|i| v[i]).min_by(by).map(Value::Float), known().map(|i| v[i]).max_by(by).map(Value::Float))
        }
        Values::Text(v) => {
            let low = known().map(|i| v.get(i)).min().map(|t| Value::Text(t[..t.floor_char_boundary(LONGEST)].to_string()));
            let high = known().map(|i| v.get(i)).max().filter(|t| t.len() <= LONGEST).map(|t| Value::Text(t.to_string()));
            (low, high)
        }
    }
}

pub fn put_value(out: &mut Vec<u8>, value: &Option<Value>) {
    match value {
        None | Some(Value::Null) => out.push(0),
        Some(Value::Int(v)) => { out.push(1); out.extend(v.to_le_bytes()); }
        Some(Value::Float(v)) => { out.push(2); out.extend(v.to_le_bytes()); }
        Some(Value::Text(v)) => { out.push(3); put_text(out, v); }
    }
}

pub fn take_value(from: &mut Take) -> Result<Option<Value>> {
    Ok(match from.u8()? {
        0 => None,
        1 => Some(Value::Int(from.i64()?)),
        2 => Some(Value::Float(f64::from_bits(from.u64()?))),
        3 => Some(Value::Text(from.text()?.to_string())),
        other => return Err(bad(format!("a value of the unknown kind {other}"))),
    })
}

fn hash(cell: Cell) -> u64 {
    match cell {
        Cell::Null => 0,
        Cell::Int(v) => mix(v as u64),
        Cell::Float(v) => mix((v + 0.0).to_bits()), // makes 0.0 of -0.0, because they're equal
        Cell::Text(t) => t.bytes().fold(mix(t.len() as u64), |h, b| mix(h ^ b as u64)),
    }
}

const BITS: usize = 10; // for each different value
const PROBES: u64 = 7;

/// Seven bits for each value, at places that its hash decides.
fn places(hash: u64, bits: u64) -> impl Iterator<Item = usize> {
    let (start, step) = (hash >> 32, (hash & 0xFFFF_FFFF) | 1);
    (0..PROBES).map(move |i| (start.wrapping_add(i.wrapping_mul(step)) % bits) as usize)
}

pub fn bloom(column: &Column) -> Vec<u8> {
    let mut hashes: Vec<u64> = (0..column.len()).filter(|&i| column.is_valid(i)).map(|i| hash(column.get(i))).collect();
    hashes.sort_unstable();
    hashes.dedup();
    let mut filter = vec![0u8; (hashes.len() * BITS).div_ceil(8).max(8)];
    let bits = filter.len() as u64 * 8;
    hashes.into_iter().flat_map(|h| places(h, bits)).for_each(|p| filter[p / 8] |= 1 << (p % 8));
    filter
}

/// False: it's certainly not there. True: probably.
pub fn probably(filter: &[u8], cell: Cell) -> bool {
    filter.is_empty() || places(hash(cell), filter.len() as u64 * 8).all(|p| filter[p / 8] >> (p % 8) & 1 == 1)
}
~~~

- **Long texts** are cut for the lower bound. That's fine, because `"tena"` is smaller than `"tenant-1"`. For the upper bound it would be a lie, so there we say "no bound". You'll break exactly this later.
- **`NaN`** can't be compared with anything, so a bound that's `NaN` says nothing. One `NaN` in the chunk means no bounds. That's simple, and never wrong.
- **Minus zero** is a float of its own, with other bits than zero, but `0.0 = -0.0` is true. Values that are equal must have the same hash, or the filter says "certainly not" about a row that's there.
- **The filter** counts *different* values. With 10 bits for each and 7 probes, about one question in a hundred gets a wrong "probably".

### Step 3. Put it into the footer

In `colfile/src/file.rs`, a chunk gets three more notes:

<!-- edit: colfile/src/file.rs -->
~~~rust
    pub length: u32,
    pub crc: u32,
}
~~~
~~~rust
    pub length: u32,
    pub crc: u32,
    pub low: Option<Value>,
    pub high: Option<Value>,
    pub bloom: u32, // the length of the Bloom filter, directly after the chunk. 0: there's none
}
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
                out.extend(chunk.crc.to_le_bytes());
            }
~~~
~~~rust
                out.extend(chunk.crc.to_le_bytes());
                put_value(&mut out, &chunk.low);
                put_value(&mut out, &chunk.high);
                out.extend(chunk.bloom.to_le_bytes());
            }
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
            let chunks = footer.schema.iter().map(|_| Ok(Chunk { offset: from.u64()?, length: from.u32()?, crc: from.u32()? })).collect::<Result<_>>()?;
~~~
~~~rust
            let chunks = footer.schema.iter().map(|_| {
                let (offset, length, crc) = (from.u64()?, from.u32()?, from.u32()?);
                Ok(Chunk { offset, length, crc, low: take_value(&mut from)?, high: take_value(&mut from)?, bloom: from.u32()? })
            }).collect::<Result<_>>()?;
~~~

The writer needs to know which columns should get a filter:

<!-- edit: colfile/src/file.rs -->
~~~rust
    at: u64,
    footer: Footer,
}
~~~
~~~rust
    at: u64,
    footer: Footer,
    blooms: Vec<usize>,
}
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
        Ok(Writer { out, at: MAGIC.len() as u64, footer: Footer { schema, groups: vec![] } })
    }
~~~
~~~rust
        Ok(Writer { out, at: MAGIC.len() as u64, footer: Footer { schema, groups: vec![] }, blooms: vec![] })
    }

    /// Adds a Bloom filter for this column to every group that's written from now on.
    pub fn bloom(mut self, name: &str) -> Writer<W> {
        self.blooms.extend(self.footer.schema.iter().position(|(n, _)| n == name));
        self
    }
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
        for column in columns {
            let bytes = encode(column);
            self.out.write_all(&bytes)?;
            chunks.push(Chunk { offset: self.at, length: bytes.len() as u32, crc: crc32fast::hash(&bytes) });
            self.at += bytes.len() as u64;
        }
~~~
~~~rust
        for (c, column) in columns.iter().enumerate() {
            let (bytes, (low, high)) = (encode(column), bounds(column));
            let filter = if self.blooms.contains(&c) { bloom(column) } else { vec![] };
            self.out.write_all(&bytes)?;
            self.out.write_all(&filter)?;
            chunks.push(Chunk { offset: self.at, length: bytes.len() as u32, crc: crc32fast::hash(&bytes), low, high, bloom: filter.len() as u32 });
            self.at += (bytes.len() + filter.len()) as u64;
        }
~~~

And the reader gets two questions that it can answer without reading any values:

<!-- edit: colfile/src/file.rs -->
~~~rust
    /// The values of one column in one row group.
~~~
~~~rust
    /// Whether a group may have values from `low` to `high`, both included. None: no limit on that side.
    pub fn may_have(&self, group: usize, column: usize, low: Option<&Value>, high: Option<&Value>) -> bool {
        let chunk = &self.footer.groups[group].chunks[column];
        let below = matches!((&chunk.high, low), (Some(largest), Some(low)) if largest < low);
        let above = matches!((&chunk.low, high), (Some(smallest), Some(high)) if smallest > high);
        !below && !above
    }

    /// Whether a group may have exactly this value. Reads the Bloom filter, if there's one.
    pub fn may_equal(&self, group: usize, column: usize, value: &Value) -> Result<bool> {
        let chunk = &self.footer.groups[group].chunks[column];
        if !self.may_have(group, column, Some(value), Some(value)) || chunk.bloom == 0 {
            return Ok(self.may_have(group, column, Some(value), Some(value)));
        }
        let filter = self.source.read_at(chunk.offset + chunk.length as u64, chunk.bloom as usize)?;
        Ok(probably(&filter, match value {
            Value::Null => Cell::Null,
            Value::Int(v) => Cell::Int(*v),
            Value::Float(v) => Cell::Float(*v),
            Value::Text(v) => Cell::Text(v),
        }))
    }

    /// The values of one column in one row group.
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
use crate::column::{Column, Type};
use crate::encode::{decode, encode};
~~~
~~~rust
use crate::column::{Cell, Column, Type, Value};
use crate::encode::{decode, encode};
use crate::skip::{bloom, bounds, probably, put_value, take_value};
~~~

<!-- edit: colfile/src/lib.rs -->
~~~rust
pub mod pack;
~~~
~~~rust
pub mod pack;
pub mod skip;
~~~

### Step 4. Two orders, three questions

The tool learns to sort before it writes, and to count while it skips. In `colfile/src/bin/col.rs`:

<!-- edit: colfile/src/bin/col.rs -->
~~~rust
fn write(path: &str, rows: u64) -> Result<()> {
    let mut writer = Writer::new(BufWriter::new(File::create(path)?), &SCHEMA)?;
    for start in (0..rows).step_by(GROUP as usize) {
        writer.write(&events(start..rows.min(start + GROUP)))?;
    }
    writer.finish()?.get_ref().sync_all()
}
~~~
~~~rust
fn write(path: &str, rows: u64) -> Result<()> {
    let mut writer = Writer::new(BufWriter::new(File::create(path)?), &SCHEMA)?;
    for start in (0..rows).step_by(GROUP as usize) {
        writer.write(&events(start..rows.min(start + GROUP)))?;
    }
    writer.finish()?.get_ref().sync_all()
}

/// Sorts all rows by one column, and adds a Bloom filter for another.
fn write_sorted(path: &str, rows: u64, by: &str, bloom: &str) -> Result<()> {
    let columns = events(0..rows);
    let by = SCHEMA.iter().position(|(name, _)| *name == by).expect("a column to sort by");
    let mut writer = Writer::new(BufWriter::new(File::create(path)?), &SCHEMA)?.bloom(bloom);
    for rows in columns[by].order().chunks(GROUP as usize) {
        writer.write(&columns.iter().map(|c| c.take(rows)).collect::<Vec<_>>())?;
    }
    writer.finish()?.get_ref().sync_all()
}

/// Counts the rows with a value from `low` to `high`, and the groups that had to be read for it.
fn count(path: &str, name: &str, low: &str, high: &str) -> Result<()> {
    let reader = Reader::open(File::open(path)?)?;
    let column = reader.column(name)?;
    let value = |text: &str| match reader.footer.schema[column].1 {
        Type::Int => Value::Int(text.parse().expect("a number")),
        _ => Value::Text(text.to_string()),
    };
    let (low, high, groups) = (value(low), value(high), reader.footer.groups.len());
    let (mut found, mut read, mut bytes) = (0, 0, 0);
    for group in 0..groups {
        let maybe = if low == high { reader.may_equal(group, column, &low)? } else { reader.may_have(group, column, Some(&low), Some(&high)) };
        if maybe {
            let values = reader.read(group, column)?;
            found += (0..values.len()).filter(|&i| { let v = Value::from(values.get(i)); v >= low && v <= high }).count();
            read += 1;
            bytes += reader.footer.groups[group].chunks[column].length;
        }
    }
    println!("{found} rows, {read} of {groups} groups read, {} kB", bytes / 1000);
    Ok(())
}
~~~

<!-- edit: colfile/src/bin/col.rs -->
~~~rust
        ["info", path] => info(path),
~~~
~~~rust
        ["write", path, rows, by, bloom] => write_sorted(path, rows.parse().expect("a number of rows"), by, bloom),
        ["count", path, column, low, high] => count(path, column, low, high),
        ["count", path, column, value] => count(path, column, value, value),
        ["info", path] => info(path),
~~~

<!-- edit: colfile/src/bin/col.rs -->
~~~rust
        _ => panic!("usage: col write FILE ROWS | info FILE | sum FILE COLUMN"),
~~~
~~~rust
        _ => panic!("usage: col write FILE ROWS [SORT-BY BLOOM] | info FILE | sum FILE COLUMN | count FILE COLUMN LOW [HIGH]"),
~~~

<!-- edit: colfile/src/bin/col.rs -->
~~~rust
use colfile::column::Values;
~~~
~~~rust
use colfile::column::{Type, Value, Values};
~~~

Write the events three times: as they come, sorted by time, and sorted by customer with a filter for `job`:

<!-- run: cargo build -q --release && target/release/col write data/events.col 10000000 && target/release/col write data/by-time.col 10000000 happened "" && target/release/col write data/by-tenant.col 10000000 tenant job && ls -l data/events.col data/by-*.col | awk '{ print $5, $9 }' -->

~~~bash
cargo build -q --release
target/release/col write data/events.col 10000000
target/release/col write data/by-time.col 10000000 happened ""
target/release/col write data/by-tenant.col 10000000 tenant job
ls -l data/events.col data/by-*.col | awk '{ print $5, $9 }'
~~~

~~~text
$ cargo build -q --release
$ target/release/col write data/events.col 10000000
$ target/release/col write data/by-time.col 10000000 happened ""
$ target/release/col write data/by-tenant.col 10000000 tenant job
$ ls -l data/events.col data/by-*.col | awk '{ print $5, $9 }'
66922860 data/by-tenant.col
58518277 data/by-time.col
51699201 data/events.col
~~~

Now one hour, one customer, and one job. For each of the nine answers, guess how many of the 100 groups will be read:

<!-- run: for file in events by-time by-tenant; do echo "== $file"; target/release/col count data/$file.col happened 1793530800000000 1793534400000000; target/release/col count data/$file.col tenant tenant-150; target/release/col count data/$file.col job 1234567; done -->

~~~bash
for file in events by-time by-tenant; do
  echo "== $file"
  target/release/col count data/$file.col happened 1793530800000000 1793534400000000
  target/release/col count data/$file.col tenant tenant-150
  target/release/col count data/$file.col job 1234567
done
~~~

~~~text
$ for file in events by-time by-tenant; do
  echo "== $file"
  target/release/col count data/$file.col happened 1793530800000000 1793534400000000
  target/release/col count data/$file.col tenant tenant-150
  target/release/col count data/$file.col job 1234567
done
== events
216027 rows, 3 of 100 groups read, 1087 kB
20067 rows, 100 of 100 groups read, 5206 kB
3 rows, 1 of 100 groups read, 12 kB
== by-time
216027 rows, 3 of 100 groups read, 637 kB
20067 rows, 100 of 100 groups read, 10202 kB
3 rows, 1 of 100 groups read, 175 kB
== by-tenant
216027 rows, 78 of 100 groups read, 36375 kB
20067 rows, 2 of 100 groups read, 0 kB
3 rows, 3 of 100 groups read, 291 kB
~~~

- **One hour:** in order of arrival it's as good as sorted, because events arrive nearly in order. Sorted by customer, most groups say "maybe".
- **One customer:** by time, each group has every customer, and the bounds are useless. Sorted by customer, two groups are enough, and they take less than 1 kB, because the column is just a few long runs.
- **One job:** job numbers grow with time, so the bounds find it in the first two files. In the file by customer they can't, and there the filter does it. Without it, that would be nearly all groups.

Now the sizes. Sorting by time made the file *bigger*. Look for the reason:

<!-- run: for file in events by-time by-tenant; do target/release/col info data/$file.col | grep -E 'job|tenant|happened'; echo; done -->

~~~bash
for file in events by-time by-tenant; do target/release/col info data/$file.col | grep -E 'job|tenant|happened'; echo; done
~~~

~~~text
$ for file in events by-time by-tenant; do target/release/col info data/$file.col | grep -E 'job|tenant|happened'; echo; done
job             1251900 bytes    1.00 bits per value
tenant          5206733 bytes    4.17 bits per value
happened       36251600 bytes   29.00 bits per value

job            17501800 bytes   14.00 bits per value
tenant         10202600 bytes    8.16 bits per value
happened       21326700 bytes   17.06 bits per value

job             9419396 bytes    7.54 bits per value
tenant             7282 bytes    0.01 bits per value
happened       44351240 bytes   35.48 bits per value
~~~

The times got smaller, as you'd hope. But the three events of a job were written one after the other, with the same `job` and `tenant`. Sorting by time tore them apart. So a sort order isn't only about skipping. It decides what each encoding finds, and the only way to know is to measure.

So what do you sort by? By what people filter by. If that's two things, sort by day and then by customer, or keep the table twice. In Part 04, you'll do the first for a table of many files.

## Break it

The bound for long texts looked too careful. Cut the largest value like the smallest:

<!-- edit: colfile/src/skip.rs -->
~~~rust
            let high = known().map(|i| v.get(i)).max().filter(|t| t.len() <= LONGEST).map(|t| Value::Text(t.to_string()));
~~~
~~~rust
            let high = known().map(|i| v.get(i)).max().map(|t| Value::Text(t[..t.floor_char_boundary(LONGEST)].to_string()));
~~~

Now you need a test that would notice. It takes random columns, and asks for values that *are* in there. Create `colfile/tests/skip.rs`:

<!-- file: colfile/tests/skip.rs -->
~~~rust
use colfile::column::{Column, Texts, Value, Values};
use colfile::data::mix;
use colfile::file::{Reader, Writer};

fn columns(seed: u64) -> Vec<Column> {
    let number = |i: u64| mix(seed * 1_000 + i);
    let long: Vec<String> = (0..50).map(|i| format!("{}{}", "https://jobs.example/of/a/customer/".repeat(number(i) as usize % 3), number(i) % 9)).collect();
    let floats = (0..50).map(|i| if seed.is_multiple_of(3) && number(i).is_multiple_of(10) { f64::NAN } else { number(i) as i32 as f64 / 100.0 });
    vec![
        Column::ints((0..50).map(|i| (!number(i).is_multiple_of(4)).then_some(number(i) as i32 as i64))),
        Column::new(Values::Text(long.iter().map(String::as_str).collect::<Texts>())),
        Column::new(Values::Float(floats.collect())),
        Column::new(Values::Float((0..50).map(|i| [0.0, -0.0, 1.0][number(i) as usize % 3]).collect())),
    ]
}

#[test]
fn a_value_that_is_there_is_never_skipped() {
    for seed in 0..300 {
        let columns = columns(seed);
        let schema: Vec<_> = ["a", "b", "c", "d"].into_iter().zip(columns.iter().map(Column::kind)).collect();
        let mut writer = Writer::new(vec![], &schema).unwrap().bloom("a").bloom("b").bloom("c").bloom("d");
        writer.write(&columns).unwrap();
        let reader = Reader::open(writer.finish().unwrap()).unwrap();
        for (c, column) in columns.iter().enumerate() {
            for value in (0..50).map(|i| Value::from(column.get(i))).filter(|v| *v != Value::Null) {
                assert!(reader.may_have(0, c, Some(&value), Some(&value)), "bounds: {value:?} is in the group");
                assert!(reader.may_equal(0, c, &value).unwrap(), "Bloom filter: {value:?} is in the group");
                let twin = if let Value::Float(v) = value { Value::Float(-v) } else { value };
                assert!(twin != Value::from(column.get(0)) || reader.may_equal(0, c, &twin).unwrap(), "Bloom filter: {twin:?} is in the group");
            }
        }
    }
}

#[test]
fn most_values_that_are_not_there_are_skipped() {
    let column = Column::ints((0..10_000).map(|i| Some(i * 2)));
    let mut writer = Writer::new(vec![], &[("a", column.kind())]).unwrap().bloom("a");
    writer.write(&[column]).unwrap();
    let reader = Reader::open(writer.finish().unwrap()).unwrap();
    let wrong = (0..10_000).filter(|i| reader.may_equal(0, 0, &Value::Int(i * 2 + 1)).unwrap()).count();
    assert!((20..200).contains(&wrong), "{wrong} of 10000 odd numbers are probably there");
}
~~~

~~~bash
cargo test -q --test skip 2>&1 | grep -E 'panicked|bounds|test result' -A1 | head -5
~~~

~~~text
$ cargo test -q --test skip 2>&1 | grep -E 'panicked|bounds|test result' -A1 | head -5
thread 'a_value_that_is_there_is_never_skipped' (3375773) panicked at colfile/tests/skip.rs:27:17:
bounds: Text("https://jobs.example/of/a/customer/7") is in the group
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace
--
test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.02s
~~~

<!-- run: ! cargo test -q --test skip -->

The largest text starts with `https://jobs.example/of/a/customer/`, and the cut version is *smaller* than it. So the group says that nothing larger is in it, and the row disappears from the answer. There's no error, and the query even gets faster. This happened in real systems, with Parquet files from several writers.

Put the right line back:

<!-- edit: colfile/src/skip.rs -->
~~~rust
            let high = known().map(|i| v.get(i)).max().map(|t| Value::Text(t[..t.floor_char_boundary(LONGEST)].to_string()));
~~~
~~~rust
            let high = known().map(|i| v.get(i)).max().filter(|t| t.len() <= LONGEST).map(|t| Value::Text(t.to_string()));
~~~

## Check it

<!-- run: set -o pipefail && cargo test -q 2>&1 | grep -E 'test result: ok. [23]' -->

~~~bash
cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
~~~

~~~text
$ cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.17s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.11s
~~~

**Explain it:** What are the only two answers that statistics can give, and which one must never be wrong? Why do bounds help for time, and not for customers? What can a Bloom filter answer that bounds can't, and the other way round? Why may the lower bound of a text be cut, and not the upper one? What does sorting do to the size?

**Read.** The Parquet documentation on the [page index](https://parquet.apache.org/docs/file-format/pageindex/). It has the same idea at a finer grain. What does it say about long values, under "min_values" and "max_values" or in the notes about truncation?

All your columns are flat: one value for each row. Lesson 05 asks what happens if a job has a *list* of labels.
