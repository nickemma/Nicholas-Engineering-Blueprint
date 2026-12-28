# 03 Encodings

## The problem

In your file, `kind` takes 117 bits for each event. There are three kinds. Two bits would do. And `job` counts 0, 0, 0, 1, 1, 1, 2: a child could describe a million of those in one sentence, and you spend 8 megabytes.

You could run the whole file through `gzip`. That helps, and it has a price: before you can look at a single value, all of its block must be unpacked. If you know what a column looks like, you can do better, and faster.

## The mental model

Values of one column resemble each other. Each **encoding** uses one kind of resemblance:

| Encoding | Uses that | Stores |
|---|---|---|
| **Bit packing** | All numbers lie in a small range | The smallest, and then each distance from it in as few bits as the largest one needs |
| **Delta** | Each number is close to the one before it | The first, and then the differences, packed |
| **Run length** | The same value comes many times in a row | Each value once, and how often it comes |
| **Dictionary** | Few different values, in any order | Each value once, and then its number for every row, packed |

They nest. A dictionary makes *numbers*, and those can be packed or stored as runs. The lengths of texts are numbers too.

None of them is best. So for each chunk, work out what each one would cost, and take the smallest. And write down which one it was.

## The pattern

Don't guess from the column's name. Compute the sizes, for each chunk anew.

## Build it

### Step 1. Pack bits

Numbers from 0 to 5 need 3 bits. So 8 of them fit into 3 bytes, and most of them don't start at a byte. Create `colfile/src/pack.rs`:

<!-- file: colfile/src/pack.rs -->
~~~rust
//! Numbers of `width` bits, one directly after the other.

/// How many bits the number needs.
pub fn width(largest: u64) -> u32 {
    64 - largest.leading_zeros()
}

/// Widths above 56 don't fit into the reader's window. Store such numbers plainly.
pub const WIDEST: u32 = 56;

pub fn bytes_for(n: usize, width: u32) -> usize {
    (n * width as usize).div_ceil(8)
}

pub fn pack(values: impl Iterator<Item = u64>, width: u32, out: &mut Vec<u8>) {
    let (mut window, mut filled) = (0u128, 0);
    for value in values {
        window |= (value as u128) << filled;
        filled += width;
        while filled >= 8 {
            out.push(window as u8);
            window >>= 8;
            filled -= 8;
        }
    }
    if filled > 0 {
        out.push(window as u8);
    }
}

/// Value i starts at bit i * width. Load the 8 bytes around it, shift, and cut off the rest.
pub fn unpack(bytes: &[u8], n: usize, width: u32, mut each: impl FnMut(u64)) {
    let mask = (1u64 << width) - 1;
    let window = |at: usize| {
        let mut eight = [0; 8];
        match bytes.get(at..at + 8) {
            Some(all) => eight.copy_from_slice(all),
            None => {
                let rest = &bytes[at.min(bytes.len())..]; // near the end there may be fewer than 8
                eight[..rest.len()].copy_from_slice(rest);
            }
        }
        u64::from_le_bytes(eight)
    };
    for i in 0..n {
        let bit = i * width as usize;
        each(window(bit / 8) >> (bit % 8) & mask);
    }
}
~~~

`unpack` never loops over bits. The value lies somewhere in 8 bytes, at most 7 bits away from the beginning. That's why a value may have at most 56 bits, and why it's fast.

### Step 2. Four ways to write numbers

In `colfile/src/encode.rs`, replace `ints` and `take_ints`:

<!-- edit: colfile/src/encode.rs -->
~~~rust
pub fn ints(values: &[i64], out: &mut Vec<u8>) {
    values.iter().for_each(|v| out.extend(v.to_le_bytes()));
}

pub fn take_ints(from: &mut Take, n: usize) -> Result<Vec<i64>> {
    Ok(from.bytes(n * 8)?.as_chunks().0.iter().map(|&b| i64::from_le_bytes(b)).collect())
}
~~~
~~~rust
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum How {
    Plain,
    Packed,
    Delta,
    Runs,
    Dictionary, // only for texts
}

pub const WAYS: [How; 5] = [How::Plain, How::Packed, How::Delta, How::Runs, How::Dictionary];

/// The smallest value, and the bits that the distance from it to the largest one needs.
fn range(values: impl Iterator<Item = i64>) -> (i64, u32) {
    let (low, high) = values.fold((i64::MAX, i64::MIN), |(low, high), v| (low.min(v), high.max(v)));
    if low > high { (0, 0) } else { (low, width(high.wrapping_sub(low) as u64)) }
}

fn differences(values: &[i64]) -> impl Iterator<Item = i64> {
    values.windows(2).map(|w| w[1].wrapping_sub(w[0]))
}

/// What each way would cost in bytes, without doing it. None: it can't be done.
pub fn cost(values: &[i64], how: How) -> Option<usize> {
    let packed = |n: usize, width: u32| (width <= WIDEST).then(|| 9 + bytes_for(n, width));
    match how {
        How::Plain => Some(values.len() * 8),
        How::Packed => packed(values.len(), range(values.iter().copied()).1),
        How::Delta => packed(values.len(), range(differences(values)).1).map(|c| c + 8),
        How::Runs => {
            let runs: Vec<&[i64]> = values.chunk_by(|a, b| a == b).collect();
            let ends = (range(runs.iter().map(|r| r[0])).1, range(runs.iter().map(|r| r.len() as i64)).1);
            Some(5 + 2 * 10 + packed(runs.len(), ends.0).unwrap_or(runs.len() * 8) + packed(runs.len(), ends.1)?)
        }
        How::Dictionary => None,
    }
}

/// Writes one byte that says how, and then the numbers in the cheapest way.
pub fn ints(values: &[i64], out: &mut Vec<u8>) {
    let how = WAYS.into_iter().filter(|&how| cost(values, how).is_some()).min_by_key(|&how| cost(values, how)).unwrap();
    ints_as(values, how, out);
}

pub fn ints_as(values: &[i64], how: How, out: &mut Vec<u8>) {
    out.push(how as u8);
    match how {
        How::Plain => values.iter().for_each(|v| out.extend(v.to_le_bytes())),
        How::Packed => {
            let (low, width) = range(values.iter().copied());
            out.extend(low.to_le_bytes());
            out.push(width as u8);
            pack(values.iter().map(|v| v.wrapping_sub(low) as u64), width, out);
        }
        How::Delta => {
            let (low, width) = range(differences(values));
            out.extend(values.first().unwrap_or(&0).to_le_bytes());
            out.extend(low.to_le_bytes());
            out.push(width as u8);
            pack(differences(values).map(|d| d.wrapping_sub(low) as u64), width, out);
        }
        How::Runs => {
            let runs: Vec<&[i64]> = values.chunk_by(|a, b| a == b).collect();
            out.extend((runs.len() as u32).to_le_bytes());
            for part in [runs.iter().map(|r| r[0]).collect::<Vec<_>>(), runs.iter().map(|r| r.len() as i64).collect()] {
                let packs = cost(&part, How::Packed).is_some();
                ints_as(&part, if packs { How::Packed } else { How::Plain }, out); // no runs of runs
            }
        }
        How::Dictionary => unreachable!("only for texts"),
    }
}

pub fn take_ints(from: &mut Take, n: usize) -> Result<Vec<i64>> {
    let how = from.u8()?;
    let mut values = Vec::with_capacity(n);
    match WAYS.get(how as usize) {
        Some(How::Plain) => values.extend(from.bytes(n * 8)?.as_chunks().0.iter().map(|&b| i64::from_le_bytes(b))),
        Some(How::Packed) => {
            let (low, width) = (from.i64()?, from.u8()? as u32);
            unpack(from.bytes(bytes_for(n, width))?, n, width, |v| values.push(low.wrapping_add(v as i64)));
        }
        Some(How::Delta) => {
            let (mut value, low, width) = (from.i64()?, from.i64()?, from.u8()? as u32);
            values.extend((n > 0).then_some(value));
            let steps = n.saturating_sub(1);
            unpack(from.bytes(bytes_for(steps, width))?, steps, width, |d| {
                value = value.wrapping_add(low).wrapping_add(d as i64);
                values.push(value);
            });
        }
        Some(How::Runs) => {
            let runs = from.u32()? as usize;
            let (each, lengths) = (take_ints(from, runs)?, take_ints(from, runs)?);
            each.iter().zip(&lengths).for_each(|(&v, &length)| values.extend(std::iter::repeat_n(v, length as usize)));
        }
        _ => return Err(bad(format!("numbers written in the unknown way {how}"))),
    }
    Ok(values)
}
~~~

- **`wrapping_sub` and `wrapping_add`**: the distance from `i64::MIN` to `i64::MAX` doesn't fit into an `i64`. With wrapping arithmetic it overflows on the way there, and overflows back on the way home.
- **`cost`** looks at the values without writing anything. So choosing costs a few passes over numbers that are in the cache anyway.
- **The way is written into the chunk.** Two chunks of the same column may choose differently, and the reader doesn't care.

### Step 3. A dictionary for texts

Replace `texts` and `take_texts` as well:

<!-- edit: colfile/src/encode.rs -->
~~~rust
/// The lengths, and then all letters.
pub fn texts(values: &Texts, out: &mut Vec<u8>) {
    ints(&values.iter().map(|t| t.len() as i64).collect::<Vec<_>>(), out);
    out.extend(values.all.as_bytes());
}

pub fn take_texts(from: &mut Take, n: usize) -> Result<Texts> {
    let mut end = 0;
~~~
~~~rust
/// Each different text once, in the order in which they first come, and the number of the text of each row.
pub fn dictionary(values: &Texts) -> (Texts, Vec<i64>) {
    let (mut numbers, mut different) = (HashMap::new(), Texts::default());
    let codes = values.iter().map(|text| {
        *numbers.entry(text).or_insert_with(|| {
            different.push(text);
            different.len() as i64 - 1
        })
    });
    (codes.collect(), different).swap()
}

/// Plain: the lengths, and then all letters. Dictionary: the different texts, and then the codes.
pub fn texts(values: &Texts, out: &mut Vec<u8>) {
    let (mut plain, mut coded) = (vec![How::Plain as u8], vec![How::Dictionary as u8]);
    let lengths = |t: &Texts| t.iter().map(|t| t.len() as i64).collect::<Vec<_>>();
    ints(&lengths(values), &mut plain);
    let (different, codes) = dictionary(values);
    coded.extend((different.len() as u32).to_le_bytes());
    ints(&lengths(&different), &mut coded);
    coded.extend(different.all.as_bytes());
    ints(&codes, &mut coded);
    if coded.len() < plain.len() + values.all.len() {
        out.extend(coded);
    } else {
        out.extend(plain);
        out.extend(values.all.as_bytes());
    }
}

pub fn take_texts(from: &mut Take, n: usize) -> Result<Texts> {
    match from.u8()? {
        0 => take_plain(from, n),
        4 => {
            let count = from.u32()? as usize;
            let different = take_plain(from, count)?;
            Ok(take_ints(from, n)?.into_iter().map(|code| different.get(code as usize)).collect())
        }
        other => Err(bad(format!("texts written in the unknown way {other}"))),
    }
}

fn take_plain(from: &mut Take, n: usize) -> Result<Texts> {
    let mut end = 0;
~~~

<!-- edit: colfile/src/encode.rs -->
~~~rust
    (codes.collect(), different).swap()
~~~
~~~rust
    let codes = codes.collect();
    (different, codes)
~~~

<!-- edit: colfile/src/encode.rs -->
~~~rust
use crate::column::{Column, Texts, Type, Values};
use std::io::Result;
~~~
~~~rust
use crate::column::{Column, Texts, Type, Values};
use crate::pack::{WIDEST, bytes_for, pack, unpack, width};
use std::collections::HashMap;
use std::io::Result;
~~~

<!-- edit: colfile/src/lib.rs -->
~~~rust
pub mod file;
~~~
~~~rust
pub mod file;
pub mod pack;
~~~

### Step 4. Guess, then look

Create `colfile/src/bin/ways.rs`. It writes the first row group of each column in every way, and measures how fast it can be read again:

<!-- file: colfile/src/bin/ways.rs -->
~~~rust
//! Bits per value and reading speed of each encoding, for each column of the events.
use colfile::bytes::Take;
use colfile::column::Values;
use colfile::data::{SCHEMA, events};
use colfile::encode::{How, WAYS, cost, dictionary, ints_as, take_ints};
use std::hint::black_box;
use std::time::Instant;

fn main() {
    println!("{:18}{}", "", WAYS.map(|w| format!("{:>18}", format!("{w:?}"))).join(""));
    for ((name, _), column) in SCHEMA.iter().zip(events(0..100_000)) {
        let known = (0..column.len()).filter(|&i| column.is_valid(i));
        let (numbers, label) = match &column.values {
            Values::Int(v) => (known.map(|i| v[i]).collect::<Vec<_>>(), name.to_string()),
            Values::Text(v) => (dictionary(v).1, format!("{name} (codes)")),
            Values::Float(_) => unreachable!("the events have none"),
        };
        print!("{label:18}");
        for how in WAYS {
            if how == How::Dictionary || cost(&numbers, how).is_none() {
                print!("{:>18}", "-");
                continue;
            }
            let mut bytes = vec![];
            ints_as(&numbers, how, &mut bytes);
            let times = (0..50).map(|_| {
                let start = Instant::now();
                black_box(take_ints(&mut Take(&bytes), numbers.len()).unwrap());
                start.elapsed().as_nanos()
            });
            let nanos = times.min().unwrap() as f64 / numbers.len() as f64;
            print!("{:>18}", format!("{:.2} b, {nanos:.2} ns", bytes.len() as f64 * 8.0 / numbers.len() as f64));
        }
        println!();
    }
}
~~~

For each of the six columns, write down which way will win. Then:

<!-- run: cargo build -q --release && target/release/ways -->

~~~bash
cargo build -q --release
target/release/ways
~~~

~~~text
$ cargo build -q --release
$ target/release/ways
                               Plain            Packed             Delta              Runs        Dictionary
job                 64.00 b, 0.18 ns  16.00 b, 1.14 ns   1.00 b, 2.19 ns   6.00 b, 1.23 ns                 -
tenant (codes)      64.00 b, 0.18 ns   8.00 b, 1.15 ns   9.00 b, 2.21 ns   3.86 b, 1.25 ns                 -
kind (codes)        64.00 b, 0.18 ns   2.00 b, 1.16 ns   3.00 b, 2.22 ns   1.78 b, 1.43 ns                 -
type (codes)        64.00 b, 0.18 ns   2.00 b, 1.15 ns   3.00 b, 2.14 ns   2.00 b, 5.39 ns                 -
happened            64.00 b, 0.19 ns  31.00 b, 1.16 ns  29.00 b, 2.22 ns  31.00 b, 5.39 ns                 -
units               64.00 b, 0.18 ns   8.00 b, 1.10 ns   9.00 b, 2.11 ns   9.86 b, 3.11 ns                 -
~~~

- **`job`**: each number comes three times. Delta wins: the differences are 0 or 1, so one bit each. Runs lose, because a run of three isn't long enough to pay for itself.
- **`tenant` and `kind`** change every three rows, in no order. For a customer's 8-bit code, a run of three does pay for itself. For a kind's 2 bits, only just.
- **`type`** goes round in a circle: submitted, started, finished. Every run has length one, so run length saves nothing. It doesn't cost anything either, because a list of ones packs into zero bits. But it takes five times as long to read.
- **`happened`** jumps back and forth by minutes, so its differences need nearly as many bits as the distances from the start. Sorting by time would help a lot. You'll see that in lesson 04.
- Look at the times, too. Plain numbers are only copied, at five a nanosecond. Everything else takes one or two nanoseconds for each. That's still 4 to 8 GB of plain numbers per second, more than most disks deliver. So the smaller file wins even if the CPU works harder.

<!-- run: target/release/col write data/events.col 10000000 && target/release/col info data/events.col && target/release/col sum data/events.col units -->

~~~bash
target/release/col write data/events.col 10000000
target/release/col info data/events.col
target/release/col sum data/events.col units
~~~

~~~text
$ target/release/col write data/events.col 10000000
$ target/release/col info data/events.col
10000000 rows in 100 groups, 51683701 bytes
job             1251900 bytes    1.00 bits per value
tenant          5206733 bytes    4.17 bits per value
kind            2006591 bytes    1.61 bits per value
type            2505700 bytes    2.00 bits per value
happened       36251600 bytes   29.00 bits per value
units           4451093 bytes    3.56 bits per value
$ target/release/col sum data/events.col units
151066320
~~~

From 600 MB of rows to 52, and every column can still be read on its own.

## Break it

What does the choice save? Force one: let `ints` always use `Delta`, because it won for the first column that somebody looked at.

<!-- edit: colfile/src/encode.rs -->
~~~rust
    let how = WAYS.into_iter().filter(|&how| cost(values, how).is_some()).min_by_key(|&how| cost(values, how)).unwrap();
~~~
~~~rust
    let how = if cost(values, How::Delta).is_some() { How::Delta } else { How::Plain };
~~~

<!-- run: cargo build -q --release && target/release/col write data/delta.col 10000000 && target/release/col info data/delta.col -->

~~~bash
cargo build -q --release && target/release/col write data/delta.col 10000000 && target/release/col info data/delta.col
~~~

~~~text
$ cargo build -q --release && target/release/col write data/delta.col 10000000 && target/release/col info data/delta.col
10000000 rows in 100 groups, 60920648 bytes
job             1251900 bytes    1.00 bits per value
tenant         11454100 bytes    9.16 bits per value
kind            3756300 bytes    3.01 bits per value
type            3344838 bytes    2.68 bits per value
happened       36251600 bytes   29.00 bits per value
units           4851826 bytes    3.88 bits per value
~~~

Nothing failed, and all tests would pass. `tenant` takes twice as much. `kind` and `units` grew too, since the difference of two random numbers needs one bit *more* than the numbers. Put the choice back:

<!-- edit: colfile/src/encode.rs -->
~~~rust
    let how = if cost(values, How::Delta).is_some() { How::Delta } else { How::Plain };
~~~
~~~rust
    let how = WAYS.into_iter().filter(|&how| cost(values, how).is_some()).min_by_key(|&how| cost(values, how)).unwrap();
~~~

## Check it

The test from lesson 02 already has the nasty shapes: constant, sorted, tiny, `i64::MIN` next to `i64::MAX`, and empty texts. But `ints` picks one way for each, so some ways may never see some shapes. Test each way with each shape. Append to `colfile/tests/roundtrip.rs`:

<!-- append: colfile/tests/roundtrip.rs -->
~~~rust
#[test]
fn every_way_keeps_every_number() {
    use colfile::{bytes::Take, encode};
    let (mut dice, mut tried) = (Dice(3), [0; 5]);
    for round in 0..2_000 {
        let rows = [0, 1, 2, 7, 8, 9, 100][round % 7];
        let Values::Int(numbers) = random(&mut dice, Type::Int, rows).values else { unreachable!() };
        for how in encode::WAYS {
            let Some(cost) = encode::cost(&numbers, how) else { continue };
            let mut bytes = vec![];
            encode::ints_as(&numbers, how, &mut bytes);
            assert!(bytes.len() <= cost + 1 + 8, "{how:?} promised {cost} bytes, and took {}", bytes.len());
            assert_eq!(encode::take_ints(&mut Take(&bytes), rows).unwrap(), numbers, "{how:?}");
            tried[how as usize] += 1;
        }
    }
    assert!(tried[..4].iter().all(|&n| n > 500), "{tried:?}");
}
~~~

<!-- run: set -o pipefail && cargo test -q 2>&1 | grep -E 'test result: ok. [23]' -->

~~~bash
cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
~~~

~~~text
$ cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.15s
~~~

The last line of the test matters. Without it, a mistake in `cost` that always says "can't be done" would make the test very green and very empty.

**Explain it:** Which resemblance does each encoding use? Why is run length bad for `type`? Why does delta need more bits for random numbers? Why does each chunk say how it was written? Why wrapping arithmetic?

**Read.** Daniel Lemire and Leonid Boytsov, [*Decoding billions of integers per second through vectorization*](https://arxiv.org/abs/1209.2137), the abstract and section 1. How fast are they, compared with your nanosecond? Then look at Parquet's list of [encodings](https://parquet.apache.org/docs/file-format/data-pages/encodings/), and match each with one of yours.

You read only the columns that you need now, and they're small. But a question about one hour still reads all days. Lesson 04 skips the rest.
