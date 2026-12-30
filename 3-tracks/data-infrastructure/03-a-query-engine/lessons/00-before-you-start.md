# 00 Before you start

You have files that answer some questions almost without reading. But who decides what to read? So far, you do, with a program for each question. A customer's analyst writes one line of SQL instead, and a **query engine** turns it into the same careful work.

You'll build one, in Rust: about 1,500 lines that take SQL and answer it from your `.col` files. It joins, groups and sorts 10 million rows in about half a second, on all cores, and in less memory than the data needs. At every step, random questions go to your engine and to DuckDB, and the answers must be the same.

You need [Columnar storage](../../02-columnar-storage/README.md): this module goes on in the same lab. If SQL joins or groups aren't clear to you, read [lesson 01 of the pipeline module](../../01-a-pipeline-that-people-rely-on/lessons/01-ask-the-events-a-question.md) first.

## Set up the lab

<!-- continue: ../../02-columnar-storage -->

~~~bash
export blueprint=$(pwd)   # in your clone of the Blueprint
cd ~/table-lab
~~~

The engine is a new crate in the workspace:

<!-- edit: Cargo.toml -->
~~~toml
members = ["colfile"]
~~~
~~~toml
members = ["colfile", "engine"]
~~~

<!-- file: engine/Cargo.toml -->
~~~toml
[package]
name = "engine"
version = "0.1.0"
edition = "2024"

[dependencies]
colfile = { path = "../colfile" }

[lints]
workspace = true
~~~

<!-- file: engine/src/lib.rs -->
~~~rust
//! A small query engine for .col files.
~~~

## Tables to ask about

The events alone are boring. This program adds customers and prices. It also makes small random tables, full of repeated and unknown values, for the tests. Create `engine/src/bin/tables.rs`:

<!-- file: engine/src/bin/tables.rs -->
~~~rust
//! Makes tables. tables DIRECTORY story ROWS | tables DIRECTORY random SEED
use colfile::column::{Column, Texts, Type, Values};
use colfile::data::{SCHEMA, TENANTS, events, mix};
use colfile::file::Writer;
use std::fs::File;
use std::io::{BufWriter, Result};

fn write(directory: &str, name: &str, schema: &[(&str, Type)], groups: impl Iterator<Item = Vec<Column>>) -> Result<()> {
    let mut writer = Writer::new(BufWriter::new(File::create(format!("{directory}/{name}.col"))?), schema)?;
    groups.into_iter().try_for_each(|group| writer.write(&group))?;
    writer.finish().map(drop)
}

fn texts(cells: impl Iterator<Item = String>) -> Column {
    Column::new(Values::Text(cells.collect::<Vec<_>>().iter().map(String::as_str).collect::<Texts>()))
}

/// The events of module 02, their customers, and what each kind of job costs.
fn story(directory: &str, rows: u64) -> Result<()> {
    write(directory, "events", &SCHEMA, (0..rows).step_by(100_000).map(|start| events(start..rows.min(start + 100_000))))?;
    let countries = ["CA", "CA", "US", "US", "US", "DE", "FR", "NG", "JP", "BR"];
    let tenants = vec![
        texts((0..TENANTS).map(|t| format!("tenant-{t:03}"))),
        texts((0..TENANTS).map(|t| countries[mix(t) as usize % 10].to_string())),
        Column::ints((0..TENANTS).map(|t| (!mix(t + 7).is_multiple_of(4)).then_some(1 + mix(t) as i64 % 40))),
    ];
    write(directory, "tenants", &[("tenant", Type::Text), ("country", Type::Text), ("seats", Type::Int)], [tenants].into_iter())?;
    let prices = vec![texts(["checksum", "compress", "sort"].map(String::from).into_iter()), Column::new(Values::Float(vec![0.04, 0.09, 0.125]))];
    write(directory, "prices", &[("kind", Type::Text), ("price", Type::Float)], [prices].into_iter())
}

/// Three small tables full of repeated and unknown values.
fn random(directory: &str, seed: u64) -> Result<()> {
    for table in 0..3 {
        let dice = |row: u64, column: u64, sides: u64| mix(mix(seed * 1_000 + table) + row * 10 + column) % sides;
        let (groups, most) = ([0, 1, 2, 2, 3, 3, 3, 3][dice(0, 7, 8) as usize], [3, 30, 60][dice(0, 8, 3) as usize]);
        let known = |row: u64, column: u64| dice(row, column + 4, 6) > 0;
        let part = |group: u64| {
            let rows = || (0..dice(group, 9, most + 1)).map(move |i| group * 100 + i);
            let column = |values: Values, c: u64| Column { values, valid: Some(rows().map(|r| known(r, c)).collect()) }.tidy();
            let word = |r: u64| if known(r, 3) { ["", "a", "ab", "b", "ä"][dice(r, 3, 5) as usize] } else { "" };
            vec![
                Column::ints(rows().map(|r| Some(r as i64))),
                column(Values::Int(rows().map(|r| if known(r, 1) { dice(r, 1, 7) as i64 - 3 } else { 0 }).collect()), 1),
                column(Values::Float(rows().map(|r| if known(r, 2) { [0.0, -0.0, 0.5, 1.0, -2.0, 1e15][dice(r, 2, 6) as usize] } else { 0.0 }).collect()), 2),
                column(Values::Text(rows().map(word).collect()), 3),
            ]
        };
        write(directory, &format!("t{table}"), &[("id", Type::Int), ("n", Type::Int), ("x", Type::Float), ("s", Type::Text)], (0..groups).map(part))?;
    }
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [directory, what, number] = &args[..] else { panic!("usage: tables DIRECTORY story ROWS | tables DIRECTORY random SEED") };
    let number = number.parse().expect("a number");
    std::fs::create_dir_all(directory)?;
    if what == "random" { random(directory, number) } else { story(directory, number) }
}
~~~

<!-- run: cargo build -q --release && target/release/tables data/shop story 10000000 && target/release/tables data/tiny story 30000 && ls -l data/shop | awk 'NR > 1 { print $5, $9 }' -->

~~~bash
cargo build -q --release
target/release/tables data/shop story 10000000
target/release/tables data/tiny story 30000
ls -l data/shop | awk 'NR > 1 { print $5, $9 }'
~~~

~~~text
$ cargo build -q --release
$ target/release/tables data/shop story 10000000
$ target/release/tables data/tiny story 30000
$ ls -l data/shop | awk 'NR > 1 { print $5, $9 }'
51699201 events.col
186 prices.col
2475 tenants.col
~~~

`data/shop` is for measuring, and `data/tiny` for looking.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. The rows that come out should match ours. Times won't: ours come from an 8-core AMD Ryzen 7 PRO 5850U laptop with 16 threads, under WSL.
