//! reads DIRECTORY ROWS: which file each job has read. Three in five read the same one.
use colfile::column::{Column, Texts, Type, Values};
use colfile::data::mix;
use colfile::file::Writer;
use std::fs::File;
use std::io::{BufWriter, Result};
use std::ops::Range;

const GROUP: u64 = 100_000;

fn write(path: String, schema: &[(&str, Type)], rows: u64, columns: impl Fn(Range<u64>) -> Vec<Column>) -> Result<()> {
    let mut writer = Writer::new(BufWriter::new(File::create(path)?), schema)?;
    (0..rows).step_by(GROUP as usize).try_for_each(|start| writer.write(&columns(start..rows.min(start + GROUP))))?;
    writer.finish().map(drop)
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [directory, rows] = &args[..] else { panic!("usage: reads DIRECTORY ROWS") };
    let rows: u64 = rows.parse().expect("a number");
    let files = rows / 6;
    let ints = |rows: Range<u64>, value: &dyn Fn(u64) -> u64| Column::new(Values::Int(rows.map(|row| value(row) as i64).collect()));
    let file = |row: u64| if mix(row) % 5 < 3 { 7 } else { mix(row + 1) % files };
    std::fs::create_dir_all(directory)?;
    write(format!("{directory}/reads.col"), &[("job", Type::Int), ("file", Type::Int), ("ms", Type::Int)], rows, |range| {
        vec![ints(range.clone(), &|row| row), ints(range.clone(), &file), ints(range, &|row| 1 + mix(row + 2) % 900)]
    })?;
    write(format!("{directory}/files.col"), &[("file", Type::Int), ("owner", Type::Text), ("kb", Type::Int)], files, |range| {
        let owner = range.clone().map(|file| ["build", "data", "web", "mobile", "search"][mix(file) as usize % 5]).collect::<Texts>();
        vec![ints(range.clone(), &|file| file), Column::new(Values::Text(owner)), ints(range, &|file| 1 + mix(file + 3) % 5_000)]
    })
}
