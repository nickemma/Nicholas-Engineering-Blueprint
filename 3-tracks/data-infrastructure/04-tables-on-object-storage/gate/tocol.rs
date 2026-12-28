//! Reads rows as text, one a line with tabs between, and writes them as a .col file. tocol FILE NAME:TYPE...
//! `\N` is a value that isn't known. The gate puts this into a copy of your lab.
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
    for rows in rows.chunks(500) {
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
