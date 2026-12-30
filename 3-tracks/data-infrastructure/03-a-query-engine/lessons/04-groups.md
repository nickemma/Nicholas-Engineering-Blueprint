# 04 Groups

## The problem

`GROUP BY tenant` is the question that people ask most, and in your engine it's still slow: a `HashMap` whose key is a list of values, made anew for each of 10 million rows, for just 200 customers.

## The mental model

- **Two questions, one after the other.** *Which group does this row belong to?* The answer is a number, 0, 1, 2, and so on. Then: *add the value to total number 17.* The second one is a simple loop over an array.
- **A hash table that holds only numbers.** The keys lie in columns, like everything else. The table itself is an array of small slots, and each says "look at group 17". A slot takes 4 bytes, so for many groups it stays in the cache.
- **First the hash, then the key.** Two rows with different hashes are never equal. Only if the hashes are the same do we compare the keys, and that's nearly always a hit.
- **If the slot is taken by somebody else, look at the next one.** With at least half of the slots free, that's rarely far. This is *open addressing*. Rust's own `HashMap` works like this too, but it can't look at a whole batch.

## The pattern

Turn keys into small numbers as early as you can. After that, everything is an array.

## Build it

### Step 1. Hashes, column by column

Create `engine/src/hash.rs`. We'll start with a version that has a mistake in it. Try to see it:

<!-- file: engine/src/hash.rs -->
~~~rust
//! Hashes of whole rows, column by column.
use colfile::column::{Column, Values};
use std::borrow::Cow;

fn mix(hash: u64, value: u64) -> u64 {
    let product = (hash ^ value) as u128 * 0x9E37_79B9_7F4A_7C15_F39C_C060_5CED_C835;
    (product >> 64) as u64 ^ product as u64
}

fn text(hash: u64, text: &str) -> u64 {
    let (eights, rest) = text.as_bytes().as_chunks::<8>();
    let mut last = [0; 8];
    last[..rest.len()].copy_from_slice(rest);
    let hash = eights.iter().fold(hash, |hash, eight| mix(hash, u64::from_le_bytes(*eight)));
    mix(hash, u64::from_le_bytes(last) ^ (text.len() as u64) << 56)
}

/// One number for each row. Rows with equal keys have equal numbers, and unknown counts as a value here.
pub fn hashes(keys: &[Cow<Column>], rows: usize) -> Vec<u64> {
    let mut hashes = vec![0x5EED; rows];
    for key in keys {
        let each = hashes.iter_mut().enumerate();
        match &key.values {
            Values::Int(v) => each.for_each(|(i, hash)| *hash = mix(*hash, v[i] as u64)),
            Values::Float(v) => each.for_each(|(i, hash)| *hash = mix(*hash, (v[i] + 0.0).to_bits())), // no minus zero
            Values::Text(v) => each.for_each(|(i, hash)| *hash = text(*hash, v.get(i))),
        }
        if let Some(valid) = &key.valid {
            hashes.iter_mut().zip(valid).filter(|(_, known)| !**known).for_each(|(hash, _)| *hash = mix(*hash, 0x4E55_4C4C));
        }
    }
    hashes
}

/// Whether row `i` here has the same keys as row `j` there. Two unknown values are the same here.
pub fn same(here: &[Cow<Column>], i: usize, there: &[Column], j: usize) -> bool {
    here.iter().zip(there).all(|(a, b)| match (a.is_valid(i), b.is_valid(j)) {
        (true, true) => match (&a.values, &b.values) {
            (Values::Int(a), Values::Int(b)) => a[i] == b[j],
            (Values::Float(a), Values::Float(b)) => a[i] == b[j],
            (Values::Text(a), Values::Text(b)) => a.get(i) == b.get(j),
            _ => unreachable!("the planner has checked all kinds"),
        },
        (a, b) => a == b,
    })
}
~~~

Two hashes go together by *multiplying*: 64 bits times 64 bits are 128, and both halves are mixed. That spreads small numbers like 1, 2, 3 over all slots, and it's one instruction.

### Step 2. The totals

One type for each function, and each holds one array over all groups. There's no `Total` object for each group any more:

<!-- file: engine/src/totals.rs -->
~~~rust
//! What sum(), count() and the others know so far, for each group.
use crate::batch::from_values;
use crate::plan::{Func, Kind};
use colfile::bytes::bad;
use colfile::column::{Cell, Column, Value, Values};
use std::cmp::Ordering;
use std::io::Result;

/// One call's results so far, one for each group.
pub enum Totals {
    Count(Vec<i64>),
    Whole(Vec<i64>, Vec<bool>), // the sum, and whether there was any value
    Float(Vec<f64>, Vec<bool>),
    Average(Vec<f64>, Vec<i64>),
    Best(Ordering, Kind, Vec<Value>), // the smallest value or the largest
}

impl Totals {
    pub fn new(func: Func, kind: Kind) -> Totals {
        match (func, kind) {
            (Func::Count, _) => Totals::Count(vec![]),
            (Func::Avg, _) => Totals::Average(vec![], vec![]),
            (Func::Sum, Kind::Float) => Totals::Float(vec![], vec![]),
            (Func::Sum, _) => Totals::Whole(vec![], vec![]),
            (Func::Min, kind) => Totals::Best(Ordering::Less, kind, vec![]),
            (Func::Max, kind) => Totals::Best(Ordering::Greater, kind, vec![]),
        }
    }

    /// Makes room for new groups, which have no values yet.
    pub fn grow(&mut self, len: usize) {
        match self {
            Totals::Count(count) => count.resize(len, 0),
            Totals::Whole(sum, any) => (sum.resize(len, 0), any.resize(len, false)).0,
            Totals::Float(sum, any) => (sum.resize(len, 0.0), any.resize(len, false)).0,
            Totals::Average(sum, count) => (sum.resize(len, 0.0), count.resize(len, 0)).0,
            Totals::Best(_, _, best) => best.resize(len, Value::Null),
        }
    }

    /// Adds row i to group `groups[i]`.
    pub fn add(&mut self, groups: &[u32], arg: Option<&Column>) -> Result<()> {
        let valid = arg.and_then(|arg| arg.valid.as_deref());
        let rows = || groups.iter().enumerate().filter(|(i, _)| valid.is_none_or(|valid| valid[*i])).map(|(i, &group)| (i, group as usize));
        match (self, arg.map(|arg| &arg.values)) {
            (Totals::Count(count), _) => rows().for_each(|(_, group)| count[group] += 1),
            (Totals::Whole(sum, any), Some(Values::Int(v))) => {
                for (i, group) in rows() {
                    sum[group] = sum[group].checked_add(v[i]).ok_or_else(|| bad("a sum doesn't fit into 64 bits"))?;
                    any[group] = true;
                }
            }
            (Totals::Float(sum, any), Some(Values::Float(v))) => rows().for_each(|(i, group)| (sum[group], any[group]) = (sum[group] + v[i], true)),
            (Totals::Average(sum, count), Some(Values::Int(v))) => rows().for_each(|(i, group)| (sum[group], count[group]) = (sum[group] + v[i] as f64, count[group] + 1)),
            (Totals::Average(sum, count), Some(Values::Float(v))) => rows().for_each(|(i, group)| (sum[group], count[group]) = (sum[group] + v[i], count[group] + 1)),
            (Totals::Best(want, _, best), Some(_)) => {
                for (i, group) in rows() {
                    let cell = arg.unwrap().get(i);
                    if best[group] == Value::Null || order(cell, &best[group]) == Some(*want) {
                        best[group] = cell.into();
                    }
                }
            }
            _ => unreachable!("the planner has checked all kinds"),
        }
        Ok(())
    }

    pub fn finish(self) -> Column {
        match self {
            Totals::Count(count) => Column::new(Values::Int(count)),
            Totals::Whole(sum, any) => Column { values: Values::Int(sum), valid: Some(any) }.tidy(),
            Totals::Float(sum, any) => Column { values: Values::Float(sum), valid: Some(any) }.tidy(),
            Totals::Average(sum, count) => {
                let valid = count.iter().map(|&count| count > 0).collect();
                Column { values: Values::Float(sum.iter().zip(&count).map(|(sum, &count)| if count > 0 { sum / count as f64 } else { 0.0 }).collect()), valid: Some(valid) }.tidy()
            }
            Totals::Best(_, kind, best) => from_values(best.iter(), kind),
        }
    }
}

fn order(a: Cell, b: &Value) -> Option<Ordering> {
    match (a, b) {
        (Cell::Int(a), Value::Int(b)) => a.partial_cmp(b),
        (Cell::Float(a), Value::Float(b)) => a.partial_cmp(b),
        (Cell::Text(a), Value::Text(b)) => Some(a.cmp(b)),
        _ => None,
    }
}
~~~

### Step 3. The groups

<!-- edit: engine/src/batch.rs -->
~~~rust
}

/// A column of single values.
~~~
~~~rust
}

/// One value more, copied from row `i` of another column.
pub fn push(to: &mut Column, from: &Column, i: usize) {
    let known = from.is_valid(i);
    if !known || to.valid.is_some() {
        let old = to.len();
        to.valid.get_or_insert_with(|| vec![true; old]).push(known);
    }
    match (&mut to.values, &from.values) {
        (Values::Int(to), Values::Int(from)) => to.push(from[i]),
        (Values::Float(to), Values::Float(from)) => to.push(from[i]),
        (Values::Text(to), Values::Text(from)) => to.push(from.get(i)),
        _ => unreachable!("the planner has checked all kinds"),
    }
}

/// A column of single values.
~~~

<!-- file: engine/src/group.rs -->
~~~rust
//! GROUP BY: gives each key a number, and each number its totals.
use crate::batch::{Batch, push};
use crate::hash::{hashes, same};
use crate::plan::{Call, Expr, Field, Func, Kind};
use crate::run::{Node, Sink};
use crate::totals::Totals;
use crate::vector::column;
use colfile::column::Column;
use std::borrow::Cow;
use std::io::Result;

const FREE: u32 = u32::MAX;

/// Gives each different key a number: 0, 1, 2, ...
pub struct Index {
    pub keys: Vec<Column>, // the key of group 0, of group 1, ...
    pub hashes: Vec<u64>,
    slots: Vec<u32>, // the hash says where to look first. A power of two, and at least half of it is free
}

impl Index {
    pub fn new(kinds: &[Kind]) -> Index {
        Index { keys: Batch::empty(kinds).columns, hashes: vec![], slots: vec![FREE; 1024] }
    }

    pub fn count(&self) -> usize {
        self.hashes.len()
    }

    /// The number of each row's group. New keys get new numbers.
    pub fn find(&mut self, keys: &[Cow<Column>], rows: usize) -> Vec<u32> {
        let new = hashes(keys, rows);
        new.iter().enumerate().map(|(row, &hash)| {
            if self.count() * 2 >= self.slots.len() {
                self.grow();
            }
            let mut at = hash as usize & (self.slots.len() - 1);
            loop {
                match self.slots[at] {
                    FREE => break,
                    group if self.hashes[group as usize] == hash && same(keys, row, &self.keys, group as usize) => return group,
                    _ => at = (at + 1) & (self.slots.len() - 1),
                }
            }
            self.slots[at] = self.count() as u32;
            self.hashes.push(hash);
            self.keys.iter_mut().zip(keys).for_each(|(to, from)| push(to, from, row));
            self.slots[at]
        }).collect()
    }

    fn grow(&mut self) {
        let size = self.slots.len() * 4;
        self.slots = vec![FREE; size];
        for (group, &hash) in self.hashes.iter().enumerate() {
            let mut at = hash as usize & (size - 1);
            while self.slots[at] != FREE {
                at = (at + 1) & (size - 1);
            }
            self.slots[at] = group as u32;
        }
    }
}

pub struct Group<'a> {
    input: Box<dyn Node + 'a>,
    keys: &'a [Expr],
    calls: &'a [Call],
    kinds: Vec<Kind>,       // of the keys
    totals: Vec<(Func, Kind)>, // the function of each call, and the kind of its argument
}

impl<'a> Group<'a> {
    pub fn new(input: Box<dyn Node + 'a>, fields: &[Field], keys: &'a [Expr], calls: &'a [Call]) -> Result<Group<'a>> {
        let kinds = keys.iter().map(|key| key.kind(fields)).collect::<Result<_>>()?;
        let totals = calls.iter().map(|call| Ok((call.func, call.arg.as_ref().map_or(Ok(Kind::Int), |arg| arg.kind(fields))?))).collect::<Result<_>>()?;
        Ok(Group { input, keys, calls, kinds, totals })
    }
}

impl Node for Group<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        let mut index = Index::new(&self.kinds);
        let mut totals: Vec<Totals> = self.totals.iter().map(|&(func, kind)| Totals::new(func, kind)).collect();
        self.input.run(&mut |batch| {
            let keys = self.keys.iter().map(|key| column(key, &batch)).collect::<Result<Vec<_>>>()?;
            let groups = index.find(&keys, batch.rows);
            for (total, call) in totals.iter_mut().zip(self.calls) {
                let arg = call.arg.as_ref().map(|arg| column(arg, &batch)).transpose()?;
                total.grow(index.count());
                total.add(&groups, arg.as_deref())?;
            }
            Ok(())
        })?;
        if self.keys.is_empty() && index.count() == 0 {
            index.find(&[], 1); // a question about all rows has an answer even if there are none
            totals.iter_mut().for_each(|total| total.grow(1));
        }
        let rows = index.count();
        let columns = index.keys.into_iter().map(Column::tidy).chain(totals.into_iter().map(Totals::finish)).collect();
        Batch { columns, rows }.pieces().try_for_each(each)
    }
}
~~~

Sorting also has to wait for all rows, so it gets its step now, too. It doesn't move the rows around while it sorts. It sorts their *numbers*:

<!-- file: engine/src/sort.rs -->
~~~rust
//! ORDER BY.
use crate::batch::{Batch, ROWS};
use crate::plan::{By, Kind};
use crate::run::{Node, Sink};
use crate::vector::column;
use colfile::column::{Column, Values};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::io::Result;

pub struct Sort<'a> {
    pub input: Box<dyn Node + 'a>,
    pub kinds: Vec<Kind>,
    pub by: &'a [By],
}

/// How two rows of the same columns follow each other. Unknown values come last, in both directions.
pub fn compare(by: &[By], keys: &[Cow<Column>], i: usize, j: usize) -> Ordering {
    for (by, key) in by.iter().zip(keys) {
        let order = match (key.is_valid(i), key.is_valid(j)) {
            (true, true) => {
                let order = match &key.values {
                    Values::Int(v) => v[i].cmp(&v[j]),
                    Values::Float(v) => v[i].partial_cmp(&v[j]).unwrap_or(Ordering::Equal),
                    Values::Text(v) => v.get(i).cmp(v.get(j)),
                };
                if by.descending { order.reverse() } else { order }
            }
            (a, b) => b.cmp(&a),
        };
        if order.is_ne() {
            return order;
        }
    }
    Ordering::Equal
}

impl Node for Sort<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        let mut all = Batch::empty(&self.kinds);
        self.input.run(&mut |batch| { all.append(&batch); Ok(()) })?;
        let keys = self.by.iter().map(|by| column(&by.expr, &all)).collect::<Result<Vec<_>>>()?;
        let mut rows: Vec<u32> = (0..all.rows as u32).collect();
        rows.sort_by(|&i, &j| compare(self.by, &keys, i as usize, j as usize));
        rows.chunks(ROWS).try_for_each(|rows| each(all.take(rows)))
    }
}
~~~

<!-- edit: engine/src/lib.rs -->
~~~rust
pub mod plan;
pub mod row;
pub mod run;
pub mod sql;
~~~
~~~rust
pub mod group;
pub mod hash;
pub mod plan;
pub mod row;
pub mod run;
pub mod sort;
pub mod sql;
pub mod totals;
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
use crate::plan::{Expr, Plan};
~~~
~~~rust
use crate::group::Group;
use crate::plan::{Expr, Plan};
use crate::sort::Sort;
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
    counters.push(counter.clone());
~~~
~~~rust
    counters.push(counter.clone());
    let kinds = |plan: &Plan| plan.fields().iter().map(|f| f.kind).collect::<Vec<_>>();
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
        Plan::Limit { input: from, rows } => Box::new(Limit { input: input(from)?, rows: *rows, given: AtomicUsize::new(0) }),
~~~
~~~rust
        Plan::Limit { input: from, rows } => Box::new(Limit { input: input(from)?, rows: *rows, given: AtomicUsize::new(0) }),
        Plan::Group { input: from, keys, calls } => Box::new(Group::new(input(from)?, &from.fields(), keys, calls)?),
        Plan::Sort { input: from, by } => Box::new(Sort { input: input(from)?, kinds: kinds(from), by }),
~~~

<!-- run: cargo build -q --release && for how in --rows --batches; do echo "== $how"; time target/release/engine data/shop "SELECT tenant, count(*), sum(units) FROM events GROUP BY tenant ORDER BY 3 DESC LIMIT 3" $how; done -->

~~~bash
cargo build -q --release
for how in --rows --batches; do
  echo "== $how"
  time target/release/engine data/shop "SELECT tenant, count(*), sum(units) FROM events GROUP BY tenant ORDER BY 3 DESC LIMIT 3" $how
done
~~~

~~~text
$ cargo build -q --release
$ for how in --rows --batches; do
  echo "== $how"
  time target/release/engine data/shop "SELECT tenant, count(*), sum(units) FROM events GROUP BY tenant ORDER BY 3 DESC LIMIT 3" $how
done
== --rows
tenant	count(*)	sum(units)
tenant-000	1707156	25803641
tenant-001	444003	6661256
tenant-002	312000	4705534

real	0m3.758s
user	0m3.518s
sys	0m0.240s
== --batches
tenant	count(*)	sum(units)
tenant-000	1707156	25803641
tenant-001	444003	6661256
tenant-002	312000	4705534

real	0m1.588s
user	0m1.030s
sys	0m0.558s
~~~

### Step 4. Ask the judge

~~~bash
uv run -q python py/compare.py 60 | cut -c1-200
~~~

~~~text
$ uv run -q python py/compare.py 60 | cut -c1-200
SEED=0
SELECT DISTINCT (a.x + (b.id - b.id)), ((a.id - a.n) - (-3 * b.n)), a.s FROM t0 a LEFT JOIN t2 b ON a.id % 5 = b.n WHERE ((b.x + (b.n + (b.id + a.id))) IS NULL OR ((a.x + b.n) < ((b.id % 2) - (3 % -4)
ours   36 rows: [['NULL', 'NULL', ''], ['NULL', 'NULL', ''], ['NULL', 'NULL', ''], ['NULL', 'NULL', 'NULL'], ['NULL', 'NULL', 'NULL']]
DuckDB 6 rows: [['NULL', 'NULL', ''], ['NULL', 'NULL', 'NULL'], ['NULL', 'NULL', 'a'], ['NULL', 'NULL', 'ab'], ['NULL', 'NULL', 'b']]
~~~

<!-- run: uv run -q python py/compare.py 60 | grep -q '^SEED=' -->

The result has several groups for one key, and all of them say `NULL`. Take a minute, and find it. A hint: which value is *under* a `NULL`, and who looks at it?

In lesson 03, `a + b` was calculated for all rows. Where `a` isn't known, there's a zero, and the result is whatever `b` is. The mask says "unknown", but the *hash* never asked the mask before it looked at the value. So unknown rows with different leftovers get different hashes, and different groups.

<!-- edit: engine/src/hash.rs -->
~~~rust
        let each = hashes.iter_mut().enumerate();
~~~
~~~rust
        let before = key.valid.as_ref().map(|_| hashes.clone());
        let each = hashes.iter_mut().enumerate();
~~~

<!-- edit: engine/src/hash.rs -->
~~~rust
        if let Some(valid) = &key.valid {
            hashes.iter_mut().zip(valid).filter(|(_, known)| !**known).for_each(|(hash, _)| *hash = mix(*hash, 0x4E55_4C4C));
        }
~~~
~~~rust
        // Below an unknown value, there may be anything. It must not count.
        if let (Some(valid), Some(before)) = (&key.valid, before) {
            (0..rows).filter(|&i| !valid[i]).for_each(|i| hashes[i] = mix(before[i], 0x4E55_4C4C));
        }
~~~

<!-- run: cargo build -q --release && uv run -q python py/compare.py 100 -->

~~~bash
cargo build -q --release
uv run -q python py/compare.py 100
~~~

~~~text
$ cargo build -q --release
$ uv run -q python py/compare.py 100
6000 questions, all answers the same
~~~

You'd hardly have found this by thinking about groups. It needs an expression, with an unknown value, as a key. Random questions have no idea what's unlikely.

## Break it

Is a good hash worth the trouble? Use one that everybody has written at some time: the number itself.

<!-- run: cp engine/src/hash.rs /tmp/hash.rs && question="SELECT job * 4096, count(*) FROM events WHERE job < 100000 GROUP BY job * 4096 LIMIT 1" && target/release/engine data/shop "$question" --analyze | grep Group && sed -i '/^fn mix/,/^}/c\fn mix(hash: u64, value: u64) -> u64 {\n    hash ^ value\n}' engine/src/hash.rs && cargo build -q --release && target/release/engine data/shop "$question" --analyze | grep Group && cp /tmp/hash.rs engine/src/hash.rs && cargo build -q --release -->

~~~bash
cp engine/src/hash.rs /tmp/hash.rs
question="SELECT job * 4096, count(*) FROM events WHERE job < 100000 GROUP BY job * 4096 LIMIT 1"
target/release/engine data/shop "$question" --analyze | grep Group
sed -i '/^fn mix/,/^}/c\fn mix(hash: u64, value: u64) -> u64 {\n    hash ^ value\n}' engine/src/hash.rs
cargo build -q --release
target/release/engine data/shop "$question" --analyze | grep Group
cp /tmp/hash.rs engine/src/hash.rs && cargo build -q --release
~~~

~~~text
$ cp engine/src/hash.rs /tmp/hash.rs
$ question="SELECT job * 4096, count(*) FROM events WHERE job < 100000 GROUP BY job * 4096 LIMIT 1"
$ target/release/engine data/shop "$question" --analyze | grep Group
      4096       18      Group by [(events.job * 4096)] count(*)
$ sed -i '/^fn mix/,/^}/c\fn mix(hash: u64, value: u64) -> u64 {\n    hash ^ value\n}' engine/src/hash.rs
$ cargo build -q --release
$ target/release/engine data/shop "$question" --analyze | grep Group
      4096      494      Group by [(events.job * 4096)] count(*)
$ cp /tmp/hash.rs engine/src/hash.rs && cargo build -q --release
~~~

The last bits of the hash choose the slot, and all these keys end with the same twelve bits. So they all want to sit in the same few places, and each row walks past thousands of others. Real keys look like this more often than you'd think: times in whole seconds, addresses, numbers with a fixed ending. If somebody can choose the keys, they can do it to you on purpose.

## Check it

<!-- run: target/release/engine data/tiny "SELECT count(*), sum(units), min(kind) FROM events WHERE job < 0" && target/release/engine data/tiny "SELECT kind, count(*) FROM events WHERE job < 0 GROUP BY kind" && target/release/engine data/shop "SELECT job, count(*) FROM events GROUP BY job LIMIT 1" --analyze -->

~~~bash
target/release/engine data/tiny "SELECT count(*), sum(units), min(kind) FROM events WHERE job < 0"
target/release/engine data/tiny "SELECT kind, count(*) FROM events WHERE job < 0 GROUP BY kind"
target/release/engine data/shop "SELECT job, count(*) FROM events GROUP BY job LIMIT 1" --analyze
~~~

~~~text
$ target/release/engine data/tiny "SELECT count(*), sum(units), min(kind) FROM events WHERE job < 0"
count(*)	sum(units)	min(kind)
0	NULL	NULL
$ target/release/engine data/tiny "SELECT kind, count(*) FROM events WHERE job < 0 GROUP BY kind"
kind	count(*)
$ target/release/engine data/shop "SELECT job, count(*) FROM events GROUP BY job LIMIT 1" --analyze
      rows       ms
         1        0  Limit 1
      4096        0    Project events.job, count(*)
      4096     1021      Group by [events.job] count(*)
  10000000      763        Scan events [job, tenant, kind, type, happened, units]
~~~

Without keys, there's one row even if nothing came in. With keys, there's none.

**Explain it:** Which two questions does grouping consist of? What's in a slot, and what isn't? Why's the hash compared before the key? How could one key end up in three groups? What do the last bits of a hash have to do with `job * 4096`?

**Read.** Laurens Kuiper's [*Memory Management in DuckDB*](https://duckdb.org/2024/07/09/memory-management) on the DuckDB blog, and the section on hash aggregation that it links to. You'll meet the rest of it in lesson 09.

`JOIN` is the last step in the slow engine. It needs the same table, and one more idea.
