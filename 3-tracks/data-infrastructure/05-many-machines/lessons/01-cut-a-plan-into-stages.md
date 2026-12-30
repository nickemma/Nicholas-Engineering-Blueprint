# 01 Cut a plan into stages

## The problem

You have eight machines, and one question about 10 million rows. How do you share it? "Everybody takes an eighth of the rows and answers the question" works for `count(*)`, if somebody adds the eight numbers. But it's wrong for `avg`, and wrong for `ORDER BY`. And for a join, a row's partner may be on another machine.

So for each step of a plan, you have to ask: can a machine do this with its own rows only, or must rows come together first?

## The mental model

- **Some steps don't care.** A filter or a projection looks at one row at a time. Everybody can do that with any rows.
- **Some steps need all rows.** The last step of a sort does, and so does a total.
- **Where rows must come together, cut the plan.** What's before the cut is one **stage**, what's after it is another. Inside a stage, nobody has to talk to anybody.
- **A stage is one plan, run by many tasks.** Each **task** gets other rows. There are more tasks than machines, and whoever is free takes the next one. You know that from the row groups and threads of [the engine](../../03-a-query-engine/lessons/08-many-threads.md).
- **Do as much as possible before the cut.** Rows that travel are expensive. Ten thousand machines can each count their own rows, and then only ten thousand numbers travel. That's called a **partial aggregate**.
- **Plans travel, tables don't.** The coordinator sends a small plan to where the rows are.

And here's the idea that keeps our code small: **what a task gives out is a table.** It's a `.col` file, like all others, that lies with the worker who made it. The next stage scans it. So the engine needs no new step. It only has to read from a file that's somewhere else, and it can already do that: a `Reader` reads from any `Source`.

## The pattern

Work alone as long as you can. Then meet once, with as little luggage as possible.

## Build it

### Step 1. What they say to each other

<!-- file: cluster/src/wire.rs -->
~~~rust
//! What the coordinator and the workers say to each other: a length, and then that many bytes.
use colfile::bytes::bad;
use colfile::file::Footer;
use engine::plan::Plan;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::io::{Read, Result, Write};
use std::path::PathBuf;

/// Where rows are: in a file that all machines can open, or with the worker that made them.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Place {
    File(PathBuf),
    Worker { address: String, output: u64 },
    Nowhere, // no rows, but the columns are known
}

/// Some row groups of one .col file. The footer has only these.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Piece {
    pub place: Place,
    pub footer: Footer,
}

/// Everything that a worker must know to do its share of a stage.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Task {
    pub plan: Plan,
    pub tables: Vec<(String, Vec<Piece>)>,
    pub threads: usize,
    pub memory: usize,
}

#[derive(Debug, Serialize, Deserialize)]
pub enum Ask {
    Run(Task),
    Read { output: u64, offset: u64, length: usize },
}

#[derive(Debug, Serialize, Deserialize)]
pub enum Answer {
    Done { output: u64, footer: Footer },
    Failed(String),
    Bytes, // the bytes follow as a message of their own
}

const MOST: usize = 1 << 30;

pub fn send_bytes(out: &mut impl Write, bytes: &[u8]) -> Result<()> {
    out.write_all(&(bytes.len() as u32).to_le_bytes())?;
    out.write_all(bytes)
}

pub fn receive_bytes(from: &mut impl Read) -> Result<Vec<u8>> {
    let mut length = [0; 4];
    from.read_exact(&mut length)?;
    let length = u32::from_le_bytes(length) as usize;
    if length > MOST {
        return Err(bad("that's not a message")); // don't reserve 4 GB because a stranger says so
    }
    let mut bytes = vec![];
    from.take(length as u64).read_to_end(&mut bytes)?;
    if bytes.len() == length { Ok(bytes) } else { Err(std::io::ErrorKind::UnexpectedEof.into()) }
}

pub fn send(out: &mut impl Write, message: &impl Serialize) -> Result<()> {
    send_bytes(out, &postcard::to_stdvec(message).map_err(|e| bad(e.to_string()))?)
}

pub fn receive<T: DeserializeOwned>(from: &mut impl Read) -> Result<T> {
    postcard::from_bytes(&receive_bytes(from)?).map_err(|e| bad(e.to_string()))
}
~~~

A `Piece` is a part of a file: where it is, and a footer with only the row groups that count. The coordinator has the footers, so nobody reads one over the network. It's the trick of the manifests in [Tables on object storage](../../04-tables-on-object-storage/lessons/02-a-table-is-a-list-of-files.md).

### Step 2. Cut

<!-- file: cluster/src/stages.rs -->
~~~rust
//! Cuts a plan into stages. Inside a stage, each task works alone. Between two stages, rows move.
use engine::plan::{Call, Expr, Func, Op, Plan};
use std::fmt;

/// One plan that many tasks run, each with other rows.
#[derive(Clone, Debug)]
pub struct Stage {
    pub plan: Plan, // reads tables, or what stage 3 gave out: that's called "#3"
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
        Plan::Scan { table: format!("#{}", self.stages.len() - 1), columns: (0..fields.len()).collect(), fields, keep: None }
    }

    /// Changes a plan so that many tasks can run it, each with a share of the rows. True: only one task does, and it has all rows.
    fn spread(&mut self, plan: Plan) -> (Plan, bool) {
        match plan {
            Plan::Scan { .. } => (plan, false),
            Plan::Filter { input, keep } => {
                let (input, alone) = self.spread(*input);
                (Plan::Filter { input: Box::new(input), keep }, alone)
            }
            Plan::Project { input, exprs, names } => {
                let (input, alone) = self.spread(*input);
                (Plan::Project { input: Box::new(input), exprs, names }, alone)
            }
            // The first ten of all are among the first ten of each.
            Plan::Limit { input, rows } => match *input {
                Plan::Sort { input, by } => {
                    let first = |input| Plan::Limit { input: Box::new(Plan::Sort { input: Box::new(input), by: by.clone() }), rows };
                    let (input, alone) = self.spread(*input);
                    (if alone { first(input) } else { first(self.ship(first(input))) }, true)
                }
                input => {
                    let first = |input| Plan::Limit { input: Box::new(input), rows };
                    let (input, alone) = self.spread(input);
                    (if alone { first(input) } else { first(self.ship(first(input))) }, true)
                }
            },
            Plan::Sort { input, by } => {
                let (input, alone) = self.spread(*input);
                let input = if alone { input } else { self.ship(input) };
                (Plan::Sort { input: Box::new(input), by }, true)
            }
            Plan::Group { input, keys, calls } => {
                let names = Plan::Group { input: input.clone(), keys: keys.clone(), calls: calls.clone() }.fields().into_iter().map(|f| f.name).collect();
                let (input, alone) = self.spread(*input);
                if alone {
                    return (Plan::Group { input: Box::new(input), keys, calls }, true);
                }
                self.group(input, keys, &calls, names)
            }
            Plan::Join { left, right, on, outer } => {
                let (left, alone) = self.spread(*left);
                let (right, _) = self.spread(*right);
                let right = self.ship(right); // every task gets the whole right side
                (Plan::Join { left: Box::new(left), right: Box::new(right), on, outer }, alone)
            }
        }
    }

    /// Each task makes groups of its own rows. Then the groups move, not the rows, and are put together.
    fn group(&mut self, input: Plan, keys: Vec<Expr>, calls: &[Call], names: Vec<String>) -> (Plan, bool) {
        let n = keys.len();
        let mut results: Vec<Expr> = (0..n).map(Expr::Column).collect();
        let (mut first, mut then) = (vec![], vec![]);
        for call in calls {
            let mut both = |func, arg: Option<Expr>, last| {
                first.push(Call { func, arg });
                then.push(Call { func: last, arg: Some(Expr::Column(n + then.len())) });
                Expr::Column(n + then.len() - 1)
            };
            let arg = call.arg.clone();
            results.push(match call.func {
                Func::Count => both(Func::Count, arg, Func::Sum),
                Func::Avg => {
                    // The average of averages is wrong. Sums and counts can be added.
                    let sum = both(Func::Sum, arg.clone().map(|arg| Expr::ToFloat(Box::new(arg))), Func::Sum);
                    let count = both(Func::Count, arg, Func::Sum);
                    Expr::binary(sum, Op::Div, Expr::ToFloat(Box::new(count)))
                }
                func => both(func, arg, func),
            });
        }
        let by: Vec<Expr> = (0..n).map(Expr::Column).collect();
        let first = Plan::Group { input: Box::new(input), keys, calls: first };
        let moved = self.ship(first);
        let then = Plan::Group { input: Box::new(moved), keys: by, calls: then };
        (Plan::Project { input: Box::new(then), exprs: results, names }, true)
    }
}

/// The tables that a plan reads.
pub fn tables(plan: &Plan) -> Vec<&str> {
    match plan {
        Plan::Scan { table, .. } => vec![table],
        _ => plan.inputs().into_iter().flat_map(tables).collect(),
    }
}

impl fmt::Display for Stage {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        self.plan.to_string().lines().try_for_each(|line| writeln!(f, "  {line}"))
    }
}
~~~

`spread` goes down to the scans and comes back up. On its way it asks at each step: do many tasks run this, or only one, which has all rows? The word for that is `alone`.

- **Limit:** the first ten of all rows are among the first ten of each task. So everybody sends ten.
- **Group:** `count` becomes a count, and then a *sum* of the counts. `avg` becomes a sum and a count. Look at `both`, which writes down the two halves of each call.
- **Join:** every task gets the whole right side, and its share of the left one. That's a **broadcast join**. It's right for inner joins and for left joins. Would it be right for a `RIGHT JOIN`?

### Step 3. A shelf for what's done

<!-- file: cluster/src/shelf.rs -->
~~~rust
//! What a task gives out waits here until the next stage comes for it.
use crate::wire::{Answer, Ask, Task, receive, receive_bytes, send};
use colfile::bytes::bad;
use colfile::file::{Footer, Source, Writer};
use engine::batch::Batch;
use engine::plan::Kind;
use engine::spill::nameless;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufWriter, Result, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

const ROWS: usize = 1 << 14; // in a row group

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
}

/// The finished outputs of a worker.
#[derive(Clone, Default)]
pub struct Shelf(Arc<Mutex<HashMap<u64, Arc<File>>>>);

impl Shelf {
    /// Keeps a file, and gives it a number.
    pub fn put(&self, file: File) -> u64 {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let name = NEXT.fetch_add(1, Relaxed);
        self.0.lock().unwrap().insert(name, Arc::new(file));
        name
    }

    pub fn read(&self, output: u64, offset: u64, length: usize) -> Result<Vec<u8>> {
        let file = self.0.lock().unwrap().get(&output).cloned().ok_or_else(|| bad("no such output"))?;
        file.read_at(offset, length)
    }

    pub fn drop(&self, output: u64) {
        self.0.lock().unwrap().remove(&output);
    }
}

/// An output of another worker, read over the network a column at a time.
pub struct Remote {
    pub address: String,
    pub output: u64,
}

/// Open connections that nobody uses at the moment.
static IDLE: Mutex<Vec<(String, TcpStream)>> = Mutex::new(vec![]);

pub fn connect(address: &str) -> Result<TcpStream> {
    let stream = TcpStream::connect(address)?;
    stream.set_nodelay(true)?; // or small questions wait for more to come
    Ok(stream)
}

impl Remote {
    fn ask(&self, mut stream: TcpStream, offset: u64, length: usize) -> Result<Vec<u8>> {
        send(&mut stream, &Ask::Read { output: self.output, offset, length })?;
        stream.flush()?;
        let bytes = match receive(&mut stream)? {
            Answer::Bytes => receive_bytes(&mut stream)?,
            other => return Err(bad(format!("{other:?}"))),
        };
        IDLE.lock().unwrap().push((self.address.clone(), stream));
        Ok(bytes)
    }
}

impl Source for Remote {
    fn size(&self) -> Result<u64> {
        unreachable!("we have the footer")
    }

    fn read_at(&self, offset: u64, length: usize) -> Result<Vec<u8>> {
        let idle = { let mut idle = IDLE.lock().unwrap(); idle.iter().position(|(address, _)| *address == self.address).map(|i| idle.swap_remove(i).1) };
        self.ask(idle.map_or_else(|| connect(&self.address), Ok)?, offset, length)
    }
}
~~~

`Remote` is a `Source`, like a file on the disk and like an object in a bucket. Each `read_at` is one request, for one column of one row group. So a worker reads only the columns that it needs, and only when it needs them.

### Step 4. The worker

<!-- file: cluster/src/worker.rs -->
~~~rust
//! A machine that does tasks, and hands out what they gave.
use crate::shelf::{Packer, Remote, Shelf};
use crate::wire::{Answer, Ask, Piece, Place, Task, receive, send, send_bytes};
use colfile::file::Reader;
use engine::catalog::Catalog;
use engine::run::{self, Limits};
use std::fs::File;
use std::io::{BufWriter, Result, Write};
use std::net::{TcpListener, TcpStream};

/// Serves everybody who connects, each on a thread of its own.
pub fn serve(listener: TcpListener) -> Result<()> {
    let shelf = Shelf::default();
    for stream in listener.incoming() {
        let (stream, shelf) = (stream?, shelf.clone());
        std::thread::spawn(move || {
            let mut mine = vec![];
            let _ = talk(stream, &shelf, &mut mine); // an error only means that the other side is gone
            mine.into_iter().for_each(|output| shelf.drop(output)); // nobody will ask for these again
        });
    }
    Ok(())
}

fn talk(stream: TcpStream, shelf: &Shelf, mine: &mut Vec<u64>) -> Result<()> {
    stream.set_nodelay(true)?;
    let (mut from, mut to) = (stream.try_clone()?, BufWriter::new(stream));
    loop {
        match receive(&mut from)? {
            Ask::Read { output, offset, length } => match shelf.read(output, offset, length) {
                Ok(bytes) => {
                    send(&mut to, &Answer::Bytes)?;
                    send_bytes(&mut to, &bytes)?;
                }
                Err(error) => send(&mut to, &Answer::Failed(error.to_string()))?,
            },
            Ask::Run(task) => {
                let answer = run(&task, shelf);
                if let Answer::Done { output, .. } = answer {
                    mine.push(output);
                }
                send(&mut to, &answer)?;
            }
        }
        to.flush()?;
    }
}

/// Does a task: opens its tables, runs its plan, and keeps what comes out.
fn run(task: &Task, shelf: &Shelf) -> Answer {
    let open = |piece: &Piece| Ok(match &piece.place {
        Place::File(path) => Reader::known(File::open(path)?, piece.footer.clone()),
        Place::Worker { address, output } => Reader::known(Remote { address: address.clone(), output: *output }, piece.footer.clone()),
        Place::Nowhere => Reader::known(vec![], piece.footer.clone()),
    });
    let work = || {
        let mut catalog = Catalog::default();
        for (name, pieces) in &task.tables {
            catalog.add(name, pieces.iter().map(open).collect::<Result<_>>()?)?;
        }
        let limits = Limits { threads: task.threads, memory: task.memory };
        let node = run::build(&task.plan, &catalog, limits, &mut vec![])?;
        let packer = Packer::new(task)?;
        run::parallel(task.threads, || node.run(&mut |batch| packer.add(batch)))?;
        packer.finish()
    };
    match work() {
        Ok((file, footer)) => Answer::Done { output: shelf.put(file), footer },
        Err(error) => Answer::Failed(error.to_string()),
    }
}
~~~

<!-- file: cluster/src/bin/worker.rs -->
~~~rust
//! worker ADDRESS: does tasks for everybody who connects. With port 0, it takes a free one, and prints it.
use std::io::{BufRead, Result};
use std::net::TcpListener;

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [address, rest @ ..] = &args[..] else { panic!("usage: worker ADDRESS [--until-eof]") };
    let listener = TcpListener::bind(address)?;
    println!("{}", listener.local_addr()?);
    if rest.iter().any(|option| option == "--until-eof") {
        // Whoever started us holds the other end of our input. If they die, for whatever reason, it ends.
        std::thread::spawn(|| {
            std::io::stdin().lock().lines().for_each(drop);
            std::process::exit(0);
        });
    }
    cluster::worker::serve(listener)
}
~~~

The function `run` is the whole worker: open the tables of the task, build the plan with the engine, and pack up what comes out. It doesn't know what a stage is, or how many others there are.

(It also does what anybody asks who can reach its port, and it opens any file. That's fine on `127.0.0.1`. On a real network, it would need the mutual TLS and the rights that you know from [Shipping safely](../../../../2-core/08-shipping-safely/README.md).)

### Step 5. The coordinator

<!-- file: cluster/src/boss.rs -->
~~~rust
//! The coordinator. It cuts the work into tasks, gives them to the workers, and remembers who has which rows.
use crate::shelf::{Remote, connect};
use crate::stages::{Stage, tables};
use crate::wire::{Answer, Ask, Piece, Place, Task, receive, send};
use colfile::bytes::bad;
use colfile::file::{Footer, Reader};
use engine::batch::Batch;
use engine::catalog::{Catalog, files};
use engine::spill::load;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Result};
use std::net::TcpStream;
use std::ops::Range;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Instant;

pub struct Options {
    pub threads: usize, // of each worker
    pub memory: usize,
}

/// The tables of a directory, with the footers of their files.
pub fn pieces(directory: &Path, catalog: &Catalog) -> Result<BTreeMap<String, Vec<Piece>>> {
    let piece = |(path, file): (_, &Reader)| Piece { place: Place::File(path), footer: file.footer.clone() };
    files(directory)?.into_iter().map(|(name, paths)| {
        let paths: Vec<_> = paths.iter().map(std::fs::canonicalize).collect::<Result<_>>()?;
        let found = paths.into_iter().zip(&catalog.table(&name)?.files).map(piece).collect();
        Ok((name, found))
    }).collect()
}

/// Worker processes on this machine. They end when we do.
pub struct Local(Vec<Child>);

impl Local {
    pub fn start(count: usize) -> Result<(Local, Vec<String>)> {
        let program = std::env::current_exe()?.with_file_name("worker");
        let start = || Command::new(&program).args(["127.0.0.1:0", "--until-eof"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn();
        let mut children = (0..count).map(|_| start()).collect::<Result<Vec<_>>>()?;
        let address = |child: &mut Child| {
            let mut line = String::new();
            BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).map(|_| line.trim().to_string())
        };
        let addresses = children.iter_mut().map(address).collect::<Result<_>>()?;
        Ok((Local(children), addresses))
    }
}

impl Drop for Local {
    fn drop(&mut self) {
        self.0.iter_mut().for_each(|child| { let _ = child.kill().and_then(|()| child.wait()); });
    }
}

/// The rows of one task.
enum Share {
    Groups(Range<usize>), // of the table's row groups
    All,
}

/// What a stage has cost.
pub struct Cost {
    pub tasks: usize,
    pub seconds: f64,
    pub longest: f64, // the slowest task
    pub rows: u64,
    pub bytes: u64, // that it gave out
}

/// One question on its way.
pub struct Run<'a> {
    stages: &'a [Stage],
    tables: &'a BTreeMap<String, Vec<Piece>>,
    options: &'a Options,
    workers: Vec<(String, Mutex<TcpStream>)>,
    outputs: Vec<Vec<Piece>>, // for each stage that's done, and each of its tasks
    pub costs: Vec<Cost>,
}

fn rows(footer: &Footer) -> u64 {
    footer.groups.iter().map(|group| group.rows as u64).sum()
}

fn size(footer: &Footer) -> u64 {
    footer.groups.iter().flat_map(|group| &group.chunks).map(|chunk| chunk.length as u64).sum()
}

impl<'a> Run<'a> {
    pub fn new(stages: &'a [Stage], tables: &'a BTreeMap<String, Vec<Piece>>, addresses: &[String], options: &'a Options) -> Result<Run<'a>> {
        // One connection to each worker for the whole question. When it closes, the worker throws our rows away.
        let workers = addresses.iter().map(|address| Ok((address.clone(), Mutex::new(connect(address)?)))).collect::<Result<_>>()?;
        Ok(Run { stages, tables, options, workers, outputs: vec![], costs: vec![] })
    }

    /// Runs one stage after the other, and fetches the rows of the last one.
    pub fn answer(&mut self) -> Result<Vec<Batch>> {
        for stage in 0..self.stages.len() {
            let tasks = self.share(stage).iter().map(|share| self.task(stage, share)).collect();
            self.round(tasks)?;
        }
        let mut batches = vec![];
        for piece in self.outputs.last().unwrap() {
            let file = open(piece);
            for group in 0..file.footer.groups.len() {
                batches.push(load(&file, group)?);
            }
        }
        Ok(batches)
    }

    /// Decides who gets which rows.
    fn share(&self, stage: usize) -> Vec<Share> {
        let workers = self.workers.len() * self.options.threads;
        let stage = &self.stages[stage];
        let inputs = tables(&stage.plan);
        if let Some(table) = inputs.iter().find(|table| number(table).is_none()) {
            let groups: usize = self.tables[*table].iter().map(|piece| piece.footer.groups.len()).sum();
            let count = groups.clamp(1, workers * 4);
            return (0..count).map(|i| Share::Groups(groups * i / count..groups * (i + 1) / count)).collect();
        }
        vec![Share::All]
    }

    fn task(&self, stage: usize, share: &Share) -> Task {
        let plan = &self.stages[stage].plan;
        let from = |table: &str| {
            let mut pieces: Vec<Piece> = match (number(table), share) {
                (Some(input), _) => self.outputs[input].clone(),
                (None, Share::Groups(range)) => {
                    let mut group = 0..;
                    let mut mine = self.tables[table].clone();
                    mine.iter_mut().for_each(|piece| piece.footer.groups.retain(|_| range.contains(&group.next().unwrap())));
                    mine
                }
                (None, _) => unreachable!("a stage with a table has shares of its groups"),
            };
            let columns = pieces[0].footer.schema.clone();
            pieces.retain(|piece| !piece.footer.groups.is_empty());
            if pieces.is_empty() {
                pieces.push(Piece { place: Place::Nowhere, footer: Footer { schema: columns, groups: vec![] } });
            }
            (table.to_string(), pieces)
        };
        let tables = tables(plan).into_iter().map(from).collect();
        Task { plan: plan.clone(), tables, threads: self.options.threads, memory: self.options.memory }
    }

    /// Gives each task to a worker who's free, until none is left.
    fn round(&mut self, tasks: Vec<Task>) -> Result<()> {
        let (start, count) = (Instant::now(), tasks.len());
        let (tasks, done) = (Mutex::new(tasks.into_iter().enumerate()), Mutex::new(vec![]));
        let next = || tasks.lock().unwrap().next();
        std::thread::scope(|scope| {
            let work = |(address, stream): &(String, Mutex<TcpStream>)| {
                let mut stream = stream.lock().unwrap();
                while let Some((number, task)) = next() {
                    let start = Instant::now();
                    send(&mut *stream, &Ask::Run(task))?;
                    match receive(&mut *stream)? {
                        Answer::Done { output, footer } => {
                            let place = Place::Worker { address: address.clone(), output };
                            done.lock().unwrap().push((number, start.elapsed().as_secs_f64(), Piece { place, footer }));
                        }
                        Answer::Failed(why) => return Err(bad(why)),
                        Answer::Bytes => return Err(bad("a worker is confused")),
                    }
                }
                Ok(())
            };
            let all: Vec<_> = self.workers.iter().map(|worker| scope.spawn(move || work(worker))).collect();
            all.into_iter().try_for_each(|thread| thread.join().unwrap())
        })?;
        let mut done = done.into_inner().unwrap();
        done.sort_by_key(|(number, ..)| *number);
        self.costs.push(Cost {
            tasks: count,
            seconds: start.elapsed().as_secs_f64(),
            longest: done.iter().map(|(_, seconds, _)| *seconds).fold(0.0, f64::max),
            rows: done.iter().map(|(.., piece)| rows(&piece.footer)).sum(),
            bytes: done.iter().map(|(.., piece)| size(&piece.footer)).sum(),
        });
        self.outputs.push(done.into_iter().map(|(.., piece)| piece).collect());
        Ok(())
    }
}

fn open(piece: &Piece) -> Reader {
    match &piece.place {
        Place::Worker { address, output } => Reader::known(Remote { address: address.clone(), output: *output }, piece.footer.clone()),
        _ => unreachable!("answers are with workers"),
    }
}

/// "#3" -> 3
fn number(table: &str) -> Option<usize> {
    table.strip_prefix('#').and_then(|n| n.parse().ok())
}
~~~

<!-- file: cluster/src/main.rs -->
~~~rust
//! cluster DIRECTORY SQL --workers=ADDRESS,...: answers a question with many machines.
use cluster::boss::{Local, Options, Run, pieces};
use cluster::stages::cut;
use colfile::bytes::bad;
use engine::answer::{line, names, number};
use engine::catalog::Catalog;
use engine::{rules, run, sql};
use std::io::{BufWriter, Result, Write};
use std::path::Path;

const USAGE: &str = "usage: cluster DIRECTORY SQL (--workers=ADDRESS,ADDRESS | --local=COUNT) [--threads=N] [--memory=MB] [--explain] [--analyze]";

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (options, words): (Vec<&str>, Vec<&str>) = args.iter().map(String::as_str).partition(|a| a.starts_with("--"));
    let [directory, question] = words[..] else { return Err(bad(USAGE)) };
    let named = |name: &str| options.iter().find_map(|option| option.strip_prefix(name));
    let (_children, workers) = match (named("--workers="), number(&options, "--local=")?) {
        (Some(list), _) => (None, list.split(',').map(String::from).collect()),
        (None, Some(count @ 1..)) => { let (local, addresses) = Local::start(count)?; (Some(local), addresses) }
        _ => return Err(bad(USAGE)),
    };
    let (directory, mut out) = (Path::new(directory), BufWriter::new(std::io::stdout()));
    let catalog = Catalog::open(directory)?;
    let threads = number(&options, "--threads=")?.unwrap_or(1).max(1);
    let run = Options {
        threads,
        memory: number(&options, "--memory=")?.unwrap_or(1024) << 20,
    };
    if question != "-" {
        answer(directory, &catalog, question, &workers, &run, &options, &mut out)?;
        return out.flush();
    }
    for question in std::io::stdin().lines() {
        let mut result = vec![];
        match answer(directory, &catalog, &question?, &workers, &run, &options, &mut result) {
            Ok(()) => out.write_all(&result)?,
            Err(error) => writeln!(out, "error: {error}")?,
        }
        writeln!(out, ".")?;
    }
    out.flush()
}

fn answer(directory: &Path, catalog: &Catalog, question: &str, workers: &[String], options: &Options, words: &[&str], out: &mut impl Write) -> Result<()> {
    let plan = rules::optimize(sql::plan(question, catalog)?, catalog);
    let fields = plan.fields();
    let stages = cut(plan);
    if words.contains(&"--explain") {
        return stages.iter().enumerate().try_for_each(|(i, stage)| write!(out, "stage {i}\n{stage}"));
    }
    let tables = pieces(directory, catalog)?;
    let mut question = Run::new(&stages, &tables, workers, options)?;
    let batches = question.answer()?;
    if words.contains(&"--analyze") {
        writeln!(out, "stage   tasks       ms  longest       rows      kB out")?;
        return question.costs.iter().enumerate().try_for_each(|(i, cost)| {
            writeln!(out, "{i:>5} {:>7} {:>8.0} {:>8.0} {:>10} {:>11.1}", cost.tasks, cost.seconds * 1e3, cost.longest * 1e3, cost.rows, cost.bytes as f64 / 1e3)
        });
    }
    writeln!(out, "{}", names(&fields))?;
    batches.iter().try_for_each(|batch| (0..batch.rows).try_for_each(|row| writeln!(out, "{}", line(&fields, run::cells(batch, row)))))
}
~~~

<!-- edit: cluster/src/lib.rs -->
~~~rust
//! One question, many machines.
~~~
~~~rust
//! One question, many machines.
pub mod boss;
pub mod shelf;
pub mod stages;
pub mod wire;
pub mod worker;
~~~

### Step 6. Three machines

<!-- run: cargo build -q --release && { for i in 1 2 3; do target/release/worker 127.0.0.1:710$i > /dev/null & done; sleep 0.5; } && three=127.0.0.1:7101,127.0.0.1:7102,127.0.0.1:7103 && question="SELECT t.country, count(*), avg(e.units) FROM events e JOIN tenants t ON e.tenant = t.tenant GROUP BY t.country ORDER BY 2 DESC LIMIT 3" && target/release/cluster data/shop "$question" --workers=$three && target/release/cluster data/shop "$question" --workers=$three --explain && target/release/cluster data/shop "$question" --workers=$three --analyze && kill $(jobs -p) -->

~~~bash
cargo build -q --release
for i in 1 2 3; do target/release/worker 127.0.0.1:710$i > /dev/null & done; sleep 0.5
three=127.0.0.1:7101,127.0.0.1:7102,127.0.0.1:7103
question="SELECT t.country, count(*), avg(e.units) FROM events e JOIN tenants t ON e.tenant = t.tenant GROUP BY t.country ORDER BY 2 DESC LIMIT 3"
target/release/cluster data/shop "$question" --workers=$three
target/release/cluster data/shop "$question" --workers=$three --explain
target/release/cluster data/shop "$question" --workers=$three --analyze
kill $(jobs -p)
~~~

~~~text
$ cargo build -q --release
$ for i in 1 2 3; do target/release/worker 127.0.0.1:710$i > /dev/null & done; sleep 0.5
$ three=127.0.0.1:7101,127.0.0.1:7102,127.0.0.1:7103
$ question="SELECT t.country, count(*), avg(e.units) FROM events e JOIN tenants t ON e.tenant = t.tenant GROUP BY t.country ORDER BY 2 DESC LIMIT 3"
$ target/release/cluster data/shop "$question" --workers=$three
country	count(*)	avg(e.units)
DE	2808972	47.19813485316503
US	2468661	47.25402848640801
CA	1658829	47.20802269379575
$ target/release/cluster data/shop "$question" --workers=$three --explain
stage 0
  Scan tenants [tenant, country]
stage 1
  Group by [t.country] count(*), sum(float(e.units)), count(e.units)
    Join on e.tenant = t.tenant
      Scan events [tenant, units]
      Scan #0 [tenant, country]
stage 2
  Limit 3
    Sort by count(*) desc
      Project country, count(*), avg(e.units)
        Project t.country, sum(count(*)), (sum(sum(float(e.units))) / float(sum(count(e.units))))
          Group by [t.country] sum(count(*)), sum(sum(float(e.units))), sum(count(e.units))
            Scan #1 [country, count(*), sum(float(e.units)), count(e.units)]
$ target/release/cluster data/shop "$question" --workers=$three --analyze
stage   tasks       ms  longest       rows      kB out
    0       1        1        1        200         2.1
    1      12      448      116         84         1.6
    2       1        7        7          3         0.1
$ kill $(jobs -p)
~~~

Read the stages from top to bottom. Stage 0 only copies the small table, so that all can have it. Stage 1 does nearly all the work, in 12 tasks. Its output is one row for each country and task, less than 2 kB from 10 million rows. The rest is putting together.

From now on, `--local=3` starts three workers and stops them again. Is it right? Ask DuckDB:

<!-- run: PROGRAM=cluster uv run -q python py/compare.py 15 --local=3 -->

~~~bash
PROGRAM=cluster uv run -q python py/compare.py 15 --local=3
~~~

~~~text
$ PROGRAM=cluster uv run -q python py/compare.py 15 --local=3
900 questions, all answers the same
~~~

### Step 7. Is it faster?

<!-- run: printf '%s\n' 'SELECT count(*), sum(units) FROM events WHERE kind = '\''sort'\'' AND units > 100' 'SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country' 'SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3' | (cat > /tmp/questions.txt) && while read -r question; do echo "$question" | cut -c1-90; /usr/bin/time -f "  the engine, 1 thread: %e s" target/release/engine data/shop "$question" --threads=1 > /dev/null; for count in 1 2 4 8; do /usr/bin/time -f "  $count workers: %e s" target/release/cluster data/shop "$question" --local=$count > /dev/null; done; done < /tmp/questions.txt && target/release/cluster data/shop "$(tail -1 /tmp/questions.txt)" --local=4 --analyze -->

~~~bash
cat > /tmp/questions.txt <<'E'
SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100
SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country
SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3
E
while read -r question; do
  echo "$question" | cut -c1-90
  /usr/bin/time -f "  the engine, 1 thread: %e s" target/release/engine data/shop "$question" --threads=1 > /dev/null
  for count in 1 2 4 8; do /usr/bin/time -f "  $count workers: %e s" target/release/cluster data/shop "$question" --local=$count > /dev/null; done
done < /tmp/questions.txt
target/release/cluster data/shop "$(tail -1 /tmp/questions.txt)" --local=4 --analyze
~~~

~~~text
$ cat > /tmp/questions.txt <<'E'
SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100
SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenant = t.tenant JOIN prices p ON e.kind = p.kind GROUP BY t.country
SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3
E
$ while read -r question; do
  echo "$question" | cut -c1-90
  /usr/bin/time -f "  the engine, 1 thread: %e s" target/release/engine data/shop "$question" --threads=1 > /dev/null
  for count in 1 2 4 8; do /usr/bin/time -f "  $count workers: %e s" target/release/cluster data/shop "$question" --local=$count > /dev/null; done
done < /tmp/questions.txt
SELECT count(*), sum(units) FROM events WHERE kind = 'sort' AND units > 100
  the engine, 1 thread: 0.38 s
  1 workers: 0.35 s
  2 workers: 0.21 s
  4 workers: 0.16 s
  8 workers: 0.14 s
SELECT t.country, count(*), sum(e.units * p.price) FROM events e JOIN tenants t ON e.tenan
  the engine, 1 thread: 1.77 s
  1 workers: 1.84 s
  2 workers: 1.06 s
  4 workers: 0.71 s
  8 workers: 0.58 s
SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3
  the engine, 1 thread: 4.20 s
  1 workers: 4.77 s
  2 workers: 4.20 s
  4 workers: 3.97 s
  8 workers: 4.09 s
$ target/release/cluster data/shop "$(tail -1 /tmp/questions.txt)" --local=4 --analyze
stage   tasks       ms  longest       rows      kB out
    0      16      446      147    3333342     11040.4
    1       1     3706     3705          3         0.0
~~~

- **The filter** is nearly three times as fast with eight workers. A quarter of a second of work was too little to gain more. Starting processes, connecting and planning take some hundredths of a second, and nobody can share that.
- **The two small joins** become three times as fast. The two small tables cost nothing to copy.
- **The many groups** gain nothing at all. Look at the last table: stage 0 is done in less than half a second, by all four workers. Then *one* task puts three million groups together, and that takes 3.7 seconds. More workers would only make stage 0 shorter.

And with one worker, the cluster is a little slower than the engine alone. That's what packing, sending and unpacking cost.

## Break it

The average is the classic mistake. Let every task send its average, and take the average of those:

<!-- run: question="SELECT count(*), avg(job) FROM events WHERE job < 250000" && target/release/engine data/shop "$question" | tail -1 && cp cluster/src/stages.rs /tmp/stages.rs && sed -i 's/Func::Avg => {/Func::Avg if n < 99 => both(Func::Avg, arg, Func::Avg),\n                &/' cluster/src/stages.rs && cargo build -q --release && target/release/cluster data/shop "$question" --local=4 | tail -1 && cp /tmp/stages.rs cluster/src/stages.rs && cargo build -q --release && target/release/cluster data/shop "$question" --local=4 | tail -1 -->

~~~bash
question="SELECT count(*), avg(job) FROM events WHERE job < 250000"
target/release/engine data/shop "$question" | tail -1
cp cluster/src/stages.rs /tmp/stages.rs
sed -i 's/Func::Avg => {/Func::Avg if n < 99 => both(Func::Avg, arg, Func::Avg),\n                &/' cluster/src/stages.rs
cargo build -q --release && target/release/cluster data/shop "$question" --local=4 | tail -1
cp /tmp/stages.rs cluster/src/stages.rs && cargo build -q --release
target/release/cluster data/shop "$question" --local=4 | tail -1
~~~

~~~text
$ question="SELECT count(*), avg(job) FROM events WHERE job < 250000"
$ target/release/engine data/shop "$question" | tail -1
750000	124999.5
$ cp cluster/src/stages.rs /tmp/stages.rs
$ sed -i 's/Func::Avg => {/Func::Avg if n < 99 => both(Func::Avg, arg, Func::Avg),\n                &/' cluster/src/stages.rs
$ cargo build -q --release && target/release/cluster data/shop "$question" --local=4 | tail -1
750000	162499.5
$ cp /tmp/stages.rs cluster/src/stages.rs && cargo build -q --release
$ target/release/cluster data/shop "$question" --local=4 | tail -1
750000	124999.5
~~~

The jobs from 0 to 249,999 have an average of 124,999.5, and it says 162,499.5. One task had 600,000 of these rows, another one had 150,000, and both averages counted the same. With evenly shared rows, the number would be nearly right, and nobody would notice for months.

## Check it

`count` and `sum` can be added up. `avg` can, if you carry two numbers. Which of these can you cut in two, and what do you have to carry? Think first, then look for the answer in the names of the functions that big engines have: the largest value, the variance, the median, the number of *different* customers.

<!-- run: target/release/cluster data/shop "SELECT count(*), min(units), sum(units), avg(units) FROM events WHERE job < 0" --local=2 && target/release/engine data/shop "SELECT count(*), min(units), sum(units), avg(units) FROM events WHERE job < 0" -->

~~~bash
target/release/cluster data/shop "SELECT count(*), min(units), sum(units), avg(units) FROM events WHERE job < 0" --local=2
target/release/engine data/shop "SELECT count(*), min(units), sum(units), avg(units) FROM events WHERE job < 0"
~~~

~~~text
$ target/release/cluster data/shop "SELECT count(*), min(units), sum(units), avg(units) FROM events WHERE job < 0" --local=2
count(*)	min(units)	sum(units)	avg(units)
0	NULL	NULL	NULL
$ target/release/engine data/shop "SELECT count(*), min(units), sum(units), avg(units) FROM events WHERE job < 0"
count(*)	min(units)	sum(units)	avg(units)
0	NULL	NULL	NULL
~~~

No rows at all, and still one row comes out, with a zero and three unknown values. Which of the two stages took care of that?

**Explain it:** Why does a stage end at a sort, and not at a filter? What travels in a partial aggregate, and what doesn't? Why are there more tasks than workers? Why does a worker not have to know that its table is on another machine? For which join is it wrong to give everybody the whole right side?

**Read.** Jeffrey Dean and Sanjay Ghemawat, [*MapReduce: Simplified Data Processing on Large Clusters*](https://research.google.com/archive/mapreduce-osdi04.pdf) (2004), sections 1 to 3. Find their name for the partial aggregate.

In the last question, one task at the end did most of the work, and the others watched. [Lesson 02](02-move-rows-by-key.md) shares that, too.
