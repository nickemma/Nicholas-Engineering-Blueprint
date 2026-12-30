# 03 One key with most of the rows

## The problem

A hash spreads *keys* evenly. It doesn't spread *rows* evenly. If three in five jobs read the same file, then all of those reads go into the same part, and one task gets them all. The other tasks are done after a second, and everybody waits for one machine. That's **skew**, and it's the most common reason why a job on 100 machines takes as long as on five.

It's rarely a mistake in the data. There's always one huge customer, one shared library, or one empty value that means "nothing".

## The mental model

- **A stage takes as long as its longest task.** Look at the longest one, and not at the average.
- **More parts don't help.** Whether you cut into 8 or 8,000, one key is always in one part.
- **Groups don't mind.** Each task sends one row for the big key, however many it had. The partial aggregate has already made it small.
- **Joins do mind.** Every row of the left side has to meet its partner.
- **But only the partner must be there, not the other rows of the left side.** So a large part can be shared by several tasks. Each takes some of its left rows, and *all* of its right ones. The right side travels more than once, and that's the price.
- **You only know when it's too late to plan, and just in time to change it.** Nobody can guess the skew. But when the first stage is done, the coordinator has the footers, and they say exactly how many rows are in each part.

## The pattern

Measure between the stages, and decide then. Split the side that's large, and copy the side that's small.

## Build it

### Step 1. Data with a favourite

Which file did each job read, and who owns it? File number 7 is in 60 percent of all rows.

<!-- file: cluster/src/bin/reads.rs -->
~~~rust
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
~~~

<!-- run: cargo build -q --release && target/release/reads data/reads 12000000 && target/release/engine data/reads "SELECT file, count(*) FROM reads GROUP BY file ORDER BY 2 DESC LIMIT 2" && question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1" && target/release/cluster data/reads "$question" --local=4 --analyze -->

~~~bash
cargo build -q --release
target/release/reads data/reads 12000000
target/release/engine data/reads "SELECT file, count(*) FROM reads GROUP BY file ORDER BY 2 DESC LIMIT 2"
question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1"
target/release/cluster data/reads "$question" --local=4 --analyze
~~~

~~~text
$ cargo build -q --release
$ target/release/reads data/reads 12000000
$ target/release/engine data/reads "SELECT file, count(*) FROM reads GROUP BY file ORDER BY 2 DESC LIMIT 2"
file	count(*)
7	7199122
1394944	13
$ question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1"
$ target/release/cluster data/reads "$question" --local=4 --analyze
stage   tasks       ms  longest       rows      kB out
    0      16      252       76   12000000     30096.3
    1      16      151       56    2000000      5515.8
    2       8     1235     1235         40         1.4
    3       8        6        5          5         0.2
    4       1        2        2          5         0.1
~~~

Look at stage 2. `longest` is nearly the time of the whole stage. One task worked, and three workers watched.

Is it better with more parts?

<!-- run: question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1" && for parts in 8 32 128; do echo "$parts parts:$(target/release/cluster data/reads "$question" --local=4 --parts=$parts --analyze | sed -n 4p)"; done -->

~~~bash
question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1"
for parts in 8 32 128; do echo "$parts parts:$(target/release/cluster data/reads "$question" --local=4 --parts=$parts --analyze | sed -n 4p)"; done
~~~

~~~text
$ question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1"
$ for parts in 8 32 128; do echo "$parts parts:$(target/release/cluster data/reads "$question" --local=4 --parts=$parts --analyze | sed -n 4p)"; done
8 parts:    2       8     1202     1202         40         1.4
32 parts:    2      32      944      712        160         7.3
128 parts:    2     128     1219      584        640        29.3
~~~

Only a little. With 32 parts, the favourite has fewer neighbours in its part, so that part is smaller. But the favourite itself can't be cut. After that, only the number of tiny tasks grows, and the stage gets slower again.

### Step 2. Split it

A stage says which of its tables may be split. That's the left side of its join, if it came through a shuffle:

<!-- edit: cluster/src/stages.rs -->
~~~rust
    pub parts: usize,   // with 1, everybody who reads this gets all of it
~~~
~~~rust
    pub parts: usize,   // with 1, everybody who reads this gets all of it
    pub split: Option<String>, // the left side of a join by key: a part of it may be shared by several tasks
~~~

<!-- edit: cluster/src/stages.rs -->
~~~rust
        self.stages.push(Stage { plan, cut, parts });
~~~
~~~rust
        let split = split(&plan);
        self.stages.push(Stage { plan, cut, parts, split });
~~~

<!-- edit: cluster/src/stages.rs -->
~~~rust
}

/// The tables that a plan reads.
~~~
~~~rust
}

/// The left side of a join by key, if it's in this stage. Every row of it can go to any task that has all its possible partners.
fn split(plan: &Plan) -> Option<String> {
    match plan {
        Plan::Join { left, right, .. } => match (&**left, &**right) {
            (Plan::Scan { table, .. }, _) if table.starts_with('#') => Some(table.clone()),
            (left, _) => split(left),
        },
        Plan::Filter { input, .. } | Plan::Project { input, .. } | Plan::Group { input, .. } | Plan::Sort { input, .. } | Plan::Limit { input, .. } => split(input),
        Plan::Scan { .. } => None,
    }
}

/// The tables that a plan reads.
~~~

Why the left side only? Our engine builds its table from the right side, and it does left joins only. If the *right* side were split, a left row without a partner in one half would come out as a row without partners, although the other half has one.

Now the coordinator cuts between the stages:

<!-- edit: cluster/src/boss.rs -->
~~~rust
    Groups(Range<usize>), // of the table's row groups
    Part(usize),          // of what the stages before us gave out
~~~
~~~rust
    Groups(Range<usize>),                      // of the table's row groups
    Part { part: usize, from: Range<usize> }, // of what the tasks before us gave out. `from`: only from these tasks, on the left side of a join
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
        (0..self.stages[input].parts).map(Share::Part).collect()
~~~
~~~rust
        let (parts, before) = (self.stages[input].parts, self.outputs[input].len());
        let whole = |part| Share::Part { part, from: 0..before };
        if stage.split.as_deref() != Some(&format!("#{input}")) {
            return (0..parts).map(whole).collect();
        }
        // Too large a part goes to several tasks. Each gets the rows of some of the tasks before us, and all partners.
        let sizes: Vec<Vec<u64>> = (0..parts).map(|part| (0..before).map(|from| rows(&self.piece(input, from, Some(part)).footer)).collect()).collect();
        let fair = sizes.iter().flatten().sum::<u64>() / parts as u64 + 1;
        let mut shares = vec![];
        for (part, sizes) in sizes.iter().enumerate() {
            let (mut start, mut sum) = (0, 0);
            for (from, size) in sizes.iter().enumerate() {
                if sum + size > fair * 3 / 2 && sum > 0 {
                    shares.push(Share::Part { part, from: start..from });
                    (start, sum) = (from, 0);
                }
                sum += size;
            }
            shares.push(Share::Part { part, from: start..before });
        }
        shares
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
        let Stage { plan, cut, parts } = &self.stages[stage];
        let from = |table: &str| {
            let mut pieces: Vec<Piece> = match (number(table), share) {
                (Some(input), share) => {
                    let part = match share { Share::Part(part) if self.stages[input].parts > 1 => Some(*part), _ => None };
                    (0..self.outputs[input].len()).map(|task| self.piece(input, task, part)).collect()
                }
~~~
~~~rust
        let Stage { plan, cut, parts, split } = &self.stages[stage];
        let from = |table: &str| {
            let mut pieces: Vec<Piece> = match (number(table), share) {
                (Some(input), Share::Part { part, from }) if self.stages[input].parts > 1 => {
                    let tasks = if split.as_deref() == Some(table) { from.clone() } else { 0..self.outputs[input].len() };
                    tasks.map(|task| self.piece(input, task, Some(*part))).collect()
                }
                (Some(input), _) => (0..self.outputs[input].len()).map(|task| self.piece(input, task, None)).collect(),
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
        let (tasks, done) = (Mutex::new(tasks.into_iter().enumerate()), Mutex::new(vec![]));
        let next = || tasks.lock().unwrap().next();
~~~
~~~rust
        let mut tasks: Vec<_> = tasks.into_iter().enumerate().collect();
        // Large ones first. The small ones fill the gaps at the end.
        tasks.sort_by_key(|(_, task)| task.tables.iter().flat_map(|(_, pieces)| pieces).map(|piece| rows(&piece.footer)).sum::<u64>());
        let (tasks, done) = (Mutex::new(tasks), Mutex::new(vec![]));
        let next = || tasks.lock().unwrap().pop();
~~~

There's something else in there. The tasks are sorted now, and the largest begin first. If a large one begins last, everybody waits for it. Small ones at the end fill the gaps.

And one decision that looks strange: a part is measured in *rows*, although the coordinator knows the bytes as well. We had it with bytes first. But the rows of a favourite all have the same key, and compress to nearly nothing. The largest part looked small.

<!-- run: cargo build -q --release && question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1" && target/release/cluster data/reads "$question" --local=4 --analyze && target/release/cluster data/reads "$question" --local=4 > /tmp/cluster.txt && target/release/engine data/reads "$question" | diff - /tmp/cluster.txt && echo same && PROGRAM=cluster uv run -q python py/compare.py 15 --local=3 -->

~~~bash
cargo build -q --release
question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1"
target/release/cluster data/reads "$question" --local=4 --analyze
target/release/cluster data/reads "$question" --local=4 > /tmp/cluster.txt
target/release/engine data/reads "$question" | diff - /tmp/cluster.txt && echo same
PROGRAM=cluster uv run -q python py/compare.py 15 --local=3
~~~

~~~text
$ cargo build -q --release
$ question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1"
$ target/release/cluster data/reads "$question" --local=4 --analyze
stage   tasks       ms  longest       rows      kB out
    0      16      243       72   12000000     30096.3
    1      16      140       52    2000000      5515.8
    2      11      936      368         55         2.0
    3       8        7        7          5         0.2
    4       1        3        2          5         0.1
$ target/release/cluster data/reads "$question" --local=4 > /tmp/cluster.txt
$ target/release/engine data/reads "$question" | diff - /tmp/cluster.txt && echo same
same
$ PROGRAM=cluster uv run -q python py/compare.py 15 --local=3
900 questions, all answers the same
~~~

Eleven tasks instead of eight: the large part became four. The longest task takes 0.37 seconds, and before it was 1.24. The whole stage gains less, from 1.24 seconds to 0.94, because now all four workers are busy until the end. There's no waiting left that we could remove. Somebody still has to read all these rows, and each of the four tasks has to build the same table from the right side.

## Break it

Split both sides, so that nothing has to travel twice:

<!-- run: question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1" && cp cluster/src/boss.rs /tmp/boss.rs && sed -i 's/if split.as_deref() == Some(table) { from.clone() }/if split.is_some() { from.clone() }/' cluster/src/boss.rs && cargo build -q --release && target/release/cluster data/reads "$question" --local=4 && cp /tmp/boss.rs cluster/src/boss.rs && cargo build -q --release -->

~~~bash
question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1"
cp cluster/src/boss.rs /tmp/boss.rs
sed -i 's/if split.as_deref() == Some(table) { from.clone() }/if split.is_some() { from.clone() }/' cluster/src/boss.rs
cargo build -q --release && target/release/cluster data/reads "$question" --local=4
cp /tmp/boss.rs cluster/src/boss.rs && cargo build -q --release
~~~

~~~text
$ question="SELECT f.owner, count(*), sum(r.ms * f.kb), max(r.ms) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1"
$ cp cluster/src/boss.rs /tmp/boss.rs
$ sed -i 's/if split.as_deref() == Some(table) { from.clone() }/if split.is_some() { from.clone() }/' cluster/src/boss.rs
$ cargo build -q --release && target/release/cluster data/reads "$question" --local=4
owner	count(*)	sum(r.ms * f.kb)	max(r.ms)
build	868318	978631905213	900
data	869977	980608076851	900
mobile	871230	982147616787	900
search	871523	981360313113	900
web	2669593	3790203233239	900
$ cp /tmp/boss.rs cluster/src/boss.rs && cargo build -q --release
~~~

Millions of rows are gone, without any error. A left row in one half never met its partner in the other. And only the large part is wrong, so on small test data everything is right. That's why the test for this needs skewed data.

## Check it

When does our split not help? Join the favourite with itself:

<!-- run: question="SELECT count(*) FROM reads a JOIN reads b ON a.file = b.file WHERE a.job < 50000 AND b.job BETWEEN 2000000 AND 2019999" && target/release/cluster data/reads "$question" --local=4 && target/release/cluster data/reads "$question" --local=4 --analyze -->

~~~bash
question="SELECT count(*) FROM reads a JOIN reads b ON a.file = b.file WHERE a.job < 50000 AND b.job BETWEEN 2000000 AND 2019999"
target/release/cluster data/reads "$question" --local=4
target/release/cluster data/reads "$question" --local=4 --analyze
~~~

~~~text
$ question="SELECT count(*) FROM reads a JOIN reads b ON a.file = b.file WHERE a.job < 50000 AND b.job BETWEEN 2000000 AND 2019999"
$ target/release/cluster data/reads "$question" --local=4
count(*)
361632082
$ target/release/cluster data/reads "$question" --local=4 --analyze
stage   tasks       ms  longest       rows      kB out
    0      16        8        7      50000       103.5
    1      16     4968     4949         16         0.2
    2       1        4        4          1         0.0
~~~

Two things are wrong here, and only one of them is our fault. One worker did it all. The 50,000 rows were few enough to be copied to everybody, and the other 20,000 are neighbours in the file, so they're all in one row group. We never cut inside of a row group. How would you?

The other thing is the question itself. 50,000 rows and 20,000 rows became 360 million pairs. You could share that work among more workers, but it would still be the same work. When a question multiplies a favourite with itself, ask what the person really wants to know.

**Explain it:** Why does a better hash function not help against skew? Why don't groups suffer from it? Which side may be split, and what must happen to the other one? Why does the coordinator decide this after the first stage, and not before? Why do large tasks go first?

**Read.** YongChul Kwon and others, [*SkewTune: Mitigating Skew in MapReduce Applications*](https://homes.cs.washington.edu/~magda/papers/kwon-sigmod12.pdf) (2012), sections 1 to 3. What do they do about a task that's already running?

Until now, all machines lived until the end. In [lesson 04](04-a-machine-dies.md), one doesn't.
