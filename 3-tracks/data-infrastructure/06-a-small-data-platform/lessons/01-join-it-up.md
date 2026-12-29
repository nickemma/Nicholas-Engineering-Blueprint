# 01 Join it up

## The problem

The bill is right, in a DuckDB file that one program at a time can write to. Everybody else wants to read it, from other machines, all day. So the days that have changed must go into the bucket. "Copy the table every night" would work for a while. But the pipeline rebuilds old days when late events arrive, it can die at any point, and the copy must never be half done, or done twice, or forgotten.

## The mental model

- **A change and the news about it belong into one transaction.** If the build commits first and then writes down what has changed, a power cut in between makes the lake wrong for ever, and nobody knows. You know this as the **outbox** from [Event streams](../../../shared-units/event-streams/README.md).
- **Replace whole days.** "Add these rows" is wrong if you do it twice. "This is what November 4 looks like now" is right, however often you say it. So we don't need to count batches at all.
- **Say when you're done.** Three tables can't change in one step. So the smallest one, `days`, comes last. A day that's in there with a total is finished. If it's not there, wait.
- **Workers need an address, not a disk.** A piece of a table is now an object in a bucket. All machines can reach it, and the footers are in the manifests, so nobody has to look for anything.

## The pattern

Write down what has to happen in the same step in which it becomes true. Then do it, in a way that can be repeated. Then cross it off.

## Build it

### Step 1. Replace a day

`delete` and `append` are two versions, and between them the day is empty. So `overwrite` does both in one. The part of `delete` that finds and rewrites the files moves into a function of its own:

<!-- edit: lake/src/change.rs -->
~~~rust
    }

    /// Deletes all rows for which the condition is true. `name` is what the table is called in the condition.
~~~
~~~rust
    }

    /// The files that have rows for which the condition is true, and what's left of each without them.
    fn rewrite(&self, now: &Snapshot, name: &str, condition: &str) -> Result<Vec<(String, Option<Vec<u8>>)>> {
        let (files, mut catalog) = (self.files(now)?, Catalog::default());
        catalog.add(name, self.readers(now)?)?;
        let condition = filter(sql::plan(&format!("SELECT count(*) FROM {name} WHERE {condition}"), &catalog)?)?;
        let readers = &catalog.table(name)?.files;
        let pairs: Vec<_> = files.iter().zip(readers).collect();
        let rewritten = all(&pairs, |(file, reader)| Ok(without(reader, &condition)?.map(|bytes| (file.name.clone(), bytes))))?;
        Ok(rewritten.into_iter().flatten().collect())
    }

    /// Deletes all rows for which the condition is true. `name` is what the table is called in the condition.
~~~

<!-- edit: lake/src/change.rs -->
~~~rust
            let (files, mut catalog) = (self.files(&now)?, Catalog::default());
            catalog.add(name, self.readers(&now)?)?;
            let condition = filter(sql::plan(&format!("SELECT count(*) FROM {name} WHERE {condition}"), &catalog)?)?;
            let readers = &catalog.table(name)?.files;
            let pairs: Vec<_> = files.iter().zip(readers).collect();
            let rewritten = all(&pairs, |(file, reader)| Ok(without(reader, &condition)?.map(|bytes| (file.name.as_str(), bytes))))?;
            let rewritten: Vec<_> = rewritten.into_iter().flatten().collect();
            if rewritten.is_empty() {
                return Ok(now);
            }
            let gone = rewritten.iter().map(|(name, _)| *name).collect();
            let bytes: Vec<&Vec<u8>> = rewritten.iter().filter_map(|(_, bytes)| bytes.as_ref()).collect();
            let added = all(&bytes, |bytes| self.upload(bytes.to_vec(), &now.columns))?;
            match self.replace(&format!("delete from {} files", rewritten.len()), &gone, &added) {
~~~
~~~rust
            let rewritten = self.rewrite(&now, name, condition)?;
            if rewritten.is_empty() {
                return Ok(now);
            }
            let gone = rewritten.iter().map(|(name, _)| name.as_str()).collect();
            let bytes: Vec<&Vec<u8>> = rewritten.iter().filter_map(|(_, bytes)| bytes.as_ref()).collect();
            let added = all(&bytes, |bytes| self.upload(bytes.to_vec(), &now.columns))?;
            match self.replace(&format!("delete from {} files", rewritten.len()), &gone, &added) {
                Err(error) if error.kind() == ErrorKind::NotFound => {} // somebody replaced one of our files: look again
                done => return done,
            }
        }
        Err(bad("too many others change the same files"))
    }

    /// Takes all rows away for which the condition is true, and puts these files in their place, in one version.
    /// Doing it twice gives the same table as doing it once.
    pub fn overwrite(&self, name: &str, condition: &str, new: &[Vec<u8>]) -> Result<Snapshot> {
        let new = all(new, |bytes| self.upload(bytes.clone(), &self.snapshot(None)?.columns))?;
        for _ in 0..10 {
            let now = self.snapshot(None)?;
            let rewritten = self.rewrite(&now, name, condition)?;
            let gone = rewritten.iter().map(|(name, _)| name.as_str()).collect();
            let bytes: Vec<&Vec<u8>> = rewritten.iter().filter_map(|(_, bytes)| bytes.as_ref()).collect();
            let mut added = all(&bytes, |bytes| self.upload(bytes.to_vec(), &now.columns))?;
            added.extend(new.iter().cloned());
            match self.replace(&format!("overwrite {condition}"), &gone, &added) {
~~~

<!-- edit: lake/src/main.rs -->
~~~rust
const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... [--batch=LOADER:NUMBER] | add TABLE NAME:TYPE | rename TABLE OLD NEW | drop TABLE NAME | delete TABLE CONDITION | compact TABLE ROWS [--sort=COLUMN] | expire TABLE VERSIONS | clean TABLE SECONDS | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~
~~~rust
const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... [--batch=LOADER:NUMBER] | add TABLE NAME:TYPE | rename TABLE OLD NEW | drop TABLE NAME | delete TABLE CONDITION | overwrite TABLE CONDITION FILE... | compact TABLE ROWS [--sort=COLUMN] | expire TABLE VERSIONS | clean TABLE SECONDS | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~

<!-- edit: lake/src/main.rs -->
~~~rust
        "delete" if rest.len() == 1 => done(table.delete(what, rest[0])?),
~~~
~~~rust
        "delete" if rest.len() == 1 => done(table.delete(what, rest[0])?),
        "overwrite" if !rest.is_empty() => {
            let files = rest[1..].iter().map(std::fs::read).collect::<Result<Vec<_>>>()?;
            done(table.overwrite(what, rest[0], &files)?)
        }
~~~

It costs nothing new, because `replace` could always take files away and add others in the same commit.

### Step 2. From rows to a file

DuckDB can't write your format. It can write text, and this turns text into a `.col` file:

<!-- file: lake/src/bin/tocol.rs -->
~~~rust
//! Reads rows as text, one a line with tabs between, and writes them as a .col file. tocol FILE NAME:TYPE...
//! `\N` is a value that isn't known.
use colfile::column::{Column, Texts, Type, Values};
use colfile::file::Writer;

fn main() -> std::io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let text = std::io::read_to_string(std::io::stdin())?;
    let rows: Vec<Vec<&str>> = text.lines().map(|line| line.split('\t').collect()).collect();
    let schema: Vec<(&str, Type)> = args[1..].iter().map(|column| match column.split_once(':').unwrap() {
        (name, "int") => (name, Type::Int),
        (name, "float") => (name, Type::Float),
        (name, _) => (name, Type::Text),
    }).collect();
    let mut writer = Writer::new(vec![], &schema)?;
    for rows in rows.chunks(50_000) {
        let columns: Vec<Column> = schema.iter().enumerate().map(|(c, (_, kind))| {
            let cells = || rows.iter().map(move |row| row[c]);
            let valid: Vec<bool> = cells().map(|cell| cell != "\\N").collect();
            let known = |cell: &str| cell != "\\N";
            let values = match kind {
                Type::Int => Values::Int(cells().map(|cell| if known(cell) { cell.parse().unwrap() } else { 0 }).collect()),
                Type::Float => Values::Float(cells().map(|cell| if known(cell) { cell.parse().unwrap() } else { 0.0 }).collect()),
                Type::Text => Values::Text(cells().map(|cell| if known(cell) { cell } else { "" }).collect::<Texts>()),
            };
            Column { valid: (!valid.iter().all(|&v| v)).then_some(valid), values }
        }).collect();
        writer.write(&columns)?;
    }
    std::fs::write(&args[0], writer.finish()?)
}
~~~

### Step 3. The outbox

<!-- edit: pipeline/sql/schema.sql -->
~~~sql
create table if not exists quarantine (file varchar, line varchar, reason varchar);
~~~
~~~sql
create table if not exists quarantine (file varchar, line varchar, reason varchar);

-- Days that the lake doesn't have yet, or not in their newest form. Written together with the change itself.
create sequence if not exists shipping;
create table if not exists to_ship (number bigint default nextval('shipping'), day date);
~~~

<!-- edit: pipeline/usage/build.py -->
~~~python
    db.execute("insert into fact_usage from usage_lines where day in (from touched)")
~~~
~~~python
    db.execute("insert into fact_usage from usage_lines where day in (from touched)")
    db.execute("insert into to_ship (day) from touched")
~~~

<!-- edit: pipeline/usage/backfill.py -->
~~~python
        return
~~~
~~~python
        return
    for day, *_ in changes:
        db.execute("insert into to_ship (day) values (?)", [day])
~~~

`rebuild` runs inside the build's transaction. Either the day has new lines *and* is in `to_ship`, or neither.

### Step 4. Ship

<!-- file: pipeline/usage/lake.py -->
~~~python
"""The lake, seen from the pipeline: two programs, and where they keep the tables."""
import os
import subprocess

STORE = os.environ.get("LAKE", "lake/tables")  # or s3://bucket/folder
PROGRAMS = os.environ.get("PROGRAMS", "../target/release") + "/"


def lake(*words):
    """One command for the tables. An error stops us."""
    return subprocess.run([PROGRAMS + "lake", STORE, *words], check=True, capture_output=True, text=True).stdout


def ask(question, *options):
    """The rows of an answer, from three workers that read the lake."""
    options = options or ["--local=3"]
    run = subprocess.run([PROGRAMS + "cluster", "--lake", STORE, question, *options], check=True, capture_output=True, text=True)
    return [line.split("\t") for line in run.stdout.splitlines()[1:]]
~~~

<!-- file: pipeline/usage/ship.py -->
~~~python
"""Bring the days that have changed from the warehouse into the lake. Safe to kill at any point, and to run again.

usage: python -m usage.ship
"""
import subprocess
import tempfile
from pathlib import Path

from usage.build import connect
from usage.collect import here
from usage.lake import PROGRAMS, STORE, lake

# In this order. A day counts as finished when it's in "days", so that one comes last.
TABLES = {
    "events": ("day:text event:text job:int tenant:text kind:text type:text happened:int units:int",
               "select day, event, job, tenant, kind, type, epoch_us(happened), units from events"),
    "usage": ("day:text job:int tenant:text kind:text units:int price:int amount:int",
              "select day, job, tenant, kind, units, price, amount from fact_usage"),
    "days": ("day:text jobs:int amount:int",
             "select day, count(*), sum(amount) from fact_usage group by day"),
}


def create():
    there = {path.name for path in Path(STORE).glob("*")} if not STORE.startswith("s3:") else set()
    for name, (columns, _) in TABLES.items():
        if name not in there:
            made = subprocess.run([PROGRAMS + "lake", STORE, "create", name, *columns.split()], capture_output=True, text=True)
            if made.returncode and "there's a table" not in made.stderr:
                raise RuntimeError(made.stderr)


def ship(db):
    """Replaces whole days, so it doesn't matter whether they were there before."""
    last, days = db.execute("select max(number), list(distinct day::varchar) from to_ship").fetchone()
    if not last:
        return []
    days.sort()
    # The first half lets the lake skip files. The second one is what we mean.
    chosen = f"day BETWEEN '{days[0]}' AND '{days[-1]}' AND day IN ({', '.join(f"'{day}'" for day in days)})"
    with tempfile.TemporaryDirectory() as folder:
        for name, (columns, query) in TABLES.items():
            rows, file = f"{folder}/{name}.tsv", f"{folder}/{name}.col"
            db.execute(f"copy (from ({query}) where {chosen}) to '{rows}' (format csv, delimiter '\t', header false, nullstr '\\N', quote '', escape '')")
            with open(rows) as text:
                subprocess.run([PROGRAMS + "tocol", file, *columns.split()], stdin=text, check=True)
            lake("overwrite", name, chosen, file)
            here(f"shipped-{name}")
    db.execute("delete from to_ship where number <= ?", [last])
    return days


if __name__ == "__main__":
    create()
    shipped = ship(connect())
    print(f"shipped {len(shipped)} days:", *(day[5:] for day in shipped))
~~~

The last line of `ship` crosses off what's done, and only up to the number that it saw at the beginning. If a build adds more days in the meantime, they stay.

<!-- run: cargo build -q --release && cd pipeline && uv run -q python -m usage.collect && uv run -q python -m usage.build --now 2026-11-02 && uv run -q python -m usage.ship && uv run -q python -m usage.ship && ../target/release/lake lake/tables sql "SELECT day, jobs, amount FROM days" -->

~~~bash
cargo build -q --release
cd pipeline
uv run -q python -m usage.collect
uv run -q python -m usage.build --now 2026-11-02
uv run -q python -m usage.ship
uv run -q python -m usage.ship
../target/release/lake lake/tables sql "SELECT day, jobs, amount FROM days"
~~~

~~~text
$ cargo build -q --release
$ cd pipeline
$ uv run -q python -m usage.collect
6033 new records
$ uv run -q python -m usage.build --now 2026-11-02
3 new files, rebuilt 1 days: 11-01
$ uv run -q python -m usage.ship
shipped 1 days: 11-01
$ uv run -q python -m usage.ship
shipped 0 days:
$ ../target/release/lake lake/tables sql "SELECT day, jobs, amount FROM days"
day	jobs	amount
2026-11-01	1911	10394370
10 requests to plan, 3 to answer, 4 kB
~~~

### Step 5. Workers that read from a bucket

<!-- edit: cluster/Cargo.toml -->
~~~toml
engine = { path = "../engine" }
~~~
~~~toml
engine = { path = "../engine" }
lake = { path = "../lake" }
~~~

<!-- edit: cluster/src/wire.rs -->
~~~rust
    File(PathBuf),
~~~
~~~rust
    File(PathBuf),
    Object { store: String, name: String, bytes: u64 }, // in a bucket, which all machines can reach
~~~

<!-- file: cluster/src/bucket.rs -->
~~~rust
//! Tables in a bucket, read by many machines.
use crate::wire::{Piece, Place};
use engine::catalog::Catalog;
use lake::store::Store;
use lake::table::Table;
use std::collections::BTreeMap;
use std::io::Result;
use std::sync::Mutex;

/// One store for each address, and its connections, for as long as this process lives.
pub fn store(url: &str) -> Result<Store> {
    static KNOWN: Mutex<BTreeMap<String, Store>> = Mutex::new(BTreeMap::new());
    let mut known = KNOWN.lock().unwrap();
    if !known.contains_key(url) {
        known.insert(url.to_string(), Store::open(url)?);
    }
    Ok(known[url].clone())
}

/// All tables of a store, each in its newest version. The manifests have the footers, so no file is opened.
pub fn open(url: &str) -> Result<(Catalog, BTreeMap<String, Vec<Piece>>)> {
    let (store, mut catalog, mut tables) = (store(url)?, Catalog::default(), BTreeMap::new());
    for name in store.list("")?.1 {
        let table = Table { store: store.folder(&name) };
        let now = table.snapshot(None)?;
        let (files, readers) = (table.files(&now)?, table.readers(&now)?);
        let mut pieces: Vec<Piece> = files.iter().zip(&readers).map(|(file, reader)| {
            let place = Place::Object { store: url.to_string(), name: format!("{name}/{}", file.name), bytes: file.bytes };
            Piece { place, footer: reader.footer.clone() }
        }).collect();
        if pieces.is_empty() {
            pieces.push(Piece { place: Place::Nowhere, footer: readers[0].footer.clone() });
        }
        catalog.add(&name, readers)?;
        tables.insert(name, pieces);
    }
    Ok((catalog, tables))
}
~~~

<!-- edit: cluster/src/lib.rs -->
~~~rust
pub mod boss;
~~~
~~~rust
pub mod boss;
pub mod bucket;
~~~

<!-- edit: cluster/src/worker.rs -->
~~~rust
//! A machine that does tasks, and hands out what they gave.
~~~
~~~rust
//! A machine that does tasks, and hands out what they gave.
use crate::bucket;
~~~

<!-- edit: cluster/src/worker.rs -->
~~~rust
        Place::File(path) => Reader::known(File::open(path)?, piece.footer.clone()),
~~~
~~~rust
        Place::File(path) => Reader::known(File::open(path)?, piece.footer.clone()),
        Place::Object { store, name, bytes } => Reader::known(bucket::store(store)?.object(name, *bytes), piece.footer.clone()),
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
use cluster::stages::cut;
~~~
~~~rust
use cluster::bucket;
use cluster::stages::cut;
use cluster::wire::Piece;
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
use std::io::{BufWriter, Result, Write};
use std::path::Path;

const USAGE: &str = "usage: cluster DIRECTORY SQL (--workers=ADDRESS,ADDRESS | --local=COUNT) [--threads=N] [--memory=MB] [--parts=N] [--explain] [--analyze]";
~~~
~~~rust
use std::collections::BTreeMap;
use std::io::{BufWriter, Result, Write};
use std::path::Path;

const USAGE: &str = "usage: cluster (DIRECTORY | --lake STORE) SQL (--workers=ADDRESS,ADDRESS | --local=COUNT) [--threads=N] [--memory=MB] [--parts=N] [--explain] [--analyze]";
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
    let (directory, mut out) = (Path::new(directory), BufWriter::new(std::io::stdout()));
    let catalog = Catalog::open(directory)?;
~~~
~~~rust
    let mut out = BufWriter::new(std::io::stdout());
    let (catalog, tables) = if options.contains(&"--lake") {
        bucket::open(directory)?
    } else {
        let catalog = Catalog::open(Path::new(directory))?;
        let tables = pieces(Path::new(directory), &catalog)?;
        (catalog, tables)
    };
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
        answer(directory, &catalog, question, &workers, &run, &options, &mut out)?;
~~~
~~~rust
        answer(&tables, &catalog, question, &workers, &run, &options, &mut out)?;
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
        match answer(directory, &catalog, &question?, &workers, &run, &options, &mut result) {
~~~
~~~rust
        match answer(&tables, &catalog, &question?, &workers, &run, &options, &mut result) {
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
fn answer(directory: &Path, catalog: &Catalog, question: &str, workers: &[String], options: &Options, words: &[&str], out: &mut impl Write) -> Result<()> {
~~~
~~~rust
fn answer(tables: &BTreeMap<String, Vec<Piece>>, catalog: &Catalog, question: &str, workers: &[String], options: &Options, words: &[&str], out: &mut impl Write) -> Result<()> {
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
    let tables = pieces(directory, catalog)?;
    let mut question = Run::new(&stages, &tables, workers, options);
~~~
~~~rust
    let mut question = Run::new(&stages, tables, workers, options);
~~~

That's all. The coordinator, the stages and the shuffle don't know the difference. The question's snapshot is read once, by the coordinator. So all workers see the same version of the table, even if `ship` replaces a day while they work.

<!-- run: cargo build -q --release && cd pipeline && uv run -q python -m usage.produce 2026-11-02 2026-11-05 && uv run -q python -m usage.collect && uv run -q python -m usage.build --now 2026-11-05 && uv run -q python -m usage.ship && ../target/release/cluster --lake lake/tables "SELECT u.day, u.tenant, sum(u.amount) AS amount FROM usage u JOIN days d ON u.day = d.day WHERE u.kind = 'sort' GROUP BY u.day, u.tenant ORDER BY amount DESC LIMIT 3" --local=3 -->

~~~bash
cargo build -q --release
cd pipeline
uv run -q python -m usage.produce 2026-11-02 2026-11-05
uv run -q python -m usage.collect
uv run -q python -m usage.build --now 2026-11-05
uv run -q python -m usage.ship
../target/release/cluster --lake lake/tables "SELECT u.day, u.tenant, sum(u.amount) AS amount FROM usage u JOIN days d ON u.day = d.day WHERE u.kind = 'sort' GROUP BY u.day, u.tenant ORDER BY amount DESC LIMIT 3" --local=3
~~~

~~~text
$ cargo build -q --release
$ cd pipeline
$ uv run -q python -m usage.produce 2026-11-02 2026-11-05
18163 records sent to FileLog
$ uv run -q python -m usage.collect
18163 new records
$ uv run -q python -m usage.build --now 2026-11-05
6 new files, rebuilt 4 days: 11-01 11-02 11-03 11-04
$ uv run -q python -m usage.ship
shipped 4 days: 11-01 11-02 11-03 11-04
$ ../target/release/cluster --lake lake/tables "SELECT u.day, u.tenant, sum(u.amount) AS amount FROM usage u JOIN days d ON u.day = d.day WHERE u.kind = 'sort' GROUP BY u.day, u.tenant ORDER BY amount DESC LIMIT 3" --local=3
day	tenant	amount
2026-11-04	acme	2656320
2026-11-03	acme	2599440
2026-11-02	acme	2582640
~~~

The join with `days` is there for a reason. It only lets finished days through.

### Step 6. In your schedule

The night in Airflow gets one task more:

<!-- edit: pipeline/airflow/dags/usage_daily.py -->
~~~python
"""Every night at midnight: collect what arrived, rebuild the days it touches, check the result."""
~~~
~~~python
"""Every night at midnight: collect what arrived, rebuild the days it touches, check the result, and bring it to the lake."""
~~~

<!-- edit: pipeline/airflow/dags/usage_daily.py -->
~~~python
    arrive >> collect >> build >> check
~~~
~~~python
    ship = BashOperator(task_id="ship", bash_command=LAB + "usage.ship")
    arrive >> collect >> build >> check >> ship
~~~

## Break it

Kill it at every point. `FAULT` is still the pipeline's way to lose power:

<!-- run: cd pipeline && total() { ../target/release/cluster --lake lake/tables "SELECT count(*), sum(amount) FROM usage" --local=2 | tail -1; } && for point in shipped-events shipped-usage shipped-days; do uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"; FAULT=$point uv run -q python -m usage.ship || echo "died at $point: $(total)"; done && LOSE_REPLY=1 uv run -q python -m usage.ship; total -->

~~~bash
cd pipeline
total() { ../target/release/cluster --lake lake/tables "SELECT count(*), sum(amount) FROM usage" --local=2 | tail -1; }
for point in shipped-events shipped-usage shipped-days; do
  uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"
  FAULT=$point uv run -q python -m usage.ship || echo "died at $point: $(total)"
done
LOSE_REPLY=1 uv run -q python -m usage.ship; total
~~~

~~~text
$ cd pipeline
$ total() { ../target/release/cluster --lake lake/tables "SELECT count(*), sum(amount) FROM usage" --local=2 | tail -1; }
$ for point in shipped-events shipped-usage shipped-days; do
  uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"
  FAULT=$point uv run -q python -m usage.ship || echo "died at $point: $(total)"
done
died at shipped-events: 7643	41611760
died at shipped-usage: 7643	41611760
died at shipped-days: 7643	41611760
$ LOSE_REPLY=1 uv run -q python -m usage.ship; total
shipped 4 days: 11-01 11-02 11-03 11-04
7643	41611760
~~~

The same total, four times. Now do it the wrong way round. Cross the days off first, and ship them after that:

<!-- run: cd pipeline && cp usage/ship.py /tmp/ship.py && printf '%s\n' 'path = "usage/ship.py"' 'text = open(path).read()' 'line = '\''    db.execute("delete from to_ship where number <= ?", [last])\n'\''' 'assert text.count(line) == 1' 'text = text.replace(line, "").replace("    days.sort()\n", "    days.sort()\n" + line)' 'open(path, "w").write(text)' | (python3 -) && uv run -q python -m usage.produce 2026-11-05 2026-11-06 && uv run -q python -m usage.collect && uv run -q python -m usage.build --now 2026-11-06 && { FAULT=shipped-events uv run -q python -m usage.ship || echo "died"; } && uv run -q python -m usage.ship && ../target/release/lake lake/tables sql "SELECT day FROM days" 2> /dev/null | tail -1 && cp /tmp/ship.py usage/ship.py -->

~~~bash
cd pipeline
cp usage/ship.py /tmp/ship.py
python3 - <<'E'
path = "usage/ship.py"
text = open(path).read()
line = '    db.execute("delete from to_ship where number <= ?", [last])\n'
assert text.count(line) == 1
text = text.replace(line, "").replace("    days.sort()\n", "    days.sort()\n" + line)
open(path, "w").write(text)
E
uv run -q python -m usage.produce 2026-11-05 2026-11-06
uv run -q python -m usage.collect
uv run -q python -m usage.build --now 2026-11-06
FAULT=shipped-events uv run -q python -m usage.ship || echo "died"
uv run -q python -m usage.ship
../target/release/lake lake/tables sql "SELECT day FROM days" 2> /dev/null | tail -1
cp /tmp/ship.py usage/ship.py
~~~

~~~text
$ cd pipeline
$ cp usage/ship.py /tmp/ship.py
$ python3 - <<'E'
path = "usage/ship.py"
text = open(path).read()
line = '    db.execute("delete from to_ship where number <= ?", [last])\n'
assert text.count(line) == 1
text = text.replace(line, "").replace("    days.sort()\n", "    days.sort()\n" + line)
open(path, "w").write(text)
E
$ uv run -q python -m usage.produce 2026-11-05 2026-11-06
5801 records sent to FileLog
$ uv run -q python -m usage.collect
5801 new records
$ uv run -q python -m usage.build --now 2026-11-06
warning: nobody submitted a job for 76 minutes from 11-05 03:09
3 new files, rebuilt 3 days: 11-03 11-04 11-05
$ FAULT=shipped-events uv run -q python -m usage.ship || echo "died"
died
$ uv run -q python -m usage.ship
shipped 0 days:
$ ../target/release/lake lake/tables sql "SELECT day FROM days" 2> /dev/null | tail -1
2026-11-04
$ cp /tmp/ship.py usage/ship.py
~~~

"Shipped 0 days", and it's satisfied. November 5 will never arrive, unless a late event happens to touch it. And it's worse than it looks: the build had changed three days. November 3 and 4 *are* in the lake, with an old total. This is the most expensive kind of mistake, because every program says that all is well.

Repair it by hand. We don't know any more which days are missing, so ship them all, and remember this evening for the next lesson:

<!-- run: cd pipeline && uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')" && uv run -q python -m usage.ship -->

~~~bash
cd pipeline
uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"
uv run -q python -m usage.ship
~~~

~~~text
$ cd pipeline
$ uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"
$ uv run -q python -m usage.ship
shipped 5 days: 11-01 11-02 11-03 11-04 11-05
~~~

## Check it

Until now, the bucket was a directory. Do the same with a real one, in a container, as in [Tables on object storage](../../04-tables-on-object-storage/lessons/00-before-you-start.md):

<!-- run: docker rm -f lab-store > /dev/null 2>&1; docker run -d --name lab-store -p 127.0.0.1:18333:8333 --memory 1g -e AWS_ACCESS_KEY_ID=lab -e AWS_SECRET_ACCESS_KEY=lab-secret chrislusf/seaweedfs:4.57 mini -dir=/data -bucket=lake -webdav=false -admin.ui=false > /dev/null && . ./store.env && for i in $(seq 60); do curl -sf -o /dev/null --aws-sigv4 aws:amz:us-east-1:s3 --user lab:lab-secret $AWS_ENDPOINT/lake && break; sleep 1; done; true -->

~~~bash
docker run -d --name lab-store -p 127.0.0.1:18333:8333 --memory 1g -e AWS_ACCESS_KEY_ID=lab -e AWS_SECRET_ACCESS_KEY=lab-secret \
  chrislusf/seaweedfs:4.57 mini -dir=/data -bucket=lake -webdav=false -admin.ui=false
~~~

<!-- run: . ./store.env && cd pipeline && export LAKE=s3://lake/platform && uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')" && uv run -q python -m usage.ship && ../target/release/cluster --lake $LAKE "SELECT count(*), sum(amount) FROM usage" --local=3 && ../target/release/cluster --lake lake/tables "SELECT count(*), sum(amount) FROM usage" --local=3 && docker rm -f lab-store > /dev/null -->

~~~bash
. ./store.env
cd pipeline
export LAKE=s3://lake/platform
uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"
uv run -q python -m usage.ship
../target/release/cluster --lake $LAKE "SELECT count(*), sum(amount) FROM usage" --local=3
../target/release/cluster --lake lake/tables "SELECT count(*), sum(amount) FROM usage" --local=3
docker rm -f lab-store > /dev/null
~~~

~~~text
$ . ./store.env
$ cd pipeline
$ export LAKE=s3://lake/platform
$ uv run -q python -c "from usage.build import connect; connect().execute('insert into to_ship (day) select distinct day from fact_usage')"
$ uv run -q python -m usage.ship
shipped 5 days: 11-01 11-02 11-03 11-04 11-05
$ ../target/release/cluster --lake $LAKE "SELECT count(*), sum(amount) FROM usage" --local=3
count(*)	sum(amount)
9479	52108560
$ ../target/release/cluster --lake lake/tables "SELECT count(*), sum(amount) FROM usage" --local=3
count(*)	sum(amount)
9479	52108560
$ docker rm -f lab-store > /dev/null
~~~

**Explain it:** Why must `to_ship` be written in the build's transaction, and not after it? Why is it fine to ship a day twice? Why does `days` come last, and what should a careful reader do with it? What would happen to a long question if each worker looked up the newest version of the table by itself?

**Read.** Pat Helland, [*Data on the Outside versus Data on the Inside*](https://www.cidrdb.org/cidr2005/papers/P12.pdf) (2005). Which of your tables are inside, and which are outside?

It works when you watch it. [Lesson 02](02-keep-the-promise.md) is about the nights when nobody does.
