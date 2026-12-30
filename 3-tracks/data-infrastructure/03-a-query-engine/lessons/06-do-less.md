# 06 Do less

## The problem

"How many jobs were submitted between 9 and 10?" Your file format can answer that by reading three chunks. Your engine reads 600. It loads all six columns of all rows, and throws nearly everything away one step later. The best thing about your files is that they can be skipped, and the engine doesn't know it.

## The mental model

- **Many plans give the same answer.** "Join, then filter" and "filter, then join" are the same for an inner join. So you may choose. An **optimizer** is a list of rules, each of which turns a plan into a cheaper one *with the same answer*.
- **Two rules bring most of the gain.** Move conditions down, as close to the files as possible. And drop every column that nobody above needs.
- **A rule is a claim**, and it must hold for unknown values, for rows without a partner, and for empty inputs. The dangerous rules are the ones that are nearly always right.

Which moves are allowed? Think about each before you read on:

~~~text
filter above a projection     yes, with the formula in place of the column
filter above a sort           yes
filter above a limit          no: the first five that match aren't the matches among the first five
filter above a group          only if it's about the keys
filter above an inner join    to the side whose columns it uses
filter above a left join      to the left side only
~~~

## The pattern

Write each rule as: *this may move if ..., because ...*. If you can't finish the sentence, it stays where it is.

## Build it

### Step 1. The rules

<!-- file: engine/src/rules.rs -->
~~~rust
//! Turns a plan into a faster one with the same answer.
use crate::plan::{By, Call, Expr, Plan};
use crate::sql::{join_and, pair, split_and};

pub fn optimize(plan: Plan) -> Plan {
    let plan = push(plan, vec![]);
    let all = vec![true; plan.fields().len()];
    prune(plan, &all).0
}

/// Moves conditions down as far as they may go. `conditions` come from above, and are about the columns that `plan` gives out.
pub fn push(plan: Plan, mut conditions: Vec<Expr>) -> Plan {
    let above = |plan: Plan, conditions: Vec<Expr>| match join_and(conditions) {
        Some(keep) => Plan::Filter { input: Box::new(plan), keep },
        None => plan,
    };
    match plan {
        Plan::Filter { input, keep } => {
            conditions.extend(split_and(keep));
            push(*input, conditions)
        }
        Plan::Scan { table, columns, fields, keep } => {
            let keep = join_and(keep.into_iter().chain(conditions));
            Plan::Scan { table, columns, fields, keep }
        }
        Plan::Project { input, exprs, names } => {
            // Below, the column doesn't exist yet. Put its formula there.
            let conditions = conditions.into_iter().map(|c| c.columns(&|i| exprs[i].clone())).collect();
            Plan::Project { input: Box::new(push(*input, conditions)), exprs, names }
        }
        Plan::Sort { input, by } => Plan::Sort { input: Box::new(push(*input, conditions)), by },
        // The first five that match aren't the matches among the first five.
        Plan::Limit { input, rows } => above(Plan::Limit { input: Box::new(push(*input, vec![])), rows }, conditions),
        Plan::Group { input, keys, calls } => {
            // A condition about keys keeps or drops whole groups. Without any column, it says nothing about keys.
            let about_keys = |c: &Expr| c.uses_only(&|i| i < keys.len()) && !c.uses_only(&|_| false);
            let (below, rest): (Vec<_>, Vec<_>) = conditions.into_iter().partition(about_keys);
            let below = below.into_iter().map(|c| c.columns(&|i| keys[i].clone())).collect();
            above(Plan::Group { input: Box::new(push(*input, below)), keys, calls }, rest)
        }
        Plan::Join { left, right, mut on, outer } => {
            let split = left.fields().len();
            let (mut to_left, mut to_right, mut rest) = (vec![], vec![], vec![]);
            for condition in conditions {
                if condition.uses_only(&|i| i < split) {
                    to_left.push(condition);
                } else if outer {
                    rest.push(condition); // below, it would remove partners, and rows with unknown values would come instead
                } else if condition.uses_only(&|i| i >= split) {
                    to_right.push(condition.columns(&|i| Expr::Column(i - split)));
                } else if let Some(pair) = pair(&condition, split) {
                    on.push(pair);
                } else {
                    rest.push(condition);
                }
            }
            above(Plan::Join { left: Box::new(push(*left, to_left)), right: Box::new(push(*right, to_right)), on, outer }, rest)
        }
    }
}

/// Drops columns that nobody needs. Also tells where each old column is now.
pub fn prune(plan: Plan, wanted: &[bool]) -> (Plan, Vec<usize>) {
    match plan {
        Plan::Scan { table, columns, fields, keep } => {
            let used = |i: usize| wanted[i] || keep.as_ref().is_some_and(|keep| !keep.uses_only(&|c| c != i));
            let stay: Vec<usize> = (0..columns.len()).filter(|&i| used(i)).collect();
            let places = places(&stay, columns.len());
            let keep = keep.map(|keep| moved(keep, &places));
            (Plan::Scan { table, columns: stay.iter().map(|&i| columns[i]).collect(), fields: stay.iter().map(|&i| fields[i].clone()).collect(), keep }, places)
        }
        Plan::Filter { input, keep } => {
            let mut wanted = wanted.to_vec();
            mark(&keep, &mut wanted);
            let (input, places) = prune(*input, &wanted);
            (Plan::Filter { input: Box::new(input), keep: moved(keep, &places) }, places)
        }
        Plan::Project { input, exprs, names } => {
            let stay: Vec<usize> = (0..exprs.len()).filter(|&i| wanted[i]).collect();
            let mut below = vec![false; input.fields().len()];
            stay.iter().for_each(|&i| mark(&exprs[i], &mut below));
            let (input, places_below) = prune(*input, &below);
            let places = places(&stay, exprs.len());
            let exprs = stay.iter().map(|&i| moved(exprs[i].clone(), &places_below)).collect();
            (Plan::Project { input: Box::new(input), exprs, names: stay.iter().map(|&i| names[i].clone()).collect() }, places)
        }
        Plan::Join { left, right, on, outer } => {
            let split = left.fields().len();
            let (mut to_left, mut to_right) = (wanted[..split].to_vec(), wanted[split..].to_vec());
            on.iter().for_each(|(l, r)| (mark(l, &mut to_left), mark(r, &mut to_right)).0);
            let ((left, in_left), (right, in_right)) = (prune(*left, &to_left), prune(*right, &to_right));
            let on = on.into_iter().map(|(l, r)| (moved(l, &in_left), moved(r, &in_right))).collect();
            let split = left.fields().len();
            let places = in_left.into_iter().chain(in_right.into_iter().map(|i| i.saturating_add(split))).collect();
            (Plan::Join { left: Box::new(left), right: Box::new(right), on, outer }, places)
        }
        Plan::Group { input, keys, calls } => {
            let stay: Vec<usize> = (0..keys.len() + calls.len()).filter(|&i| i < keys.len() || wanted[i]).collect();
            let places_here = places(&stay, keys.len() + calls.len());
            let calls: Vec<Call> = calls.into_iter().enumerate().filter(|(i, _)| wanted[keys.len() + i]).map(|(_, call)| call).collect();
            let mut below = vec![false; input.fields().len()];
            keys.iter().chain(calls.iter().filter_map(|c| c.arg.as_ref())).for_each(|expr| mark(expr, &mut below));
            let (input, places) = prune(*input, &below);
            let keys = keys.into_iter().map(|key| moved(key, &places)).collect();
            let calls = calls.into_iter().map(|call| Call { func: call.func, arg: call.arg.map(|arg| moved(arg, &places)) }).collect();
            (Plan::Group { input: Box::new(input), keys, calls }, places_here)
        }
        Plan::Sort { input, by } => {
            let mut wanted = wanted.to_vec();
            by.iter().for_each(|by| mark(&by.expr, &mut wanted));
            let (input, places) = prune(*input, &wanted);
            let by = by.into_iter().map(|by| By { expr: moved(by.expr, &places), ..by }).collect();
            (Plan::Sort { input: Box::new(input), by }, places)
        }
        Plan::Limit { input, rows } => {
            let (input, places) = prune(*input, wanted);
            (Plan::Limit { input: Box::new(input), rows }, places)
        }
    }
}

const GONE: usize = usize::MAX;

/// Old place -> new place, if only the columns in `stay` stay.
fn places(stay: &[usize], n: usize) -> Vec<usize> {
    (0..n).map(|i| stay.binary_search(&i).unwrap_or(GONE)).collect()
}

fn moved(expr: Expr, places: &[usize]) -> Expr {
    expr.columns(&|i| Expr::Column(places[i]))
}

fn mark(expr: &Expr, used: &mut [bool]) {
    let found: Vec<usize> = (0..used.len()).filter(|&i| !expr.uses_only(&|c| c != i)).collect();
    found.into_iter().for_each(|i| used[i] = true);
}
~~~

Take your time with two places:

- **The left join.** `WHERE t.country = 'CA'` above a left join removes the customers that aren't in Canada, and also the rows without a partner, because their country is unknown. If you filter the right table *before* the join, the events of all other customers find no partner, and come out as rows with nothing on the right. So the rule would turn "removed" into "kept, with NULL".
- **The group without keys.** `HAVING 1 = 0` uses no columns at all, so it's "only about the keys", if you don't look closely. Moved below, it removes all rows. But a group without keys gives one row even for no input. So the question would get a row where it should get none.

`prune` is long, but there's nothing clever in it. Columns are places, and if some go away, all the others move. So each step returns where its old columns are now.

### Step 2. A scan that knows its question

The condition is now in the scan. First it asks the footer, then it reads only the columns that the condition needs. The others are read only if at least one row is left:

<!-- edit: engine/src/run.rs -->
~~~rust
use crate::batch::Batch;
use crate::catalog::{Catalog, Table};
use crate::group::Group;
use crate::join::Join;
use crate::plan::{Expr, Plan};
use crate::sort::Sort;
use crate::vector;
use colfile::column::Value;
~~~
~~~rust
use crate::batch::{Batch, ROWS};
use crate::catalog::{Catalog, Table};
use crate::group::Group;
use crate::join::Join;
use crate::plan::{Expr, Op, Plan};
use crate::sort::Sort;
use crate::vector;
use colfile::column::{Column, Value, Values};
use colfile::file::Reader;
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
        Plan::Scan { table, columns, .. } => Box::new(Scan { table: catalog.table(table)?, columns, next: AtomicUsize::new(0) }),
~~~
~~~rust
        Plan::Scan { table, columns, keep, .. } => Box::new(Scan { table: catalog.table(table)?, columns, keep: keep.as_ref(), next: AtomicUsize::new(0) }),
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
    next: AtomicUsize, // the next row group that nobody has taken yet
~~~
~~~rust
    keep: Option<&'a Expr>,
    next: AtomicUsize, // the next row group that nobody has taken yet
}

impl Scan<'_> {
    /// False: no row of this group can match, say the bounds and Bloom filters.
    fn may_match(&self, file: &Reader, group: usize, condition: &Expr) -> Result<bool> {
        let Expr::Binary(left, op, right) = condition else { return Ok(true) };
        let (column, op, value) = match (&**left, op, &**right) {
            (_, Op::And, _) => return Ok(self.may_match(file, group, left)? && self.may_match(file, group, right)?),
            (Expr::Column(c), op, Expr::Const(value)) => (self.columns[*c], *op, value),
            (Expr::Const(value), op, Expr::Column(c)) => {
                let turned = match op { Op::Lt => Op::Gt, Op::Le => Op::Ge, Op::Gt => Op::Lt, Op::Ge => Op::Le, other => *other };
                (self.columns[*c], turned, value)
            }
            _ => return Ok(true),
        };
        match op {
            Op::Eq => file.may_equal(group, column, value),
            Op::Lt | Op::Le => Ok(file.may_have(group, column, None, Some(value))),
            Op::Gt | Op::Ge => Ok(file.may_have(group, column, Some(value), None)),
            _ => Ok(true),
        }
    }
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
            let columns = self.columns.iter().map(|&c| file.read(g, c)).collect::<Result<_>>()?;
            Batch { columns, rows: file.footer.groups[g].rows as usize }.pieces().try_for_each(&mut *each)?;
~~~
~~~rust
            let rows = file.footer.groups[g].rows as usize;
            let nothing = || Column::new(Values::Int(vec![]));
            let Some(keep) = self.keep else {
                let columns = self.columns.iter().map(|&c| file.read(g, c)).collect::<Result<_>>()?;
                Batch { columns, rows }.pieces().try_for_each(&mut *each)?;
                continue;
            };
            if !self.may_match(file, g, keep)? {
                continue;
            }
            // First only the columns of the condition. The others may never be needed.
            let used = |c: usize| !keep.uses_only(&|i| i != c);
            let read = |wanted: bool, c: usize| if used(c) == wanted { file.read(g, self.columns[c]) } else { Ok(nothing()) };
            let mut batch = Batch { columns: (0..self.columns.len()).map(|c| read(true, c)).collect::<Result<_>>()?, rows };
            let mask = vector::test(keep, &batch)?;
            let kept: Vec<u32> = (0..rows as u32).filter(|&i| mask.yes[i as usize]).collect();
            if kept.is_empty() {
                continue;
            }
            for c in (0..self.columns.len()).filter(|&c| !used(c)) {
                batch.columns[c] = read(false, c)?;
            }
            kept.chunks(ROWS).try_for_each(|rows| each(batch.take(rows)))?;
~~~

<!-- edit: engine/src/lib.rs -->
~~~rust
pub mod row;
~~~
~~~rust
pub mod row;
pub mod rules;
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
use engine::{row, run, sql};
~~~
~~~rust
use engine::{row, rules, run, sql};
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
    let plan = sql::plan(question, catalog)?;
~~~
~~~rust
    let mut plan = sql::plan(question, catalog)?;
    if !options.contains(&"--as-written") {
        plan = rules::optimize(plan);
    }
~~~

<!-- run: cargo build -q --release && hour="SELECT count(*) FROM events WHERE type = 'submitted' AND happened BETWEEN 1793530800000000 AND 1793534400000000" && for how in --as-written --optimized; do echo "== $how"; target/release/engine data/shop "$hour" $how --analyze; strace -f -e trace=pread64 -o /tmp/trace target/release/engine data/shop "$hour" $how > /dev/null; awk '{ bytes += $NF } END { print bytes / 1000000 " MB in " NR " reads" }' /tmp/trace; done -->

~~~bash
cargo build -q --release
hour="SELECT count(*) FROM events WHERE type = 'submitted' AND happened BETWEEN 1793530800000000 AND 1793534400000000"
for how in --as-written --optimized; do
  echo "== $how"
  target/release/engine data/shop "$hour" $how --analyze
  strace -f -e trace=pread64 -o /tmp/trace target/release/engine data/shop "$hour" $how > /dev/null
  awk '{ bytes += $NF } END { print bytes / 1000000 " MB in " NR " reads" }' /tmp/trace
done
~~~

~~~text
$ cargo build -q --release
$ hour="SELECT count(*) FROM events WHERE type = 'submitted' AND happened BETWEEN 1793530800000000 AND 1793534400000000"
$ for how in --as-written --optimized; do
  echo "== $how"
  target/release/engine data/shop "$hour" $how --analyze
  strace -f -e trace=pread64 -o /tmp/trace target/release/engine data/shop "$hour" $how > /dev/null
  awk '{ bytes += $NF } END { print bytes / 1000000 " MB in " NR " reads" }' /tmp/trace
done
== --as-written
      rows       ms
         1        0  Project count(*)
         1        0    Group by [] count(*)
     72000       62      Filter ((events.type = 'submitted') and ((events.happened >= 1793530800000000) and (events.happened <= 1793534400000000)))
  10000000      713        Scan events [job, tenant, kind, type, happened, units]
51.7198 MB in 607 reads
== --optimized
      rows       ms
         1        0  Project count(*)
         1        0    Group by [] count(*)
     72000       11      Scan events [type, happened] where (((events.type = 'submitted') and (events.happened >= 1793530800000000)) and (events.happened <= 1793534400000000))
1.2089 MB in 13 reads
~~~

And the join from the last lesson:

<!-- run: target/release/engine data/shop "SELECT t.country, count(*), sum(e.units * p.price) FROM events e, tenants t, prices p WHERE e.tenant = t.tenant AND e.kind = p.kind AND t.country <> 'CA' GROUP BY t.country HAVING t.country <> 'US' ORDER BY 3 DESC LIMIT 3" --analyze -->

~~~bash
target/release/engine data/shop "SELECT t.country, count(*), sum(e.units * p.price) FROM events e, tenants t, prices p WHERE e.tenant = t.tenant AND e.kind = p.kind AND t.country <> 'CA' GROUP BY t.country HAVING t.country <> 'US' ORDER BY 3 DESC LIMIT 3" --analyze
~~~

~~~text
$ target/release/engine data/shop "SELECT t.country, count(*), sum(e.units * p.price) FROM events e, tenants t, prices p WHERE e.tenant = t.tenant AND e.kind = p.kind AND t.country <> 'CA' GROUP BY t.country HAVING t.country <> 'US' ORDER BY 3 DESC LIMIT 3" --analyze
      rows       ms
         3        0  Limit 3
         5        0    Sort by sum(e.units * p.price) desc
         5        0      Project t.country, count(*), sum((float(e.units) * p.price))
         5      166        Group by [t.country] count(*), sum((float(e.units) * p.price))
   5872510      363          Join on e.kind = p.kind
   5872510      445            Join on e.tenant = t.tenant
  10000000      499              Scan events [tenant, kind, units]
       100        0              Scan tenants [tenant, country] where ((t.country <> 'US') and (t.country <> 'CA'))
         3        0            Scan prices [kind, price]
~~~

This time it's written in the old style, with commas and everything in the `WHERE`. As written, that's *all events with all customers with all prices*: 6 billion rows. The rules found the two join conditions, and moved even the `HAVING` down to the customers' table. That's the freedom that SQL gives you: say what you want, and let the engine think.

<!-- run: uv run -q python py/compare.py 100 -->

~~~bash
uv run -q python py/compare.py 100
~~~

~~~text
$ uv run -q python py/compare.py 100
6000 questions, all answers the same
~~~

## Break it

Let somebody be a little too eager, and allow the right side of a left join as well:

<!-- run: cp engine/src/rules.rs /tmp/rules.rs && sed -i 's/} else if outer {/} else if outer \&\& !condition.uses_only(\&|i| i >= split) {/' engine/src/rules.rs && cargo build -q --release && for how in --as-written --optimized; do target/release/engine data/tiny "SELECT count(*) FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant WHERE t.seats > 20" $how; done -->

~~~bash
cp engine/src/rules.rs /tmp/rules.rs
sed -i 's/} else if outer {/} else if outer \&\& !condition.uses_only(\&|i| i >= split) {/' engine/src/rules.rs
cargo build -q --release
for how in --as-written --optimized; do
  target/release/engine data/tiny "SELECT count(*) FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant WHERE t.seats > 20" $how
done
~~~

~~~text
$ cp engine/src/rules.rs /tmp/rules.rs
$ sed -i 's/} else if outer {/} else if outer \&\& !condition.uses_only(\&|i| i >= split) {/' engine/src/rules.rs
$ cargo build -q --release
$ for how in --as-written --optimized; do
  target/release/engine data/tiny "SELECT count(*) FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant WHERE t.seats > 20" $how
done
count(*)
3210
count(*)
30000
~~~

The wrong plan is faster, too. How long does it take the judge?

<!-- run: uv run -q python py/compare.py 100 > /tmp/out.txt || cut -c1-200 /tmp/out.txt && cp /tmp/rules.rs engine/src/rules.rs && cargo build -q --release -->

~~~bash
uv run -q python py/compare.py 100 > /tmp/out.txt || cut -c1-200 /tmp/out.txt
cp /tmp/rules.rs engine/src/rules.rs && cargo build -q --release
~~~

~~~text
$ uv run -q python py/compare.py 100 > /tmp/out.txt || cut -c1-200 /tmp/out.txt
SEED=0
SELECT a.s, (b.x + b.n) FROM t0 a LEFT JOIN t0 b ON a.id % 5 = b.n AND (b.s IS NULL AND b.s NOT IN ('a', 'ä')) WHERE (b.n % -4) IS NOT NULL ORDER BY 1, 2 DESC LIMIT 1
ours   1 rows: [['', 'NULL']]
DuckDB 0 rows: []
$ cp /tmp/rules.rs engine/src/rules.rs && cargo build -q --release
~~~

This is the mistake that the [review lab](../review-lab.md) of this module is about, in a nicer disguise.

## Check it

<!-- run: target/release/engine data/tiny "SELECT * FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant WHERE t.country = 'CA' AND e.units > 5" --explain && target/release/engine data/tiny "SELECT count(*) FROM events HAVING 1 = 0" | wc -l && target/release/engine data/tiny "SELECT kind, count(*) FROM events GROUP BY kind HAVING kind <> 'sort'" --explain -->

~~~bash
target/release/engine data/tiny "SELECT * FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant WHERE t.country = 'CA' AND e.units > 5" --explain
target/release/engine data/tiny "SELECT count(*) FROM events HAVING 1 = 0" | wc -l
target/release/engine data/tiny "SELECT kind, count(*) FROM events GROUP BY kind HAVING kind <> 'sort'" --explain
~~~

~~~text
$ target/release/engine data/tiny "SELECT * FROM events e LEFT JOIN tenants t ON e.tenant = t.tenant WHERE t.country = 'CA' AND e.units > 5" --explain
Project e.job, e.tenant, e.kind, e.type, e.happened, e.units, t.tenant, t.country, t.seats
  Filter (t.country = 'CA')
    Left join on e.tenant = t.tenant
      Scan events [job, tenant, kind, type, happened, units] where (e.units > 5)
      Scan tenants [tenant, country, seats]
$ target/release/engine data/tiny "SELECT count(*) FROM events HAVING 1 = 0" | wc -l
1
$ target/release/engine data/tiny "SELECT kind, count(*) FROM events GROUP BY kind HAVING kind <> 'sort'" --explain
Project events.kind, count(*)
  Group by [events.kind] count(*)
    Scan events [kind] where (events.kind <> 'sort')
~~~

**Explain it:** Why's reading three columns instead of six more than twice as fast here? Why may a filter not go below a limit? What happens to rows without a partner if the filter on the right side moves down? Why does the scan read the columns of the condition first? In which case does moving a condition change *errors*, although it doesn't change answers? (Think of `10 % n`.)

**Read.** Goetz Graefe's [*The Cascades Framework for Query Optimization*](http://sites.computer.org/debull/95SEP-CD.pdf) (1995), the first four pages. The file is the whole issue of the journal, and the paper starts on page 21 of the file. Most large engines organise their rules in this way. What does it solve that our fixed order of two rules doesn't?

Both rules are always good. The next decision isn't: which table first? For that, the engine has to guess.
