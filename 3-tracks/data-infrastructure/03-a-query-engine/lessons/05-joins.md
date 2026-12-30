# 05 Joins

## The problem

Each event has a customer, and the customer's country is in another table. For 10 million events and 200 customers, comparing every pair means 2 billion comparisons. For events with events, it would be 100 trillion. The judge from lesson 02 does exactly that, and it would take years.

## The mental model

- **Build, then probe.** Put all rows of one side into a hash table, by their key. Then take the other side a batch at a time, and look up each row. Every row is touched once or twice, not a million times.
- **The two sides aren't equal.** The build side must fit into memory, and nothing comes out before it's complete. The probe side just flows through. So the smaller side should be the one that's built. In our plan, that's always the *right* one.
- **A key may be there many times.** So a slot isn't a row, but the start of a *chain* of rows. Each row says which one is next.
- **An unknown key matches nothing**, not even another unknown key. In lesson 04, it was the other way round. The same hash function serves both, but the rules differ.
- **Left join:** a left row without a partner comes out once, with nothing known on the right side.

## The pattern

Build on the small side, stream the large side. Look twice at what happens to `NULL`, and to rows that have no partner.

## Build it

<!-- edit: engine/src/batch.rs -->
~~~rust
/// Rows from the simple engine, as a batch.
pub fn from_rows(rows: &[Vec<Value>], kinds: &[Kind]) -> Batch {
    let columns = kinds.iter().enumerate().map(|(c, &kind)| from_values(rows.iter().map(|row| &row[c]), kind));
    Batch { columns: columns.collect(), rows: rows.len() }
~~~
~~~rust
/// An unknown value more.
pub fn push_unknown(to: &mut Column) {
    let old = to.len();
    to.valid.get_or_insert_with(|| vec![true; old]).push(false);
    match &mut to.values {
        Values::Int(v) => v.push(0),
        Values::Float(v) => v.push(0.0),
        Values::Text(v) => v.push(""),
    }
~~~

<!-- file: engine/src/join.rs -->
~~~rust
//! Joins: put the right side into a table, and look up each row of the left side.
use crate::batch::{Batch, ROWS, push_unknown};
use crate::hash::{hashes, same};
use crate::plan::{Expr, Kind};
use crate::run::{Node, Sink};
use crate::vector::column;
use colfile::bytes::bad;
use colfile::column::Column;
use std::borrow::Cow;
use std::io::Result;
use std::sync::OnceLock;

const NONE: u32 = u32::MAX;

/// All rows of the right side, and a chain of rows for each place in `heads`. For an outer join there's one row more,
/// with nothing known, for all that find no partner.
pub struct Table {
    rows: Batch,
    keys: Vec<Column>,
    hashes: Vec<u64>,
    heads: Vec<u32>,
    next: Vec<u32>,
}

/// A row whose key isn't known matches nothing, not even another one like it.
fn complete(keys: &[Cow<Column>], row: usize) -> bool {
    keys.iter().all(|key| key.is_valid(row))
}

impl Table {
    pub fn new<'a>(mut rows: Batch, keys: impl Iterator<Item = &'a Expr>, outer: bool) -> Result<Table> {
        let keys = keys.map(|key| column(key, &rows)).collect::<Result<Vec<_>>>()?;
        let hashes = hashes(&keys, rows.rows);
        let (mut heads, mut next) = (vec![NONE; (rows.rows * 2).next_power_of_two()], vec![NONE; rows.rows]);
        for row in (0..rows.rows).filter(|&row| complete(&keys, row)) {
            let head = hashes[row] as usize & (heads.len() - 1);
            next[row] = std::mem::replace(&mut heads[head], row as u32);
        }
        let keys = keys.into_iter().map(Cow::into_owned).collect();
        if outer {
            rows.columns.iter_mut().for_each(push_unknown);
        }
        Ok(Table { rows, keys, hashes, heads, next })
    }

    /// Finds the partners of each row in the batch, and gives out the pairs.
    pub fn probe<'a>(&self, batch: &Batch, keys: impl Iterator<Item = &'a Expr>, outer: bool, each: &mut Sink) -> Result<()> {
        let keys = keys.map(|key| column(key, batch)).collect::<Result<Vec<_>>>()?;
        let hashes = hashes(&keys, batch.rows);
        let (mut left, mut right) = (vec![], vec![]);
        let mut give = |left: &mut Vec<u32>, right: &mut Vec<u32>| {
            let mut pairs = batch.take(left);
            pairs.columns.extend(self.rows.columns.iter().map(|column| column.take(right)));
            left.clear();
            right.clear();
            each(pairs)
        };
        for row in 0..batch.rows {
            let mut found = false;
            let mut at = if complete(&keys, row) { self.heads[hashes[row] as usize & (self.heads.len() - 1)] } else { NONE };
            while at != NONE {
                if self.hashes[at as usize] == hashes[row] && same(&keys, row, &self.keys, at as usize) {
                    found = true;
                    left.push(row as u32);
                    right.push(at);
                    if left.len() == ROWS {
                        give(&mut left, &mut right)?; // one row can have millions of partners
                    }
                }
                at = self.next[at as usize];
            }
            if outer && !found {
                left.push(row as u32);
                right.push(self.next.len() as u32); // the row with nothing known
            }
        }
        if left.is_empty() { Ok(()) } else { give(&mut left, &mut right) }
    }
}

pub struct Join<'a> {
    left: Box<dyn Node + 'a>,
    right: Box<dyn Node + 'a>,
    kinds: Vec<Kind>, // of the right side
    on: &'a [(Expr, Expr)],
    outer: bool,
    table: OnceLock<std::result::Result<Table, String>>,
}

impl<'a> Join<'a> {
    pub fn new(left: Box<dyn Node + 'a>, right: Box<dyn Node + 'a>, kinds: Vec<Kind>, on: &'a [(Expr, Expr)], outer: bool) -> Join<'a> {
        Join { left, right, kinds, on, outer, table: OnceLock::new() }
    }
}

impl Node for Join<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        let table = self.table.get_or_init(|| {
            let mut rows = Batch::empty(&self.kinds);
            let read = self.right.run(&mut |batch| { rows.append(&batch); Ok(()) });
            read.and_then(|()| Table::new(rows, self.on.iter().map(|(_, right)| right), self.outer)).map_err(|e| e.to_string())
        });
        let table = table.as_ref().map_err(bad)?;
        self.left.run(&mut |batch| table.probe(&batch, self.on.iter().map(|(left, _)| left), self.outer, each))
    }
}
~~~

- **`heads` and `next`:** `heads[slot]` is the last row with that slot, `next[row]` is the one before it. Two arrays of numbers, no lists, no pointers.
- **The extra row.** For a left join, the table gets one more row, in which nothing is known. A left row without a partner is paired with that one. So `take` doesn't need a special case.
- **`give`** runs when 4,096 pairs are together, also in the *middle* of a chain. One left row can have millions of partners, and they mustn't pile up.
- **`complete`** keeps unknown keys out, on both sides.

Joins were the last step in the simple engine, so the way back isn't needed any more:

<!-- edit: engine/src/lib.rs -->
~~~rust
pub mod hash;
~~~
~~~rust
pub mod hash;
pub mod join;
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
use crate::batch::{Batch, ROWS, from_rows};
use crate::catalog::{Catalog, Table};
use crate::group::Group;
use crate::plan::{Expr, Plan};
use crate::sort::Sort;
use crate::{row, vector};
~~~
~~~rust
use crate::batch::Batch;
use crate::catalog::{Catalog, Table};
use crate::group::Group;
use crate::join::Join;
use crate::plan::{Expr, Plan};
use crate::sort::Sort;
use crate::vector;
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
        _ => Box::new(Rows { plan, catalog }),
    };
    Ok(Box::new(Counted { node, counter }))
}

/// Steps that can't work with batches yet: the simple engine does them, and everything below them.
struct Rows<'a> {
    plan: &'a Plan,
    catalog: &'a Catalog,
}

impl Node for Rows<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        let kinds: Vec<_> = self.plan.fields().iter().map(|f| f.kind).collect();
        let mut rows = row::run(self.plan, self.catalog)?;
        loop {
            let some = rows.by_ref().take(ROWS).collect::<Result<Vec<_>>>()?;
            if some.is_empty() {
                return Ok(());
            }
            each(from_rows(&some, &kinds))?;
        }
    }
~~~
~~~rust
        Plan::Join { left, right, on, outer } => Box::new(Join::new(input(left)?, input(right)?, kinds(right), on, *outer)),
    };
    Ok(Box::new(Counted { node, counter }))
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
        let Some(counter) = counters.next() else { return 0 }; // the simple engine did this step
        let at = lines.len();
~~~
~~~rust
        let (counter, at) = (counters.next().unwrap(), lines.len());
~~~

<!-- run: cargo build -q --release && uv run -q python py/compare.py 100 && target/release/engine data/shop "SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country ORDER BY 3 DESC LIMIT 3" && target/release/engine data/shop "SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country ORDER BY 3 DESC LIMIT 3" --analyze -->

~~~bash
cargo build -q --release
uv run -q python py/compare.py 100
target/release/engine data/shop "SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country ORDER BY 3 DESC LIMIT 3"
target/release/engine data/shop "SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country ORDER BY 3 DESC LIMIT 3" --analyze
~~~

~~~text
$ cargo build -q --release
$ uv run -q python py/compare.py 100
6000 questions, all answers the same
$ target/release/engine data/shop "SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country ORDER BY 3 DESC LIMIT 3"
country	count(*)	sum(e.units * p.price)
DE	2808972	4715788.100003637
US	2468661	4149785.9600032265
CA	1658829	2786425.4750014553
$ target/release/engine data/shop "SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country ORDER BY 3 DESC LIMIT 3" --analyze
      rows       ms
         3        0  Limit 3
         7        0    Sort by sum(e.units * p.price) desc
         7        0      Project t.country, count(*), sum((float(e.units) * p.price))
         7      273        Group by [t.country] count(*), sum((float(e.units) * p.price))
  10000000      653          Join on e.kind = p.kind
  10000000      659            Join on e.tenant = t.tenant
  10000000      662              Scan events [job, tenant, kind, type, happened, units]
       200        0              Scan tenants [tenant, country, seats]
         3        0            Scan prices [kind, price]
~~~

Two joins and a group over 10 million rows, on one thread. Look at the two joins: with only 200 customers and 3 kinds, the tables are tiny. Most of the time goes into copying the columns of every pair, and most of those columns nobody will ever look at.

## Break it

Now turn the sides around. The question is the same, and so is the answer:

<!-- run: for from in "events e JOIN tenants t" "tenants t JOIN events e"; do echo "== $from"; /usr/bin/time -f "%e s, %M kB of memory" target/release/engine data/shop "SELECT count(*) FROM $from ON e.tenant = t.tenant"; done -->

~~~bash
for from in "events e JOIN tenants t" "tenants t JOIN events e"; do
  echo "== $from"
  /usr/bin/time -f "%e s, %M kB of memory" target/release/engine data/shop "SELECT count(*) FROM $from ON e.tenant = t.tenant"
done
~~~

~~~text
$ for from in "events e JOIN tenants t" "tenants t JOIN events e"; do
  echo "== $from"
  /usr/bin/time -f "%e s, %M kB of memory" target/release/engine data/shop "SELECT count(*) FROM $from ON e.tenant = t.tenant"
done
== events e JOIN tenants t
count(*)
10000000
1.49 s, 14936 kB of memory
== tenants t JOIN events e
count(*)
10000000
5.10 s, 1007844 kB of memory
~~~

The second one puts 10 million events into a table, to look up 200 customers in it. The engine does what's written, and whoever writes the SQL has to know which table is larger. In lesson 07, the engine will find out by itself.

Then try the worst kind of key:

~~~bash
target/release/engine data/tiny "SELECT count(*) FROM events a JOIN events b ON a.kind = b.kind" --analyze
~~~

~~~text
$ target/release/engine data/tiny "SELECT count(*) FROM events a JOIN events b ON a.kind = b.kind" --analyze
      rows       ms
         1        0  Project count(*)
         1     1482    Group by [] count(*)
 300030966    16412      Join on a.kind = b.kind
     30000        2        Scan events [job, tenant, kind, type, happened, units]
     30000        3        Scan events [job, tenant, kind, type, happened, units]
~~~

<!-- run: target/release/engine data/tiny "SELECT count(*) FROM events a JOIN events b ON a.kind = b.kind" | grep 3 -->

30,000 rows become 300 million, since each event finds 10,000 others of its kind. No algorithm helps here, because the *answer* is that large. If a query at work never finishes, this is the first thing to look for: a join key that isn't unique on either side.

## Check it

<!-- run: target/release/engine data/tiny "SELECT count(*), count(b.units) FROM events a LEFT JOIN events b ON a.units = b.units AND b.job < 0" && target/release/engine data/tiny "SELECT count(*) FROM events a JOIN events b ON a.units = b.units WHERE a.units IS NULL" && target/release/engine data/tiny "SELECT t.tenant, e.job FROM tenants t LEFT JOIN events e ON t.tenant = e.tenant AND e.job < 40 ORDER BY 2 DESC, 1 LIMIT 3" -->

~~~bash
target/release/engine data/tiny "SELECT count(*), count(b.units) FROM events a LEFT JOIN events b ON a.units = b.units AND b.job < 0"
target/release/engine data/tiny "SELECT count(*) FROM events a JOIN events b ON a.units = b.units WHERE a.units IS NULL"
target/release/engine data/tiny "SELECT t.tenant, e.job FROM tenants t LEFT JOIN events e ON t.tenant = e.tenant AND e.job < 40 ORDER BY 2 DESC, 1 LIMIT 3"
~~~

~~~text
$ target/release/engine data/tiny "SELECT count(*), count(b.units) FROM events a LEFT JOIN events b ON a.units = b.units AND b.job < 0"
count(*)	count(b.units)
30000	0
$ target/release/engine data/tiny "SELECT count(*) FROM events a JOIN events b ON a.units = b.units WHERE a.units IS NULL"
count(*)
0
$ target/release/engine data/tiny "SELECT t.tenant, e.job FROM tenants t LEFT JOIN events e ON t.tenant = e.tenant AND e.job < 40 ORDER BY 2 DESC, 1 LIMIT 3"
tenant	job
tenant-053	39
tenant-053	39
tenant-053	39
~~~

Say for each why the number is what it is, before you go on. The second one surprises many people.

**Explain it:** Which side goes into the table, and why? What are `heads` and `next`? How does a left row without a partner come out? Why does `NULL = NULL` make a group, but not a pair? How do you recognise a join that explodes, in the plan with its counts?

**Read.** Spyros Blanas, Yinan Li and Jignesh Patel, [*Design and Evaluation of Main Memory Hash Join Algorithms for Multi-core CPUs*](https://pages.cs.wisc.edu/~jignesh/publ/hashjoin.pdf) (2011), sections 1 to 3. Which of their four algorithms is yours?

Every step is fast now, and most of what they do is unnecessary. Lesson 06 stops doing it.
