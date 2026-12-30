# 08 Many threads

## The problem

Your laptop has 8 cores, and your engine uses one. The easy answer is to give each core an eighth of the table. But one core gets the rows that match the filter, and the others get none. One is slowed down by another program. All wait for the last one. And how do eight threads add to *one* total?

## The mental model

- **Small pieces, taken when somebody's free.** There's one counter: the number of the next row group. Whoever has nothing to do takes the next number. A slow thread takes fewer. Nobody plans anything. This is called *morsel-driven*.
- **A batch stays with its thread**, from the file up to the next step that has to wait for all rows. The steps in between, like filters, projections and lookups in a finished table, share nothing. So they need no locks.
- **Shared totals are slow totals.** If all threads add to the same number, that cache line travels between the cores all the time. So each thread keeps its own groups, and they're put together at the end.
- **Putting together is work, too.** With a few groups it's nothing. With millions, it's half of everything. So cut the groups into 16 parts by their hash. The same key is always in the same part, and each part can be put together by another thread.
- **Amdahl's law:** what stays on one thread sets the limit. If that's a tenth of the work, then no number of cores makes it more than ten times as fast.

## The pattern

Share the work, not the state. When state must come together, cut it by hash, so that everybody has a piece of their own.

## Build it

### Step 1. A helper, and one number passed down

<!-- edit: engine/src/run.rs -->
~~~rust
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed};
~~~
~~~rust
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed};
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
/// One step of a running plan.
pub trait Node: Sync {
    fn run(&self, each: &mut Sink) -> Result<()>;
~~~
~~~rust
/// One step of a running plan. Several threads may call `run` at the same time: each batch then goes to one of them.
pub trait Node: Sync {
    fn run(&self, each: &mut Sink) -> Result<()>;
}

/// Does the same work on several threads, and waits for all of them.
pub fn parallel<T: Send>(threads: usize, work: impl Fn() -> Result<T> + Sync) -> Result<Vec<T>> {
    std::thread::scope(|scope| {
        let all: Vec<_> = (0..threads).map(|_| scope.spawn(&work)).collect();
        all.into_iter().map(|thread| thread.join().expect("a thread of the engine panicked")).collect()
    })
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
pub fn build<'a>(plan: &'a Plan, catalog: &'a Catalog, counters: &mut Vec<Arc<Counter>>) -> Result<Box<dyn Node + 'a>> {
    let counter = Arc::new(Counter::default());
    counters.push(counter.clone());
    let kinds = |plan: &Plan| plan.fields().iter().map(|f| f.kind).collect::<Vec<_>>();
    let mut input = |plan: &'a Plan| build(plan, catalog, counters);
~~~
~~~rust
pub fn build<'a>(plan: &'a Plan, catalog: &'a Catalog, threads: usize, counters: &mut Vec<Arc<Counter>>) -> Result<Box<dyn Node + 'a>> {
    let counter = Arc::new(Counter::default());
    counters.push(counter.clone());
    let kinds = |plan: &Plan| plan.fields().iter().map(|f| f.kind).collect::<Vec<_>>();
    let mut input = |plan: &'a Plan| build(plan, catalog, threads, counters);
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
        Plan::Group { input: from, keys, calls } => Box::new(Group::new(input(from)?, &from.fields(), keys, calls)?),
        Plan::Sort { input: from, by } => Box::new(Sort { input: input(from)?, kinds: kinds(from), by }),
        Plan::Join { left, right, on, outer } => Box::new(Join::new(input(left)?, input(right)?, kinds(right), on, *outer)),
~~~
~~~rust
        Plan::Group { input: from, keys, calls } => Box::new(Group::new(input(from)?, &from.fields(), keys, calls, threads)?),
        Plan::Sort { input: from, by } => Box::new(Sort { input: input(from)?, kinds: kinds(from), by, threads, done: AtomicBool::new(false) }),
        Plan::Join { left, right, on, outer } => Box::new(Join::new(input(left)?, input(right)?, kinds(right), on, *outer, threads)),
~~~

`Scan`, `Filter`, `Project` and `Limit` don't change at all. `run` takes `&self`, and the counter in `Scan` is atomic. That's what the strange decisions of lesson 03 were for.

### Step 2. Groups

<!-- edit: engine/src/totals.rs -->
~~~rust
    }

    pub fn finish(self) -> Column {
~~~
~~~rust
    }

    /// Adds what another thread knows: its group `from[i]` is our group `groups[i]`.
    pub fn merge(&mut self, groups: &[u32], other: &Totals, from: &[u32]) -> Result<()> {
        let pairs = groups.iter().zip(from).map(|(&to, &from)| (to as usize, from as usize));
        match (self, other) {
            (Totals::Count(to), Totals::Count(from)) => pairs.for_each(|(t, f)| to[t] += from[f]),
            (Totals::Whole(to, any), Totals::Whole(from, some)) => {
                for (t, f) in pairs {
                    to[t] = to[t].checked_add(from[f]).ok_or_else(|| bad("a sum doesn't fit into 64 bits"))?;
                    any[t] |= some[f];
                }
            }
            (Totals::Float(to, any), Totals::Float(from, some)) => pairs.for_each(|(t, f)| (to[t], any[t]) = (to[t] + from[f], any[t] | some[f])),
            (Totals::Average(to, count), Totals::Average(from, more)) => pairs.for_each(|(t, f)| (to[t], count[t]) = (to[t] + from[f], count[t] + more[f])),
            (Totals::Best(want, _, to), Totals::Best(_, _, from)) => pairs.filter(|&(_, f)| from[f] != Value::Null).for_each(|(t, f)| {
                if to[t] == Value::Null || from[f].partial_cmp(&to[t]) == Some(*want) {
                    to[t] = from[f].clone();
                }
            }),
            _ => unreachable!("both are for the same call"),
        }
        Ok(())
    }

    pub fn finish(self) -> Column {
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
use crate::run::{Node, Sink};
use crate::totals::Totals;
use crate::vector::column;
use colfile::column::Column;
use std::borrow::Cow;
use std::io::Result;
~~~
~~~rust
use crate::run::{Node, Sink, parallel};
use crate::totals::Totals;
use crate::vector::column;
use colfile::bytes::bad;
use colfile::column::Column;
use std::borrow::Cow;
use std::io::Result;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
}

pub struct Group<'a> {
~~~
~~~rust
}

/// Groups and their totals.
struct Groups {
    index: Index,
    totals: Vec<Totals>,
}

/// How many pieces the groups are cut into, so that threads can work on different ones.
pub const PARTS: usize = 16;

/// The first bits of the hash say in which part a key is. The index uses the last ones.
pub fn part_of(hash: u64) -> usize {
    (hash >> 60) as usize
}

pub struct Group<'a> {
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
    kinds: Vec<Kind>,       // of the keys
    totals: Vec<(Func, Kind)>, // the function of each call, and the kind of its argument
}

impl<'a> Group<'a> {
    pub fn new(input: Box<dyn Node + 'a>, fields: &[Field], keys: &'a [Expr], calls: &'a [Call]) -> Result<Group<'a>> {
        let kinds = keys.iter().map(|key| key.kind(fields)).collect::<Result<_>>()?;
        let totals = calls.iter().map(|call| Ok((call.func, call.arg.as_ref().map_or(Ok(Kind::Int), |arg| arg.kind(fields))?))).collect::<Result<_>>()?;
        Ok(Group { input, keys, calls, kinds, totals })
~~~
~~~rust
    kinds: Vec<Kind>,          // of the keys
    totals: Vec<(Func, Kind)>, // the function of each call, and the kind of its argument
    threads: usize,
    found: OnceLock<std::result::Result<Vec<Groups>, String>>, // what each thread has found
    next: AtomicUsize,         // the next part that nobody has taken yet
}

impl<'a> Group<'a> {
    pub fn new(input: Box<dyn Node + 'a>, fields: &[Field], keys: &'a [Expr], calls: &'a [Call], threads: usize) -> Result<Group<'a>> {
        let kinds = keys.iter().map(|key| key.kind(fields)).collect::<Result<_>>()?;
        let totals = calls.iter().map(|call| Ok((call.func, call.arg.as_ref().map_or(Ok(Kind::Int), |arg| arg.kind(fields))?))).collect::<Result<_>>()?;
        Ok(Group { input, keys, calls, kinds, totals, threads, found: OnceLock::new(), next: AtomicUsize::new(0) })
    }

    fn empty(&self) -> Groups {
        Groups { index: Index::new(&self.kinds), totals: self.totals.iter().map(|&(func, kind)| Totals::new(func, kind)).collect() }
    }

    /// The work of one thread: takes batches as long as there are any, and keeps its own groups.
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
    }

    /// One part of the groups, with what all threads know about them.
    fn merge(&self, part: usize, found: &[Groups]) -> Result<Groups> {
        let mut all = self.empty();
        for some in found {
            let mine: Vec<u32> = (0..some.index.count() as u32).filter(|&g| part_of(some.index.hashes[g as usize]) == part).collect();
            let keys: Vec<Cow<Column>> = some.index.keys.iter().map(|key| Cow::Owned(key.take(&mine))).collect();
            let groups = all.index.find(&keys, mine.len());
            for (total, more) in all.totals.iter_mut().zip(&some.totals) {
                total.grow(all.index.count());
                total.merge(&groups, more, &mine)?;
            }
        }
        Ok(all)
~~~

<!-- edit: engine/src/group.rs -->
~~~rust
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
~~~
~~~rust
        // The first thread that comes here starts the work. The others wait for it.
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
        }
        Ok(())
~~~

Follow what happens if eight threads call `run`. The first one gets to `get_or_init`, and starts eight new ones, which all pull batches through `collect`. The other seven wait. Then all eight take parts, until there are none left. And a group without keys has only one part with something in it. Why?

### Step 3. Joins and sorting

<!-- edit: engine/src/join.rs -->
~~~rust
use crate::run::{Node, Sink};
~~~
~~~rust
use crate::run::{Node, Sink, parallel};
~~~

<!-- edit: engine/src/join.rs -->
~~~rust
    outer: bool,
~~~
~~~rust
    outer: bool,
    threads: usize,
~~~

<!-- edit: engine/src/join.rs -->
~~~rust
    pub fn new(left: Box<dyn Node + 'a>, right: Box<dyn Node + 'a>, kinds: Vec<Kind>, on: &'a [(Expr, Expr)], outer: bool) -> Join<'a> {
        Join { left, right, kinds, on, outer, table: OnceLock::new() }
~~~
~~~rust
    pub fn new(left: Box<dyn Node + 'a>, right: Box<dyn Node + 'a>, kinds: Vec<Kind>, on: &'a [(Expr, Expr)], outer: bool, threads: usize) -> Join<'a> {
        Join { left, right, kinds, on, outer, threads, table: OnceLock::new() }
~~~

<!-- edit: engine/src/join.rs -->
~~~rust
            let mut rows = Batch::empty(&self.kinds);
            let read = self.right.run(&mut |batch| { rows.append(&batch); Ok(()) });
            read.and_then(|()| Table::new(rows, self.on.iter().map(|(_, right)| right), self.outer)).map_err(|e| e.to_string())
~~~
~~~rust
            let read = parallel(self.threads, || {
                let mut rows = Batch::empty(&self.kinds);
                self.right.run(&mut |batch| { rows.append(&batch); Ok(()) }).map(|()| rows)
            });
            let all = |some: Vec<Batch>| some.into_iter().reduce(|mut all, more| { all.append(&more); all }).unwrap();
            read.and_then(|some| Table::new(all(some), self.on.iter().map(|(_, right)| right), self.outer)).map_err(|e| e.to_string())
~~~

The table is still *made* by one thread, and that's our Amdahl. But looking up is done by all.

For sorting, each thread sorts what it got, and one thread merges the sorted lists:

<!-- file: engine/src/sort.rs -->
~~~rust
//! ORDER BY.
use crate::batch::{Batch, ROWS, push};
use crate::plan::{By, Kind};
use crate::run::{Node, Sink, parallel};
use crate::vector::column;
use colfile::column::{Column, Values};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::io::Result;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

pub struct Sort<'a> {
    pub input: Box<dyn Node + 'a>,
    pub kinds: Vec<Kind>,
    pub by: &'a [By],
    pub threads: usize,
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

impl Sort<'_> {
    /// The work of one thread: takes batches as long as there are any, and sorts them all.
    fn collect(&self) -> Result<Batch> {
        let mut all = Batch::empty(&self.kinds);
        self.input.run(&mut |batch| { all.append(&batch); Ok(()) })?;
        let keys = self.by.iter().map(|by| column(&by.expr, &all)).collect::<Result<Vec<_>>>()?;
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
        merge(self.by, parallel(self.threads, || self.collect())?, &self.kinds, each)
    }
}

/// Makes one sorted list of several. `heads` holds the next row of each list, the smallest one last.
fn merge(by: &[By], lists: Vec<Batch>, kinds: &[Kind], each: &mut Sink) -> Result<()> {
    let keys = lists.iter().map(|list| by.iter().map(|by| column(&by.expr, list)).collect()).collect::<Result<Vec<Vec<_>>>>()?;
    let after = |a: &(usize, usize), b: &(usize, usize)| compare(by, &keys[a.0], a.1, &keys[b.0], b.1).is_gt();
    let mut heads: Vec<(usize, usize)> = vec![];
    let put = |heads: &mut Vec<_>, head| heads.insert(heads.partition_point(|other| after(other, &head)), head);
    (0..lists.len()).filter(|&list| lists[list].rows > 0).for_each(|list| put(&mut heads, (list, 0)));
    let mut out = Batch::empty(kinds);
    while let Some((list, row)) = heads.pop() {
        out.columns.iter_mut().zip(&lists[list].columns).for_each(|(to, from)| push(to, from, row));
        out.rows += 1;
        if out.rows == ROWS {
            each(std::mem::replace(&mut out, Batch::empty(kinds)))?;
        }
        if row + 1 < lists[list].rows {
            put(&mut heads, (list, row + 1));
        }
    }
    if out.rows > 0 { each(out) } else { Ok(()) }
}
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
use std::path::Path;

fn answer(catalog: &Catalog, question: &str, options: &[&str], out: &mut impl Write) -> Result<()> {
~~~
~~~rust
use std::path::Path;
use std::sync::Mutex;

fn answer(catalog: &Catalog, question: &str, options: &[&str], out: &mut (impl Write + Send)) -> Result<()> {
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
    let node = run::build(&plan, catalog, &mut counters)?;
    node.run(&mut |batch| if analyze { Ok(()) } else { (0..batch.rows).try_for_each(|row| print(&mut run::cells(&batch, row))) })?;
    if analyze { out.write_all(run::report(&plan, catalog, &counters).as_bytes()) } else { Ok(()) }
~~~
~~~rust
    let threads = if analyze { 1 } else { number(options, "--threads=")?.unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |n| n.get())) }; // with one thread, the times add up
    let node = run::build(&plan, catalog, threads, &mut counters)?;
    let print = Mutex::new(print); // one thread at a time
    run::parallel(threads, || node.run(&mut |batch| {
        if analyze {
            return Ok(());
        }
        let mut print = print.lock().unwrap();
        (0..batch.rows).try_for_each(|row| print(&mut run::cells(&batch, row)))
    }))?;
    if analyze { out.write_all(run::report(&plan, catalog, &counters).as_bytes()) } else { Ok(()) }
}

/// The number behind an option like --threads=4.
fn number(options: &[&str], name: &str) -> Result<Option<usize>> {
    options.iter().find_map(|option| option.strip_prefix(name)).map(|n| n.parse().map_err(|_| bad(format!("{name} needs a number")))).transpose()
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
    let (catalog, mut out) = (Catalog::open(Path::new(directory))?, BufWriter::new(std::io::stdout().lock()));
~~~
~~~rust
    let (catalog, mut out) = (Catalog::open(Path::new(directory))?, BufWriter::new(std::io::stdout()));
~~~

<!-- run: cargo build -q --release && uv run -q python py/compare.py 60 -->

~~~bash
cargo build -q --release
uv run -q python py/compare.py 60
~~~

~~~text
$ cargo build -q --release
$ uv run -q python py/compare.py 60
3600 questions, all answers the same
~~~

Now measure. Before you do: which of these four will gain most from more threads, and which least?

<!-- run: printf '%s\n' 'SELECT count(*), sum(units) FROM events WHERE kind = '\''sort'\'' AND units > 100' 'SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country' 'SELECT job, count(*) FROM events GROUP BY job LIMIT 1' 'SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = '\''submitted'\'' AND f.type = '\''finished'\''' | (cat > /tmp/questions.txt) && while read -r question; do echo "$question" | cut -c1-90; for threads in 1 2 4 8 16; do /usr/bin/time -f "  $threads threads: %e s" target/release/engine data/shop "$question" --threads=$threads > /dev/null; done; done < /tmp/questions.txt -->

~~~bash
cat > /tmp/questions.txt <<'E'
SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100
SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country
SELECT job, count(*) FROM events GROUP BY job LIMIT 1
SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'
E
while read -r question; do
  echo "$question" | cut -c1-90
  for threads in 1 2 4 8 16; do
    /usr/bin/time -f "  $threads threads: %e s" target/release/engine data/shop "$question" --threads=$threads > /dev/null
  done
done < /tmp/questions.txt
~~~

~~~text
$ cat > /tmp/questions.txt <<'E'
SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100
SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country
SELECT job, count(*) FROM events GROUP BY job LIMIT 1
SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'
E
$ while read -r question; do
  echo "$question" | cut -c1-90
  for threads in 1 2 4 8 16; do
    /usr/bin/time -f "  $threads threads: %e s" target/release/engine data/shop "$question" --threads=$threads > /dev/null
  done
done < /tmp/questions.txt
SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100
  1 threads: 0.39 s
  2 threads: 0.16 s
  4 threads: 0.10 s
  8 threads: 0.08 s
  16 threads: 0.10 s
SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenan
  1 threads: 1.70 s
  2 threads: 0.94 s
  4 threads: 0.50 s
  8 threads: 0.39 s
  16 threads: 0.41 s
SELECT job, count(*) FROM events GROUP BY job LIMIT 1
  1 threads: 0.79 s
  2 threads: 0.37 s
  4 threads: 0.25 s
  8 threads: 0.19 s
  16 threads: 0.26 s
SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job
  1 threads: 1.20 s
  2 threads: 0.77 s
  4 threads: 0.57 s
  8 threads: 0.55 s
  16 threads: 0.60 s
~~~

- **The filter** gains most, 4.5 times. It shares nothing, until the last addition.
- **The two small joins** come to 4 times. Their tables are tiny, and everybody only reads them.
- **Millions of groups:** 4 times with 8 threads, and *worse* with 16. Each thread fills a table of its own, 16 of these don't fit into the shared cache, and then they all have to be put together.
- **The large join** gains least: twice as fast, and that's it. One thread builds the table for all, and the others wait for it. That's Amdahl's law, live.

And nobody gets to 8, although this laptop has 8 cores. (The "16" are two threads for each core. They share its caches and its arithmetic.) All cores also share one way to memory, and when they all work, the laptop lowers their speed because of the heat.

## Break it

What if all threads shared one table of groups, with a lock around it? Try it on paper first, with the numbers from above: 10 million rows in batches of 4,096, and maybe 50 microseconds under the lock for each. How long do 16 threads need?

Then try something that's easy to do by accident. Give each thread its own total, but let all totals lie next to each other in memory:

<!-- run: printf '%s\n' '//! Eight threads count to 200 million, each in a number of its own.' 'use std::sync::atomic::{AtomicU64, Ordering::Relaxed};' 'use std::time::Instant;' '' '#[repr(align(128))]' 'struct Alone(AtomicU64);' '' 'fn count(name: &str, numbers: [&AtomicU64; 8]) {' '    let start = Instant::now();' '    std::thread::scope(|scope| {' '        for number in numbers {' '            scope.spawn(move || (0..200_000_000u64 / 8).for_each(|_| { number.store(number.load(Relaxed) + 1, Relaxed); }));' '        }' '    });' '    println!("{name}: {} ms", start.elapsed().as_millis());' '}' '' 'fn main() {' '    let near: [AtomicU64; 8] = std::array::from_fn(|_| AtomicU64::new(0));' '    let alone: [Alone; 8] = std::array::from_fn(|_| Alone(AtomicU64::new(0)));' '    count("side by side", std::array::from_fn(|i| &near[i]));' '    count("each on a cache line of its own", std::array::from_fn(|i| &alone[i].0));' '}' | (mkdir -p engine/examples && cat > engine/examples/sharing.rs) && cargo run -q --release --example sharing -->

~~~bash
mkdir -p engine/examples && cat > engine/examples/sharing.rs <<'E'
//! Eight threads count to 200 million, each in a number of its own.
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Instant;

#[repr(align(128))]
struct Alone(AtomicU64);

fn count(name: &str, numbers: [&AtomicU64; 8]) {
    let start = Instant::now();
    std::thread::scope(|scope| {
        for number in numbers {
            scope.spawn(move || (0..200_000_000u64 / 8).for_each(|_| { number.store(number.load(Relaxed) + 1, Relaxed); }));
        }
    });
    println!("{name}: {} ms", start.elapsed().as_millis());
}

fn main() {
    let near: [AtomicU64; 8] = std::array::from_fn(|_| AtomicU64::new(0));
    let alone: [Alone; 8] = std::array::from_fn(|_| Alone(AtomicU64::new(0)));
    count("side by side", std::array::from_fn(|i| &near[i]));
    count("each on a cache line of its own", std::array::from_fn(|i| &alone[i].0));
}
E
cargo run -q --release --example sharing
~~~

~~~text
$ mkdir -p engine/examples && cat > engine/examples/sharing.rs <<'E'
//! Eight threads count to 200 million, each in a number of its own.
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Instant;

#[repr(align(128))]
struct Alone(AtomicU64);

fn count(name: &str, numbers: [&AtomicU64; 8]) {
    let start = Instant::now();
    std::thread::scope(|scope| {
        for number in numbers {
            scope.spawn(move || (0..200_000_000u64 / 8).for_each(|_| { number.store(number.load(Relaxed) + 1, Relaxed); }));
        }
    });
    println!("{name}: {} ms", start.elapsed().as_millis());
}

fn main() {
    let near: [AtomicU64; 8] = std::array::from_fn(|_| AtomicU64::new(0));
    let alone: [Alone; 8] = std::array::from_fn(|_| Alone(AtomicU64::new(0)));
    count("side by side", std::array::from_fn(|i| &near[i]));
    count("each on a cache line of its own", std::array::from_fn(|i| &alone[i].0));
}
E
$ cargo run -q --release --example sharing
side by side: 1672 ms
each on a cache line of its own: 10 ms
~~~

No thread ever touches another's number, and still they're in each other's way, because a core can only own a whole cache line of 64 bytes. It's called *false sharing*, and you met it in your own ring in [Core 06, lesson 16](../../../../2-core/06-linux-networking-and-profiling/lessons/16-what-the-processor-does-behind-your-back.md). In our engine, each thread's totals are in arrays that it made itself, far away from the others.

## Check it

<!-- run: question="SELECT sum(e.units * p.price) FROM events e JOIN prices p ON e.kind = p.kind" && for i in 1 2 3; do target/release/engine data/shop "$question" | tail -1; done && target/release/engine data/shop "$question" --threads=1 | tail -1 -->

~~~bash
question="SELECT sum(e.units * p.price) FROM events e JOIN prices p ON e.kind = p.kind"
for i in 1 2 3; do target/release/engine data/shop "$question" | tail -1; done
target/release/engine data/shop "$question" --threads=1 | tail -1
~~~

~~~text
$ question="SELECT sum(e.units * p.price) FROM events e JOIN prices p ON e.kind = p.kind"
$ for i in 1 2 3; do target/release/engine data/shop "$question" | tail -1; done
16793652.170000978
16793652.1700009
16793652.170000892
$ target/release/engine data/shop "$question" --threads=1 | tail -1
16793652.16995857
~~~

The same question gives slightly different answers. Nothing is broken: `(a + b) + c` isn't always `a + (b + c)` with floats, and each run adds in another order. DuckDB and Spark do the same. That's one more reason to store money as whole numbers, as you did in the [pipeline](../../01-a-pipeline-that-people-rely-on/README.md).

**Explain it:** Who decides which thread reads which row group? Why does each thread have its own groups? Why cut them by hash, and not by thread? Which part of a join stays on one thread? Why can the same sum differ in the last digits?

**Read.** Viktor Leis and others, [*Morsel-Driven Parallelism: A NUMA-Aware Query Evaluation Framework for the Many-Core Age*](https://db.in.tum.de/~leis/papers/morsels.pdf) (2014), sections 1 to 3. What do they do on a machine with several processors that we don't have to?

The third question needed several hundred megabytes, for 3 million groups. What happens with 3 billion? Lesson 09.
