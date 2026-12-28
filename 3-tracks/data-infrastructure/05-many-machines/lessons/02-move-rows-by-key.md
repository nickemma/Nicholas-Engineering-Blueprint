# 02 Move rows by key

## The problem

With `GROUP BY job`, each task finds a few hundred thousand different jobs. All these groups went to *one* task at the end, and that one took longer than all the others together. More machines make it worse, not better. And a join gives everybody the whole right side. If that has 100 million rows, then every machine needs the memory for 100 million rows.

One place where everything comes together is one place too few.

## The mental model

- **Rows with the same key must meet. Others needn't.** So cut the rows into parts by the hash of their key, and give each part to another task. Job 17 is in the same part on all machines, because they all use the same hash. That's a **shuffle**.
- **You've done this before,** inside one machine: with threads, and again with rows that didn't fit into memory. Here the parts travel.
- **It's all to all.** 16 tasks that write, and 8 that read, make 128 pieces. With 1,000 and 1,000, it's a million. So each task writes *one* file with all its parts, one after the other, and an index that says which row groups are which part.
- **For a join, both sides are cut the same way.** Then part 3 on the left has all its partners in part 3 on the right.
- **Pull, don't push.** If the writers sent their rows as soon as they had them, a slow reader would drown in them. Here, the reader asks for the next column when it's done with the last one. If it's slow, it asks less often, and the rows wait on somebody's disk. That's **backpressure**, and we get it without a line of code.

## The pattern

Hash the key, and whoever owns the hash does the work. Let the reader set the speed.

## Build it

### Step 1. Two ways to end a stage

A stage now says how its output is cut. With one part, it's what you had: everybody who reads it gets everything.

<!-- edit: cluster/src/stages.rs -->
~~~rust
//! Cuts a plan into stages. Inside a stage, each task works alone. Between two stages, rows move.
~~~
~~~rust
//! Cuts a plan into stages. Inside a stage, each task works alone. Between two stages, rows move.
use engine::catalog::Catalog;
use engine::order::guess;
~~~

<!-- edit: cluster/src/stages.rs -->
~~~rust
}

struct Cutting {
    stages: Vec<Stage>,
}

pub fn cut(plan: Plan) -> Vec<Stage> {
    let mut cutting = Cutting { stages: vec![] };
    let (plan, _) = cutting.spread(plan);
    cutting.ship(plan);
    cutting.stages
}

impl Cutting {
    /// Ends a stage with this plan. Gives back a plan that reads what came out.
    fn ship(&mut self, plan: Plan) -> Plan {
        let fields = plan.fields();
        self.stages.push(Stage { plan });
~~~
~~~rust
    pub cut: Vec<Expr>, // rows with equal values here go to the same part
    pub parts: usize,   // with 1, everybody who reads this gets all of it
}

struct Cutting<'a> {
    catalog: &'a Catalog,
    parts: usize,
    stages: Vec<Stage>,
}

pub fn cut(plan: Plan, catalog: &Catalog, parts: usize) -> Vec<Stage> {
    let mut cutting = Cutting { catalog, parts, stages: vec![] };
    let (plan, _) = cutting.spread(plan);
    cutting.ship(plan, vec![], 1);
    cutting.stages
}

impl Cutting<'_> {
    /// Ends a stage with this plan. Gives back a plan that reads what came out.
    fn ship(&mut self, plan: Plan, cut: Vec<Expr>, parts: usize) -> Plan {
        let fields = plan.fields();
        self.stages.push(Stage { plan, cut, parts });
~~~

<!-- edit: cluster/src/stages.rs -->
~~~rust
                    let (input, alone) = self.spread(*input);
                    (if alone { first(input) } else { first(self.ship(first(input))) }, true)
                }
~~~
~~~rust
                    let (input, alone) = self.spread(*input);
                    (if alone { first(input) } else { first(self.ship(first(input), vec![], 1)) }, true)
                }
~~~

<!-- edit: cluster/src/stages.rs -->
~~~rust
                    (if alone { first(input) } else { first(self.ship(first(input))) }, true)
~~~
~~~rust
                    (if alone { first(input) } else { first(self.ship(first(input), vec![], 1)) }, true)
~~~

<!-- edit: cluster/src/stages.rs -->
~~~rust
                let input = if alone { input } else { self.ship(input) };
~~~
~~~rust
                let input = if alone { input } else { self.ship(input, vec![], 1) };
~~~

<!-- edit: cluster/src/stages.rs -->
~~~rust
                let (left, alone) = self.spread(*left);
                let (right, _) = self.spread(*right);
                let right = self.ship(right); // every task gets the whole right side
~~~
~~~rust
                let (few, many) = (guess(&right, self.catalog).rows, guess(&left, self.catalog).rows);
                let (left, alone) = self.spread(*left);
                let (right, _) = self.spread(*right);
                // Either every task gets the whole right side, or both sides move, cut by their keys.
                let (left, right) = if alone || on.is_empty() || few * self.parts as f64 <= few + many {
                    (left, self.ship(right, vec![], 1))
                } else {
                    let (of_left, of_right) = on.iter().cloned().unzip();
                    (self.ship(left, of_left, self.parts), self.ship(right, of_right, self.parts))
                };
~~~

<!-- edit: cluster/src/stages.rs -->
~~~rust
        let moved = self.ship(first);
        let then = Plan::Group { input: Box::new(moved), keys: by, calls: then };
        (Plan::Project { input: Box::new(then), exprs: results, names }, true)
~~~
~~~rust
        let moved = self.ship(first, by.clone(), if n == 0 { 1 } else { self.parts });
        let then = Plan::Group { input: Box::new(moved), keys: by, calls: then };
        (Plan::Project { input: Box::new(then), exprs: results, names }, n == 0)
~~~

<!-- edit: cluster/src/stages.rs -->
~~~rust
        self.plan.to_string().lines().try_for_each(|line| writeln!(f, "  {line}"))
~~~
~~~rust
        self.plan.to_string().lines().try_for_each(|line| writeln!(f, "  {line}"))?;
        let fields = self.plan.fields();
        match self.parts {
            1 => writeln!(f, "  -> all together"),
            n => writeln!(f, "  -> {n} parts by {}", self.cut.iter().map(|key| engine::plan::Named(key, &fields).to_string()).collect::<Vec<_>>().join(", ")),
        }
~~~

`spread` has to choose for each join. Copying the right side to 8 tasks moves 8 times its rows. Moving both sides moves each row once. Which is less? The guess comes from the same function that chose the order of the joins, and it can be just as wrong.

After a `Group` with keys, `alone` is false now. The groups are in many parts, and the next step may work on them in parallel, too.

### Step 2. Cut the output

<!-- edit: cluster/src/wire.rs -->
~~~rust
use engine::plan::Plan;
~~~
~~~rust
use engine::plan::{Expr, Plan};
~~~

<!-- edit: cluster/src/wire.rs -->
~~~rust
    pub tables: Vec<(String, Vec<Piece>)>,
~~~
~~~rust
    pub tables: Vec<(String, Vec<Piece>)>,
    pub cut: Vec<Expr>, // rows with equal values here belong together
    pub parts: usize,
~~~

<!-- edit: cluster/src/wire.rs -->
~~~rust
    Done { output: u64, footer: Footer },
    Failed(String),
    Bytes, // the bytes follow as a message of their own
~~~
~~~rust
    Done { output: u64, footer: Footer, parts: Vec<u32> }, // for each row group, the part that it belongs to
    Failed(String),
    Bytes,                                               // the bytes follow as a message of their own
~~~

<!-- edit: cluster/src/shelf.rs -->
~~~rust
use engine::plan::Kind;
use engine::spill::nameless;
~~~
~~~rust
use engine::hash::hashes;
use engine::plan::{Field, Kind};
use engine::spill::nameless;
use engine::vector::column;
~~~

<!-- edit: cluster/src/shelf.rs -->
~~~rust
/// Packs what a task gives out into one file.
pub struct Packer(Mutex<(Batch, Writer<BufWriter<File>>)>);

impl Packer {
    pub fn new(task: &Task) -> Result<Packer> {
        let fields = task.plan.fields();
        let schema: Vec<_> = fields.iter().map(|f| (f.name.as_str(), f.kind.stored())).collect();
        let kinds: Vec<Kind> = fields.iter().map(|f| f.kind).collect();
        Ok(Packer(Mutex::new((Batch::empty(&kinds), Writer::new(BufWriter::new(nameless()?), &schema)?))))
    }

    pub fn add(&self, batch: Batch) -> Result<()> {
        let (waiting, file) = &mut *self.0.lock().unwrap();
        waiting.append(&batch);
        if waiting.rows >= ROWS { flush(waiting, file) } else { Ok(()) }
    }

    pub fn finish(self) -> Result<(File, Footer)> {
        let (mut waiting, mut file) = self.0.into_inner().unwrap();
        flush(&mut waiting, &mut file)?;
        let footer = file.footer().clone();
        Ok((file.finish()?.into_inner().map_err(|e| e.into_error())?, footer))
    }
}

fn flush(waiting: &mut Batch, file: &mut Writer<BufWriter<File>>) -> Result<()> {
    for start in (0..waiting.rows).step_by(ROWS * 4) {
        file.write(&waiting.slice(start..waiting.rows.min(start + ROWS * 4)).columns)?;
    }
    *waiting = waiting.slice(0..0);
    Ok(())
~~~
~~~rust
/// Packs what a task gives out into one file, cut into parts. Each row group has rows of one part only.
pub struct Packer<'a> {
    task: &'a Task,
    waiting: Vec<Mutex<Batch>>, // for each part
    file: Mutex<(Writer<BufWriter<File>>, Vec<u32>)>, // the part of each row group
}

impl Packer<'_> {
    pub fn new(task: &Task) -> Result<Packer<'_>> {
        let fields = task.plan.fields();
        let schema: Vec<_> = fields.iter().map(|f| (f.name.as_str(), f.kind.stored())).collect();
        let kinds: Vec<Kind> = fields.iter().map(|f: &Field| f.kind).collect();
        let waiting = (0..task.parts).map(|_| Mutex::new(Batch::empty(&kinds))).collect();
        Ok(Packer { task, waiting, file: Mutex::new((Writer::new(BufWriter::new(nameless()?), &schema)?, vec![])) })
    }

    pub fn add(&self, batch: Batch) -> Result<()> {
        if self.task.parts == 1 {
            return self.put(0, &batch);
        }
        let keys = self.task.cut.iter().map(|key| column(key, &batch)).collect::<Result<Vec<_>>>()?;
        let mut rows = vec![vec![]; self.task.parts];
        // The engine uses the first bits of the hash, and the last. We must use others, or a reader's groups all look alike.
        hashes(&keys, batch.rows).iter().enumerate().for_each(|(row, hash)| rows[(hash >> 24) as u32 as usize % self.task.parts].push(row as u32));
        rows.iter().enumerate().filter(|(_, rows)| !rows.is_empty()).try_for_each(|(part, rows)| self.put(part, &batch.take(rows)))
    }

    fn put(&self, part: usize, rows: &Batch) -> Result<()> {
        let mut waiting = self.waiting[part].lock().unwrap();
        waiting.append(rows);
        if waiting.rows >= ROWS { self.flush(part, &mut waiting) } else { Ok(()) }
    }

    fn flush(&self, part: usize, waiting: &mut Batch) -> Result<()> {
        let mut file = self.file.lock().unwrap();
        for start in (0..waiting.rows).step_by(ROWS * 4) {
            file.0.write(&waiting.slice(start..waiting.rows.min(start + ROWS * 4)).columns)?;
            file.1.push(part as u32);
        }
        *waiting = waiting.slice(0..0);
        Ok(())
    }

    pub fn finish(self) -> Result<(File, Footer, Vec<u32>)> {
        for (part, waiting) in self.waiting.iter().enumerate() {
            self.flush(part, &mut waiting.lock().unwrap())?;
        }
        let (writer, parts) = self.file.into_inner().unwrap();
        let footer = writer.footer().clone();
        Ok((writer.finish()?.into_inner().map_err(|e| e.into_error())?, footer, parts))
    }
~~~

Look at the line with `hash >> 24`. The engine's hash table uses the last bits of the hash, and its parts use the first four. What would happen inside a reader if we had cut by the first bits, too?

<!-- edit: cluster/src/worker.rs -->
~~~rust
        Ok((file, footer)) => Answer::Done { output: shelf.put(file), footer },
~~~
~~~rust
        Ok((file, footer, parts)) => Answer::Done { output: shelf.put(file), footer, parts },
~~~

### Step 3. Hand out the parts

<!-- edit: cluster/src/boss.rs -->
~~~rust
pub struct Options {
~~~
~~~rust
pub struct Options {
    pub parts: usize,
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
    All,
~~~
~~~rust
    Part(usize),          // of what the stages before us gave out
    All,
}

struct Output {
    piece: Piece,
    parts: Vec<u32>,
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
    outputs: Vec<Vec<Piece>>, // for each stage that's done, and each of its tasks
~~~
~~~rust
    outputs: Vec<Vec<Output>>, // for each stage that's done, and each of its tasks
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
        for piece in self.outputs.last().unwrap() {
            let file = open(piece);
~~~
~~~rust
        for output in self.outputs.last().unwrap() {
            let file = open(&output.piece);
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
        vec![Share::All]
    }

    fn task(&self, stage: usize, share: &Share) -> Task {
        let plan = &self.stages[stage].plan;
        let from = |table: &str| {
            let mut pieces: Vec<Piece> = match (number(table), share) {
                (Some(input), _) => self.outputs[input].clone(),
~~~
~~~rust
        let Some(input) = inputs.into_iter().filter_map(number).find(|&input| self.stages[input].parts > 1) else { return vec![Share::All] };
        (0..self.stages[input].parts).map(Share::Part).collect()
    }

    /// What one task gave out, or only one part of it.
    fn piece(&self, stage: usize, task: usize, part: Option<usize>) -> Piece {
        let output = &self.outputs[stage][task];
        let mut piece = output.piece.clone();
        let mut parts = output.parts.iter();
        piece.footer.groups.retain(|_| { let of = *parts.next().unwrap(); part.is_none_or(|part| part as u32 == of) });
        piece
    }

    fn task(&self, stage: usize, share: &Share) -> Task {
        let Stage { plan, cut, parts } = &self.stages[stage];
        let from = |table: &str| {
            let mut pieces: Vec<Piece> = match (number(table), share) {
                (Some(input), share) => {
                    let part = match share { Share::Part(part) if self.stages[input].parts > 1 => Some(*part), _ => None };
                    (0..self.outputs[input].len()).map(|task| self.piece(input, task, part)).collect()
                }
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
        Task { plan: plan.clone(), tables, threads: self.options.threads, memory: self.options.memory }
~~~
~~~rust
        Task { plan: plan.clone(), tables, cut: cut.clone(), parts: *parts, threads: self.options.threads, memory: self.options.memory }
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
                        Answer::Done { output, footer } => {
                            let place = Place::Worker { address: address.clone(), output };
                            done.lock().unwrap().push((number, start.elapsed().as_secs_f64(), Piece { place, footer }));
~~~
~~~rust
                        Answer::Done { output, footer, parts } => {
                            let place = Place::Worker { address: address.clone(), output };
                            done.lock().unwrap().push((number, start.elapsed().as_secs_f64(), Output { piece: Piece { place, footer }, parts }));
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
            rows: done.iter().map(|(.., piece)| rows(&piece.footer)).sum(),
            bytes: done.iter().map(|(.., piece)| size(&piece.footer)).sum(),
        });
        self.outputs.push(done.into_iter().map(|(.., piece)| piece).collect());
~~~
~~~rust
            rows: done.iter().map(|(.., output)| rows(&output.piece.footer)).sum(),
            bytes: done.iter().map(|(.., output)| size(&output.piece.footer)).sum(),
        });
        self.outputs.push(done.into_iter().map(|(.., output)| output).collect());
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
const USAGE: &str = "usage: cluster DIRECTORY SQL (--workers=ADDRESS,ADDRESS | --local=COUNT) [--threads=N] [--memory=MB] [--explain] [--analyze]";
~~~
~~~rust
const USAGE: &str = "usage: cluster DIRECTORY SQL (--workers=ADDRESS,ADDRESS | --local=COUNT) [--threads=N] [--memory=MB] [--parts=N] [--explain] [--analyze]";
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
    let run = Options {
~~~
~~~rust
    let run = Options {
        parts: number(&options, "--parts=")?.unwrap_or(workers.len() * threads * 2).max(1),
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
    let stages = cut(plan);
~~~
~~~rust
    let stages = cut(plan, catalog, options.parts);
~~~

### Step 4. Once more

<!-- run: cargo build -q --release && PROGRAM=cluster uv run -q python py/compare.py 15 --local=3 && target/release/cluster data/shop "SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3" --local=4 --explain -->

~~~bash
cargo build -q --release
PROGRAM=cluster uv run -q python py/compare.py 15 --local=3
target/release/cluster data/shop "SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3" --local=4 --explain
~~~

~~~text
$ cargo build -q --release
$ PROGRAM=cluster uv run -q python py/compare.py 15 --local=3
900 questions, all answers the same
$ target/release/cluster data/shop "SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3" --local=4 --explain
stage 0
  Group by [events.job] count(*), sum(events.units)
    Scan events [job, units]
  -> 8 parts by events.job
stage 1
  Limit 3
    Sort by sum(units) desc, job
      Project job, count(*), sum(events.units)
        Project events.job, sum(count(*)), sum(sum(events.units))
          Group by [events.job] sum(count(*)), sum(sum(events.units))
            Scan #0 [job, count(*), sum(events.units)]
  -> all together
stage 2
  Limit 3
    Sort by sum(units) desc, job
      Scan #1 [job, count(*), sum(units)]
  -> all together
~~~

Stage 1 has two cuts in one. It puts the groups of its part together, sorts them, and sends only its three best on. From three million groups, 24 rows are left for the last stage.

<!-- run: printf '%s\n' 'SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3' 'SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = '\''submitted'\'' AND f.type = '\''finished'\''' | (cat > /tmp/questions.txt) && while read -r question; do echo "$question" | cut -c1-90; /usr/bin/time -f "  the engine, 1 thread: %e s" target/release/engine data/shop "$question" --threads=1 > /dev/null; for count in 1 2 4 8; do /usr/bin/time -f "  $count workers: %e s" target/release/cluster data/shop "$question" --local=$count > /dev/null; done; target/release/cluster data/shop "$question" --local=4 --analyze; done < /tmp/questions.txt -->

~~~bash
cat > /tmp/questions.txt <<'E'
SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3
SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'
E
while read -r question; do
  echo "$question" | cut -c1-90
  /usr/bin/time -f "  the engine, 1 thread: %e s" target/release/engine data/shop "$question" --threads=1 > /dev/null
  for count in 1 2 4 8; do /usr/bin/time -f "  $count workers: %e s" target/release/cluster data/shop "$question" --local=$count > /dev/null; done
  target/release/cluster data/shop "$question" --local=4 --analyze
done < /tmp/questions.txt
~~~

~~~text
$ cat > /tmp/questions.txt <<'E'
SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3
SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'
E
$ while read -r question; do
  echo "$question" | cut -c1-90
  /usr/bin/time -f "  the engine, 1 thread: %e s" target/release/engine data/shop "$question" --threads=1 > /dev/null
  for count in 1 2 4 8; do /usr/bin/time -f "  $count workers: %e s" target/release/cluster data/shop "$question" --local=$count > /dev/null; done
  target/release/cluster data/shop "$question" --local=4 --analyze
done < /tmp/questions.txt
SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3
  the engine, 1 thread: 3.91 s
  1 workers: 4.32 s
  2 workers: 2.25 s
  4 workers: 1.30 s
  8 workers: 1.02 s
stage   tasks       ms  longest       rows      kB out
    0      16      442      122    3333342     11125.7
    1       8      932      474         24         0.3
    2       1        4        4          3         0.0
SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job
  the engine, 1 thread: 1.40 s
  1 workers: 2.99 s
  2 workers: 1.42 s
  4 workers: 0.99 s
  8 workers: 0.89 s
stage   tasks       ms  longest       rows      kB out
    0      16      294       79    3333334     11471.8
    1      16      283       82    3199993     14058.1
    2       8      362      182          8         0.2
    3       1        4        4          1         0.0
~~~

The groups took 4 seconds with any number of workers in lesson 01. Now they take 1.0 with eight of them. No task has to know all groups any more.

The join is more honest. With one worker, it takes *twice* as long as the engine alone, because 6.5 million rows are cut, packed, written, sent, read and unpacked, only to end up in the same process. Two workers are needed to get back to where one thread was. Remember that for lesson 05.

And look at `kB out`. 25 MB travel for this join. Without the encodings of [your file format](../../02-columnar-storage/lessons/03-encodings.md), it would be more than 100.

## Break it

What if the reader isn't the one who sets the speed? Let each task first take everything that's meant for it, and then begin:

<!-- run: question="SELECT count(*), max(f.happened - s.happened), min(s.kind), min(f.tenant) FROM events s JOIN events f ON s.job = f.job WHERE f.type <> 'started'" && memory() { /usr/bin/time -f "%M kB in the largest worker, %e s" target/release/cluster data/shop "$question" --local=4 > /dev/null; } && memory && cp cluster/src/worker.rs /tmp/worker.rs && printf '%s\n' 'path = "cluster/src/worker.rs"' 'text = open(path).read()' 'old = "        let limits = Limits"' 'new = """        let mut waiting = vec![];' '        for table in task.tables.iter().filter(|(name, _)| name.starts_with('\''#'\'')) {' '            for file in &catalog.table(&table.0)?.files {' '                for group in 0..file.footer.groups.len() {' '                    waiting.push(engine::spill::load(file, group)?);' '                }' '            }' '        }' '"""' 'assert text.count(old) == 1' 'open(path, "w").write(text.replace(old, new + old))' | (python3 -) && cargo build -q --release && memory && cp /tmp/worker.rs cluster/src/worker.rs && cargo build -q --release -->

~~~bash
question="SELECT count(*), max(f.happened - s.happened), min(s.kind), min(f.tenant) FROM events s JOIN events f ON s.job = f.job WHERE f.type <> 'started'"
memory() { /usr/bin/time -f "%M kB in the largest worker, %e s" target/release/cluster data/shop "$question" --local=4 > /dev/null; }
memory
cp cluster/src/worker.rs /tmp/worker.rs
python3 - <<'E'
path = "cluster/src/worker.rs"
text = open(path).read()
old = "        let limits = Limits"
new = """        let mut waiting = vec![];
        for table in task.tables.iter().filter(|(name, _)| name.starts_with('#')) {
            for file in &catalog.table(&table.0)?.files {
                for group in 0..file.footer.groups.len() {
                    waiting.push(engine::spill::load(file, group)?);
                }
            }
        }
"""
assert text.count(old) == 1
open(path, "w").write(text.replace(old, new + old))
E
cargo build -q --release && memory
cp /tmp/worker.rs cluster/src/worker.rs && cargo build -q --release
~~~

~~~text
$ question="SELECT count(*), max(f.happened - s.happened), min(s.kind), min(f.tenant) FROM events s JOIN events f ON s.job = f.job WHERE f.type <> 'started'"
$ memory() { /usr/bin/time -f "%M kB in the largest worker, %e s" target/release/cluster data/shop "$question" --local=4 > /dev/null; }
$ memory
89024 kB in the largest worker, 2.72 s
$ cp cluster/src/worker.rs /tmp/worker.rs
$ python3 - <<'E'
path = "cluster/src/worker.rs"
text = open(path).read()
old = "        let limits = Limits"
new = """        let mut waiting = vec![];
        for table in task.tables.iter().filter(|(name, _)| name.starts_with('#')) {
            for file in &catalog.table(&table.0)?.files {
                for group in 0..file.footer.groups.len() {
                    waiting.push(engine::spill::load(file, group)?);
                }
            }
        }
"""
assert text.count(old) == 1
open(path, "w").write(text.replace(old, new + old))
E
$ cargo build -q --release && memory
174712 kB in the largest worker, 3.18 s
$ cp /tmp/worker.rs cluster/src/worker.rs && cargo build -q --release
~~~

Twice the memory, and it isn't even faster. Here it's 175 MB instead of 89, because a part is small. With parts of 10 GB, it's the end of the machine. The amount of data that's on its way must depend on the reader's *memory*, and never on the size of the *table*.

Systems that do push, because they want to be faster, need an extra rule for this: the reader hands out credits, and nobody may send without one. TCP does the same with its window.

## Check it

Two sides of a join must be cut by the *same* function. That sounds easy. Think about `a.x = b.n`, where one is a float and the other an integer, and about `-0.0 = 0.0`. Where in the engine have you taken care of these? And what about keys that aren't known? They match nothing, so for a plain join they needn't travel at all. Do ours?

<!-- run: for parts in 1 3 50; do target/release/cluster data/shop "SELECT count(*), sum(units) FROM events GROUP BY tenant ORDER BY 1 DESC LIMIT 2" --local=3 --parts=$parts | tail -1; done -->

~~~bash
for parts in 1 3 50; do target/release/cluster data/shop "SELECT count(*), sum(units) FROM events GROUP BY tenant ORDER BY 1 DESC LIMIT 2" --local=3 --parts=$parts | tail -1; done
~~~

~~~text
$ for parts in 1 3 50; do target/release/cluster data/shop "SELECT count(*), sum(units) FROM events GROUP BY tenant ORDER BY 1 DESC LIMIT 2" --local=3 --parts=$parts | tail -1; done
444003	6661256
444003	6661256
444003	6661256
~~~

The number of parts changes nothing in the answer. It changes the time: with too few, some workers have nothing to do. With too many, each part is tiny, and there are thousands of small requests.

**Explain it:** Why does a task write one file, and not one for each part? How does a reader find its rows in it? When is a broadcast better than a shuffle, and what happens if the guess is wrong? Who sets the speed of a shuffle here? What would happen to a slow machine if the others pushed?

**Read.** Matei Zaharia and others, [*Resilient Distributed Datasets: A Fault-Tolerant Abstraction for In-Memory Cluster Computing*](https://www.usenix.org/system/files/conference/nsdi12/nsdi12-final138.pdf) (2012), sections 2 to 4. What do they call our two kinds of steps, those that need other rows and those that don't?

All parts had about the same size, because no job has more than three events. [Lesson 03](03-one-key-with-most-of-the-rows.md) takes data where that isn't so.
