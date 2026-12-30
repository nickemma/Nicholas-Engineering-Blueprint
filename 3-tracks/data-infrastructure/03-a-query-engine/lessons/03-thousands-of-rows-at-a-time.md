# 03 Thousands of rows at a time

## The problem

Your engine needed seconds for a filter and a sum over 10 million rows. That's about 250 nanoseconds for each row, and a CPU does about a thousand simple things in that time. The comparison and the addition need two.

What's the rest? For each row, each step makes a `Vec`, copies texts into it, and asks "what kind of value is this?" again and again, although the answer has been the same for 10 million rows.

## The mental model

- **Ask once for each batch, not once for each row.** A step gets some thousand rows as columns. It looks once at the kind of the values, and then a small loop runs over plain numbers.
- **Small loops over plain arrays are what a CPU loves.** No calls, no surprises, the next value lies next to the last one. The compiler can even do four or eight at once.
- **Why not all rows at once?** Each step writes its result somewhere, and the next step reads it. With some thousand rows, that stays in the cache of the core. With 10 million, each step goes out to memory.
- **Push instead of pull.** So far, each step *asked* for the next row. Now a scan runs a loop, and *pushes* each batch through all the steps above it. The data stays hot, and later, many threads can push at the same time.

This is what DuckDB, ClickHouse and Snowflake do. It's called *vectorized execution*.

## The pattern

Move every decision out of the inner loop. What's left should fit on one line.

## Build it

### Step 1. Batches

<!-- file: engine/src/batch.rs -->
~~~rust
//! Some thousand rows at a time, as columns.
use crate::plan::Kind;
use colfile::column::{Column, Texts, Value, Values};
use std::ops::Range;

/// How many rows travel together. They should fit into the caches of one core.
pub const ROWS: usize = 4096;

#[derive(Clone, Debug)]
pub struct Batch {
    pub columns: Vec<Column>,
    pub rows: usize,
}

impl Batch {
    pub fn empty(kinds: &[Kind]) -> Batch {
        let column = |kind: &Kind| match kind {
            Kind::Bool | Kind::Int => Values::Int(vec![]),
            Kind::Float => Values::Float(vec![]),
            Kind::Text => Values::Text(Texts::default()),
        };
        Batch { columns: kinds.iter().map(|kind| Column::new(column(kind))).collect(), rows: 0 }
    }

    pub fn take(&self, rows: &[u32]) -> Batch {
        Batch { columns: self.columns.iter().map(|c| c.take(rows)).collect(), rows: rows.len() }
    }

    pub fn slice(&self, rows: Range<usize>) -> Batch {
        Batch { columns: self.columns.iter().map(|c| slice(c, rows.clone())).collect(), rows: rows.len() }
    }

    pub fn append(&mut self, other: &Batch) {
        self.columns.iter_mut().zip(&other.columns).for_each(|(to, from)| append(to, from));
        self.rows += other.rows;
    }

    /// Hands out pieces of a good size.
    pub fn pieces(&self) -> impl Iterator<Item = Batch> {
        (0..self.rows).step_by(ROWS).map(|start| self.slice(start..self.rows.min(start + ROWS)))
    }
}

/// A copy of some rows that follow each other.
pub fn slice(column: &Column, rows: Range<usize>) -> Column {
    let values = match &column.values {
        Values::Int(v) => Values::Int(v[rows.clone()].to_vec()),
        Values::Float(v) => Values::Float(v[rows.clone()].to_vec()),
        Values::Text(v) => {
            let start = if rows.start == 0 { 0 } else { v.ends[rows.start - 1] };
            let ends: Vec<u32> = v.ends[rows.clone()].iter().map(|end| end - start).collect();
            let all = v.all[start as usize..][..ends.last().map_or(0, |&end| end as usize)].to_string();
            Values::Text(Texts { ends, all })
        }
    };
    Column { values, valid: column.valid.as_ref().map(|valid| valid[rows].to_vec()) }
}

pub fn append(to: &mut Column, from: &Column) {
    if to.valid.is_some() || from.valid.is_some() {
        let (old, new) = (to.len(), from.len());
        let valid = to.valid.get_or_insert_with(|| vec![true; old]);
        match &from.valid {
            Some(more) => valid.extend(more),
            None => valid.resize(old + new, true),
        }
    }
    match (&mut to.values, &from.values) {
        (Values::Int(to), Values::Int(from)) => to.extend(from),
        (Values::Float(to), Values::Float(from)) => to.extend(from),
        (Values::Text(to), Values::Text(from)) => {
            let start = to.all.len();
            to.all.push_str(&from.all);
            u32::try_from(to.all.len()).expect("less than 4 GB of text in a column");
            to.ends.extend(from.ends.iter().map(|end| end + start as u32));
        }
        _ => unreachable!("the planner has checked all kinds"),
    }
}

/// A column of single values.
pub fn from_values<'a>(cells: impl Iterator<Item = &'a Value> + Clone, kind: Kind) -> Column {
    let known = Some(cells.clone().map(|v| *v != Value::Null).collect());
    let values = match kind {
        Kind::Bool | Kind::Int => Values::Int(cells.map(|v| if let Value::Int(v) = v { *v } else { 0 }).collect()),
        Kind::Float => Values::Float(cells.map(|v| if let Value::Float(v) = v { *v } else { 0.0 }).collect()),
        Kind::Text => Values::Text(cells.map(|v| if let Value::Text(v) = v { v } else { "" }).collect()),
    };
    Column { values, valid: known }.tidy()
}

/// Rows from the simple engine, as a batch.
pub fn from_rows(rows: &[Vec<Value>], kinds: &[Kind]) -> Batch {
    let columns = kinds.iter().enumerate().map(|(c, &kind)| from_values(rows.iter().map(|row| &row[c]), kind));
    Batch { columns: columns.collect(), rows: rows.len() }
}
~~~

### Step 2. Expressions over columns

This is `eval` from the last lesson once more. Compare the two: `zip` is where all the time goes now, and it knows nothing about SQL.

<!-- file: engine/src/vector.rs -->
~~~rust
//! Expressions over whole columns. The kind of the values is looked up once for each batch, not once for each row.
use crate::batch::Batch;
use crate::plan::{Expr, Op};
use colfile::bytes::bad;
use colfile::column::{Column, Texts, Value, Values};
use std::borrow::Cow;
use std::io::Result;

/// The answer to a condition for each row. Where it isn't known, `yes` is false.
pub struct Mask {
    pub yes: Vec<bool>,
    pub known: Option<Vec<bool>>,
}

/// One value for each row. A constant has just one, and counts for all rows.
pub fn eval<'a>(expr: &Expr, batch: &'a Batch) -> Result<Cow<'a, Column>> {
    Ok(match expr {
        Expr::Column(i) => Cow::Borrowed(&batch.columns[*i]),
        Expr::Const(value) => Cow::Owned(Column::new(match value {
            Value::Int(v) => Values::Int(vec![*v]),
            Value::Float(v) => Values::Float(vec![*v]),
            Value::Text(v) => Values::Text(Texts { ends: vec![v.len() as u32], all: v.clone() }),
            Value::Null => return Err(bad("NULL has no type here")),
        })),
        Expr::ToFloat(inner) => {
            let column = eval(inner, batch)?;
            let Values::Int(v) = &column.values else { return Ok(column) };
            Cow::Owned(Column { values: Values::Float(v.iter().map(|&v| v as f64).collect()), valid: column.valid.clone() })
        }
        Expr::Binary(left, op @ (Op::Add | Op::Sub | Op::Mul | Op::Div | Op::Rem), right) => {
            let (left, right) = (eval(left, batch)?, eval(right, batch)?);
            let valid = both(&left.valid, &right.valid);
            let values = match (&left.values, &right.values) {
                (Values::Int(a), Values::Int(b)) => Values::Int(whole(a, *op, b, valid.as_deref())?),
                (Values::Float(a), Values::Float(b)) => Values::Float(match op {
                    Op::Add => zip(a, b, |a, b| a + b),
                    Op::Sub => zip(a, b, |a, b| a - b),
                    Op::Mul => zip(a, b, |a, b| a * b),
                    _ => zip(a, b, |a, b| a / b),
                }),
                _ => unreachable!("the planner has checked all kinds"),
            };
            Cow::Owned(Column { values, valid })
        }
        _ => {
            let mask = test(expr, batch)?;
            Cow::Owned(Column { values: Values::Int(mask.yes.iter().map(|&yes| yes as i64).collect()), valid: mask.known })
        }
    })
}

/// Like `eval`, but always with one value for each row.
pub fn column<'a>(expr: &Expr, batch: &'a Batch) -> Result<Cow<'a, Column>> {
    let column = eval(expr, batch)?;
    let single = column.len() == 1 && batch.rows != 1;
    Ok(if single { Cow::Owned(column.take(&vec![0; batch.rows])) } else { column })
}

/// Whether a condition is true, for each row.
pub fn test(expr: &Expr, batch: &Batch) -> Result<Mask> {
    let full = |mut mask: Mask| {
        if mask.yes.len() == 1 && batch.rows != 1 {
            mask.yes = vec![mask.yes[0]; batch.rows];
        }
        mask
    };
    Ok(full(match expr {
        Expr::IsNull(inner) => {
            let column = eval(inner, batch)?;
            Mask { yes: column.valid.as_ref().map_or(vec![false; column.len()], |valid| valid.iter().map(|v| !v).collect()), known: None }
        }
        Expr::Not(inner) => {
            let Mask { mut yes, known } = test(inner, batch)?;
            yes.iter_mut().enumerate().for_each(|(i, yes)| *yes = !*yes && known.as_ref().is_none_or(|known| known[i]));
            Mask { yes, known }
        }
        Expr::Binary(left, op @ (Op::And | Op::Or), right) => {
            let (left, right) = (test(left, batch)?, test(right, batch)?);
            let yes = if *op == Op::And { zip(&left.yes, &right.yes, |a, b| a & b) } else { zip(&left.yes, &right.yes, |a, b| a | b) };
            let known = (left.known.is_some() || right.known.is_some()).then(|| {
                let known = |mask: &Mask, i: usize| mask.known.as_ref().is_none_or(|known| known[i]);
                let decided = |mask: &Mask, i: usize| known(mask, i) && mask.yes[i] == (*op == Op::Or);
                (0..batch.rows).map(|i| known(&left, i) && known(&right, i) || decided(&left, i) || decided(&right, i)).collect()
            });
            Mask { yes, known }
        }
        Expr::Binary(left, op, right) => {
            let (left, right) = (eval(left, batch)?, eval(right, batch)?);
            let mut yes = match (&left.values, &right.values) {
                (Values::Int(a), Values::Int(b)) => compare(a, *op, b),
                (Values::Float(a), Values::Float(b)) => compare(a, *op, b),
                (Values::Text(a), Values::Text(b)) => match (a.len(), b.len()) {
                    (_, 1) if a.len() != 1 => { let b = b.get(0); a.iter().map(|a| holds(*op, &a, &b)).collect() }
                    (1, _) if b.len() != 1 => { let a = a.get(0); b.iter().map(|b| holds(*op, &a, &b)).collect() }
                    _ => a.iter().zip(b.iter()).map(|(a, b)| holds(*op, &a, &b)).collect(),
                },
                _ => unreachable!("the planner has checked all kinds"),
            };
            let known = both(&left.valid, &right.valid);
            if let Some(known) = &known {
                yes.iter_mut().zip(known).for_each(|(yes, known)| *yes &= known);
            }
            Mask { yes, known }
        }
        Expr::Column(_) | Expr::Const(_) | Expr::ToFloat(_) => {
            let column = eval(expr, batch)?;
            let Values::Int(v) = &column.values else { unreachable!("the planner has checked all kinds") };
            Mask { yes: (0..v.len()).map(|i| v[i] == 1 && column.is_valid(i)).collect(), known: column.valid.clone() }
        }
    }))
}

/// Known on both sides.
fn both(a: &Option<Vec<bool>>, b: &Option<Vec<bool>>) -> Option<Vec<bool>> {
    match (a, b) {
        (Some(a), Some(b)) => Some(zip(a, b, |a, b| a & b)),
        (a, b) => a.clone().or_else(|| b.clone()),
    }
}

/// The loop that everything comes down to. The compiler makes one for each `f`, and can use wide registers.
fn zip<T: Copy, R>(a: &[T], b: &[T], mut f: impl FnMut(T, T) -> R) -> Vec<R> {
    match (a, b) {
        (a, [b]) if a.len() != 1 => a.iter().map(|&a| f(a, *b)).collect(),
        ([a], b) if b.len() != 1 => b.iter().map(|&b| f(*a, b)).collect(),
        _ => a.iter().zip(b).map(|(&a, &b)| f(a, b)).collect(),
    }
}

fn compare<T: Copy + PartialOrd>(a: &[T], op: Op, b: &[T]) -> Vec<bool> {
    match op {
        Op::Eq => zip(a, b, |a, b| a == b),
        Op::Ne => zip(a, b, |a, b| a != b),
        Op::Lt => zip(a, b, |a, b| a < b),
        Op::Le => zip(a, b, |a, b| a <= b),
        Op::Gt => zip(a, b, |a, b| a > b),
        _ => zip(a, b, |a, b| a >= b),
    }
}

fn holds<T: PartialOrd>(op: Op, a: &T, b: &T) -> bool {
    match op {
        Op::Eq => a == b,
        Op::Ne => a != b,
        Op::Lt => a < b,
        Op::Le => a <= b,
        Op::Gt => a > b,
        _ => a >= b,
    }
}

/// Whole numbers. If any result doesn't fit, look for the row, because an unknown one doesn't count.
fn whole(a: &[i64], op: Op, b: &[i64], valid: Option<&[bool]>) -> Result<Vec<i64>> {
    let mut wrong = false;
    let mut note = |(value, over): (i64, bool)| { wrong |= over; value };
    let values = match op {
        Op::Add => zip(a, b, |a, b| note(a.overflowing_add(b))),
        Op::Sub => zip(a, b, |a, b| note(a.overflowing_sub(b))),
        Op::Mul => zip(a, b, |a, b| note(a.overflowing_mul(b))),
        _ => zip(a, b, |a, b| note(if b == 0 { (0, true) } else { a.overflowing_rem(b) })),
    };
    if wrong {
        let at = |v: &[i64], i: usize| v[if v.len() == 1 { 0 } else { i }];
        let fine = |a: i64, b: i64| match op {
            Op::Add => a.checked_add(b),
            Op::Sub => a.checked_sub(b),
            Op::Mul => a.checked_mul(b),
            _ => a.checked_rem(b),
        };
        for i in (0..values.len()).filter(|&i| valid.is_none_or(|valid| valid[i])) {
            let (a, b) = (at(a, i), at(b, i));
            fine(a, b).ok_or_else(|| bad(format!("{a} {op} {b} has no result")))?;
        }
    }
    Ok(values)
}
~~~

- **A constant is a column with one value.** `zip` has a loop of its own for it, so `units > 100` doesn't make a column full of hundreds.
- **What's under an unknown value?** Anything. `a + b` is calculated for all rows, known or not, because a loop with an `if` is slower than a few useless additions. Remember this. It will bite you in lesson 04.
- **Overflow:** the loop notes whether *any* row went wrong. Only then does a second, slow loop look for the row, and checks if it was a known one.

### Step 3. Steps that push

<!-- file: engine/src/run.rs -->
~~~rust
//! Runs a plan, a batch at a time. Each step pushes its batches into the next one.
use crate::batch::{Batch, ROWS, from_rows};
use crate::catalog::{Catalog, Table};
use crate::plan::{Expr, Plan};
use crate::{row, vector};
use colfile::column::Value;
use std::io::{ErrorKind, Result};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::time::Instant;

/// Takes a batch. It may answer with an error: then nobody needs more.
pub type Sink<'s> = dyn FnMut(Batch) -> Result<()> + 's;

/// One step of a running plan.
pub trait Node: Sync {
    fn run(&self, each: &mut Sink) -> Result<()>;
}

/// How much went through a step, and how long it was busy.
#[derive(Default)]
pub struct Counter {
    pub rows: AtomicU64,
    pub nanos: AtomicU64, // from the start to the end, without the time that others needed for our batches
}

struct Counted<'a> {
    node: Box<dyn Node + 'a>,
    counter: Arc<Counter>,
}

impl Node for Counted<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        let (start, mut rows, mut others) = (Instant::now(), 0, 0);
        let result = self.node.run(&mut |batch| {
            rows += batch.rows as u64;
            let start = Instant::now();
            let result = each(batch);
            others += start.elapsed().as_nanos() as u64;
            result
        });
        self.counter.rows.fetch_add(rows, Relaxed);
        self.counter.nanos.fetch_add(start.elapsed().as_nanos() as u64 - others, Relaxed);
        result
    }
}

/// Makes the steps for a plan. The counters are in the order in which the plan is printed.
pub fn build<'a>(plan: &'a Plan, catalog: &'a Catalog, counters: &mut Vec<Arc<Counter>>) -> Result<Box<dyn Node + 'a>> {
    let counter = Arc::new(Counter::default());
    counters.push(counter.clone());
    let mut input = |plan: &'a Plan| build(plan, catalog, counters);
    let node: Box<dyn Node + 'a> = match plan {
        Plan::Scan { table, columns, .. } => Box::new(Scan { table: catalog.table(table)?, columns, next: AtomicUsize::new(0) }),
        Plan::Filter { input: from, keep } => Box::new(Filter { input: input(from)?, keep }),
        Plan::Project { input: from, exprs, .. } => Box::new(Project { input: input(from)?, exprs }),
        Plan::Limit { input: from, rows } => Box::new(Limit { input: input(from)?, rows: *rows, given: AtomicUsize::new(0) }),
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
}

struct Scan<'a> {
    table: Arc<Table>,
    columns: &'a [usize],
    next: AtomicUsize, // the next row group that nobody has taken yet
}

impl Node for Scan<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        let groups: Vec<(usize, usize)> = self.table.files.iter().enumerate().flat_map(|(f, file)| (0..file.footer.groups.len()).map(move |g| (f, g))).collect();
        while let Some(&(f, g)) = groups.get(self.next.fetch_add(1, Relaxed)) {
            let file = &self.table.files[f];
            let columns = self.columns.iter().map(|&c| file.read(g, c)).collect::<Result<_>>()?;
            Batch { columns, rows: file.footer.groups[g].rows as usize }.pieces().try_for_each(&mut *each)?;
        }
        Ok(())
    }
}

struct Filter<'a> {
    input: Box<dyn Node + 'a>,
    keep: &'a Expr,
}

impl Node for Filter<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        self.input.run(&mut |batch| {
            let mask = vector::test(self.keep, &batch)?;
            let kept: Vec<u32> = (0..batch.rows as u32).filter(|&i| mask.yes[i as usize]).collect();
            match kept.len() {
                0 => Ok(()),
                all if all == batch.rows => each(batch),
                _ => each(batch.take(&kept)),
            }
        })
    }
}

struct Project<'a> {
    input: Box<dyn Node + 'a>,
    exprs: &'a [Expr],
}

impl Node for Project<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        self.input.run(&mut |batch| {
            let columns = self.exprs.iter().map(|expr| vector::column(expr, &batch).map(|c| c.into_owned())).collect::<Result<_>>()?;
            each(Batch { columns, rows: batch.rows })
        })
    }
}

struct Limit<'a> {
    input: Box<dyn Node + 'a>,
    rows: usize,
    given: AtomicUsize,
}

impl Node for Limit<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        if self.rows == 0 {
            return Ok(());
        }
        let result = self.input.run(&mut |batch| {
            let before = self.given.fetch_add(batch.rows, Relaxed);
            let after = before + batch.rows;
            if before < self.rows {
                each(if after > self.rows { batch.slice(0..self.rows - before) } else { batch })?;
            }
            if after >= self.rows { Err(ErrorKind::BrokenPipe.into()) } else { Ok(()) } // like a pipe that nobody reads any more
        });
        match result {
            Err(error) if error.kind() == ErrorKind::BrokenPipe && self.given.load(Relaxed) >= self.rows => Ok(()),
            other => other,
        }
    }
}

/// All values of one row, for printing.
pub fn cells(batch: &Batch, row: usize) -> impl Iterator<Item = Value> {
    batch.columns.iter().map(move |column| column.get(row).into())
}

/// The plan again, with what happened in each step.
pub fn report(plan: &Plan, counters: &[Arc<Counter>]) -> String {
    fn show(plan: &Plan, depth: usize, counters: &mut std::slice::Iter<Arc<Counter>>, lines: &mut Vec<String>) -> u64 {
        let Some(counter) = counters.next() else { return 0 }; // the simple engine did this step
        let at = lines.len();
        lines.push(String::new());
        let below: u64 = plan.inputs().into_iter().map(|input| show(input, depth + 1, counters, lines)).sum();
        let total = counter.nanos.load(Relaxed);
        let own = total.saturating_sub(below) as f64 / 1e6; // the time of a step includes that of its inputs
        lines[at] = format!("{:>10} {own:>8.0}  {}{}", counter.rows.load(Relaxed), "  ".repeat(depth), plan.line());
        total
    }
    let mut lines = vec![];
    show(plan, 0, &mut counters.iter(), &mut lines);
    format!("      rows       ms\n{}\n", lines.join("\n"))
}
~~~

- **`Node::run`** gets a function to push into. A filter calls its input with a function that filters, and passes on what's left.
- **`&self` and the atomic counters** look strange with one thread. They'll pay off in lesson 08.
- **`Limit`** needs a way to say "enough". It answers with an error, like a pipe whose reader has gone home. You know that from `yes | head -1` in Foundations.
- **`Rows`** is the way back: groups, sorting and joins still run in the simple engine. So you can ask *any* question today, and make one step fast at a time.
- **`Counted`** wraps every step, and measures.

<!-- edit: engine/src/lib.rs -->
~~~rust
pub mod catalog;
pub mod plan;
pub mod row;
pub mod sql;
~~~
~~~rust
pub mod batch;
pub mod catalog;
pub mod plan;
pub mod row;
pub mod run;
pub mod sql;
pub mod vector;
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
use engine::{row, sql};
~~~
~~~rust
use engine::{row, run, sql};
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
    writeln!(out, "{}", fields.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join("\t"))?;
~~~
~~~rust
    let analyze = options.contains(&"--analyze");
    if !analyze {
        writeln!(out, "{}", fields.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join("\t"))?;
    }
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
    row::run(&plan, catalog)?.try_for_each(|row| print(&mut row?.into_iter()))
~~~
~~~rust
    if options.contains(&"--rows") {
        return row::run(&plan, catalog)?.try_for_each(|row| print(&mut row?.into_iter()));
    }
    let mut counters = vec![];
    let node = run::build(&plan, catalog, &mut counters)?;
    node.run(&mut |batch| if analyze { Ok(()) } else { (0..batch.rows).try_for_each(|row| print(&mut run::cells(&batch, row))) })?;
    if analyze { out.write_all(run::report(&plan, &counters).as_bytes()) } else { Ok(()) }
~~~

<!-- run: cargo build -q --release && target/release/engine data/shop "SELECT job, units * 2 FROM events WHERE kind = 'sort' AND units > 199 LIMIT 3" && for how in --rows --batches; do echo "== $how"; time target/release/engine data/shop "SELECT job FROM events WHERE kind = 'sort' AND units > 100 AND job % 1000 = 1" $how | tail -1; done -->

~~~bash
cargo build -q --release
target/release/engine data/shop "SELECT job, units * 2 FROM events WHERE kind = 'sort' AND units > 199 LIMIT 3"
for how in --rows --batches; do
  echo "== $how"
  time target/release/engine data/shop "SELECT job FROM events WHERE kind = 'sort' AND units > 100 AND job % 1000 = 1" $how | tail -1
done
~~~

~~~text
$ cargo build -q --release
$ target/release/engine data/shop "SELECT job, units * 2 FROM events WHERE kind = 'sort' AND units > 199 LIMIT 3"
job	units * 2
191	400
423	400
905	400
$ for how in --rows --batches; do
  echo "== $how"
  time target/release/engine data/shop "SELECT job FROM events WHERE kind = 'sort' AND units > 100 AND job % 1000 = 1" $how | tail -1
done
== --rows
3309001

real	0m2.688s
user	0m2.397s
sys	0m0.292s
== --batches
3309001

real	0m0.843s
user	0m0.571s
sys	0m0.273s
~~~

The same question, the same file, the same single thread.

And is it still right? The comparison goes through the new engine now. `--rows` still tests the old one:

<!-- run: uv run -q python py/compare.py 60 && uv run -q python py/compare.py 20 --rows -->

~~~bash
uv run -q python py/compare.py 60
uv run -q python py/compare.py 20 --rows
~~~

~~~text
$ uv run -q python py/compare.py 60
3600 questions, all answers the same
$ uv run -q python py/compare.py 20 --rows
1200 questions, all answers the same
~~~

### Step 4. Where's the time now?

<!-- run: target/release/engine data/shop "SELECT job FROM events WHERE kind = 'sort' AND units > 100 AND job % 1000 = 1" --analyze -->

~~~bash
target/release/engine data/shop "SELECT job FROM events WHERE kind = 'sort' AND units > 100 AND job % 1000 = 1" --analyze
~~~

~~~text
$ target/release/engine data/shop "SELECT job FROM events WHERE kind = 'sort' AND units > 100 AND job % 1000 = 1" --analyze
      rows       ms
       516        0  Project events.job
       516      141    Filter (((events.kind = 'sort') and (events.units > 100)) and ((events.job % 1000) = 1))
  10000000      755      Scan events [job, tenant, kind, type, happened, units]
~~~

Most of it is in `Scan`: it reads all six columns, checks them, unpacks them, and copies them into batches, while the question needs three. Lesson 06 will stop that. It's worth it to look, before you make the wrong thing fast.

## Break it

How large should a batch be? Guess the shape of the curve first. Then measure it:

<!-- run: cp engine/src/batch.rs /tmp/batch.rs && for rows in 1 16 256 4096 65536 1048576; do sed -i "s/^pub const ROWS: usize = .*/pub const ROWS: usize = $rows;/" engine/src/batch.rs; cargo build -q --release; echo "$rows rows: $(target/release/engine data/shop "SELECT job FROM events WHERE units * 3 + 7 > 600 AND units * 5 - job % 7 > 990" --analyze | awk '{ all += $2 } END { print all " ms" }')"; done && cp /tmp/batch.rs engine/src/batch.rs && cargo build -q --release -->

~~~bash
cp engine/src/batch.rs /tmp/batch.rs
for rows in 1 16 256 4096 65536 1048576; do
  sed -i "s/^pub const ROWS: usize = .*/pub const ROWS: usize = $rows;/" engine/src/batch.rs
  cargo build -q --release
  echo "$rows rows: $(target/release/engine data/shop "SELECT job FROM events WHERE units * 3 + 7 > 600 AND units * 5 - job % 7 > 990" --analyze | awk '{ all += $2 } END { print all " ms" }')"
done
cp /tmp/batch.rs engine/src/batch.rs && cargo build -q --release
~~~

~~~text
$ cp engine/src/batch.rs /tmp/batch.rs
$ for rows in 1 16 256 4096 65536 1048576; do
  sed -i "s/^pub const ROWS: usize = .*/pub const ROWS: usize = $rows;/" engine/src/batch.rs
  cargo build -q --release
  echo "$rows rows: $(target/release/engine data/shop "SELECT job FROM events WHERE units * 3 + 7 > 600 AND units * 5 - job % 7 > 990" --analyze | awk '{ all += $2 } END { print all " ms" }')"
done
1 rows: 9919 ms
16 rows: 1539 ms
256 rows: 1406 ms
4096 rows: 1187 ms
65536 rows: 1463 ms
1048576 rows: 1625 ms
$ cp /tmp/batch.rs engine/src/batch.rs && cargo build -q --release
~~~

With one row, you pay for the way through all steps with each row, like before. The best sizes are in the middle, and the exact one hardly matters. With very large batches, the results of each step no longer fit into the cache, and that costs you again. (Our row groups have 100,000 rows, so the last size is really that.)

## Check it

<!-- run: target/release/engine data/shop "SELECT job FROM events LIMIT 5" --analyze && target/release/engine data/tiny "SELECT 9223372036854775807 + units FROM events" 2>&1 | tail -1 && target/release/engine data/tiny "SELECT 9223372036854775807 + units FROM events WHERE units IS NULL LIMIT 1" -->

~~~bash
target/release/engine data/shop "SELECT job FROM events LIMIT 5" --analyze
target/release/engine data/tiny "SELECT 9223372036854775807 + units FROM events" 2>&1 | tail -1
target/release/engine data/tiny "SELECT 9223372036854775807 + units FROM events WHERE units IS NULL LIMIT 1"
~~~

~~~text
$ target/release/engine data/shop "SELECT job FROM events LIMIT 5" --analyze
      rows       ms
         5        0  Limit 5
      4096        0    Project events.job
      4096       11      Scan events [job, tenant, kind, type, happened, units]
$ target/release/engine data/tiny "SELECT 9223372036854775807 + units FROM events" 2>&1 | tail -1
Error: Custom { kind: InvalidData, error: "9223372036854775807 + 172 has no result" }
$ target/release/engine data/tiny "SELECT 9223372036854775807 + units FROM events WHERE units IS NULL LIMIT 1"
9223372036854775807 + units
NULL
~~~

A limit of 5 read one row group and not a hundred. The sum with a known value fails, and says which. The one with an unknown value is unknown.

**Explain it:** Where did the time per row go before? What's looked up once for each batch now? Why does the engine calculate results for rows whose value isn't known? How does `Limit` stop a scan far below it? Why's a batch of a million rows slower than one of 4,096?

**Read.** Peter Boncz and others, [*MonetDB/X100: Hyper-Pipelining Query Execution*](https://www.cidrdb.org/cidr2005/papers/P19.pdf) (2005), sections 1 to 3 and figure 10. That's the paper that started this. Compare their figure 10 with your curve.

`GROUP BY` still takes the slow way. Lesson 04 brings it over.
