# 05 Lists inside a row

## The problem

Jobs get labels: `["nightly", "gpu"]`. One job has two of them, the next has none, and for the third nobody knows. How do you store that in columns? If you write all labels one after the other, you've lost whose they are. If you join them with commas, you have text again, and must take it apart for every question.

Events in real systems are full of this: lists, objects, and lists of objects. Parquet was made for them.

## The mental model

Four things look alike, and mean something different:

~~~text
["nightly", "gpu"]     two labels
[]                     no labels, and we know that
null                   we don't know
[null]                 one label, and we don't know which
~~~

There are two ways to keep them apart.

- **Lengths.** One column with the number of labels of each row, or unknown, and one with all labels. To find row 7's labels, add up the lengths before it. Your `Texts` does the same with letters. Arrow, the common format for columns in memory, does it like this.
- **Levels.** For each label, two small numbers. The **repetition level** says whether it starts a new row (0) or goes on with the same list (1). The **definition level** says how much is there: 0, no list. 1, an empty list. 2, a label that isn't known. 3, a label. This is what Parquet does, after Google's Dremel.

With one list, lengths are simpler. Levels win when things are nested deeper: however many lists lie inside each other, each column of real values has just two columns of tiny numbers beside it, and can be read alone.

## The pattern

Turn the structure into plain columns of small numbers. You already know how to make those tiny.

## Build it

Create `colfile/src/nested.rs`:

<!-- file: colfile/src/nested.rs -->
~~~rust
//! A list of texts in each row, as flat columns, in two ways.
use crate::column::{Cell, Column, Texts, Values};
use crate::encode::encode;

/// Unknown, or a list of labels that may themselves be unknown.
pub type Row = Option<Vec<Option<String>>>;

fn labels(items: Vec<Option<&str>>) -> Column {
    let valid = items.iter().map(Option::is_some).collect();
    Column { values: Values::Text(items.iter().map(|t| t.unwrap_or("")).collect::<Texts>()), valid: Some(valid) }.tidy()
}

fn owned(cell: Cell) -> Option<String> {
    if let Cell::Text(t) = cell { Some(t.to_string()) } else { None }
}

/// One length for each row, and all labels.
pub struct Lengths {
    pub lengths: Column,
    pub items: Column,
}

impl Lengths {
    pub fn of(rows: &[Row]) -> Lengths {
        let lengths = Column::ints(rows.iter().map(|row| row.as_ref().map(|list| list.len() as i64)));
        Lengths { lengths, items: labels(rows.iter().flatten().flatten().map(Option::as_deref).collect()) }
    }

    pub fn rows(&self) -> Vec<Row> {
        let mut next = 0;
        (0..self.lengths.len()).map(|i| {
            let Cell::Int(length) = self.lengths.get(i) else { return None };
            next += length as usize;
            Some((next - length as usize..next).map(|at| owned(self.items.get(at))).collect())
        }).collect()
    }

    pub fn bytes(&self) -> usize {
        encode(&self.lengths).len() + encode(&self.items).len()
    }
}

/// Two levels for each label, and one pair for each row without any. Only known labels are in `items`.
pub struct Levels {
    pub repeats: Column,
    pub defined: Column,
    pub items: Column,
}

impl Levels {
    pub fn of(rows: &[Row]) -> Levels {
        let (mut repeats, mut defined, mut items) = (vec![], vec![], vec![]);
        for row in rows {
            let entries = match row {
                None => vec![(0, None)],
                Some(list) if list.is_empty() => vec![(1, None)],
                Some(list) => list.iter().map(|label| (if label.is_some() { 3 } else { 2 }, label.as_deref())).collect(),
            };
            for (place, (level, label)) in entries.into_iter().enumerate() {
                repeats.push((place > 0) as i64);
                defined.push(level);
                items.extend(label.map(Some));
            }
        }
        Levels { repeats: Column::new(Values::Int(repeats)), defined: Column::new(Values::Int(defined)), items: labels(items) }
    }

    pub fn rows(&self) -> Vec<Row> {
        let (mut rows, mut next): (Vec<Row>, _) = (vec![], 0);
        for i in 0..self.repeats.len() {
            let (Cell::Int(repeats), Cell::Int(defined)) = (self.repeats.get(i), self.defined.get(i)) else { unreachable!() };
            if repeats == 0 {
                rows.push((defined > 0).then(Vec::new));
            }
            if defined >= 2 {
                let label = (defined == 3).then(|| { next += 1; owned(self.items.get(next - 1)) }).flatten();
                rows.last_mut().unwrap().as_mut().unwrap().push(label);
            }
        }
        rows
    }

    pub fn bytes(&self) -> usize {
        encode(&self.repeats).len() + encode(&self.defined).len() + encode(&self.items).len()
    }
}

/// Labels for `n` jobs. `most` is the largest number of labels that a job has.
pub fn random_rows(seed: u64, n: u64, most: u64) -> Vec<Row> {
    let dice = |i: u64, k: u64| crate::data::mix(crate::data::mix(seed << 40 | i) + k);
    (0..n).map(|i| {
        let list = (0..dice(i, 0) % (most + 1)).map(|k| (!dice(i, k + 2).is_multiple_of(20)).then(|| format!("label-{}", dice(i, k + 2) % 30)));
        (!dice(i, 1).is_multiple_of(10)).then(|| list.collect())
    }).collect()
}
~~~

<!-- edit: colfile/src/lib.rs -->
~~~rust
pub mod file;
~~~
~~~rust
pub mod file;
pub mod nested;
~~~

Before you go on, do the four rows from above on paper. How many entries does each way have in each of its columns? Then let the program print them. Create `colfile/src/bin/labels.rs`:

<!-- file: colfile/src/bin/labels.rs -->
~~~rust
//! Four rows in both ways, and then the size of a million rows.
use colfile::column::{Cell, Column};
use colfile::nested::{Lengths, Levels, random_rows};

fn show(name: &str, column: &Column) {
    let cells: Vec<String> = (0..column.len()).map(|i| match column.get(i) {
        Cell::Text(t) => t.to_string(),
        Cell::Int(n) => n.to_string(),
        _ => "null".into(),
    }).collect();
    println!("  {name:8} {}", cells.join(", "));
}

fn main() {
    let text = |t: &str| Some(t.to_string());
    let rows = vec![Some(vec![text("nightly"), text("gpu")]), Some(vec![]), None, Some(vec![None])];
    let (lengths, levels) = (Lengths::of(&rows), Levels::of(&rows));
    println!("lengths");
    show("lengths", &lengths.lengths);
    show("items", &lengths.items);
    println!("levels");
    show("repeats", &levels.repeats);
    show("defined", &levels.defined);
    show("items", &levels.items);
    println!("bytes for a million rows");
    for most in [1, 4, 20] {
        let rows = random_rows(1, 1_000_000, most);
        println!("  up to {most:2} labels: {:>9} with lengths, {:>9} with levels", Lengths::of(&rows).bytes(), Levels::of(&rows).bytes());
    }
}
~~~

<!-- run: cargo run -q --release --bin labels -->

~~~bash
cargo run -q --release --bin labels
~~~

~~~text
$ cargo run -q --release --bin labels
lengths
  lengths  2, 0, null, 1
  items    nightly, gpu, null
levels
  repeats  0, 1, 0, 0, 0
  defined  3, 3, 1, 0, 2
  items    nightly, gpu
bytes for a million rows
  up to  1 labels:    561719 with lengths,    517959 with levels
  up to  4 labels:   1756999 with lengths,   1849995 with levels
  up to 20 labels:   7151980 with lengths,   7853568 with levels
~~~

Read the levels from left to right, like a program. *0, 3*: a new row, with a label. *1, 3*: the same row, another label. *0, 1*: a new row, with an empty list. *0, 0*: a new row, with nothing. *0, 2*: a new row, with a label that isn't known.

The sizes are close. With long lists, one length for each row is cheaper than two levels for each label. With mostly short ones, the difference is small. So size isn't what decides. Ask which questions you want to be cheap. "How many labels does each job have?" needs only `lengths`, or both level columns. "Which labels exist?" needs only `items`, in both ways.

## Break it

The easiest mistake is to forget one of the four cases. Many programs treat *unknown* and *empty* as the same. Let `Levels` do that: write 1 for both.

<!-- edit: colfile/src/nested.rs -->
~~~rust
                None => vec![(0, None)],
~~~
~~~rust
                None => vec![(1, None)],
~~~

And a test for both ways. Append to `colfile/src/nested.rs`:

<!-- append: colfile/src/nested.rs -->
~~~rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_ways_give_the_rows_back() {
        for seed in 0..200 {
            let rows = random_rows(seed, seed % 40, seed % 5);
            assert_eq!(Lengths::of(&rows).rows(), rows, "lengths");
            assert_eq!(Levels::of(&rows).rows(), rows, "levels");
        }
    }
}
~~~

~~~bash
cargo test -q --lib nested 2>&1 | grep -E 'panicked|levels$|test result'
~~~

~~~text
$ cargo test -q --lib nested 2>&1 | grep -E 'panicked|levels$|test result'
thread 'nested::tests::both_ways_give_the_rows_back' (3376745) panicked at colfile/src/nested.rs:106:13:
assertion `left == right` failed: levels
test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s
~~~

<!-- run: ! cargo test -q --lib nested -->

"This job has no labels" and "we don't know its labels" lead to different decisions. If you ever have to merge the two, do it in a query, where everybody can see it. The file must keep them apart.

<!-- edit: colfile/src/nested.rs -->
~~~rust
                None => vec![(1, None)],
~~~
~~~rust
                None => vec![(0, None)],
~~~

## Check it

<!-- run: set -o pipefail && cargo test -q 2>&1 | grep -E 'test result: ok. [23]' -->

~~~bash
cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
~~~

~~~text
$ cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.17s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.11s
~~~

Your file format stays flat, because the query engine in the next module wants flat columns. Putting lists into the file is the first of the [exercises](../exercises.md).

**On paper:** each job has a list of *attempts*, and each attempt has a list of *machines*. How many repetition levels are there now, and what does each mean? What would the way with lengths need for the same thing?

**Explain it:** Which four cases must stay apart? What do the two levels of an entry say? Why does a row without labels still need an entry in `Levels`, and in which column doesn't it have one? Which way can answer "how many labels" from one column?

**Read.** Sergey Melnik and others, [*Dremel: Interactive Analysis of Web-Scale Datasets*](https://research.google/pubs/dremel-interactive-analysis-of-web-scale-datasets-2/) (2010), section 4.1, with figures 2 and 3. Work through the levels of `Name.Language.Code` with a pencil. It's the one place in this track where a pencil is faster than a computer.

Your reader has only ever seen files that you wrote. Lesson 06 gives it others.
