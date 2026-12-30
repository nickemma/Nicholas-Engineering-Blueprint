# 02 One row at a time

## The problem

You'll spend the rest of this module on making things fast, and fast code is full of mistakes that don't look like any. `NULL` gets counted, `-0.0` gets lost, one row too few comes out of a join. Who will tell you? You can't check a sum over 10 million rows by hand.

You need a judge. In fact, two of them.

## The mental model

- **The first engine is allowed to be slow. It isn't allowed to be clever.** Each step is an iterator: ask it for a row, and it asks the step below. That's the oldest model of all, called *Volcano*, and Postgres still works like this.
- **`NULL` means "we don't know".** So `NULL = NULL` isn't true. It's `NULL`. But `NULL AND false` *is* known: it's false, whatever the unknown one is. There are three answers, not two, and `WHERE` only keeps the rows with a clear yes.
- `GROUP BY` sees it differently: there, all unknown values are one group. SQL isn't consistent here, so you have to know both.
- **The second judge is a stranger.** Your own two engines may share a misunderstanding. DuckDB doesn't share yours.

## The pattern

Write the obvious version first, and keep it. Then compare every faster version with it, and with somebody else's program, on questions that no human would think of.

## Build it

### Step 1. The engine

<!-- file: engine/src/row.rs -->
~~~rust
//! The simplest engine that's right: one row at a time. Slow, and the judge for everything that comes after it.
use crate::catalog::Catalog;
use crate::plan::{Expr, Func, Op, Plan};
use colfile::bytes::bad;
use colfile::column::Value;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::io::Result;

pub type Row = Vec<Value>;
type Rows<'a> = Box<dyn Iterator<Item = Result<Row>> + 'a>;

fn truth(value: bool) -> Value {
    Value::Int(value as i64)
}

pub fn eval(expr: &Expr, row: &[Value]) -> Result<Value> {
    Ok(match expr {
        Expr::Column(i) => row[*i].clone(),
        Expr::Const(value) => value.clone(),
        Expr::IsNull(inner) => truth(eval(inner, row)? == Value::Null),
        Expr::Not(inner) => match eval(inner, row)? {
            Value::Int(v) => truth(v == 0),
            _ => Value::Null,
        },
        Expr::ToFloat(inner) => match eval(inner, row)? {
            Value::Int(v) => Value::Float(v as f64),
            other => other,
        },
        // Unknown and false is false, whatever the unknown one is. Unknown or true is true.
        Expr::Binary(left, op @ (Op::And | Op::Or), right) => {
            let decides = truth(*op == Op::Or);
            let (left, right) = (eval(left, row)?, eval(right, row)?);
            if left == decides || right == decides {
                decides
            } else if left == Value::Null || right == Value::Null {
                Value::Null
            } else {
                truth(*op == Op::And)
            }
        }
        Expr::Binary(left, op, right) => calculate(eval(left, row)?, *op, eval(right, row)?)?,
    })
}

fn calculate(left: Value, op: Op, right: Value) -> Result<Value> {
    use Value::{Float, Int, Null};
    let order = left.partial_cmp(&right);
    Ok(match (op, left, right) {
        (_, Null, _) | (_, _, Null) => Null,
        (Op::Eq, ..) => truth(order == Some(Ordering::Equal)),
        (Op::Ne, ..) => truth(order != Some(Ordering::Equal)),
        (Op::Lt, ..) => truth(order == Some(Ordering::Less)),
        (Op::Le, ..) => truth(matches!(order, Some(Ordering::Less | Ordering::Equal))),
        (Op::Gt, ..) => truth(order == Some(Ordering::Greater)),
        (Op::Ge, ..) => truth(matches!(order, Some(Ordering::Greater | Ordering::Equal))),
        (Op::Add, Float(a), Float(b)) => Float(a + b),
        (Op::Sub, Float(a), Float(b)) => Float(a - b),
        (Op::Mul, Float(a), Float(b)) => Float(a * b),
        (Op::Div, Float(a), Float(b)) => Float(a / b),
        (_, Int(a), Int(b)) => {
            let result = match op {
                Op::Add => a.checked_add(b),
                Op::Sub => a.checked_sub(b),
                Op::Mul => a.checked_mul(b),
                _ => a.checked_rem(b),
            };
            Int(result.ok_or_else(|| bad(format!("{a} {op} {b} has no result")))?)
        }
        (op, a, b) => return Err(bad(format!("{a:?} {op} {b:?}"))),
    })
}

/// A value that can be looked up in a table. Zero and minus zero are the same.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Key {
    Null,
    Int(i64),
    Float(u64),
    Text(String),
}

fn key(value: &Value) -> Key {
    match value {
        Value::Null => Key::Null,
        Value::Int(v) => Key::Int(*v),
        Value::Float(v) => Key::Float((v + 0.0).to_bits()),
        Value::Text(v) => Key::Text(v.clone()),
    }
}

/// What's known about a group so far: how many values, their sum, the smallest and the largest.
#[derive(Clone)]
struct Total {
    count: i64,
    sum: Value,
    low: Value,
    high: Value,
}

impl Total {
    const NEW: Total = Total { count: 0, sum: Value::Null, low: Value::Null, high: Value::Null };

    fn add(&mut self, value: Value) -> Result<()> {
        if value == Value::Null {
            return Ok(());
        }
        self.count += 1;
        if self.low == Value::Null || value < self.low {
            self.low = value.clone();
        }
        if self.high == Value::Null || value > self.high {
            self.high = value.clone();
        }
        if !matches!(value, Value::Text(_)) {
            self.sum = if self.sum == Value::Null { value } else { calculate(std::mem::replace(&mut self.sum, Value::Null), Op::Add, value)? };
        }
        Ok(())
    }

    fn result(&self, func: Func) -> Value {
        match (func, &self.sum) {
            (Func::Count, _) => Value::Int(self.count),
            (Func::Sum, sum) => sum.clone(),
            (Func::Min, _) => self.low.clone(),
            (Func::Max, _) => self.high.clone(),
            (Func::Avg, Value::Int(sum)) => Value::Float(*sum as f64 / self.count as f64),
            (Func::Avg, Value::Float(sum)) => Value::Float(sum / self.count as f64),
            (Func::Avg, _) => Value::Null,
        }
    }
}

/// Unknown values last, in both directions.
pub fn compare(a: &Value, b: &Value, descending: bool) -> Ordering {
    match (a, b) {
        (Value::Null, Value::Null) => Ordering::Equal,
        (Value::Null, _) => Ordering::Greater,
        (_, Value::Null) => Ordering::Less,
        _ => {
            let order = a.partial_cmp(b).unwrap_or(Ordering::Equal);
            if descending { order.reverse() } else { order }
        }
    }
}

/// Gives out one row after the other. Nothing runs before somebody asks for a row.
pub fn run<'a>(plan: &'a Plan, catalog: &Catalog) -> Result<Rows<'a>> {
    Ok(match plan {
        Plan::Scan { table, columns, keep, .. } => {
            let table = catalog.table(table)?;
            let groups: Vec<_> = table.files.iter().enumerate().flat_map(|(f, file)| (0..file.footer.groups.len()).map(move |g| (f, g))).collect();
            let rows = groups.into_iter().flat_map(move |(f, g)| -> Rows {
                let file = &table.files[f];
                match columns.iter().map(|&c| file.read(g, c)).collect::<Result<Vec<_>>>() {
                    Ok(read) => Box::new((0..file.footer.groups[g].rows as usize).map(move |i| Ok(read.iter().map(|c| c.get(i).into()).collect()))),
                    Err(error) => Box::new(std::iter::once(Err(error))),
                }
            });
            filter(Box::new(rows), keep.as_ref())
        }
        Plan::Filter { input, keep } => filter(run(input, catalog)?, Some(keep)),
        Plan::Project { input, exprs, .. } => Box::new(run(input, catalog)?.map(move |row| {
            let row = row?;
            exprs.iter().map(|expr| eval(expr, &row)).collect()
        })),
        Plan::Join { left, right, on, outer } => {
            let inside = run(right, catalog)?.collect::<Result<Vec<Row>>>()?;
            let width = right.fields().len();
            // For each left row, look at every right row. Nobody can get this wrong.
            Box::new(run(left, catalog)?.flat_map(move |row| -> Rows {
                let pairs = || -> Result<Vec<Row>> {
                    let (row, mut found) = (row?, vec![]);
                    for other in &inside {
                        let mut all = true;
                        for (l, r) in on {
                            all &= calculate(eval(l, &row)?, Op::Eq, eval(r, other)?)? == truth(true);
                        }
                        if all {
                            found.push([row.clone(), other.clone()].concat());
                        }
                    }
                    if found.is_empty() && *outer {
                        found.push([row, vec![Value::Null; width]].concat());
                    }
                    Ok(found)
                };
                match pairs() {
                    Ok(found) => Box::new(found.into_iter().map(Ok)),
                    Err(error) => Box::new(std::iter::once(Err(error))),
                }
            }))
        }
        Plan::Group { input, keys, calls } => {
            let mut groups: HashMap<Vec<Key>, (Row, Vec<Total>)> = HashMap::new();
            if keys.is_empty() {
                groups.insert(vec![], (vec![], vec![Total::NEW; calls.len()]));
            }
            for row in run(input, catalog)? {
                let row = row?;
                let values = keys.iter().map(|k| eval(k, &row)).collect::<Result<Row>>()?;
                let (_, totals) = groups.entry(values.iter().map(key).collect()).or_insert_with(|| (values, vec![Total::NEW; calls.len()]));
                for (total, call) in totals.iter_mut().zip(calls) {
                    total.add(call.arg.as_ref().map_or(Ok(Value::Int(1)), |arg| eval(arg, &row))?)?;
                }
            }
            Box::new(groups.into_values().map(move |(keys, totals)| Ok([keys, totals.iter().zip(calls).map(|(t, c)| t.result(c.func)).collect()].concat())))
        }
        Plan::Sort { input, by } => {
            let mut rows = vec![];
            for row in run(input, catalog)? {
                let row = row?;
                rows.push((by.iter().map(|by| eval(&by.expr, &row)).collect::<Result<Row>>()?, row));
            }
            rows.sort_by(|(a, _), (b, _)| (0..by.len()).map(|i| compare(&a[i], &b[i], by[i].descending)).find(|o| o.is_ne()).unwrap_or(Ordering::Equal));
            Box::new(rows.into_iter().map(|(_, row)| Ok(row)))
        }
        Plan::Limit { input, rows } => Box::new(run(input, catalog)?.take(*rows)),
    })
}

/// Only rows for which the condition is true. Unknown isn't true.
fn filter<'a>(rows: Rows<'a>, keep: Option<&'a Expr>) -> Rows<'a> {
    let Some(keep) = keep else { return rows };
    Box::new(rows.filter_map(move |row| match row.and_then(|row| Ok((eval(keep, &row)?, row))) {
        Ok((Value::Int(1), row)) => Some(Ok(row)),
        Ok(_) => None,
        Err(error) => Some(Err(error)),
    }))
}
~~~

- **`And` and `Or`**: one value *decides*, false for `and`, and true for `or`. If it's on either side, the rest doesn't matter.
- **`Key`**: floats can't be keys in a Rust `HashMap`, because `NaN` isn't equal to itself. Their bits can, once minus zero is out of the way.
- **`avg`** of nothing is unknown, and so is `sum` of nothing. `count` of nothing is 0.
- **The join** compares every pair. For two tables of a million rows, that would take days. As a judge for small tables, it's perfect.
- **An overflow is an error.** The other choice would be a wrong number.

<!-- edit: engine/src/lib.rs -->
~~~rust
pub mod plan;
~~~
~~~rust
pub mod plan;
pub mod row;
~~~

<!-- file: engine/src/main.rs -->
~~~rust
//! engine DIRECTORY SQL: answers a question about the .col files in a directory.
use colfile::bytes::bad;
use colfile::column::Value;
use engine::catalog::Catalog;
use engine::plan::Kind;
use engine::{row, sql};
use std::io::{BufWriter, Result, Write};
use std::path::Path;

fn answer(catalog: &Catalog, question: &str, options: &[&str], out: &mut impl Write) -> Result<()> {
    let plan = sql::plan(question, catalog)?;
    if options.contains(&"--explain") {
        return write!(out, "{plan}");
    }
    let fields = plan.fields();
    writeln!(out, "{}", fields.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join("\t"))?;
    let mut print = |row: &mut dyn Iterator<Item = Value>| {
        let cells = row.zip(&fields).map(|(value, field)| match (value, field.kind) {
            (Value::Null, _) => "NULL".to_string(),
            (Value::Int(v), Kind::Bool) => (v == 1).to_string(),
            (Value::Int(v), _) => v.to_string(),
            (Value::Float(v), _) => format!("{v:?}"),
            (Value::Text(v), _) => v,
        });
        writeln!(out, "{}", cells.collect::<Vec<_>>().join("\t"))
    };
    row::run(&plan, catalog)?.try_for_each(|row| print(&mut row?.into_iter()))
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (options, words): (Vec<&str>, Vec<&str>) = args.iter().map(String::as_str).partition(|a| a.starts_with("--"));
    let [directory, question] = words[..] else { return Err(bad("usage: engine DIRECTORY SQL [--explain]    SQL from standard input, one question a line: -")) };
    let (catalog, mut out) = (Catalog::open(Path::new(directory))?, BufWriter::new(std::io::stdout().lock()));
    if question != "-" {
        answer(&catalog, question, &options, &mut out)?;
        return out.flush();
    }
    for question in std::io::stdin().lines() {
        let mut result = vec![];
        match answer(&catalog, &question?, &options, &mut result) {
            Ok(()) => out.write_all(&result)?,
            Err(error) => writeln!(out, "error: {error}")?,
        }
        writeln!(out, ".")?; // the end of this answer
    }
    out.flush()
}
~~~

<!-- run: cargo build -q --release && target/release/engine data/tiny "SELECT t.country, sum(e.units) AS units FROM events e JOIN tenants t ON e.tenant = t.tenant WHERE e.kind = 'sort' GROUP BY t.country ORDER BY 2 DESC LIMIT 3" && target/release/engine data/tiny "SELECT count(*), count(units), sum(units), avg(units) FROM events WHERE type = 'failed'" -->

~~~bash
cargo build -q --release
target/release/engine data/tiny "SELECT t.country, sum(e.units) AS units FROM events e JOIN tenants t ON e.tenant = t.tenant WHERE e.kind = 'sort' GROUP BY t.country ORDER BY 2 DESC LIMIT 3"
target/release/engine data/tiny "SELECT count(*), count(units), sum(units), avg(units) FROM events WHERE type = 'failed'"
~~~

~~~text
$ cargo build -q --release
$ target/release/engine data/tiny "SELECT t.country, sum(e.units) AS units FROM events e JOIN tenants t ON e.tenant = t.tenant WHERE e.kind = 'sort' GROUP BY t.country ORDER BY 2 DESC LIMIT 3"
country	units
DE	90462
US	77833
CA	57047
$ target/release/engine data/tiny "SELECT count(*), count(units), sum(units), avg(units) FROM events WHERE type = 'failed'"
count(*)	count(units)	sum(units)	avg(units)
421	0	NULL	NULL
~~~

It runs. A failed job has no units, and see what the four functions make of that.

### Step 2. The stranger

Now the most important program of this module. It makes three small tables, asks 60 random questions, and compares the answers with DuckDB's. The tables are full of traps on purpose: unknown values, `-0.0`, empty texts, tables without rows. Create `py/compare.py`:

<!-- file: py/compare.py -->
~~~python
"""Asks the engine and DuckDB the same random questions. compare.py ROUNDS [OPTIONS FOR THE ENGINE...]

SEED=7 repeats one round, and shows its questions.
"""
import math
import os
import random
import subprocess
import sys
import tempfile

import duckdb

import colfile

ENGINE, QUESTIONS = "target/release/", 60


class Questions:
    """SQL that both must be able to answer, with every feature in every place."""

    def __init__(self, rng):
        self.rng = rng

    def pick(self, *options):
        return self.rng.choice(options)

    def number(self, tables, depth=0):
        t = self.pick(*tables)
        if depth > 1 or self.rng.random() < 0.5:
            return self.pick(f"{t}.n", f"{t}.n", f"{t}.id", str(self.rng.randrange(-3, 5)))
        a, b = self.number(tables, depth + 1), self.number(tables, depth + 1)
        return self.pick(f"({a} + {b})", f"({a} - {b})", f"({a} * {b})", f"({a} % {self.pick(2, 3, -4)})")

    def float(self, tables):
        t = self.pick(*tables)
        return self.pick(f"{t}.x", f"({t}.x + {self.number(tables)})", f"({t}.x * 0.5)", f"({self.number(tables)} / {self.pick(2, -4)})")

    def text(self, tables):
        return f"{self.pick(*tables)}.s"

    def value(self, tables):
        return self.pick(self.number, self.number, self.float, self.text)(tables)

    def condition(self, tables, depth=0):
        if depth < 2 and self.rng.random() < 0.5:
            a, b = self.condition(tables, depth + 1), self.condition(tables, depth + 1)
            return self.pick(f"({a} AND {b})", f"({a} OR {b})", f"NOT ({a})", f"({a} AND {b})")
        compare = self.pick("=", "<>", "<", "<=", ">", ">=")
        return self.pick(
            f"{self.number(tables)} {compare} {self.number(tables)}",
            f"{self.float(tables)} {compare} {self.pick(self.float, self.number)(tables)}",
            f"{self.text(tables)} {compare} {self.pick(self.text(tables), repr(self.pick('', 'a', 'ab', 'zz')))}",
            f"{self.value(tables)} IS {self.pick('', 'NOT ')}NULL",
            f"{self.number(tables)} BETWEEN {self.rng.randrange(-3, 1)} AND {self.rng.randrange(0, 4)}",
            f"{self.text(tables)} {self.pick('', 'NOT ')}IN ('a', 'ä')",
        )

    def question(self):
        tables, source = ["a"], f"t{self.rng.randrange(3)} a"
        for name in "bc"[: self.pick(0, 0, 1, 1, 2)]:
            outer = self.rng.random() < 0.5
            key = self.pick("n", "n", "s", "id", "x")
            on = f"{self.pick(*tables)}.{key} = {name}.{key}"
            if self.rng.random() < 0.3:
                on = f"{self.pick(*tables)}.id % 5 = {name}.n"
            if self.rng.random() < 0.4:
                on += f" AND {self.condition([name] if outer else [*tables, name], 1)}"
            source += f" {'LEFT JOIN' if outer else 'JOIN'} t{self.rng.randrange(3)} {name} ON {on}"
            tables.append(name)
        where = f" WHERE {self.condition(tables)}" if self.rng.random() < 0.6 else ""
        if self.rng.random() < 0.5:
            keys = [self.value(tables) for _ in range(self.pick(0, 1, 1, 2))]
            calls = ["count(*)"] + [f"{self.pick('sum', 'avg')}({self.pick(self.number, self.float)(tables)})" for _ in range(self.pick(0, 1, 2))]
            calls += [f"{self.pick('min', 'max', 'count')}({self.value(tables)})" for _ in range(self.pick(0, 1, 2))]
            having = f" HAVING {self.pick('count(*) > 1', calls[-1] + ' IS NOT NULL', *[k + ' IS NOT NULL' for k in keys])}" if self.rng.random() < 0.3 else ""
            keys = [k for k in keys if any(f"{t}." in k for t in tables)]  # a constant isn't a key
            group = f" GROUP BY {', '.join(keys)}" if keys else ""
            having = "" if having and not any(part in having for part in [*keys, *calls]) else having
            return f"SELECT {', '.join(keys + calls)} FROM {source}{where}{group}{having}", None
        items = [self.value(tables) for _ in range(self.pick(1, 2, 3))]
        if self.rng.random() < 0.15:
            return f"SELECT DISTINCT {', '.join(items)} FROM {source}{where}", None
        if self.rng.random() < 0.5:
            down = [self.pick("", " DESC") for _ in items]
            order = ", ".join(f"{i + 1}{d}" for i, d in enumerate(down))
            limit = f" LIMIT {self.pick(0, 1, 5, 40)}" if self.rng.random() < 0.5 else ""
            return f"SELECT {', '.join(items)} FROM {source}{where} ORDER BY {order}{limit}", True
        return f"SELECT {', '.join(items)} FROM {source}{where}", None


def cell(value):
    """What both can agree on. Floats are compared with nine digits, because the order of a sum matters."""
    if value is None or value == "NULL":
        return "NULL"
    if isinstance(value, bool):
        return str(value).lower()
    try:
        number = float(value)
    except ValueError:
        return value
    return "nan" if math.isnan(number) else f"{number + 0.0:.9g}".replace("-0", "0") if number == 0 else f"{number:.9g}"


def round_(seed, options, show):
    questions = Questions(random.Random(seed))
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run([ENGINE + "tables", folder, "random", str(seed)], check=True)
        db = duckdb.connect()
        for t in range(3):
            db.register(f"t{t}", colfile.File(f"{folder}/t{t}.col").table())
        asked = [questions.question() for _ in range(QUESTIONS)]
        out = subprocess.run([ENGINE + "engine", folder, "-", *options], input="\n".join(q for q, _ in asked), capture_output=True, text=True)
        if out.returncode:
            sys.exit(f"SEED={seed}: the engine ended with {out.returncode}\n{out.stderr[-2000:]}")
        answers = out.stdout.split("\n.\n")
        for (question, ordered), answer in zip(asked, answers):
            theirs = [[cell(v) for v in row] for row in db.sql(question).fetchall()]
            ours = [[cell(v) for v in line.split("\t")] for line in answer.split("\n")[1:]]
            if show:
                print(f"{len(theirs):4} rows  {question}")
            if not ordered:
                ours, theirs = sorted(ours), sorted(theirs)
            if ours != theirs:
                print(f"SEED={seed}\n{question}\nours   {len(ours)} rows: {answer[:300] if answer.startswith('error') else ours[:5]}\nDuckDB {len(theirs)} rows: {theirs[:5]}")
                sys.exit(1)
    return sum(1 for _ in asked)


if __name__ == "__main__":
    seeds = [int(os.environ["SEED"])] if "SEED" in os.environ else range(int(sys.argv[1]))
    print(sum(round_(seed, sys.argv[2:], len(seeds) == 1) for seed in seeds), "questions, all answers the same")
~~~

<!-- run: uv run -q python py/compare.py 40 && SEED=1 uv run -q python py/compare.py 1 | cut -c1-150 | sed -n '6,14p' -->

~~~bash
uv run -q python py/compare.py 40
SEED=1 uv run -q python py/compare.py 1 | cut -c1-150 | sed -n '6,14p'
~~~

~~~text
$ uv run -q python py/compare.py 40
2400 questions, all answers the same
$ SEED=1 uv run -q python py/compare.py 1 | cut -c1-150 | sed -n '6,14p'
   0 rows  SELECT ((b.id * b.n) * a.id), (a.x * 0.5), count(*), sum(((a.n - -1) % -4)), avg(((3 + (-1 + b.n)) / -4)), count(((a.id % 2) + (b.n % 3))),
 116 rows  SELECT 2, (c.x + b.id) FROM t1 a LEFT JOIN t1 b ON a.id = b.id LEFT JOIN t2 c ON b.n = c.n ORDER BY 1, 2
   2 rows  SELECT a.s, ((a.id - a.id) * a.id), count(*), max(a.id), max((a.x + (a.n * (0 - 0)))) FROM t0 a GROUP BY a.s, ((a.id - a.id) * a.id)
  27 rows  SELECT (a.x * 0.5), b.s, count(*), min(2), max(((b.id - a.n) * (1 - b.n))) FROM t2 a JOIN t1 b ON a.id % 5 = b.n LEFT JOIN t0 c ON a.n = c.
   1 rows  SELECT count(*), sum(a.id) FROM t0 a WHERE NOT (a.s IN ('a', 'ä'))
   1 rows  SELECT count(*), sum((-2 % -4)), sum((((-3 * a.id) % 2) / 2)) FROM t1 a
  16 rows  SELECT a.id FROM t2 a WHERE ((a.n * a.id) BETWEEN -3 AND 3 OR NOT (a.s <> '')) ORDER BY 1
 367 rows  SELECT (b.x * 0.5) FROM t2 a LEFT JOIN t2 b ON a.id = b.id AND b.s < 'zz' LEFT JOIN t2 c ON a.n = c.n WHERE NOT (NOT ((((c.id + a.n) - c.n)
   2 rows  SELECT a.id, -1, a.s FROM t0 a
~~~

Look at the questions. You'd never write them, and that's the point. Look at the number of rows, too: if all answers were empty, all engines would agree.

What two programs can't agree on is left out. A sum of floats depends on the order in which they're added, so only nine digits count. The order of rows only counts if the question asks for one.

## Break it

Is the judge any good? Make four small mistakes, one after the other, and see how long each survives:

<!-- run: cp engine/src/row.rs /tmp/row.rs && break_it() { sed -i "$1" engine/src/row.rs; ! cmp -s engine/src/row.rs /tmp/row.rs || echo "sed changed nothing"; cargo build -q --release 2> /dev/null; uv run -q python py/compare.py 40 > /tmp/out.txt || head -2 /tmp/out.txt | cut -c1-120; cp /tmp/row.rs engine/src/row.rs; } && break_it 's/if left == decides || right == decides/if left == decides/' && break_it 's/Key::Float((v + 0.0).to_bits())/Key::Float(v.to_bits())/' && break_it 's/if found.is_empty() \&\& \*outer/if false/' && break_it 's/(Func::Avg, _) => Value::Null/(Func::Avg, _) => Value::Float(0.0)/' && cargo build -q --release -->

~~~bash
cp engine/src/row.rs /tmp/row.rs
break_it() {
  sed -i "$1" engine/src/row.rs
  ! cmp -s engine/src/row.rs /tmp/row.rs || echo "sed changed nothing"
  cargo build -q --release 2> /dev/null
  uv run -q python py/compare.py 40 > /tmp/out.txt || head -2 /tmp/out.txt | cut -c1-120
  cp /tmp/row.rs engine/src/row.rs
}
break_it 's/if left == decides || right == decides/if left == decides/'
break_it 's/Key::Float((v + 0.0).to_bits())/Key::Float(v.to_bits())/'
break_it 's/if found.is_empty() \&\& \*outer/if false/'
break_it 's/(Func::Avg, _) => Value::Null/(Func::Avg, _) => Value::Float(0.0)/'
cargo build -q --release
~~~

~~~text
$ cp engine/src/row.rs /tmp/row.rs
$ break_it() {
  sed -i "$1" engine/src/row.rs
  ! cmp -s engine/src/row.rs /tmp/row.rs || echo "sed changed nothing"
  cargo build -q --release 2> /dev/null
  uv run -q python py/compare.py 40 > /tmp/out.txt || head -2 /tmp/out.txt | cut -c1-120
  cp /tmp/row.rs engine/src/row.rs
}
$ break_it 's/if left == decides || right == decides/if left == decides/'
SEED=0
SELECT ((a.n - a.id) - (a.id - b.id)), count(*), avg((b.x + a.n)), avg((a.n % -4)) FROM t2 a JOIN t0 b ON a.n = b.n AND
$ break_it 's/Key::Float((v + 0.0).to_bits())/Key::Float(v.to_bits())/'
SEED=1
SELECT (a.x * 0.5), b.s, count(*), min(2), max(((b.id - a.n) * (1 - b.n))) FROM t2 a JOIN t1 b ON a.id % 5 = b.n LEFT JO
$ break_it 's/if found.is_empty() \&\& \*outer/if false/'
SEED=0
SELECT b.id, count(*), sum(a.x), avg(a.x), count(b.s), count(((b.id * a.n) - a.n)) FROM t1 a LEFT JOIN t1 b ON a.x = b.x
$ break_it 's/(Func::Avg, _) => Value::Null/(Func::Avg, _) => Value::Float(0.0)/'
SEED=0
SELECT b.id, count(*), sum(a.x), avg(a.x), count(b.s), count(((b.id * a.n) - a.n)) FROM t1 a LEFT JOIN t1 b ON a.x = b.x
$ cargo build -q --release
~~~

Each was found within a few seconds, and `SEED` brings it back whenever you like. Reduce the question by hand until only the mistake is left. That's quicker than it sounds, and it's how you'll work from now on.

## Check it

<!-- run: uv run -q python py/compare.py 60 && time target/release/engine data/shop "SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100" -->

~~~bash
uv run -q python py/compare.py 60
time target/release/engine data/shop "SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100"
~~~

~~~text
$ uv run -q python py/compare.py 60
3600 questions, all answers the same
$ time target/release/engine data/shop "SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100"
count(*)	sum(units)
533742	80360740

real	0m2.627s
user	0m2.318s
sys	0m0.308s
~~~

It's right, and it needs seconds for a simple question about 10 million rows. DuckDB answers this one before you've lifted your finger from the key. Remember your time.

**Explain it:** Who asks whom for the next row? What are `NULL OR true`, `NULL AND true` and `NOT NULL`? Where does SQL treat two unknown values as equal? Why does the comparison need DuckDB, if you have a simple engine of your own? Why do small tables find more mistakes than large ones?

**Read.** Manuel Rigger's and Zhendong Su's [*Testing Database Engines via Pivoted Query Synthesis*](https://www.usenix.org/system/files/osdi20-rigger.pdf) (2020), sections 1 to 3. They found about a hundred bugs in SQLite, MySQL and PostgreSQL this way. How do they know the right answer *without* a second engine?

Where do the seconds go? Not into the disk, and hardly into the comparison itself. Lesson 03 finds out.
