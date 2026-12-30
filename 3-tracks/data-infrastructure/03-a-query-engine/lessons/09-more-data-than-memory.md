# 09 More data than memory

## The problem

A table of groups, the build side of a join, and all rows of a sort: three things in your engine grow with the data, without any limit. On a laptop with 8 GB, the system ends the process at some point, along with all other questions that it was working on. And that happens on the largest day of the year, of course.

## The mental model

- **Set a limit, and keep it.** Each step gets some memory. What doesn't fit goes to disk, and is done later.
- **Cut by hash, and the problem gets 16 times smaller.** Rows with the same key are always in the same part, so each part can be done alone: groups and joins just add up. If a part is still too large, cut it again, by other bits of the hash. You know this idea from lesson 08, and only the reason is new.
- **What's in memory may stay.** A group that's already in the table can take more rows. Only rows of *new* groups have to wait. So with a few very common keys, hardly anything goes to disk.
- **For sorting, cut by time:** sort what fits, write it out, and go on. In the end, merge the sorted lists. That takes one small piece of each in memory.
- **Files without names.** Open a file, delete its name, and go on writing. If the process dies in any way, the system takes the space back. There's never anything to clean up.

## The pattern

Never collect without a limit. Know beforehand what you'll do on the day when the limit is reached, and test it on all other days by setting the limit to zero.

## Build it

### Step 1. Rows on the disk

What's a good format for rows that have to wait? You have one:

<!-- file: engine/src/spill.rs -->
~~~rust
//! Rows that don't fit into memory wait on the disk, as .col files without a name.
use crate::batch::{Batch, ROWS};
use crate::plan::Kind;
use colfile::column::{Column, Values};
use colfile::file::{Reader, Writer};
use std::fs::File;
use std::io::{BufWriter, Result};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

/// How many pieces the rows are cut into, by the hash of their keys.
pub const PARTS: usize = 16;

/// Four bits of the hash say in which part a key is. Parts of parts use the next four. The tables use the last bits.
pub fn part_of(hash: u64, depth: u32) -> usize {
    (hash >> (60 - 4 * depth)) as usize & (PARTS - 1)
}

impl Batch {
    /// About how much memory this takes.
    pub fn bytes(&self) -> usize {
        self.columns.iter().map(bytes).sum()
    }
}

pub fn bytes(column: &Column) -> usize {
    column.valid.as_ref().map_or(0, Vec::len) + match &column.values {
        Values::Int(v) => v.len() * 8,
        Values::Float(v) => v.len() * 8,
        Values::Text(v) => v.ends.len() * 4 + v.all.len(),
    }
}

/// Opens a new file and takes away its name at once. It lives as long as we have it open, even if somebody kills us.
fn nameless() -> Result<File> {
    static COUNT: AtomicUsize = AtomicUsize::new(0);
    let path = std::env::temp_dir().join(format!("engine-{}-{}", std::process::id(), COUNT.fetch_add(1, Relaxed)));
    let file = File::options().read(true).write(true).create_new(true).open(&path)?;
    std::fs::remove_file(path)?;
    Ok(file)
}

pub struct Spill {
    waiting: Batch,
    writer: Option<Writer<BufWriter<File>>>,
}

impl Spill {
    pub fn new(kinds: &[Kind]) -> Spill {
        Spill { waiting: Batch::empty(kinds), writer: None }
    }

    pub fn add(&mut self, batch: &Batch) -> Result<()> {
        self.waiting.append(batch);
        if self.waiting.rows >= ROWS { self.flush() } else { Ok(()) }
    }

    fn flush(&mut self) -> Result<()> {
        if self.writer.is_none() {
            let schema: Vec<_> = self.waiting.columns.iter().map(|column| ("", column.kind())).collect();
            self.writer = Some(Writer::new(BufWriter::new(nameless()?), &schema)?);
        }
        self.writer.as_mut().unwrap().write(&self.waiting.columns)?;
        self.waiting = self.waiting.slice(0..0);
        Ok(())
    }

    /// The file, or nothing if no row ever came.
    pub fn finish(mut self) -> Result<Option<Reader>> {
        if self.waiting.rows > 0 {
            self.flush()?;
        }
        self.writer.map(|writer| Reader::open(writer.finish()?.into_inner().map_err(|e| e.into_error())?)).transpose()
    }
}

/// One file for each part. All threads write into the same ones, or there'd be hundreds.
pub struct Parts(Vec<Mutex<Spill>>);

impl Parts {
    pub fn new(kinds: &[Kind]) -> Parts {
        Parts((0..PARTS).map(|_| Mutex::new(Spill::new(kinds))).collect())
    }

    pub fn add(&self, batch: &Batch, hashes: &[u64], depth: u32) -> Result<()> {
        let mut rows = vec![vec![]; PARTS];
        hashes.iter().enumerate().for_each(|(row, &hash)| rows[part_of(hash, depth)].push(row as u32));
        let some = rows.iter().zip(&self.0).filter(|(rows, _)| !rows.is_empty());
        some.into_iter().try_for_each(|(rows, spill)| spill.lock().unwrap().add(&batch.take(rows)))
    }

    pub fn finish(self) -> Result<Vec<Option<Reader>>> {
        self.0.into_iter().map(|spill| spill.into_inner().unwrap().finish()).collect()
    }
}

/// Reads such a file back.
pub fn read(file: &Reader, each: &mut dyn FnMut(Batch) -> Result<()>) -> Result<()> {
    (0..file.footer.groups.len()).try_for_each(|group| each(load(file, group)?))
}

pub fn load(file: &Reader, group: usize) -> Result<Batch> {
    let columns = (0..file.footer.schema.len()).map(|column| file.read(group, column)).collect::<Result<_>>()?;
    Ok(Batch { columns, rows: file.footer.groups[group].rows as usize })
}
~~~

<!-- edit: engine/src/lib.rs -->
~~~rust
pub mod sort;
~~~
~~~rust
pub mod sort;
pub mod spill;
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
}

/// How much went through a step, and how long it was busy.
~~~
~~~rust
}

/// What the steps may use.
#[derive(Clone, Copy)]
pub struct Limits {
    pub threads: usize,
    pub memory: usize, // bytes for each step that has to keep rows
}

/// How much went through a step, and how long it was busy.
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
pub fn build<'a>(plan: &'a Plan, catalog: &'a Catalog, threads: usize, counters: &mut Vec<Arc<Counter>>) -> Result<Box<dyn Node + 'a>> {
    let counter = Arc::new(Counter::default());
    counters.push(counter.clone());
    let kinds = |plan: &Plan| plan.fields().iter().map(|f| f.kind).collect::<Vec<_>>();
    let mut input = |plan: &'a Plan| build(plan, catalog, threads, counters);
~~~
~~~rust
pub fn build<'a>(plan: &'a Plan, catalog: &'a Catalog, limits: Limits, counters: &mut Vec<Arc<Counter>>) -> Result<Box<dyn Node + 'a>> {
    let counter = Arc::new(Counter::default());
    counters.push(counter.clone());
    let kinds = |plan: &Plan| plan.fields().iter().map(|f| f.kind).collect::<Vec<_>>();
    let mut input = |plan: &'a Plan| build(plan, catalog, limits, counters);
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
        Plan::Group { input: from, keys, calls } => Box::new(Group::new(input(from)?, &from.fields(), keys, calls, threads)?),
        Plan::Sort { input: from, by } => Box::new(Sort { input: input(from)?, kinds: kinds(from), by, threads, done: AtomicBool::new(false) }),
        Plan::Join { left, right, on, outer } => Box::new(Join::new(input(left)?, input(right)?, kinds(right), on, *outer, threads)),
~~~
~~~rust
        Plan::Group { input: from, keys, calls } => Box::new(Group::new(input(from)?, &from.fields(), keys, calls, limits)?),
        Plan::Sort { input: from, by } => Box::new(Sort { input: input(from)?, kinds: kinds(from), by, limits, done: AtomicBool::new(false) }),
        Plan::Join { left, right, on, outer } => Box::new(Join::new(input(left)?, input(right)?, kinds(left), kinds(right), on, *outer, limits)),
~~~

### Step 2. Groups

<!-- edit: engine/src/totals.rs -->
~~~rust
use crate::batch::from_values;
~~~
~~~rust
use crate::batch::from_values;
use crate::group::FREE;
~~~

<!-- edit: engine/src/totals.rs -->
~~~rust
    /// Adds row i to group `groups[i]`.
    pub fn add(&mut self, groups: &[u32], arg: Option<&Column>) -> Result<()> {
        let valid = arg.and_then(|arg| arg.valid.as_deref());
        let rows = || groups.iter().enumerate().filter(|(i, _)| valid.is_none_or(|valid| valid[*i])).map(|(i, &group)| (i, group as usize));
~~~
~~~rust
    /// Adds row i to group `groups[i]`, or to none if that's FREE.
    pub fn add(&mut self, groups: &[u32], arg: Option<&Column>) -> Result<()> {
        let valid = arg.and_then(|arg| arg.valid.as_deref());
        let rows = || groups.iter().enumerate().filter(|(i, group)| **group != FREE && valid.is_none_or(|valid| valid[*i])).map(|(i, &group)| (i, group as usize));
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
use crate::run::{Node, Sink, parallel};
~~~
~~~rust
use crate::run::{Limits, Node, Sink, parallel};
use crate::spill::{PARTS, Parts, bytes, part_of, read};
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
use colfile::column::Column;
~~~
~~~rust
use colfile::column::Column;
use colfile::file::Reader;
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
const FREE: u32 = u32::MAX;
~~~
~~~rust
pub const FREE: u32 = u32::MAX;
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
    /// The number of each row's group. New keys get new numbers.
    pub fn find(&mut self, keys: &[Cow<Column>], rows: usize) -> Vec<u32> {
        let new = hashes(keys, rows);
        new.iter().enumerate().map(|(row, &hash)| {
~~~
~~~rust
    /// The number of each row's group. New keys get new numbers, or FREE if there's no room for more.
    pub fn find(&mut self, keys: &[Cow<Column>], hashes: &[u64], room: bool) -> Vec<u32> {
        hashes.iter().enumerate().map(|(row, &hash)| {
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
                }
~~~
~~~rust
                }
            }
            if !room {
                return FREE;
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
/// How many pieces the groups are cut into, so that threads can work on different ones.
pub const PARTS: usize = 16;

/// The first bits of the hash say in which part a key is. The index uses the last ones.
pub fn part_of(hash: u64) -> usize {
    (hash >> 60) as usize
~~~
~~~rust
impl Groups {
    fn bytes(&self) -> usize {
        self.index.slots.len() * 4 + self.index.count() * (8 + 16 * self.totals.len()) + self.index.keys.iter().map(bytes).sum::<usize>()
    }
}

/// What all threads have found: the groups of each, and files with the rows for which nobody had room.
struct Found {
    groups: Vec<Groups>,
    files: Vec<Option<Reader>>,
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
    threads: usize,
    found: OnceLock<std::result::Result<Vec<Groups>, String>>, // what each thread has found
~~~
~~~rust
    waiting: Vec<Kind>,        // of keys and arguments: what a row needs that has to wait on the disk
    limits: Limits,
    found: OnceLock<std::result::Result<Found, String>>,
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
    pub fn new(input: Box<dyn Node + 'a>, fields: &[Field], keys: &'a [Expr], calls: &'a [Call], threads: usize) -> Result<Group<'a>> {
        let kinds = keys.iter().map(|key| key.kind(fields)).collect::<Result<_>>()?;
        let totals = calls.iter().map(|call| Ok((call.func, call.arg.as_ref().map_or(Ok(Kind::Int), |arg| arg.kind(fields))?))).collect::<Result<_>>()?;
        Ok(Group { input, keys, calls, kinds, totals, threads, found: OnceLock::new(), next: AtomicUsize::new(0) })
~~~
~~~rust
    pub fn new(input: Box<dyn Node + 'a>, fields: &[Field], keys: &'a [Expr], calls: &'a [Call], limits: Limits) -> Result<Group<'a>> {
        let kinds = keys.iter().map(|key| key.kind(fields)).collect::<Result<_>>()?;
        let waiting = keys.iter().chain(calls.iter().filter_map(|call| call.arg.as_ref())).map(|expr| expr.kind(fields)).collect::<Result<_>>()?;
        let totals = calls.iter().map(|call| Ok((call.func, call.arg.as_ref().map_or(Ok(Kind::Int), |arg| arg.kind(fields))?))).collect::<Result<_>>()?;
        Ok(Group { input, keys, calls, kinds, totals, waiting, limits, found: OnceLock::new(), next: AtomicUsize::new(0) })
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
    fn collect(&self) -> Result<Groups> {
        let mut found = self.empty();
        self.input.run(&mut |batch| {
            let keys = self.keys.iter().map(|key| column(key, &batch)).collect::<Result<Vec<_>>>()?;
            let groups = found.index.find(&keys, batch.rows);
            for (total, call) in found.totals.iter_mut().zip(self.calls) {
                let arg = call.arg.as_ref().map(|arg| column(arg, &batch)).transpose()?;
                total.grow(found.index.count());
                total.add(&groups, arg.as_deref())?;
            }
            Ok(())
        })?;
        Ok(found)
~~~
~~~rust
    fn collect(&self, waiting: &Parts) -> Result<Groups> {
        let mut found = self.empty();
        self.input.run(&mut |batch| {
            let needed = self.keys.iter().chain(self.calls.iter().filter_map(|call| call.arg.as_ref()));
            let columns = needed.map(|expr| column(expr, &batch)).collect::<Result<Vec<_>>>()?;
            self.absorb(&mut found, &columns, batch.rows, waiting, 0)
        })?;
        Ok(found)
    }

    /// Adds rows to their groups. If the memory is full, rows of new groups have to wait. Rows of groups that we know never do.
    fn absorb(&self, found: &mut Groups, columns: &[Cow<Column>], rows: usize, waiting: &Parts, depth: u32) -> Result<()> {
        let (keys, args) = columns.split_at(self.keys.len());
        let hashes = hashes(keys, rows);
        // A few groups must always fit, or we'd never get any further.
        let room = found.index.count() < 8 || found.bytes() < self.limits.memory / self.limits.threads;
        let groups = found.index.find(keys, &hashes, room);
        if !room {
            let late: Vec<u32> = (0..rows as u32).filter(|&row| groups[row as usize] == FREE).collect();
            let rows = Batch { columns: columns.iter().map(|c| c.take(&late)).collect(), rows: late.len() };
            waiting.add(&rows, &late.iter().map(|&row| hashes[row as usize]).collect::<Vec<_>>(), depth)?;
        }
        let mut args = args.iter();
        for (total, call) in found.totals.iter_mut().zip(self.calls) {
            total.grow(found.index.count());
            total.add(&groups, call.arg.as_ref().map(|_| &**args.next().unwrap()))?;
        }
        Ok(())
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
            let mine: Vec<u32> = (0..some.index.count() as u32).filter(|&g| part_of(some.index.hashes[g as usize]) == part).collect();
            let keys: Vec<Cow<Column>> = some.index.keys.iter().map(|key| Cow::Owned(key.take(&mine))).collect();
            let groups = all.index.find(&keys, mine.len());
~~~
~~~rust
            let mine: Vec<u32> = (0..some.index.count() as u32).filter(|&g| part_of(some.index.hashes[g as usize], 0) == part).collect();
            let keys: Vec<Cow<Column>> = some.index.keys.iter().map(|key| Cow::Owned(key.take(&mine))).collect();
            let groups = all.index.find(&keys, &hashes(&keys, mine.len()), true);
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
        Ok(all)
    }
}
~~~
~~~rust
        Ok(all)
    }

    /// Adds the rows that had to wait, and gives out the groups. Rows for which there's still no room wait once more, in smaller parts.
    fn drain(&self, mut groups: Groups, file: Option<&Reader>, depth: u32, each: &mut Sink) -> Result<()> {
        let waiting = Parts::new(&self.waiting);
        if let Some(file) = file {
            read(file, &mut |batch| {
                let columns: Vec<_> = batch.columns.iter().map(Cow::Borrowed).collect();
                self.absorb(&mut groups, &columns, batch.rows, &waiting, depth)
            })?;
        }
        let rows = groups.index.count();
        let columns = groups.index.keys.into_iter().map(Column::tidy).chain(groups.totals.into_iter().map(Totals::finish)).collect();
        Batch { columns, rows }.pieces().try_for_each(&mut *each)?;
        for file in waiting.finish()?.iter().flatten() {
            self.drain(self.empty(), Some(file), depth + 1, each)?;
        }
        Ok(())
    }
}
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
        let found = self.found.get_or_init(|| parallel(self.threads, || self.collect()).map_err(|e| e.to_string())).as_ref().map_err(bad)?;
        while let part @ 0..PARTS = self.next.fetch_add(1, Relaxed) {
            let mut groups = self.merge(part, found)?;
            if part == 0 && self.keys.is_empty() {
                groups.index.find(&[], 1); // a question about all rows has an answer even if there are none
                groups.totals.iter_mut().for_each(|total| total.grow(1));
            }
            let rows = groups.index.count();
            let columns = groups.index.keys.into_iter().map(Column::tidy).chain(groups.totals.into_iter().map(Totals::finish)).collect();
            Batch { columns, rows }.pieces().try_for_each(&mut *each)?;
~~~
~~~rust
        let work = || {
            let waiting = Parts::new(&self.waiting);
            let groups = parallel(self.limits.threads, || self.collect(&waiting))?;
            Ok(Found { groups, files: waiting.finish()? })
        };
        let found = self.found.get_or_init(|| work().map_err(|e: std::io::Error| e.to_string())).as_ref().map_err(bad)?;
        while let part @ 0..PARTS = self.next.fetch_add(1, Relaxed) {
            let mut groups = self.merge(part, &found.groups)?;
            if part == 0 && self.keys.is_empty() {
                groups.index.find(&[], &hashes(&[], 1), true); // a question about all rows has an answer even if there are none
                groups.totals.iter_mut().for_each(|total| total.grow(1));
            }
            self.drain(groups, found.files[part].as_ref(), 1, each)?;
~~~

Why does this always come to an end? `drain` starts with an empty table for each part, and the first 8 groups always find room. So each round finishes some keys, and what's left gets smaller.

### Step 3. Joins

Both sides are cut in the same way, so partners are in parts with the same number:

<!-- file: engine/src/join.rs -->
~~~rust
//! Joins: put the right side into a table, and look up each row of the left side.
use crate::batch::{Batch, ROWS, push_unknown};
use crate::hash::{hashes, same};
use crate::plan::{Expr, Kind};
use crate::run::{Limits, Node, Sink, parallel};
use crate::spill::{PARTS, Parts, read};
use crate::vector::column;
use colfile::bytes::bad;
use colfile::column::Column;
use colfile::file::Reader;
use std::borrow::Cow;
use std::io::Result;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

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

/// The right side in one table, or both sides in files, cut by the hash of their keys. Partners are always in the same part.
enum Sides {
    Table(Table),
    Parts(Vec<Option<Reader>>, Vec<Option<Reader>>),
}

pub struct Join<'a> {
    left: Box<dyn Node + 'a>,
    right: Box<dyn Node + 'a>,
    kinds: (Vec<Kind>, Vec<Kind>), // of the left side and the right side
    on: &'a [(Expr, Expr)],
    outer: bool,
    limits: Limits,
    sides: OnceLock<std::result::Result<Sides, String>>,
    next: AtomicUsize, // the next part that nobody has taken yet
}

const DEEPEST: u32 = 3; // after so many cuts, a part that's still too large has one key with very many rows

impl<'a> Join<'a> {
    pub fn new(left: Box<dyn Node + 'a>, right: Box<dyn Node + 'a>, left_kinds: Vec<Kind>, right_kinds: Vec<Kind>, on: &'a [(Expr, Expr)], outer: bool, limits: Limits) -> Join<'a> {
        Join { left, right, kinds: (left_kinds, right_kinds), on, outer, limits, sides: OnceLock::new(), next: AtomicUsize::new(0) }
    }

    fn table(&self, rows: Batch) -> Result<Table> {
        Table::new(rows, self.on.iter().map(|(_, right)| right), self.outer)
    }

    fn cut<'b>(&self, batch: &Batch, keys: impl Iterator<Item = &'b Expr>, parts: &Parts, depth: u32) -> Result<()> {
        let keys = keys.map(|key| column(key, batch)).collect::<Result<Vec<_>>>()?;
        parts.add(batch, &hashes(&keys, batch.rows), depth)
    }

    fn cut_left(&self, batch: &Batch, parts: &Parts, depth: u32) -> Result<()> {
        self.cut(batch, self.on.iter().map(|(left, _)| left), parts, depth)
    }

    fn cut_right(&self, batch: &Batch, parts: &Parts, depth: u32) -> Result<()> {
        self.cut(batch, self.on.iter().map(|(_, right)| right), parts, depth)
    }

    /// Reads the right side. As soon as all threads together have too much, everything goes into parts.
    fn sides(&self) -> Result<Sides> {
        let (parts, size) = (Parts::new(&self.kinds.1), AtomicUsize::new(0));
        let too_much = || size.load(Relaxed) * 2 > self.limits.memory; // the table takes about as much again as its rows
        let here = parallel(self.limits.threads, || {
            let mut rows = Batch::empty(&self.kinds.1);
            self.right.run(&mut |batch| {
                size.fetch_add(batch.bytes(), Relaxed);
                rows.append(&batch);
                if too_much() {
                    self.cut_right(&std::mem::replace(&mut rows, Batch::empty(&self.kinds.1)), &parts, 0)?;
                }
                Ok(())
            })?;
            Ok(rows)
        })?;
        if !too_much() {
            let all = here.into_iter().reduce(|mut all, more| { all.append(&more); all }).unwrap();
            return Ok(Sides::Table(self.table(all)?));
        }
        here.iter().try_for_each(|rows| self.cut_right(rows, &parts, 0))?;
        let left = Parts::new(&self.kinds.0);
        parallel(self.limits.threads, || self.left.run(&mut |batch| self.cut_left(&batch, &left, 0)))?;
        Ok(Sides::Parts(left.finish()?, parts.finish()?))
    }

    fn join_part(&self, left: Option<&Reader>, right: Option<&Reader>, depth: u32, each: &mut Sink) -> Result<()> {
        let Some(left) = left else { return Ok(()) };
        let (mut rows, mut parts) = (Batch::empty(&self.kinds.1), None);
        if let Some(right) = right {
            read(right, &mut |batch| {
                rows.append(&batch);
                if depth < DEEPEST && rows.bytes() * 2 > self.limits.memory / self.limits.threads {
                    let parts = parts.get_or_insert_with(|| Parts::new(&self.kinds.1));
                    self.cut_right(&std::mem::replace(&mut rows, Batch::empty(&self.kinds.1)), parts, depth)?;
                }
                Ok(())
            })?;
        }
        let Some(parts) = parts else {
            let table = self.table(rows)?;
            return read(left, &mut |batch| table.probe(&batch, self.on.iter().map(|(left, _)| left), self.outer, each));
        };
        self.cut_right(&rows, &parts, depth)?;
        let lefts = Parts::new(&self.kinds.0);
        read(left, &mut |batch| self.cut_left(&batch, &lefts, depth))?;
        lefts.finish()?.iter().zip(&parts.finish()?).try_for_each(|(left, right)| self.join_part(left.as_ref(), right.as_ref(), depth + 1, each))
    }
}

impl Node for Join<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        match self.sides.get_or_init(|| self.sides().map_err(|e| e.to_string())).as_ref().map_err(bad)? {
            Sides::Table(table) => self.left.run(&mut |batch| table.probe(&batch, self.on.iter().map(|(left, _)| left), self.outer, each)),
            Sides::Parts(left, right) => {
                while let part @ 0..PARTS = self.next.fetch_add(1, Relaxed) {
                    self.join_part(left[part].as_ref(), right[part].as_ref(), 1, each)?;
                }
                Ok(())
            }
        }
    }
}
~~~

A join has one case that cutting can't solve: a single key with more rows than fit into memory. They all have the same hash, and end up in the same part each time. After three rounds we stop trying, and take the memory. That's a decision, not a solution, and it's written down in `DEEPEST`. In [Many machines](../../05-many-machines/README.md), such keys get a treatment of their own.

### Step 4. Sorting

<!-- file: engine/src/sort.rs -->
~~~rust
//! ORDER BY.
use crate::batch::{Batch, ROWS, push};
use crate::plan::{By, Kind};
use crate::run::{Limits, Node, Sink, parallel};
use crate::spill::{Spill, load};
use crate::vector::column;
use colfile::column::{Column, Values};
use colfile::file::Reader;
use std::borrow::Cow;
use std::cmp::Ordering;
use std::io::Result;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

pub struct Sort<'a> {
    pub input: Box<dyn Node + 'a>,
    pub kinds: Vec<Kind>,
    pub by: &'a [By],
    pub limits: Limits,
    pub done: AtomicBool,
}

/// Which of two rows comes first. Unknown values come last, in both directions.
fn compare(by: &[By], a: &[Cow<Column>], i: usize, b: &[Cow<Column>], j: usize) -> Ordering {
    for ((by, a), b) in by.iter().zip(a).zip(b) {
        let order = match (a.is_valid(i), b.is_valid(j)) {
            (true, true) => {
                let order = match (&a.values, &b.values) {
                    (Values::Int(a), Values::Int(b)) => a[i].cmp(&b[j]),
                    (Values::Float(a), Values::Float(b)) => a[i].partial_cmp(&b[j]).unwrap_or(Ordering::Equal),
                    (Values::Text(a), Values::Text(b)) => a.get(i).cmp(b.get(j)),
                    _ => unreachable!("the planner has checked all kinds"),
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

/// Sorted rows, in memory or on the disk.
enum List {
    Here(Batch),
    File(Reader),
}

impl Sort<'_> {
    /// The work of one thread: collects rows and sorts them. Whenever the memory is full, it writes them out, and starts again.
    fn collect(&self) -> Result<Vec<List>> {
        let (mut all, mut lists) = (Batch::empty(&self.kinds), vec![]);
        self.input.run(&mut |batch| {
            all.append(&batch);
            if all.bytes() * 2 > self.limits.memory / self.limits.threads {
                let mut spill = Spill::new(&self.kinds);
                self.sorted(&all)?.pieces().try_for_each(|piece| spill.add(&piece))?;
                lists.extend(spill.finish()?.map(List::File));
                all = Batch::empty(&self.kinds);
            }
            Ok(())
        })?;
        lists.push(List::Here(self.sorted(&all)?));
        Ok(lists)
    }

    fn sorted(&self, all: &Batch) -> Result<Batch> {
        let keys = self.by.iter().map(|by| column(&by.expr, all)).collect::<Result<Vec<_>>>()?;
        let mut rows: Vec<u32> = (0..all.rows as u32).collect();
        rows.sort_by(|&i, &j| compare(self.by, &keys, i as usize, &keys, j as usize));
        Ok(all.take(&rows))
    }
}

impl Node for Sort<'_> {
    fn run(&self, each: &mut Sink) -> Result<()> {
        if self.done.swap(true, Relaxed) {
            return Ok(()); // sorted rows go to one thread only, or they'd get mixed up again
        }
        let lists = parallel(self.limits.threads, || self.collect())?;
        merge(self.by, lists.into_iter().flatten().collect(), &self.kinds, each)
    }
}

/// How far we are in a list: one piece of it in memory, with its keys.
struct Place<'a> {
    rows: Batch,
    keys: Vec<Cow<'a, Column>>,
    row: usize,
    rest: Option<Reader>,
    group: usize, // the next one to load
}

impl Place<'_> {
    /// Goes to the next row, and loads the next piece if needed. False at the end.
    fn step(&mut self, by: &[By]) -> Result<bool> {
        self.row += 1;
        if self.row < self.rows.rows {
            return Ok(true);
        }
        let Some(file) = self.rest.as_ref().filter(|file| self.group < file.footer.groups.len()) else { return Ok(false) };
        (self.rows, self.row, self.group) = (load(file, self.group)?, 0, self.group + 1);
        self.keys = by.iter().map(|by| Ok(Cow::Owned(column(&by.expr, &self.rows)?.into_owned()))).collect::<Result<_>>()?;
        Ok(true)
    }
}

/// Makes one sorted list of several. `heads` holds the lists by their next row, the smallest one last.
fn merge(by: &[By], lists: Vec<List>, kinds: &[Kind], each: &mut Sink) -> Result<()> {
    let (mut places, mut heads) = (vec![], vec![]);
    let put = |places: &[Place], heads: &mut Vec<usize>, new: usize| {
        let after = |&old: &usize| compare(by, &places[old].keys, places[old].row, &places[new].keys, places[new].row).is_gt();
        heads.insert(heads.partition_point(after), new);
    };
    for list in lists {
        let (rows, rest) = match list {
            List::Here(rows) => (rows, None),
            List::File(file) => (load(&file, 0)?, Some(file)),
        };
        if rows.rows > 0 {
            let keys = by.iter().map(|by| Ok(Cow::Owned(column(&by.expr, &rows)?.into_owned()))).collect::<Result<_>>()?;
            places.push(Place { rows, keys, row: 0, rest, group: 1 });
            put(&places, &mut heads, places.len() - 1);
        }
    }
    let mut out = Batch::empty(kinds);
    while let Some(list) = heads.pop() {
        let place = &mut places[list];
        out.columns.iter_mut().zip(&place.rows.columns).for_each(|(to, from)| push(to, from, place.row));
        out.rows += 1;
        if out.rows == ROWS {
            each(std::mem::replace(&mut out, Batch::empty(kinds)))?;
        }
        if place.step(by)? {
            put(&places, &mut heads, list);
        }
    }
    if out.rows > 0 { each(out) } else { Ok(()) }
}
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
use engine::plan::Kind;
~~~
~~~rust
use engine::plan::Kind;
use engine::run::Limits;
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
    let node = run::build(&plan, catalog, threads, &mut counters)?;
~~~
~~~rust
    let memory = number(options, "--memory=")?.unwrap_or(1024) << 20; // in MB
    let node = run::build(&plan, catalog, Limits { threads, memory }, &mut counters)?;
~~~

### Step 5. Test it with nothing

Small tables always fit. So how do you test all this? With a limit of 0 MB:

<!-- run: cargo build -q --release && uv run -q python py/compare.py 60 --memory=0 --threads=3 && uv run -q python py/compare.py 30 -->

~~~bash
cargo build -q --release
uv run -q python py/compare.py 60 --memory=0 --threads=3
uv run -q python py/compare.py 30
~~~

~~~text
$ cargo build -q --release
$ uv run -q python py/compare.py 60 --memory=0 --threads=3
3600 questions, all answers the same
$ uv run -q python py/compare.py 30
1800 questions, all answers the same
~~~

Does it really go to disk there? Ask the system, not the code:

<!-- run: strace -f -e trace=openat,unlink -o /tmp/trace target/release/engine data/tiny "SELECT job, count(*) FROM events GROUP BY job" --memory=0 > /dev/null && grep -c 'O_CREAT.*engine-' /tmp/trace; grep 'engine-' /tmp/trace | head -2 | cut -c1-120; ls /tmp | grep -c '^engine-' || true -->

~~~bash
strace -f -e trace=openat,unlink -o /tmp/trace target/release/engine data/tiny "SELECT job, count(*) FROM events GROUP BY job" --memory=0 > /dev/null
grep -c 'O_CREAT.*engine-' /tmp/trace; grep 'engine-' /tmp/trace | head -2 | cut -c1-120; ls /tmp | grep -c '^engine-' || true
~~~

~~~text
$ strace -f -e trace=openat,unlink -o /tmp/trace target/release/engine data/tiny "SELECT job, count(*) FROM events GROUP BY job" --memory=0 > /dev/null
$ grep -c 'O_CREAT.*engine-' /tmp/trace; grep 'engine-' /tmp/trace | head -2 | cut -c1-120; ls /tmp | grep -c '^engine-' || true
0
1133766 openat(AT_FDCWD, "/tmp/engine-1133765-0", O_RDWR|O_CREAT|O_EXCL|O_CLOEXEC, 0666) = 3
1133766 unlink("/tmp/engine-1133765-0") = 0
0
~~~

Now with real sizes. The memory that `time` shows is everything, with program, threads and files:

<!-- run: printf '%s\n' 'SELECT job, count(*), sum(units) FROM events GROUP BY job LIMIT 1' 'SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = '\''submitted'\'' AND f.type = '\''finished'\''' 'SELECT job, happened FROM events ORDER BY happened DESC LIMIT 1' | (cat > /tmp/questions.txt) && while read -r question; do echo "$question" | cut -c1-90; for memory in 1024 64 16; do /usr/bin/time -f "  limit $memory MB: %e s, %M kB" target/release/engine data/shop "$question" --memory=$memory > /dev/null; done; done < /tmp/questions.txt -->

~~~bash
cat > /tmp/questions.txt <<'E'
SELECT job, count(*), sum(units) FROM events GROUP BY job LIMIT 1
SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'
SELECT job, happened FROM events ORDER BY happened DESC LIMIT 1
E
while read -r question; do
  echo "$question" | cut -c1-90
  for memory in 1024 64 16; do
    /usr/bin/time -f "  limit $memory MB: %e s, %M kB" target/release/engine data/shop "$question" --memory=$memory > /dev/null
  done
done < /tmp/questions.txt
~~~

~~~text
$ cat > /tmp/questions.txt <<'E'
SELECT job, count(*), sum(units) FROM events GROUP BY job LIMIT 1
SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'
SELECT job, happened FROM events ORDER BY happened DESC LIMIT 1
E
$ while read -r question; do
  echo "$question" | cut -c1-90
  for memory in 1024 64 16; do
    /usr/bin/time -f "  limit $memory MB: %e s, %M kB" target/release/engine data/shop "$question" --memory=$memory > /dev/null
  done
done < /tmp/questions.txt
SELECT job, count(*), sum(units) FROM events GROUP BY job LIMIT 1
  limit 1024 MB: 0.34 s, 424588 kB
  limit 64 MB: 0.43 s, 190264 kB
  limit 16 MB: 0.45 s, 80976 kB
SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job
  limit 1024 MB: 0.71 s, 281520 kB
  limit 64 MB: 1.18 s, 216864 kB
  limit 16 MB: 1.13 s, 175528 kB
SELECT job, happened FROM events ORDER BY happened DESC LIMIT 1
  limit 1024 MB: 0.65 s, 276988 kB
  limit 64 MB: 0.54 s, 127164 kB
  limit 16 MB: 0.51 s, 79896 kB
~~~

The groups and the sort need a fraction of the memory, and hardly more time, or even less: smaller pieces fit better into the caches. The join pays more. Both of its sides have to go to disk and back, and so it takes half as long again.

But nothing stays below the limit that you gave. The limit is about what a step *collects*. Each of the 16 threads also has its row group of 100,000 rows in its hands, the batches it's working on, and the parts that it's about to write. With `--threads=4`, all three get far smaller. So "64 MB" is a promise about growth, not about the total. Every engine has this gap, and every one of them has been killed by the system because of it at some time.

### Step 6. Against DuckDB

You've looked at DuckDB's answers for nine lessons. Now look at its times. The same rows as Parquet, the same machine, the same number of threads:

<!-- file: py/race.py -->
~~~python
"""The same questions to our engine and to DuckDB, three times each. The best time counts."""
import subprocess
import time

import duckdb

import colfile

QUESTIONS = {
    "one hour": "SELECT count(*) FROM events WHERE happened BETWEEN 1793530800000000 AND 1793534400000000",
    "filter and add": "SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100",
    "few groups": "SELECT tenant, count(*), sum(units) FROM events GROUP BY tenant ORDER BY 3 DESC LIMIT 3",
    "many groups": "SELECT job, count(*), sum(units) AS u FROM events GROUP BY job ORDER BY u DESC, job LIMIT 3",
    "two small joins": "SELECT t.country, sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country ORDER BY 1",
    "a large join": "SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'",
    "sort": "SELECT job, type FROM events ORDER BY happened DESC, job, type LIMIT 3",
}

db = duckdb.connect()
for name in ("events", "tenants", "prices"):
    data = colfile.File(f"data/shop/{name}.col").table()
    db.sql(f"COPY data TO 'data/{name}.parquet' (FORMAT parquet, ROW_GROUP_SIZE 100000)")
    db.sql(f"CREATE VIEW {name} AS FROM 'data/{name}.parquet'")
    del data


def best(work):
    times = []
    for _ in range(3):
        start = time.perf_counter()
        work()
        times.append(time.perf_counter() - start)
    return min(times) * 1000


print(f"{'':16} {'ours':>8} {'DuckDB':>8}")
for name, question in QUESTIONS.items():
    ours = best(lambda: subprocess.run(["target/release/engine", "data/shop", question], check=True, capture_output=True))
    theirs = best(lambda: db.sql(question).fetchall())
    print(f"{name:16} {ours:5.0f} ms {theirs:5.0f} ms   {ours / theirs:4.1f}")
~~~

<!-- run: uv run -q python py/race.py -->

~~~bash
uv run -q python py/race.py
~~~

~~~text
$ uv run -q python py/race.py
                     ours   DuckDB
one hour            22 ms    12 ms    1.8
filter and add     142 ms    27 ms    5.4
few groups         124 ms    26 ms    4.8
many groups        689 ms   185 ms    3.7
two small joins    436 ms    44 ms   10.0
a large join       631 ms   242 ms    2.6
sort               939 ms    82 ms   11.4
~~~

Between 2 and 12 times as slow as one of the fastest engines there is. (Our time includes starting the program and reading all footers, and in the first line, that's most of it.) Where does the rest go? Two answers can be read from the plan:

- **Sorting:** we sort 10 million rows to show 3. DuckDB sees the `LIMIT` and only ever keeps the best three. That's a rule and a step that you could add.
- **Two small joins:** we compare texts and copy them, for 10 million rows. DuckDB compares the *numbers* from the file's dictionary for much longer before it makes texts out of them.

For the others, you'd have to take a profile, and not guess.

## Break it

Look at `part_of` again. Each new cut takes the *next* four bits of the hash. What if it always took the same ones? It's an easy mistake, and shorter, too:

<!-- run: join() { /usr/bin/time -f "%e s, %M kB" target/release/engine data/shop "SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'" --memory=4 --threads=4; } && join && cp engine/src/spill.rs /tmp/spill.rs && sed -i 's/(hash >> (60 - 4 \* depth))/(hash >> 60)/' engine/src/spill.rs && cargo build -q --release 2> /dev/null && join && cp /tmp/spill.rs engine/src/spill.rs && cargo build -q --release -->

~~~bash
join() { /usr/bin/time -f "%e s, %M kB" target/release/engine data/shop "SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'" --memory=4 --threads=4; }
join
cp engine/src/spill.rs /tmp/spill.rs
sed -i 's/(hash >> (60 - 4 \* depth))/(hash >> 60)/' engine/src/spill.rs
cargo build -q --release 2> /dev/null
join
cp /tmp/spill.rs engine/src/spill.rs && cargo build -q --release
~~~

~~~text
$ join() { /usr/bin/time -f "%e s, %M kB" target/release/engine data/shop "SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'" --memory=4 --threads=4; }
$ join
count(*)	max(f.happened - s.happened)
3199993	222049843
1.39 s, 56340 kB
$ cp engine/src/spill.rs /tmp/spill.rs
$ sed -i 's/(hash >> (60 - 4 \* depth))/(hash >> 60)/' engine/src/spill.rs
$ cargo build -q --release 2> /dev/null
$ join
count(*)	max(f.happened - s.happened)
3199993	222049843
1.46 s, 100184 kB
$ cp /tmp/spill.rs engine/src/spill.rs && cargo build -q --release
~~~

The answer is still right, and no test will ever complain. But the second cut doesn't cut anything any more. All rows of a part go into *one* part of the next round, are written to disk again for nothing, twice, and then the engine gives up and takes the memory.

A mistake that only costs time and memory is the kind that stays for years. So measure what ought to be small, and not only check what ought to be right.

## Check it

<!-- run: for options in "--threads=1 --memory=0" "--threads=16 --memory=1" "--threads=5"; do target/release/engine data/shop "SELECT tenant, kind, count(*), sum(units), min(happened) FROM events GROUP BY tenant, kind ORDER BY 1, 2" $options | md5sum; done && cargo clippy -q --all-targets -- -D warnings -->

~~~bash
for options in "--threads=1 --memory=0" "--threads=16 --memory=1" "--threads=5"; do
  target/release/engine data/shop "SELECT tenant, kind, count(*), sum(units), min(happened) FROM events GROUP BY tenant, kind ORDER BY 1, 2" $options | md5sum
done
cargo clippy -q --all-targets -- -D warnings
~~~

~~~text
$ for options in "--threads=1 --memory=0" "--threads=16 --memory=1" "--threads=5"; do
  target/release/engine data/shop "SELECT tenant, kind, count(*), sum(units), min(happened) FROM events GROUP BY tenant, kind ORDER BY 1, 2" $options | md5sum
done
034a82b5ec9f926a2bf4529aa94a1326  -
034a82b5ec9f926a2bf4529aa94a1326  -
034a82b5ec9f926a2bf4529aa94a1326  -
$ cargo clippy -q --all-targets -- -D warnings
~~~

**Explain it:** Which three steps grow with the data? Why can groups that are in memory go on, while new ones wait? Why must both sides of a join be cut by the same hash? What does a file without a name do for you? Why isn't one very common key solved by cutting? How do you test code that only runs when memory is short?

**Read.** Laurens Kuiper, Peter Boncz and Hannes Mühleisen, [*Robust External Hash Aggregation in the Solid State Age*](https://hannes.muehleisen.org/publications/icde2024-out-of-core-kuiper-boncz-muehleisen.pdf) (2024). Where does their system stop aggregating in memory, and what do they write instead of rows?

You've built a query engine. Now add one thing that nobody has shown you: the [gate](../gate/README.md) has the job. After that comes the [review lab](../review-lab.md), and then [Tables on object storage](../../04-tables-on-object-storage/README.md): what if somebody *changes* these files while you read them?
