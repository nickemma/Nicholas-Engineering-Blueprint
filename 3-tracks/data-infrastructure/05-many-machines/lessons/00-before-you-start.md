# 00 Before you start

Your engine uses all cores of one machine. What if that's not enough? Then you need more machines, and with them come new problems. They don't share memory. Rows must travel between them. One of them is always slower than the others, and from time to time one dies in the middle of the work.

In this module you'll spread a question over several machines: about 850 lines of Rust around the engine that you already have. It's the same design that Spark uses: a coordinator cuts the plan into *stages*, workers do *tasks*, and rows are *shuffled* between the stages. At the end you'll measure whether all this is worth it, and when it isn't.

You need [Tables on object storage](../../04-tables-on-object-storage/README.md): this module goes on in the same lab.

**What's a machine here?** A process with one thread. It has its own memory, and it talks to the others over TCP, as if they were far away. You'll start up to eight on your laptop, and kill some of them. Two things are different from real machines: the network is much faster here, and all processes share one disk and one way to memory. Lesson 05 comes back to both.

## Set up the lab

<!-- continue: ../../04-tables-on-object-storage -->

~~~bash
export blueprint=$(pwd)   # in your clone of the Blueprint
cd ~/table-lab
~~~

A new crate:

<!-- edit: Cargo.toml -->
~~~toml
members = ["colfile", "engine", "lake"]
~~~
~~~toml
members = ["colfile", "engine", "lake", "cluster"]
~~~

<!-- file: cluster/Cargo.toml -->
~~~toml
[package]
name = "cluster"
version = "0.1.0"
edition = "2024"

[dependencies]
colfile = { path = "../colfile" }
engine = { path = "../engine" }
postcard = { version = "1", features = ["use-std"] }  # messages as few bytes, and floats exactly
serde = { version = "1", features = ["derive"] }

[lints]
workspace = true
~~~

<!-- file: cluster/src/lib.rs -->
~~~rust
//! One question, many machines.
~~~

**postcard** turns Rust values into bytes and back. JSON would do that, too, but it can't write every float. You met that in the last module.

## Four small changes to what you have

A plan has to travel to other machines, so it needs `Serialize`, and everything in it does, too. One command adds that to all the types at the top of `plan.rs`:

<!-- edit: engine/Cargo.toml -->
~~~toml
colfile = { path = "../colfile" }
~~~
~~~toml
colfile = { path = "../colfile" }
serde = { version = "1", features = ["derive"] }
~~~

<!-- run: sed -i -E '1,/^impl Expr/ s/^#\[derive\((.*)\)\]/#[derive(\1, Serialize, Deserialize)]/' engine/src/plan.rs && sed -i 's/^use colfile::column::{Type, Value};/&\nuse serde::{Deserialize, Serialize};/' engine/src/plan.rs && grep -c 'Serialize, Deserialize)' engine/src/plan.rs -->

~~~bash
sed -i -E '1,/^impl Expr/ s/^#\[derive\((.*)\)\]/#[derive(\1, Serialize, Deserialize)]/' engine/src/plan.rs
sed -i 's/^use colfile::column::{Type, Value};/&\nuse serde::{Deserialize, Serialize};/' engine/src/plan.rs
grep -c 'Serialize, Deserialize)' engine/src/plan.rs
~~~

~~~text
$ sed -i -E '1,/^impl Expr/ s/^#\[derive\((.*)\)\]/#[derive(\1, Serialize, Deserialize)]/' engine/src/plan.rs
$ sed -i 's/^use colfile::column::{Type, Value};/&\nuse serde::{Deserialize, Serialize};/' engine/src/plan.rs
$ grep -c 'Serialize, Deserialize)' engine/src/plan.rs
8
~~~

The coordinator must know which files a table has, and not only what's in them. So that comes out of `Catalog::open` into a function of its own:

<!-- edit: engine/src/catalog.rs -->
~~~rust
use std::path::Path;
~~~
~~~rust
use std::path::{Path, PathBuf};
~~~

<!-- edit: engine/src/catalog.rs -->
~~~rust
    pub files: Vec<Reader>,
~~~
~~~rust
    pub files: Vec<Reader>,
}

/// The .col files of each table in a directory.
pub fn files(directory: &Path) -> Result<BTreeMap<String, Vec<PathBuf>>> {
    let is_col = |path: &Path| path.extension().is_some_and(|e| e == "col");
    let mut tables = BTreeMap::new();
    for entry in std::fs::read_dir(directory)? {
        let path = entry?.path();
        let name = path.file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
        let mut files = if path.is_dir() { std::fs::read_dir(&path)?.map(|entry| Ok(entry?.path())).collect::<Result<_>>()? } else { vec![path] };
        files.retain(|path| is_col(path));
        files.sort();
        if !files.is_empty() {
            tables.insert(name, files);
        }
    }
    Ok(tables)
~~~

<!-- edit: engine/src/catalog.rs -->
~~~rust
        for entry in std::fs::read_dir(directory)? {
            let path = entry?.path();
            let name = path.file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
            let is_col = |path: &Path| path.extension().is_some_and(|e| e == "col");
            let open = |path: &Path| Reader::open(File::open(path)?).map_err(|e| bad(format!("{}: {e}", path.display())));
            if is_col(&path) {
                catalog.add(&name, vec![open(&path)?])?;
            } else if path.is_dir() {
                let mut files: Vec<_> = std::fs::read_dir(&path)?.map(|entry| Ok(entry?.path())).collect::<Result<_>>()?;
                files.retain(|path| is_col(path));
                files.sort();
                if !files.is_empty() {
                    catalog.add(&name, files.iter().map(|path| open(path)).collect::<Result<_>>()?)?;
                }
            }
~~~
~~~rust
        let open = |path: &PathBuf| Reader::open(File::open(path)?).map_err(|e| bad(format!("{}: {e}", path.display())));
        for (name, paths) in files(directory)? {
            catalog.add(&name, paths.iter().map(open).collect::<Result<_>>()?)?;
~~~

Printing an answer moves out of `answer`, too:

<!-- edit: engine/src/answer.rs -->
~~~rust
use crate::plan::Kind;
~~~
~~~rust
use crate::plan::{Field, Kind};
~~~

<!-- edit: engine/src/answer.rs -->
~~~rust
use std::sync::Mutex;
~~~
~~~rust
use std::sync::Mutex;

/// One row as text. Used by everyone who prints an answer.
pub fn line(fields: &[Field], row: impl Iterator<Item = Value>) -> String {
    let cells = row.zip(fields).map(|(value, field)| match (value, field.kind) {
        (Value::Null, _) => "NULL".to_string(),
        (Value::Int(v), Kind::Bool) => (v == 1).to_string(),
        (Value::Int(v), _) => v.to_string(),
        (Value::Float(v), _) => format!("{v:?}"),
        (Value::Text(v), _) => v,
    });
    cells.collect::<Vec<_>>().join("\t")
}

/// The names of the columns, as the first line of an answer.
pub fn names(fields: &[Field]) -> String {
    fields.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join("\t")
}
~~~

<!-- edit: engine/src/answer.rs -->
~~~rust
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
~~~
~~~rust
        writeln!(out, "{}", names(&fields))?;
    }
    let mut print = |row: &mut dyn Iterator<Item = Value>| writeln!(out, "{}", line(&fields, row));
~~~

<!-- edit: engine/src/answer.rs -->
~~~rust
fn number(options: &[&str], name: &str) -> Result<Option<usize>> {
~~~
~~~rust
pub fn number(options: &[&str], name: &str) -> Result<Option<usize>> {
~~~

And two small doors are opened: a file without a name for the spilled rows, and the footer of a file that's still being written.

<!-- edit: engine/src/spill.rs -->
~~~rust
fn nameless() -> Result<File> {
~~~
~~~rust
pub fn nameless() -> Result<File> {
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
    }

    /// Without this, it's not a file that anybody can open.
~~~
~~~rust
    }

    /// What's been written so far.
    pub fn footer(&self) -> &Footer {
        &self.footer
    }

    /// Without this, it's not a file that anybody can open.
~~~

At last, `compare.py` learns to ask another program:

<!-- edit: py/compare.py -->
~~~python
ENGINE, QUESTIONS = "target/release/", 60
~~~
~~~python
ENGINE, QUESTIONS = "target/release/", 60
PROGRAM = os.environ.get("PROGRAM", "engine")  # or cluster
~~~

<!-- edit: py/compare.py -->
~~~python
        out = subprocess.run([ENGINE + "engine", folder, "-", *options], input="\n".join(q for q, _ in asked), capture_output=True, text=True)
~~~
~~~python
        out = subprocess.run([ENGINE + PROGRAM, folder, "-", *options], input="\n".join(q for q, _ in asked), capture_output=True, text=True)
~~~

<!-- run: cargo build -q --release && uv run -q python py/compare.py 20 && ls data/shop/events.col data/tiny/events.col -->

~~~bash
cargo build -q --release
uv run -q python py/compare.py 20
ls data/shop/events.col data/tiny/events.col
~~~

~~~text
$ cargo build -q --release
warning: unused dependency `engine`
 --> cluster/Cargo.toml:8:1
  |
8 | engine = { path = "../engine" }
  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  |
  = note: `cargo::unused_dependencies` is set to `warn` by default
help: consider removing the dependency on `engine`
warning: unused dependency `postcard`
 --> cluster/Cargo.toml:9:1
  |
9 | postcard = { version = "1", features = ["use-std"] }  # messages as few bytes, and floats exactly
  | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  |
help: consider removing the dependency on `postcard`
$ uv run -q python py/compare.py 20
1200 questions, all answers the same
$ ls data/shop/events.col data/tiny/events.col
data/shop/events.col
data/tiny/events.col
~~~

Nothing has changed for the engine. If `data/shop` or `data/tiny` is missing, [the engine's lesson 00](../../03-a-query-engine/lessons/00-before-you-start.md) makes them.

**If your engine has more than ours.** The gate of [module 03](../../03-a-query-engine/README.md) asked for `count(DISTINCT x)`, and you may have added a field to `Call`. Then the compiler will ask for it in lesson 01, where new calls are made: there, it's never distinct. What a distinct count needs on many machines is one of the [exercises](../exercises.md).

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. The rows of each answer should match ours. Times won't, and neither will the last digits of sums of floats: ours come from an 8-core AMD Ryzen 7 PRO 5850U laptop with 16 threads, under WSL.

[Lesson 01](01-cut-a-plan-into-stages.md) starts with the first question: what can each machine do on its own?
