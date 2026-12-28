//! The gate's own tests. run.sh puts them into a copy of your workspace.
use colfile::column::{Cell, Column, Texts, Type, Value, Values};
use colfile::data::mix;
use colfile::file::{Reader, Writer};
use std::alloc::{GlobalAlloc, Layout, System};
use std::panic::{AssertUnwindSafe, catch_unwind};

/// Refuses to give out more than 256 MB at once.
struct Limited;

unsafe impl GlobalAlloc for Limited {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.size() > 256 << 20 { std::ptr::null_mut() } else { unsafe { System.alloc(layout) } }
    }
    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        unsafe { System.dealloc(at, layout) }
    }
}

#[global_allocator]
static MEMORY: Limited = Limited;

struct Dice(u64);

impl Dice {
    fn new(more: u64) -> Dice {
        Dice(mix(std::env::var("GATE_SEED").unwrap().parse::<u64>().unwrap() * 1_000_003 + more))
    }
    fn roll(&mut self, sides: u64) -> u64 {
        self.0 = self.0.wrapping_add(1);
        mix(self.0) % sides
    }
    fn any(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(1);
        mix(self.0)
    }
}

const NASTY: [f64; 12] =
    [0.0, -0.0, f64::NAN, -f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 0.1 + 0.2, 1e300, 5e-324, 9007199254740993.0, -1.005, 1.7976931348623157e308];

fn floats(dice: &mut Dice, n: usize) -> Vec<f64> {
    let digits = [1.0, 10.0, 100.0, 1_000.0, 10_000.0][dice.roll(5) as usize];
    let way = dice.roll(4);
    (0..n).map(|_| match way {
        0 => f64::from_bits(dice.any()),
        1 if dice.roll(20) == 0 => NASTY[dice.roll(12) as usize],
        _ => (dice.roll(2_000_000) as f64 - 1_000_000.0) / digits,
    }).collect()
}

fn random(dice: &mut Dice, kind: Type, n: usize) -> Column {
    let values = match kind {
        Type::Int => {
            let (most, step) = ([1, 9, 5_000, 1 << 40, u64::MAX][dice.roll(5) as usize], dice.roll(3) as i64 * 1_000);
            Values::Int((0..n).map(|i| if dice.roll(3) == 0 { 7 } else { (dice.roll(most) as i64).wrapping_add(i as i64 * step) }).collect())
        }
        Type::Float => Values::Float(floats(dice, n)),
        Type::Text => {
            let most = [1, 5, 1 << 40][dice.roll(3) as usize];
            let long = "https://jobs.example/über/eine/lange/Adresse/".repeat(dice.roll(2) as usize);
            Values::Text((0..n).map(|_| format!("{long}{}", dice.roll(most))).collect::<Vec<_>>().iter().map(String::as_str).collect::<Texts>())
        }
    };
    let gaps = dice.roll(3);
    let valid: Vec<bool> = (0..n).map(|_| gaps == 0 || dice.roll(4) > 0).collect();
    let values = match values {
        Values::Int(v) => Values::Int(v.iter().zip(&valid).map(|(&v, &ok)| if ok { v } else { 0 }).collect()),
        Values::Float(v) => Values::Float(v.iter().zip(&valid).map(|(&v, &ok)| if ok { v } else { 0.0 }).collect()),
        Values::Text(v) => Values::Text(v.iter().zip(&valid).map(|(v, &ok)| if ok { v } else { "" }).collect()),
    };
    Column { values, valid: Some(valid) }.tidy()
}

const KINDS: [Type; 6] = [Type::Int, Type::Float, Type::Text, Type::Float, Type::Int, Type::Text];
const NAMES: [&str; 6] = ["a", "b", "c", "d", "e", "f"];

fn file(columns: &[Vec<Column>], bloom: bool) -> Vec<u8> {
    let schema: Vec<_> = NAMES.into_iter().zip(columns[0].iter().map(Column::kind)).collect();
    let mut writer = Writer::new(vec![], &schema).unwrap();
    if bloom {
        writer = NAMES.into_iter().fold(writer, |writer, name| writer.bloom(name));
    }
    columns.iter().for_each(|group| writer.write(group).unwrap());
    writer.finish().unwrap()
}

/// One line for each column of each group. Floats as bits, because NaN isn't equal to itself.
fn dump<'a>(columns: impl Iterator<Item = &'a Column>) -> String {
    let cell = |cell: Cell| match cell {
        Cell::Null => "-".to_string(),
        Cell::Int(v) => v.to_string(),
        Cell::Float(v) => format!("{:016x}", v.to_bits()),
        Cell::Text(t) => format!("'{t}'"),
    };
    columns.map(|c| (0..c.len()).map(|i| cell(c.get(i))).collect::<Vec<_>>().join(" ") + "\n").collect()
}

fn read_all(reader: &Reader) -> Vec<Column> {
    let columns = reader.footer.schema.len();
    (0..reader.footer.groups.len()).flat_map(|g| (0..columns).map(move |c| (g, c))).map(|(g, c)| reader.read(g, c).unwrap()).collect()
}

#[test]
fn every_bit_comes_back() {
    for round in 0..300 {
        let dice = &mut Dice::new(round);
        let n = [0, 1, 2, 9, 700][dice.roll(5) as usize];
        let groups: Vec<Vec<Column>> = (0..2).map(|_| KINDS.map(|kind| random(dice, kind, n)).to_vec()).collect();
        let reader = Reader::open(file(&groups, false)).unwrap();
        assert_eq!(dump(read_all(&reader).iter()), dump(groups.iter().flatten()), "round {round}");
    }
}

#[test]
fn few_decimals_are_small() {
    let dice = &mut Dice::new(1);
    for (decimals, digits) in [1.0, 10.0, 100.0, 1_000.0, 10_000.0].into_iter().enumerate() {
        let column = Column::new(Values::Float((0..100_000).map(|_| dice.roll(1_000 * digits as u64) as f64 / digits).collect()));
        let size = file(&[vec![column]], false).len();
        assert!(size < 320_000, "100000 amounts below 1000 with {decimals} decimals take {size} bytes");
    }
}

#[test]
fn nothing_is_skipped_wrongly() {
    for round in 0..150 {
        let dice = &mut Dice::new(10_000 + round);
        let columns = KINDS.map(|kind| random(dice, kind, 60)).to_vec();
        let reader = Reader::open(file(std::slice::from_ref(&columns), true)).unwrap();
        for (c, column) in columns.iter().enumerate() {
            for value in (0..60).map(|i| Value::from(column.get(i))).filter(|v| *v != Value::Null) {
                let twin = if matches!(value, Value::Float(v) if v == 0.0) { Value::Float(-0.0) } else { value.clone() };
                let zero = if matches!(value, Value::Float(v) if v == 0.0) { Value::Float(0.0) } else { value };
                for value in [twin, zero] {
                    assert!(reader.may_have(0, c, Some(&value), Some(&value)), "the bounds hide {value:?}");
                    assert!(reader.may_equal(0, c, &value).unwrap(), "the Bloom filter hides {value:?}");
                }
            }
        }
    }
}

/// Puts new bytes into a chunk or the footer, and right checksums over them.
fn hostile(dice: &mut Dice, good: &[u8], reader: &Reader) -> Vec<u8> {
    let mut bytes = good.to_vec();
    let end = bytes.len() - 12;
    let footer = end - u32::from_le_bytes(bytes[end..end + 4].try_into().unwrap()) as usize;
    let what = dice.roll(1 << 30) as usize;
    let mut damage = |bytes: &mut [u8]| {
        for _ in 0..=dice.roll(3) {
            let at = if dice.roll(2) == 0 { dice.roll(bytes.len().min(40) as u64) } else { dice.roll(bytes.len() as u64) } as usize;
            let new = match dice.roll(8) {
                0 => vec![0xFF; 4],
                1 => vec![0xFF; 8],
                2 => vec![57 + dice.roll(8) as u8],
                3 => vec![0, 0, 0, 0x80],
                _ => vec![[0, 1, 2, 3, 4, 5, 6, 0xFF, dice.roll(256) as u8][dice.roll(9) as usize]],
            };
            bytes[at..].iter_mut().zip(new).for_each(|(old, new)| *old = new);
        }
    };
    if what.is_multiple_of(4) {
        damage(&mut bytes[footer..end]);
    } else {
        let chunks: Vec<_> = reader.footer.groups.iter().flat_map(|g| &g.chunks).collect();
        let chunk = chunks[what / 4 % chunks.len()];
        let place = [&chunk.offset.to_le_bytes()[..], &chunk.length.to_le_bytes(), &chunk.crc.to_le_bytes()].concat();
        let found = footer + bytes[footer..end].windows(16).position(|w| w == place).expect("offset, length and CRC in the footer");
        let chunk = chunk.offset as usize..chunk.offset as usize + chunk.length as usize;
        damage(&mut bytes[chunk.clone()]);
        let crc = crc32fast::hash(&bytes[chunk]).to_le_bytes();
        bytes[found + 12..found + 16].copy_from_slice(&crc);
    }
    let crc = crc32fast::hash(&bytes[footer..end]).to_le_bytes();
    bytes[end + 4..end + 8].copy_from_slice(&crc);
    bytes
}

#[test]
fn hostile_files_do_no_harm() {
    let (mut errors, mut fine) = (0, 0);
    for round in 0..60 {
        let dice = &mut Dice::new(20_000 + round);
        let groups: Vec<Vec<Column>> = (0..2).map(|_| KINDS.map(|kind| random(dice, kind, 90)).to_vec()).collect();
        let good = file(&groups, true);
        let reader = Reader::open(good.clone()).unwrap();
        for _ in 0..500 {
            let bad = hostile(dice, &good, &reader);
            let read = catch_unwind(AssertUnwindSafe(|| {
                let Ok(reader) = Reader::open(bad) else { return false };
                let mut all = true;
                for (g, group) in reader.footer.groups.iter().enumerate() {
                    for c in 0..reader.footer.schema.len() {
                        all &= reader.read(g, c).is_ok_and(|column| {
                            assert_eq!(column.len(), group.rows as usize, "a column of another length");
                            dump([&column].into_iter());
                            true
                        });
                    }
                }
                all
            }));
            match read {
                Ok(true) => fine += 1,
                Ok(false) => errors += 1,
                Err(_) => panic!("a hostile file crashed the reader"),
            }
        }
    }
    assert!(errors > 5_000 && fine > 500, "{errors} errors and {fine} readable files: the test is blind");
}

#[test]
fn old_files_are_still_read() {
    let old = std::env::var("GATE_FILES").unwrap() + "/old";
    let reader = Reader::open(std::fs::File::open(format!("{old}.col")).unwrap()).unwrap();
    assert_eq!(dump(read_all(&reader).iter()), std::fs::read_to_string(format!("{old}.txt")).unwrap());
}

/// Not a check, but a file for the two readers in Python.
#[test]
fn write_a_new_file() {
    let (path, dice) = (std::env::var("GATE_FILES").unwrap() + "/new", &mut Dice::new(2));
    let groups: Vec<Vec<Column>> = (0..12).map(|i| KINDS.map(|kind| random(dice, kind, [0, 1, 50, 900][i % 4])).to_vec()).collect();
    std::fs::write(format!("{path}.col"), file(&groups, true)).unwrap();
    std::fs::write(format!("{path}.txt"), dump(groups.iter().flatten())).unwrap();
}
