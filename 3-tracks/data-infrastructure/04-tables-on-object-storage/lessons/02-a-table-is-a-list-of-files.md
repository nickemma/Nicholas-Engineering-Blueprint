# 02 A table is a list of files

## The problem

The simplest lake is a folder: whatever lies in `events/` is the table. Millions of tables have been built that way. But a loader that writes 40 files needs a while, and whoever asks in the middle gets 17 of them, with a total that looks fine and is wrong. If the loader dies there, the 17 stay. And if somebody replaces files, readers see the old ones, the new ones, or both.

The folder says what's *there*. It can't say what *belongs*.

## The mental model

- **Write down what belongs.** The table is a list. A file that isn't on the list doesn't exist, no matter where it lies.
- **Nothing ever changes.** Data files, lists, and lists of lists are written once. To change the table, write a new list. The old one stays, and whoever is reading it isn't disturbed.
- **A version of the table is a snapshot.** Readers pick one at the start, and see exactly that one until they're done.
- **The list gets long.** With a million files, you don't want to write it again for one more. So there are two levels: a **manifest** names some data files, and a **snapshot** names the manifests. A new batch adds one small manifest, and the new snapshot points to all the old ones, too.
- **The list can say more than names.** With the smallest and largest value of each column, whole files can be skipped without a single request to them.

Iceberg, Delta Lake and Hudi differ in many details, but all of them are this.

## The pattern

Put data where nobody looks. Then make it visible with one write.

## Build it

### Step 1. Footers that travel

The footer of a `.col` file knows everything that's needed to plan a question. If the manifest has a copy of it, no reader has to ask each file. So the footer must become JSON:

<!-- edit: colfile/Cargo.toml -->
~~~toml
crc32fast = "1.5"
~~~
~~~toml
crc32fast = "1.5"
serde = { version = "1", features = ["derive"] }
~~~

<!-- edit: colfile/src/column.rs -->
~~~rust
//! Columns in memory: all values of one type, next to each other.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
~~~
~~~rust
//! Columns in memory: all values of one type, next to each other.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
~~~

<!-- edit: colfile/src/column.rs -->
~~~rust
#[derive(Clone, Debug, PartialEq, PartialOrd)]
~~~
~~~rust
#[derive(Clone, Debug, PartialEq, PartialOrd, Serialize, Deserialize)]
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
use crate::skip::{bloom, bounds, probably, put_value, take_value};
~~~
~~~rust
use crate::skip::{bloom, bounds, probably, put_value, take_value};
use serde::{Deserialize, Serialize};
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
#[derive(Clone, Debug, PartialEq)]
pub struct Chunk {
~~~
~~~rust
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Chunk {
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
#[derive(Clone, Debug, PartialEq)]
~~~
~~~rust
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
#[derive(Clone, Debug, Default, PartialEq)]
~~~
~~~rust
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
    }

    pub fn column(&self, name: &str) -> Result<usize> {
~~~
~~~rust
    }

    /// For somebody who has the footer already. Reads nothing.
    pub fn known(source: impl Source + 'static, footer: Footer) -> Reader {
        Reader { source: Box::new(source), footer }
    }

    pub fn column(&self, name: &str) -> Result<usize> {
~~~

### Step 2. The table

<!-- edit: lake/Cargo.toml -->
~~~toml
object_store = { version = "0.14", features = ["aws"] }
~~~
~~~toml
engine = { path = "../engine" }
object_store = { version = "0.14", features = ["aws"] }
serde = { version = "1", features = ["derive"] }
serde_json = { version = "1", features = ["float_roundtrip"] }  # a bound must not change by one bit
~~~

<!-- file: lake/src/table.rs -->
~~~rust
//! A table is a list of files. Each version of the list is an object of its own.
//!
//! data/<random>.col          rows
//! manifests/<random>.json    data files, and what's in them
//! snapshots/00000007.json    version 7 of the table: which manifests belong to it
use crate::store::{Store, all};
use colfile::bytes::bad;
use colfile::column::{Type, Value};
use colfile::file::{Footer, Reader, Writer};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::hash::{BuildHasher, RandomState};
use std::io::Result;
use std::time::SystemTime;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DataFile {
    pub name: String,
    pub bytes: u64,
    pub footer: Footer, // a copy, so that nobody has to ask the file for it
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Snapshot {
    pub version: u64,
    pub millis: u64, // since 1970
    pub what: String,
    pub rows: u64,
    pub columns: Vec<(String, Type)>,
    pub manifests: Vec<String>,
}

pub struct Table {
    pub store: Store,
}

/// A name that nobody else will ever choose.
pub fn fresh() -> String {
    format!("{:016x}{:016x}", RandomState::new().hash_one(0), RandomState::new().hash_one(1))
}

fn snapshot_name(version: u64) -> String {
    format!("snapshots/{version:08}.json")
}

impl Table {
    pub fn create(&self, columns: Vec<(String, Type)>) -> Result<Snapshot> {
        self.write(Snapshot { version: 1, what: "create".to_string(), columns, ..Snapshot::default() })
    }

    fn write(&self, mut snapshot: Snapshot) -> Result<Snapshot> {
        snapshot.millis = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
        self.store.put(&snapshot_name(snapshot.version), serde_json::to_vec(&snapshot)?)?;
        Ok(snapshot)
    }

    fn read<T: DeserializeOwned>(&self, name: &str) -> Result<T> {
        serde_json::from_slice(&self.store.get(name)?).map_err(|e| bad(format!("{name}: {e}")))
    }

    pub fn versions(&self) -> Result<Vec<u64>> {
        Ok(self.store.list("snapshots")?.0.iter().filter_map(|found| found.name.strip_suffix(".json")?.parse().ok()).collect())
    }

    /// One version of the table, or the newest.
    pub fn snapshot(&self, version: Option<u64>) -> Result<Snapshot> {
        let version = version.map_or_else(|| self.versions()?.pop().ok_or_else(|| bad("there's no such table")), Ok)?;
        self.read(&snapshot_name(version))
    }

    pub fn files(&self, snapshot: &Snapshot) -> Result<Vec<DataFile>> {
        Ok(all(&snapshot.manifests, |name| self.read::<Vec<DataFile>>(name))?.concat())
    }

    /// The files of one version, ready for the engine. Nothing of them has been read yet.
    pub fn readers(&self, snapshot: &Snapshot) -> Result<Vec<Reader>> {
        let mut readers: Vec<Reader> = self.files(snapshot)?.into_iter().map(|file| Reader::known(self.store.object(&file.name, file.bytes), file.footer)).collect();
        if readers.is_empty() {
            let columns: Vec<(&str, Type)> = snapshot.columns.iter().map(|(name, kind)| (name.as_str(), *kind)).collect();
            readers.push(Reader::open(Writer::new(vec![], &columns)?.finish()?)?); // the engine wants to know the columns
        }
        Ok(readers)
    }

    /// Puts a .col file into the store. It doesn't belong to the table yet.
    pub fn upload(&self, bytes: Vec<u8>) -> Result<DataFile> {
        let mut footer = Reader::open(bytes.clone())?.footer;
        for chunk in footer.groups.iter_mut().flat_map(|group| &mut group.chunks) {
            for bound in [&mut chunk.low, &mut chunk.high] {
                bound.take_if(|value| matches!(value, Value::Float(v) if !v.is_finite())); // JSON has no infinity
            }
        }
        let file = DataFile { name: format!("data/{}.col", fresh()), bytes: bytes.len() as u64, footer };
        self.store.put(&file.name, bytes)?;
        Ok(file)
    }

    fn manifest(&self, files: &[DataFile]) -> Result<String> {
        let name = format!("manifests/{}.json", fresh());
        self.store.put(&name, serde_json::to_vec(files)?)?;
        Ok(name)
    }

    /// Adds .col files. Readers see all of them at once, or none.
    pub fn append(&self, files: Vec<Vec<u8>>) -> Result<Snapshot> {
        let mut now = self.snapshot(None)?;
        let added = all(&files, |bytes| self.upload(bytes.clone()))?;
        if let Some(file) = added.iter().find(|file| file.footer.schema != now.columns) {
            return Err(bad(format!("the table has other columns than {:?}", file.footer.schema)));
        }
        now.manifests.push(self.manifest(&added)?);
        now.rows += added.iter().map(|file| file.rows()).sum::<u64>();
        self.write(Snapshot { version: now.version + 1, what: format!("append {} files", added.len()), ..now })
    }
}

impl DataFile {
    pub fn rows(&self) -> u64 {
        self.footer.groups.iter().map(|group| group.rows as u64).sum()
    }
}
~~~

<!-- edit: lake/src/lib.rs -->
~~~rust
pub mod store;
~~~
~~~rust
pub mod store;
pub mod table;
~~~

- **`fresh`** makes 32 random digits. Two writers will never choose the same name, so data files and manifests need no conditional write. Only the snapshot does. (It isn't there yet. Look at `write`: what's wrong with it? Lesson 03 is about that.)
- **`upload` before `write`.** If the program dies between the two, some objects lie around that nobody knows. That's ugly, and harmless.
- **JSON has two traps** for the numbers in a footer. It has no infinity, so such a bound is left out: "unknown" is always safe. And the usual fast way of reading a float may be wrong in the last bit, which could move a bound past a row and hide it. That's what `float_roundtrip` is for.
- **`readers`** opens nothing. It makes readers from what the manifest says.

### Step 3. Questions

The engine's `answer` lives in its `main.rs`, and now a second program needs it. Move it into the library, `engine/src/answer.rs`:

<!-- file: engine/src/answer.rs -->
~~~rust
//! A question as text, and the answer as text.
use crate::catalog::Catalog;
use crate::plan::Kind;
use crate::run::{self, Limits};
use crate::{row, rules, sql};
use colfile::bytes::bad;
use colfile::column::Value;
use std::io::{Result, Write};
use std::sync::Mutex;

pub fn answer(catalog: &Catalog, question: &str, options: &[&str], out: &mut (impl Write + Send)) -> Result<()> {
    let mut plan = sql::plan(question, catalog)?;
    if !options.contains(&"--as-written") {
        plan = rules::optimize(plan, catalog);
    }
    if options.contains(&"--explain") {
        return write!(out, "{plan}");
    }
    let fields = plan.fields();
    let analyze = options.contains(&"--analyze");
    if !analyze {
        writeln!(out, "{}", fields.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join("\t"))?;
    }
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
    if options.contains(&"--rows") {
        return row::run(&plan, catalog)?.try_for_each(|row| print(&mut row?.into_iter()));
    }
    let mut counters = vec![];
    let threads = if analyze { 1 } else { number(options, "--threads=")?.unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |n| n.get())) }; // with one thread, the times add up
    let memory = number(options, "--memory=")?.unwrap_or(1024) << 20; // in MB
    let node = run::build(&plan, catalog, Limits { threads, memory }, &mut counters)?;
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
}
~~~

<!-- file: engine/src/main.rs -->
~~~rust
//! engine DIRECTORY SQL: answers a question about the .col files in a directory.
use colfile::bytes::bad;
use engine::answer::answer;
use engine::catalog::Catalog;
use std::io::{BufWriter, Result, Write};
use std::path::Path;

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (options, words): (Vec<&str>, Vec<&str>) = args.iter().map(String::as_str).partition(|a| a.starts_with("--"));
    let [directory, question] = words[..] else { return Err(bad("usage: engine DIRECTORY SQL [--explain]    SQL from standard input, one question a line: -")) };
    let (catalog, mut out) = (Catalog::open(Path::new(directory))?, BufWriter::new(std::io::stdout()));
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

<!-- edit: engine/src/lib.rs -->
~~~rust
//! A small query engine for .col files.
~~~
~~~rust
//! A small query engine for .col files.
pub mod answer;
~~~

The new program is called `lake`:

<!-- file: lake/src/main.rs -->
~~~rust
//! lake STORE COMMAND ...: tables on object storage. STORE is a directory or s3://bucket/folder.
use colfile::bytes::bad;
use colfile::column::Type;
use engine::answer::answer;
use engine::catalog::Catalog;
use lake::store::{Store, all};
use lake::table::Table;
use std::io::{Result, Write};
use std::sync::atomic::Ordering::Relaxed;

const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... | log TABLE | files TABLE | sql QUESTION [--version=N]";

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (options, words): (Vec<&str>, Vec<&str>) = args.iter().map(String::as_str).partition(|a| a.starts_with("--"));
    let [url, command, what, rest @ ..] = &words[..] else { return Err(bad(USAGE)) };
    let store = Store::open(url)?;
    let table = Table { store: store.folder(what) };
    let done = |snapshot: lake::table::Snapshot| println!("version {}: {}, {} rows", snapshot.version, snapshot.what, snapshot.rows);
    match *command {
        "create" => done(table.create(rest.iter().map(|column| parse(column)).collect::<Result<_>>()?)?),
        "append" => done(table.append(rest.iter().map(std::fs::read).collect::<Result<_>>()?)?),
        "log" => all(&table.versions()?, |&version| table.snapshot(Some(version)))?.into_iter().for_each(done),
        "files" => {
            for file in table.files(&table.snapshot(None)?)? {
                println!("{} {:8} rows {:9} bytes", file.name, file.rows(), file.bytes);
            }
        }
        "sql" => {
            let version = options.iter().find_map(|option| option.strip_prefix("--version=")?.parse().ok());
            let mut catalog = Catalog::default();
            for name in store.list("")?.1 {
                let table = Table { store: store.folder(&name) };
                catalog.add(&name, table.readers(&table.snapshot(version)?)?)?;
            }
            let before = store.requests.load(Relaxed);
            answer(&catalog, what, &options, &mut std::io::stdout())?;
            std::io::stdout().flush()?;
            eprintln!("{before} requests to plan, {} to answer, {} kB", store.requests.load(Relaxed) - before, store.bytes.load(Relaxed) / 1000);
        }
        _ => return Err(bad(USAGE)),
    }
    Ok(())
}

fn parse(column: &str) -> Result<(String, Type)> {
    match column.split_once(':') {
        Some((name, "int")) => Ok((name.to_string(), Type::Int)),
        Some((name, "float")) => Ok((name.to_string(), Type::Float)),
        Some((name, "text")) => Ok((name.to_string(), Type::Text)),
        _ => Err(bad(format!("{column}: a column is NAME:int, NAME:float or NAME:text"))),
    }
}
~~~

And something that makes many files, like a loader that writes one every few minutes:

<!-- file: lake/src/bin/batches.rs -->
~~~rust
//! batches DIRECTORY FIRST FILES ROWS: events in many files, as if a loader wrote one now and then.
use colfile::data::{SCHEMA, events};
use colfile::file::Writer;

fn main() -> std::io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [directory, numbers @ ..] = &args[..] else { panic!("usage: batches DIRECTORY FIRST FILES ROWS") };
    let numbers: Vec<u64> = numbers.iter().map(|n| n.parse().expect("a number")).collect();
    let &[first, files, rows] = &numbers[..] else { panic!("usage: batches DIRECTORY FIRST FILES ROWS") };
    std::fs::create_dir_all(directory)?;
    for file in first..first + files {
        let mut writer = Writer::new(vec![], &SCHEMA)?.bloom("job");
        for start in (file * rows..(file + 1) * rows).step_by(100_000) {
            writer.write(&events(start..(start + 100_000).min((file + 1) * rows)))?;
        }
        std::fs::write(format!("{directory}/{file:05}.col"), writer.finish()?)?;
    }
    Ok(())
}
~~~

<!-- run: cargo build -q --release && target/release/batches data/new 0 50 20000 && target/release/lake data/lake create events job:int tenant:text kind:text type:text happened:int units:int && target/release/lake data/lake append events data/new/0000*.col && target/release/lake data/lake append events data/new/0001*.col && find data/lake/events -type f | cut -d/ -f3-4 | sort | uniq -c && cat data/lake/events/snapshots/00000003.json | cut -c1-600 -->

~~~bash
cargo build -q --release
target/release/batches data/new 0 50 20000
target/release/lake data/lake create events job:int tenant:text kind:text type:text happened:int units:int
target/release/lake data/lake append events data/new/0000*.col
target/release/lake data/lake append events data/new/0001*.col
find data/lake/events -type f | cut -d/ -f3-4 | sort | uniq -c
cat data/lake/events/snapshots/00000003.json | cut -c1-600
~~~

~~~text
$ cargo build -q --release
$ target/release/batches data/new 0 50 20000
$ target/release/lake data/lake create events job:int tenant:text kind:text type:text happened:int units:int
version 1: create, 0 rows
$ target/release/lake data/lake append events data/new/0000*.col
version 2: append 10 files, 200000 rows
$ target/release/lake data/lake append events data/new/0001*.col
version 3: append 10 files, 400000 rows
$ find data/lake/events -type f | cut -d/ -f3-4 | sort | uniq -c
     20 events/data
      2 events/manifests
      3 events/snapshots
$ cat data/lake/events/snapshots/00000003.json | cut -c1-600
{"version":3,"millis":1798436103063,"what":"append 10 files","rows":400000,"columns":[["job","Int"],["tenant","Text"],["kind","Text"],["type","Text"],["happened","Int"],["units","Int"]],"manifests":["manifests/947b7a77b2dadc9cdf7666f0a7659056.json","manifests/ec208e83b239042c0b29084db86e3547.json"]}
~~~

Two appends, two manifests, three snapshots, and twenty data files. Look into a manifest, too. Then ask something:

<!-- run: export LAG=30 && time target/release/lake data/lake sql "SELECT type, count(*) FROM events GROUP BY type" && time target/release/lake data/lake sql "SELECT count(*), sum(units) FROM events WHERE job = 777" && target/release/lake data/lake sql "SELECT count(*) FROM events" --version=2 -->

~~~bash
export LAG=30
time target/release/lake data/lake sql "SELECT type, count(*) FROM events GROUP BY type"
time target/release/lake data/lake sql "SELECT count(*), sum(units) FROM events WHERE job = 777"
target/release/lake data/lake sql "SELECT count(*) FROM events" --version=2
~~~

~~~text
$ export LAG=30
$ time target/release/lake data/lake sql "SELECT type, count(*) FROM events GROUP BY type"
type	count(*)
failed	5412
finished	127921
submitted	133334
started	133333
5 requests to plan, 20 to answer, 118 kB

real	0m0.200s
user	0m0.013s
sys	0m0.039s
$ time target/release/lake data/lake sql "SELECT count(*), sum(units) FROM events WHERE job = 777"
count(*)	sum(units)
3	7
5 requests to plan, 3 to answer, 37 kB

real	0m0.225s
user	0m0.000s
sys	0m0.026s
$ target/release/lake data/lake sql "SELECT count(*) FROM events" --version=2
count(*)
200000
3 requests to plan, 0 to answer, 8 kB
~~~

- **5 requests to plan:** list the tables, list the versions, one snapshot, and two manifests. It's the same number for 20 files and for 20,000, if they're in two manifests.
- **The second question** reads a filter and two columns of *one* file. All others are skipped by what the manifest says about `job`. A folder of files would have needed 20 more requests, just to read footers.
- **The third** asks an old version. You got that for free: nobody had deleted it.

## Break it

Let a loader die halfway, first with a folder as the table, and then with yours. `timeout` stands for the power cut:

<!-- run: mkdir -p data/folder/events && { (for file in data/new/000[2-3]*.col; do cp $file data/folder/events/; sleep 0.03; done) & sleep 0.3; kill $!; wait $! 2> /dev/null || true; } && target/release/engine data/folder "SELECT count(*) FROM events" && { LAG=100 timeout 0.25 target/release/lake data/lake append events data/new/000[2-3]*.col || echo "killed"; } && find data/lake/events/data -type f | wc -l && target/release/lake data/lake sql "SELECT count(*) FROM events" && rm -r data/folder -->

~~~bash
mkdir -p data/folder/events
(for file in data/new/000[2-3]*.col; do cp $file data/folder/events/; sleep 0.03; done) & sleep 0.3; kill $!; wait $! 2> /dev/null || true
target/release/engine data/folder "SELECT count(*) FROM events"
LAG=100 timeout 0.25 target/release/lake data/lake append events data/new/000[2-3]*.col || echo "killed"
find data/lake/events/data -type f | wc -l
target/release/lake data/lake sql "SELECT count(*) FROM events"
rm -r data/folder
~~~

~~~text
$ mkdir -p data/folder/events
$ (for file in data/new/000[2-3]*.col; do cp $file data/folder/events/; sleep 0.03; done) & sleep 0.3; kill $!; wait $! 2> /dev/null || true
$ target/release/engine data/folder "SELECT count(*) FROM events"
count(*)
180000
$ LAG=100 timeout 0.25 target/release/lake data/lake append events data/new/000[2-3]*.col || echo "killed"
killed
$ find data/lake/events/data -type f | wc -l
20
$ target/release/lake data/lake sql "SELECT count(*) FROM events"
count(*)
400000
5 requests to plan, 0 to answer, 17 kB
$ rm -r data/folder
~~~

The folder answers without shame, with a number that was never right at any moment. The lake says 400,000, as before. 20 more files have arrived in its store, but nobody has put them on the list. You have to start the append again, and that's all. (The 20 orphans stay for now. In lesson 05 you'll find them.)

## Check it

<!-- run: target/release/lake data/lake append events data/new/0002*.col data/new/0003*.col && target/release/lake data/lake log events && printf '%s\n' 'import json, glob' 'sizes = {kind: sum(len(open(name, "rb").read()) for name in glob.glob(f"data/lake/events/{kind}/*")) for kind in ("snapshots", "manifests", "data")}' 'print(sizes, f"{(sizes['\''snapshots'\''] + sizes['\''manifests'\'']) / sizes['\''data'\'']:.1%} of the data")' | (python3 -) -->

~~~bash
target/release/lake data/lake append events data/new/0002*.col data/new/0003*.col
target/release/lake data/lake log events
python3 - <<'E'
import json, glob
sizes = {kind: sum(len(open(name, "rb").read()) for name in glob.glob(f"data/lake/events/{kind}/*")) for kind in ("snapshots", "manifests", "data")}
print(sizes, f"{(sizes['snapshots'] + sizes['manifests']) / sizes['data']:.1%} of the data")
E
~~~

~~~text
$ target/release/lake data/lake append events data/new/0002*.col data/new/0003*.col
version 4: append 20 files, 800000 rows
$ target/release/lake data/lake log events
version 1: create, 0 rows
version 2: append 10 files, 200000 rows
version 3: append 10 files, 400000 rows
version 4: append 20 files, 800000 rows
$ python3 - <<'E'
import json, glob
sizes = {kind: sum(len(open(name, "rb").read()) for name in glob.glob(f"data/lake/events/{kind}/*")) for kind in ("snapshots", "manifests", "data")}
print(sizes, f"{(sizes['snapshots'] + sizes['manifests']) / sizes['data']:.1%} of the data")
E
{'snapshots': 1087, 'manifests': 34915, 'data': 4536352} 0.8% of the data
~~~

Is that a lot? These files are tiny, with 20,000 rows each. The description of a file is as long for 20,000 rows as for 100,000. So for real files it's far below one percent. Iceberg is more careful than we are: it keeps one lowest and highest value for each column and *file*, not for each row group. What does its reader have to ask for, that ours doesn't?

**Explain it:** Why's a folder not a table? Which single write makes 20 files visible? What does a reader see that started before that write? Why two levels of lists? What is safe to say about a bound that you can't write down?

**Read.** The first half of the [Iceberg table specification](https://iceberg.apache.org/spec/), up to and including *Manifest Lists*. Find the four kinds of files that you have, and the names that they have there.

One writer at a time works well now. [Lesson 03](03-two-writers-at-once.md) starts two.
