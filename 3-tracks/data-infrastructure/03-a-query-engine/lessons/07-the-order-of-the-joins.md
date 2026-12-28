# 07 The order of the joins

## The problem

In lesson 05, one word order needed many times the memory of the other. With three tables, there are 12 ways to join them, and with ten tables there are over 17 billion. The difference between a good one and a bad one isn't 20 percent. It's a factor of a hundred, or a query that never ends.

To choose, you'd need to know how many rows come out of each step. You only know that after you've run it.

## The mental model

- **So you guess.** From what's cheap to know: how many rows a table has, how many *different* values a column has, and its smallest and largest value. Your footers have nearly all of it.
- **A condition keeps a part of the rows.** `kind = 'sort'`, with three kinds: a third. `units > 100`, with values from 1 to 200: half.
- **Two conditions: multiply.** That's the big lie. It's right if they have nothing to do with each other. Usually they do.
- **A join:** each row on the left finds as many partners as there are right rows for each different key. So: left × right ÷ different keys.
- **Mistakes multiply too.** Wrong by 3 in each of four joins is wrong by 81 at the end.

## The pattern

Guess from simple numbers, choose by the guesses, and always show the guess next to the truth.

## Build it

<!-- file: engine/src/order.rs -->
~~~rust
//! Guesses how many rows come out of each step, and picks the order of the joins by that.
use crate::catalog::{Catalog, Table};
use crate::plan::{Expr, Op, Plan};
use crate::sql::{join_and, pair, split_and};
use colfile::column::{Type, Value};
use std::collections::HashSet;

/// What we believe about the rows of a step.
#[derive(Clone, Debug)]
pub struct Guess {
    pub rows: f64,
    columns: Vec<About>,
}

#[derive(Clone, Copy, Debug)]
struct About {
    different: f64,             // how many different values
    range: Option<(f64, f64)>, // the smallest and the largest number
}

impl Table {
    /// From the footers, which costs nothing. For texts, look at the first group: that's cheap, and may be wrong.
    fn about(&self, column: usize) -> About {
        let chunks = || self.files.iter().flat_map(|file| &file.footer.groups).map(|group| &group.chunks[column]);
        let rows = self.rows();
        let number = |v: &Option<Value>| match v { Some(Value::Int(v)) => Some(*v as f64), Some(Value::Float(v)) => Some(*v), _ => None };
        let low = chunks().filter_map(|c| number(&c.low)).reduce(f64::min);
        let range = low.zip(chunks().filter_map(|c| number(&c.high)).reduce(f64::max));
        let different = match (self.files[0].footer.schema[column].1, range) {
            (Type::Int, Some((low, high))) => high - low + 1.0,
            (Type::Text, _) => self.different_texts(column),
            _ => rows,
        };
        About { different: different.min(rows), range }
    }

    fn different_texts(&self, column: usize) -> f64 {
        let Some(file) = self.files.iter().find(|file| !file.footer.groups.is_empty()) else { return 0.0 };
        let Ok(sample) = file.read(0, column) else { return 1.0 };
        let colfile::column::Values::Text(texts) = &sample.values else { return 1.0 };
        let different = texts.iter().collect::<HashSet<_>>().len() as f64;
        // Nearly all different in the sample? Then probably also in the rest. Otherwise we've seen them all.
        if different > texts.len() as f64 / 10.0 { different * self.rows() / texts.len() as f64 } else { different }
    }

    pub fn rows(&self) -> f64 {
        self.files.iter().flat_map(|file| &file.footer.groups).map(|group| group.rows as f64).sum()
    }
}

/// Which part of the rows a condition keeps. Two conditions are taken as if they had nothing to do with each other.
fn part(condition: &Expr, columns: &[About]) -> f64 {
    let different = |e: &Expr| match e {
        Expr::Column(i) => columns[*i].different.max(1.0),
        Expr::Const(_) => 1.0,
        _ => 10.0,
    };
    let number = |e: &Expr| match e { Expr::Const(Value::Int(v)) => Some(*v as f64), Expr::Const(Value::Float(v)) => Some(*v), _ => None };
    match condition {
        Expr::Binary(a, Op::And, b) => part(a, columns) * part(b, columns),
        Expr::Binary(a, Op::Or, b) => { let (a, b) = (part(a, columns), part(b, columns)); a + b - a * b }
        Expr::Not(inner) => 1.0 - part(inner, columns),
        Expr::IsNull(_) => 0.1,
        Expr::Binary(a, Op::Eq, b) => 1.0 / different(a).max(different(b)),
        Expr::Binary(a, Op::Ne, b) => 1.0 - 1.0 / different(a).max(different(b)),
        Expr::Binary(a, op @ (Op::Lt | Op::Le | Op::Gt | Op::Ge), b) => {
            let (column, value, less) = match (&**a, number(b), &**b, number(a)) {
                (Expr::Column(c), Some(value), ..) => (*c, value, matches!(op, Op::Lt | Op::Le)),
                (_, _, Expr::Column(c), Some(value)) => (*c, value, matches!(op, Op::Gt | Op::Ge)),
                _ => return 1.0 / 3.0,
            };
            let Some((low, high)) = columns[column].range else { return 1.0 / 3.0 };
            let below = ((value - low) / (high - low).max(1.0)).clamp(0.0, 1.0);
            if less { below } else { 1.0 - below }
        }
        _ => 0.5,
    }
}

fn keep(guess: Guess, condition: &Expr) -> Guess {
    let rows = guess.rows * part(condition, &guess.columns);
    limited(Guess { rows, ..guess })
}

/// There can't be more different values than rows.
fn limited(mut guess: Guess) -> Guess {
    guess.columns.iter_mut().for_each(|c| c.different = c.different.min(guess.rows));
    guess
}

fn joined(left: &Guess, right: &Guess, on: &[(Expr, Expr)], outer: bool) -> Guess {
    let different = |guess: &Guess, e: &Expr| if let Expr::Column(i) = e { guess.columns[*i].different } else { guess.rows / 10.0 };
    // Each key of the smaller side is taken to be on the other side, too.
    let pairs = on.iter().fold(left.rows * right.rows, |rows, (l, r)| rows / different(left, l).max(different(right, r)).max(1.0));
    let rows = if outer { pairs.max(left.rows) } else { pairs };
    limited(Guess { rows, columns: [left.columns.clone(), right.columns.clone()].concat() })
}

pub fn guess(plan: &Plan, catalog: &Catalog) -> Guess {
    let of = |expr: &Expr, input: &Guess| if let Expr::Column(i) = expr { input.columns[*i] } else { About { different: input.rows, range: None } };
    match plan {
        Plan::Scan { table, columns, keep: condition, .. } => {
            let table = catalog.table(table).expect("the planner has looked it up");
            let all = Guess { rows: table.rows(), columns: columns.iter().map(|&c| table.about(c)).collect() };
            condition.iter().fold(all, keep)
        }
        Plan::Filter { input, keep: condition } => keep(guess(input, catalog), condition),
        Plan::Project { input, exprs, .. } => {
            let input = guess(input, catalog);
            Guess { rows: input.rows, columns: exprs.iter().map(|e| of(e, &input)).collect() }
        }
        Plan::Join { left, right, on, outer } => joined(&guess(left, catalog), &guess(right, catalog), on, *outer),
        Plan::Group { input, keys, calls } => {
            let input = guess(input, catalog);
            let columns: Vec<About> = keys.iter().map(|key| of(key, &input)).chain(calls.iter().map(|_| About { different: input.rows, range: None })).collect();
            let rows = columns[..keys.len()].iter().map(|c| c.different).product::<f64>().min(input.rows).max(1.0);
            limited(Guess { rows, columns })
        }
        Plan::Sort { input, .. } => guess(input, catalog),
        Plan::Limit { input, rows } => {
            let input = guess(input, catalog);
            limited(Guess { rows: input.rows.min(*rows as f64), ..input })
        }
    }
}

/// Finds groups of inner joins, and puts each into a better order.
pub fn reorder(plan: Plan, catalog: &Catalog) -> Plan {
    let below = |plan: Box<Plan>| Box::new(reorder(*plan, catalog));
    match plan {
        Plan::Join { outer: false, .. } => best(plan, catalog),
        Plan::Join { left, right, on, outer } => Plan::Join { left: below(left), right: below(right), on, outer },
        Plan::Filter { input, keep } if matches!(*input, Plan::Join { outer: false, .. }) => best(Plan::Filter { input, keep }, catalog),
        Plan::Filter { input, keep } => Plan::Filter { input: below(input), keep },
        Plan::Project { input, exprs, names } => Plan::Project { input: below(input), exprs, names },
        Plan::Group { input, keys, calls } => Plan::Group { input: below(input), keys, calls },
        Plan::Sort { input, by } => Plan::Sort { input: below(input), by },
        Plan::Limit { input, rows } => Plan::Limit { input: below(input), rows },
        scan => scan,
    }
}

/// The inputs of nested inner joins, and all their conditions, with columns counted over all inputs.
fn flatten(plan: Plan, catalog: &Catalog, start: usize, inputs: &mut Vec<Plan>, conditions: &mut Vec<Expr>) {
    let shift = |e: Expr, by: usize| e.columns(&|i| Expr::Column(i + by));
    match plan {
        Plan::Filter { input, keep } if matches!(*input, Plan::Join { outer: false, .. }) => {
            conditions.extend(split_and(keep).into_iter().map(|c| shift(c, start)));
            flatten(*input, catalog, start, inputs, conditions);
        }
        Plan::Join { left, right, on, outer: false } => {
            let split = start + left.fields().len();
            conditions.extend(on.into_iter().map(|(l, r)| Expr::binary(shift(l, start), Op::Eq, shift(r, split))));
            flatten(*left, catalog, start, inputs, conditions);
            flatten(*right, catalog, split, inputs, conditions);
        }
        other => inputs.push(reorder(other, catalog)),
    }
}

/// Starts with the pair that gives the fewest rows, and then always adds the input that keeps the result smallest.
fn best(plan: Plan, catalog: &Catalog) -> Plan {
    let width = plan.fields().len();
    let (names, mut inputs, mut conditions) = (plan.fields().into_iter().map(|f| f.name).collect(), vec![], vec![]);
    flatten(plan, catalog, 0, &mut inputs, &mut conditions);
    // Each part of the result so far: its plan, our guess, and which columns of the whole it has, in order.
    let mut start = 0;
    let mut parts: Vec<(Plan, Guess, Vec<usize>)> = inputs.into_iter().map(|plan| {
        let columns = (start..start + plan.fields().len()).collect::<Vec<_>>();
        start += columns.len();
        let guess = guess(&plan, catalog);
        (plan, guess, columns)
    }).collect();
    let mut done: Option<usize> = None; // the part that everything is joined to
    while parts.len() > 1 {
        let mut choice: Option<(f64, usize, usize)> = None;
        for a in done.map_or(0..parts.len(), |done| done..done + 1) {
            for b in (0..parts.len()).filter(|&b| b != a) {
                let (on, _) = between(&conditions, &parts[a].2, &parts[b].2);
                let rows = joined(&parts[a].1, &parts[b].1, &on, false).rows;
                let rows = if on.is_empty() { rows * 1e6 } else { rows }; // all with all only if there's no other way
                if choice.is_none_or(|(least, ..)| rows < least) {
                    choice = Some((rows, a, b));
                }
            }
        }
        let (_, a, b) = choice.unwrap();
        // The table is made of the right side, so that should be the smaller one.
        let (left, right) = if parts[a].1.rows >= parts[b].1.rows { (a, b) } else { (b, a) };
        let (on, used) = between(&conditions, &parts[left].2, &parts[right].2);
        let (first, second) = (left.max(right), left.min(right));
        let (one, two) = (parts.remove(first), parts.remove(second));
        let (left, right) = if left == first { (one, two) } else { (two, one) };
        let columns = [left.2, right.2].concat();
        let mut guess = joined(&left.1, &right.1, &on, false);
        let mut plan = Plan::Join { left: Box::new(left.0), right: Box::new(right.0), on, outer: false };
        // Other conditions can be checked as soon as all their columns are there.
        let mut index = 0;
        conditions.retain(|_| { index += 1; !used.contains(&(index - 1)) });
        let (ready, later): (Vec<_>, Vec<_>) = conditions.into_iter().partition(|c| c.uses_only(&|i| columns.contains(&i)));
        conditions = later;
        if let Some(condition) = join_and(ready.into_iter().map(|c| c.columns(&|i| Expr::Column(place(&columns, i))))) {
            guess = keep(guess, &condition);
            plan = Plan::Filter { input: Box::new(plan), keep: condition };
        }
        parts.push((plan, guess, columns));
        done = Some(parts.len() - 1);
    }
    let (plan, _, columns) = parts.pop().unwrap();
    if columns.is_sorted() {
        return plan;
    }
    Plan::Project { input: Box::new(plan), exprs: (0..width).map(|i| Expr::Column(place(&columns, i))).collect(), names }
}

fn place(columns: &[usize], column: usize) -> usize {
    columns.iter().position(|&c| c == column).unwrap()
}

/// The conditions that say that something here equals something there, and which ones they are.
fn between(conditions: &[Expr], left: &[usize], right: &[usize]) -> (Vec<(Expr, Expr)>, Vec<usize>) {
    let both = [left, right].concat();
    let mine = conditions.iter().enumerate().filter(|(_, c)| c.uses_only(&|i| both.contains(&i)));
    mine.filter_map(|(at, c)| Some((pair(&c.clone().columns(&|i| Expr::Column(place(&both, i))), left.len())?, at))).unzip()
}
~~~

- **`about`** gets all numbers from the footers. Only for texts, the footer isn't enough. There it reads one chunk, and counts.
- **`best`** is *greedy*. It takes the pair with the fewest rows, and then always adds the table that keeps the result smallest. That's not always the best order. Large engines try many more, and stop after some milliseconds.
- **The sides:** the smaller one goes to the right, into the table.
- Pairs without any condition between them come last, because they make every row meet every other.

The rules call it after the filters have moved down, since those decide how large each input is:

<!-- edit: engine/src/rules.rs -->
~~~rust
use crate::plan::{By, Call, Expr, Plan};
use crate::sql::{join_and, pair, split_and};

pub fn optimize(plan: Plan) -> Plan {
    let plan = push(plan, vec![]);
~~~
~~~rust
use crate::catalog::Catalog;
use crate::order::reorder;
use crate::plan::{By, Call, Expr, Plan};
use crate::sql::{join_and, pair, split_and};

pub fn optimize(plan: Plan, catalog: &Catalog) -> Plan {
    let plan = reorder(push(plan, vec![]), catalog);
~~~

<!-- edit: engine/src/lib.rs -->
~~~rust
pub mod join;
~~~
~~~rust
pub mod join;
pub mod order;
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
        plan = rules::optimize(plan);
~~~
~~~rust
        plan = rules::optimize(plan, catalog);
~~~

<!-- edit: engine/src/main.rs -->
~~~rust
    if analyze { out.write_all(run::report(&plan, &counters).as_bytes()) } else { Ok(()) }
~~~
~~~rust
    if analyze { out.write_all(run::report(&plan, catalog, &counters).as_bytes()) } else { Ok(()) }
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
use crate::join::Join;
~~~
~~~rust
use crate::join::Join;
use crate::order::guess;
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
/// The plan again, with what happened in each step.
pub fn report(plan: &Plan, counters: &[Arc<Counter>]) -> String {
    fn show(plan: &Plan, depth: usize, counters: &mut std::slice::Iter<Arc<Counter>>, lines: &mut Vec<String>) -> u64 {
        let (counter, at) = (counters.next().unwrap(), lines.len());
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
~~~
~~~rust
/// The plan again, with what we guessed and what happened.
pub fn report(plan: &Plan, catalog: &Catalog, counters: &[Arc<Counter>]) -> String {
    fn show(plan: &Plan, catalog: &Catalog, depth: usize, counters: &mut std::slice::Iter<Arc<Counter>>, lines: &mut Vec<String>) -> u64 {
        let (counter, at) = (counters.next().unwrap(), lines.len());
        lines.push(String::new());
        let below: u64 = plan.inputs().into_iter().map(|input| show(input, catalog, depth + 1, counters, lines)).sum();
        let total = counter.nanos.load(Relaxed);
        let own = total.saturating_sub(below) as f64 / 1e6; // the time of a step includes that of its inputs
        lines[at] = format!("{:>10.0} {:>10} {own:>8.0}  {}{}", guess(plan, catalog).rows, counter.rows.load(Relaxed), "  ".repeat(depth), plan.line());
        total
    }
    let mut lines = vec![];
    show(plan, catalog, 0, &mut counters.iter(), &mut lines);
    format!("     guess       rows       ms\n{}\n", lines.join("\n"))
~~~

Now the plan shows both numbers. How many jobs of customers in Nigeria failed after they'd been submitted?

<!-- run: cargo build -q --release && uv run -q python py/compare.py 100 && question="SELECT count(*) FROM events s JOIN events f ON s.job = f.job JOIN tenants t ON t.tenant = f.tenant WHERE s.type = 'submitted' AND f.type = 'failed' AND t.country = 'NG'" && target/release/engine data/shop "$question" --analyze -->

~~~bash
cargo build -q --release
uv run -q python py/compare.py 100
question="SELECT count(*) FROM events s JOIN events f ON s.job = f.job JOIN tenants t ON t.tenant = f.tenant WHERE s.type = 'submitted' AND f.type = 'failed' AND t.country = 'NG'"
target/release/engine data/shop "$question" --analyze
~~~

~~~text
$ cargo build -q --release
$ uv run -q python py/compare.py 100
6000 questions, all answers the same
$ question="SELECT count(*) FROM events s JOIN events f ON s.job = f.job JOIN tenants t ON t.tenant = f.tenant WHERE s.type = 'submitted' AND f.type = 'failed' AND t.country = 'NG'"
$ target/release/engine data/shop "$question" --analyze
     guess       rows       ms
         1          1        0  Project count(*)
         1          1        1    Group by [] count(*)
    357143       7980       39      Join on s.job = f.job
   2500000    3333334      216        Scan events [job, type] where (s.type = 'submitted')
    357143       7980        4        Join on f.tenant = t.tenant
   2500000     133340      403          Scan events [job, tenant, type] where (f.type = 'failed')
        29         19        0          Scan tenants [tenant, country] where (t.country = 'NG')
~~~

It starts with the failed events and the customers, although the sentence starts with something else. The small result goes into the table, and all submitted events flow past it.

And compare the guesses with the truth. Look at `f.type = 'failed'`: there are four types, so the guess is a quarter. In truth it's 1 of 75. Our statistics know *how many* values there are, but not how often each one comes. Here it did no harm, since the order was still right. A guess doesn't need to be right. It needs to be right *enough* to choose.

## Break it

Now find a question where it isn't. Conditions that belong together are the classic way. In our data, only sorting ever takes more than 60 units:

<!-- run: for where in "kind = 'sort' AND units > 60" "kind = 'compress' AND units > 60" "type = 'finished' AND units IS NOT NULL"; do target/release/engine data/shop "SELECT count(*) FROM events WHERE $where" --analyze | tail -1; done -->

~~~bash
for where in "kind = 'sort' AND units > 60" "kind = 'compress' AND units > 60" "type = 'finished' AND units IS NOT NULL"; do
  target/release/engine data/shop "SELECT count(*) FROM events WHERE $where" --analyze | tail -1
done
~~~

~~~text
$ for where in "kind = 'sort' AND units > 60" "kind = 'compress' AND units > 60" "type = 'finished' AND units IS NOT NULL"; do
  target/release/engine data/shop "SELECT count(*) FROM events WHERE $where" --analyze | tail -1
done
   2345059     747874      367      Scan events [kind, units] where ((events.kind = 'sort') and (events.units > 60))
   2345059          0      386      Scan events [kind, units] where ((events.kind = 'compress') and (events.units > 60))
   2250000    3199993      358      Scan events [type, units] where ((events.type = 'finished') and not events.units is null)
~~~

The first guess is three times too high, the second one is wrong by any factor you like, and the third is too low. Now let such guesses decide something. Did any job both finish and fail? It's asked twice. The second time, with a condition that's true for every row, and that our statistics can't see through:

<!-- run: for more in "" "AND f.job + 0 >= 0"; do /usr/bin/time -f "%e s, %M kB of memory" target/release/engine data/shop "SELECT count(*) FROM events e JOIN events f ON e.job = f.job WHERE e.type = 'finished' AND e.units IS NOT NULL AND f.type = 'failed' $more" --analyze; done -->

~~~bash
for more in "" "AND f.job + 0 >= 0"; do
  /usr/bin/time -f "%e s, %M kB of memory" target/release/engine data/shop "SELECT count(*) FROM events e JOIN events f ON e.job = f.job WHERE e.type = 'finished' AND e.units IS NOT NULL AND f.type = 'failed' $more" --analyze
done
~~~

~~~text
$ for more in "" "AND f.job + 0 >= 0"; do
  /usr/bin/time -f "%e s, %M kB of memory" target/release/engine data/shop "SELECT count(*) FROM events e JOIN events f ON e.job = f.job WHERE e.type = 'finished' AND e.units IS NOT NULL AND f.type = 'failed' $more" --analyze
done
     guess       rows       ms
         1          1        0  Project count(*)
         1          1        0    Group by [] count(*)
   2250000          0        0      Project
   2250000          0      240        Join on f.job = e.job
   2500000     133340      195          Scan events [job, type] where (f.type = 'failed')
   2250000    3199993      252          Scan events [job, type, units] where ((e.type = 'finished') and not e.units is null)
0.77 s, 195132 kB of memory
     guess       rows       ms
         1          1        0  Project count(*)
         1          1        0    Group by [] count(*)
    833333          0      156      Join on e.job = f.job
   2250000    3199993      260        Scan events [job, type, units] where ((e.type = 'finished') and not e.units is null)
    833333     133340      211        Scan events [job, type] where ((f.type = 'failed') and ((f.job + 0) >= 0))
0.70 s, 20300 kB of memory
~~~

The first plan puts 3.2 million finished jobs into the table, because it expected 2.2 million, and 2.5 million failed ones on the other side. There were 133,340. The condition that says nothing makes the engine guess a third of that, and so it turns the sides around. That takes a tenth of the memory.

People do this at work. It's called a *hint*, and it's a bad habit: it's right for today's data, and nobody will remember why it's there. But it shows what a wrong guess costs, and here it cost little. With four tables, the wrong side of one join is the input of the next.

What do real engines do about it? They keep the most frequent values with their counts, and a histogram for the others. Some keep statistics for pairs of columns, if you ask them to (`CREATE STATISTICS` in Postgres). And the newest ones look at the real numbers while the query runs, and change the plan in the middle.

If a query at work is suddenly slow, look for the first step from the bottom where guess and truth are far apart. The problem is there, and not where the time is.

## Check it

<!-- run: for from in "events e JOIN tenants t" "tenants t JOIN events e"; do target/release/engine data/shop "SELECT count(*) FROM $from ON e.tenant = t.tenant" --analyze | grep Scan; done -->

~~~bash
for from in "events e JOIN tenants t" "tenants t JOIN events e"; do
  target/release/engine data/shop "SELECT count(*) FROM $from ON e.tenant = t.tenant" --analyze | grep Scan
done
~~~

~~~text
$ for from in "events e JOIN tenants t" "tenants t JOIN events e"; do
  target/release/engine data/shop "SELECT count(*) FROM $from ON e.tenant = t.tenant" --analyze | grep Scan
done
  10000000   10000000      137        Scan events [tenant]
       200        200        0        Scan tenants [tenant]
  10000000   10000000      131          Scan events [tenant]
       200        200        0          Scan tenants [tenant]
~~~

Now it doesn't matter any more who writes the SQL.

**Explain it:** What's the guess for `kind = 'sort' AND units > 100`, and how is it made? Why divide by the number of different keys? Which side goes into the table? Which guess in this lesson was far off, and why? What would you look at first in a slow plan?

**Read.** Viktor Leis and others, [*How Good Are Query Optimizers, Really?*](https://www.vldb.org/pvldb/vol9/p204-leis.pdf) (2015), sections 1 to 4. How wrong are real systems after four joins? Which matters more, the guesses or the way of searching?

One core has worked so far, and the others watched. Lesson 08 wakes them up.
