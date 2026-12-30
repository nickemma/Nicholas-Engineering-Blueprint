# 04 A machine dies

## The problem

If a machine breaks once in three years, then one of a thousand breaks every day. A question that takes an hour on all of them can't start again each time. And dying is the easy case. A machine can also hang, answer after everybody has given up on it, or sit behind a broken cable, alive and well, and nobody can reach it.

At the moment, any of these ends the question, or lets it wait forever:

<!-- run: question="SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3" && { for i in 1 2 3; do target/release/worker 127.0.0.1:710$i > /dev/null & done; sleep 0.5; } && { (sleep 0.4; kill -9 $!) & } && { target/release/cluster data/shop "$question" --workers=127.0.0.1:7101,127.0.0.1:7102,127.0.0.1:7103 || true; } && { kill $(jobs -p) 2> /dev/null || true; } -->

~~~bash
question="SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3"
for i in 1 2 3; do target/release/worker 127.0.0.1:710$i > /dev/null & done; sleep 0.5
(sleep 0.4; kill -9 $!) &
target/release/cluster data/shop "$question" --workers=127.0.0.1:7101,127.0.0.1:7102,127.0.0.1:7103 || true
kill $(jobs -p) 2> /dev/null || true
~~~

~~~text
$ question="SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3"
$ for i in 1 2 3; do target/release/worker 127.0.0.1:710$i > /dev/null & done; sleep 0.5
$ (sleep 0.4; kill -9 $!) &
$ target/release/cluster data/shop "$question" --workers=127.0.0.1:7101,127.0.0.1:7102,127.0.0.1:7103 || true
Error: Error { kind: UnexpectedEof, message: "failed to fill whole buffer" }
bash: line 11: 3471775 Killed                  target/release/worker 127.0.0.1:710$i > /dev/null
$ kill $(jobs -p) 2> /dev/null || true
~~~

## The mental model

- **You can't tell dead from slow.** All you know is that you haven't heard anything. So workers say "I'm still here" twice a second, and after three seconds of silence, you *decide* that one is dead. You may be wrong.
- **So a decision must hold.** Whoever has been declared dead stays dead for this question, even if it comes back with an answer. Close the connection, and never listen to it again. Then a result can't come twice.
- **Do it again, only what's missing.** A task has no secrets: same plan, same rows, same result. Its **lineage** says how to make its rows once more. That's cheaper than keeping three copies of everything, because most machines don't die.
- **With a machine, you lose more than its task.** All that it did before is on its shelf, too. The next stage needs that. So you may have to go back a stage, or two.
- **An answer comes out whole, or not at all.** Nothing is printed before all of it has arrived.

## The pattern

Suspect after a time, decide once, and repeat what's lost. Make every piece of work so that doing it twice is the same as doing it once, and take only one of the results.

## Build it

### Step 1. Signs of life

<!-- edit: cluster/src/wire.rs -->
~~~rust
    Failed(String),
~~~
~~~rust
    Working,                                             // nothing yet, but I'm alive
    Failed(String),                                      // it would fail everywhere
    Lost(String),                                        // I can't get the rows that this worker has
~~~

There are three ways to fail now, and they need three reactions. `Failed` is the fault of the question, like a sum that's too large. It would fail on every machine, so trying again is a waste. `Lost` isn't the fault of the one who says it. No answer at all is the third.

The worker does its task on another thread, and meanwhile sends `Working`:

<!-- edit: cluster/src/worker.rs -->
~~~rust
use crate::wire::{Answer, Ask, Piece, Place, Task, receive, send, send_bytes};
~~~
~~~rust
use crate::wire::{Answer, Ask, Piece, Place, Task, receive, send, send_bytes};
use colfile::bytes::bad;
~~~

<!-- edit: cluster/src/worker.rs -->
~~~rust
use std::net::{TcpListener, TcpStream};
~~~
~~~rust
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
~~~

<!-- edit: cluster/src/worker.rs -->
~~~rust
                let answer = run(&task, shelf);
~~~
~~~rust
                let answer = work(&task, shelf, &mut to)?;
~~~

<!-- edit: cluster/src/worker.rs -->
~~~rust
/// Does a task: opens its tables, runs its plan, and keeps what comes out.
fn run(task: &Task, shelf: &Shelf) -> Answer {
    let open = |piece: &Piece| Ok(match &piece.place {
        Place::File(path) => Reader::known(File::open(path)?, piece.footer.clone()),
        Place::Worker { address, output } => Reader::known(Remote { address: address.clone(), output: *output }, piece.footer.clone()),
~~~
~~~rust
/// Does a task, and says every half second that it's still at it.
fn work(task: &Task, shelf: &Shelf, to: &mut impl Write) -> Result<Answer> {
    let (done, wait) = channel();
    let gone = AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let done = done; // so that a panic drops it, and the other side hears about it
            let _ = done.send(run(task, shelf, &gone));
        });
        loop {
            match wait.recv_timeout(Duration::from_millis(500)) {
                Ok(answer) => return Ok(answer),
                Err(RecvTimeoutError::Disconnected) => return Ok(Answer::Failed("the task panicked".to_string())),
                Err(RecvTimeoutError::Timeout) => {
                    if let Err(error) = send(to, &Answer::Working).and_then(|()| to.flush()) {
                        gone.store(true, Relaxed); // nobody waits for the result any more
                        return Err(error);
                    }
                }
            }
        }
    })
}

fn run(task: &Task, shelf: &Shelf, gone: &AtomicBool) -> Answer {
    let lost = Arc::new(OnceLock::new());
    let open = |piece: &Piece| Ok(match &piece.place {
        Place::File(path) => Reader::known(File::open(path)?, piece.footer.clone()),
        Place::Worker { address, output } => Reader::known(Remote { address: address.clone(), output: *output, lost: lost.clone() }, piece.footer.clone()),
~~~

<!-- edit: cluster/src/worker.rs -->
~~~rust
        run::parallel(task.threads, || node.run(&mut |batch| packer.add(batch)))?;
        packer.finish()
    };
    match work() {
        Ok((file, footer, parts)) => Answer::Done { output: shelf.put(file), footer, parts },
        Err(error) => Answer::Failed(error.to_string()),
~~~
~~~rust
        run::parallel(task.threads, || node.run(&mut |batch| if gone.load(Relaxed) { Err(bad("not needed any more")) } else { packer.add(batch) }))?;
        packer.finish()
    };
    match (work(), lost.get()) {
        (Ok((file, footer, parts)), _) => Answer::Done { output: shelf.put(file), footer, parts },
        (Err(_), Some(address)) => Answer::Lost(address.clone()),
        (Err(error), None) => Answer::Failed(error.to_string()),
~~~

If that can't be sent, the coordinator is gone, and `gone` stops the task. Else a worker would go on calculating for a question that nobody waits for.

### Step 2. Patience has an end

<!-- edit: cluster/src/shelf.rs -->
~~~rust
use std::io::{BufWriter, Result, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
~~~
~~~rust
use std::hash::{BuildHasher, RandomState};
use std::io::{BufWriter, Result, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
~~~

<!-- edit: cluster/src/shelf.rs -->
~~~rust
    /// Keeps a file, and gives it a number.
    pub fn put(&self, file: File) -> u64 {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let name = NEXT.fetch_add(1, Relaxed);
~~~
~~~rust
    /// The name is a random number. If this worker dies and another one starts at its address, nobody must confuse their outputs.
    pub fn put(&self, file: File) -> u64 {
        let name = RandomState::new().hash_one(0);
~~~

<!-- edit: cluster/src/shelf.rs -->
~~~rust
    pub output: u64,
~~~
~~~rust
    pub output: u64,
    pub lost: Arc<OnceLock<String>>, // gets the address, if there's no answer
~~~

<!-- edit: cluster/src/shelf.rs -->
~~~rust
pub fn connect(address: &str) -> Result<TcpStream> {
    let stream = TcpStream::connect(address)?;
    stream.set_nodelay(true)?; // or small questions wait for more to come
    Ok(stream)
}
~~~
~~~rust
pub fn connect(address: &str, patience: Duration) -> Result<TcpStream> {
    let to = std::net::ToSocketAddrs::to_socket_addrs(address)?.next().ok_or_else(|| bad("no such address"))?;
    let stream = TcpStream::connect_timeout(&to, patience)?;
    stream.set_nodelay(true)?; // or small questions wait for more to come
    stream.set_read_timeout(Some(patience))?;
    stream.set_write_timeout(Some(patience))?;
    Ok(stream)
}

pub const PATIENCE: Duration = Duration::from_secs(3);
~~~

<!-- edit: cluster/src/shelf.rs -->
~~~rust
        self.ask(idle.map_or_else(|| connect(&self.address), Ok)?, offset, length)
~~~
~~~rust
        // An old connection may be dead although the worker isn't. A new one decides.
        let old = idle.and_then(|stream| self.ask(stream, offset, length).ok());
        let bytes = old.map_or_else(|| self.ask(connect(&self.address, PATIENCE)?, offset, length), Ok);
        bytes.inspect_err(|_| { let _ = self.lost.set(self.address.clone()); })
~~~

`lost` is a small detour. An error goes through half of the engine on its way up, and becomes a text there. So `Remote` writes down separately *who* didn't answer.

And the name of an output is a random number now. Think of a worker that dies, and somebody starts another one at the same address. With 1, 2, 3 as names, it would soon have an "output 3" of its own, and hand it out to somebody who wants the old one.

### Step 3. What's missing?

<!-- edit: cluster/src/boss.rs -->
~~~rust
use crate::shelf::{Remote, connect};
~~~
~~~rust
use crate::shelf::{PATIENCE, Remote, connect};
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
use std::collections::BTreeMap;
~~~
~~~rust
use std::collections::{BTreeMap, HashSet};
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
use std::sync::Mutex;
~~~
~~~rust
use std::sync::{Arc, Mutex, OnceLock};
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
/// The rows of one task.
~~~
~~~rust
/// The rows of one task. It says where they come from, and not where they are, because that may change.
#[derive(Clone, Debug)]
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
struct Output {
~~~
~~~rust
#[derive(Clone)]
struct Output {
    worker: usize,
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
/// What a stage has cost.
~~~
~~~rust
/// What a stage has cost.
#[derive(Clone, Default)]
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
    workers: Vec<(String, Mutex<TcpStream>)>,
    outputs: Vec<Vec<Output>>, // for each stage that's done, and each of its tasks
~~~
~~~rust
    workers: Vec<(String, Mutex<Option<TcpStream>>)>, // no stream: it's dead to us
    shares: Vec<Vec<Share>>, // for each stage, once we know them
    outputs: Vec<Vec<Option<Output>>>,
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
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
        for output in self.outputs.last().unwrap() {
            let file = open(&output.piece);
            for group in 0..file.footer.groups.len() {
                batches.push(load(&file, group)?);
            }
        }
        Ok(batches)
    }

    /// Decides who gets which rows.
~~~
~~~rust
    pub fn new(stages: &'a [Stage], tables: &'a BTreeMap<String, Vec<Piece>>, addresses: &[String], options: &'a Options) -> Run<'a> {
        // One connection to each worker for the whole question. When it closes, the worker throws our rows away.
        let workers = addresses.iter().map(|address| (address.clone(), Mutex::new(connect(address, PATIENCE).ok()))).collect();
        let n = stages.len();
        Run { stages, tables, options, workers, shares: vec![vec![]; n], outputs: vec![vec![]; n], costs: vec![Cost::default(); n] }
    }

    /// The rows of the answer. They come all or not at all.
    pub fn answer(&mut self) -> Result<Vec<Batch>> {
        let last = self.stages.len() - 1;
        loop {
            self.need(last)?;
            let lost = Arc::new(OnceLock::new());
            let read = |piece: &Piece| {
                let file = open(piece, &lost);
                (0..file.footer.groups.len()).map(|group| load(&file, group)).collect::<Result<Vec<_>>>()
            };
            match self.outputs[last].iter().flatten().map(|output| read(&output.piece)).collect::<Result<Vec<_>>>() {
                Ok(batches) => return Ok(batches.into_iter().flatten().collect()),
                Err(error) => self.bury(lost.get().ok_or(error)?),
            }
        }
    }

    fn complete(&self, stage: usize) -> bool {
        !self.shares[stage].is_empty() && self.outputs[stage].iter().all(Option::is_some)
    }

    /// Makes sure that all outputs of a stage are there. What a dead worker had is made again.
    fn need(&mut self, stage: usize) -> Result<()> {
        let inputs: Vec<usize> = tables(&self.stages[stage].plan).into_iter().filter_map(number).collect();
        while !self.complete(stage) {
            // Look at all of them again after each one: while we make the second input, a worker may die and take a piece of the first one along.
            while let Some(&input) = inputs.iter().find(|&&input| !self.complete(input)) {
                self.need(input)?;
            }
            if self.shares[stage].is_empty() {
                self.shares[stage] = self.share(stage);
                self.outputs[stage] = vec![None; self.shares[stage].len()];
            }
            let missing = (0..self.shares[stage].len()).filter(|&task| self.outputs[stage][task].is_none());
            let tasks = missing.map(|task| (task, self.task(stage, &self.shares[stage][task]))).collect();
            self.round(stage, tasks)?;
        }
        Ok(())
    }

    /// Decides who gets which rows. Only once for each stage: a second try must cut in the same places.
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
        let output = &self.outputs[stage][task];
~~~
~~~rust
        let output = self.outputs[stage][task].as_ref().expect("this stage is done");
~~~

<!-- edit: cluster/src/boss.rs -->
~~~rust
    /// Gives each task to a worker who's free, until none is left.
    fn round(&mut self, tasks: Vec<Task>) -> Result<()> {
        let (start, count) = (Instant::now(), tasks.len());
        let mut tasks: Vec<_> = tasks.into_iter().enumerate().collect();
        // Large ones first. The small ones fill the gaps at the end.
        tasks.sort_by_key(|(_, task)| task.tables.iter().flat_map(|(_, pieces)| pieces).map(|piece| rows(&piece.footer)).sum::<u64>());
        let (tasks, done) = (Mutex::new(tasks), Mutex::new(vec![]));
        let next = || tasks.lock().unwrap().pop();
        std::thread::scope(|scope| {
            let work = |(address, stream): &(String, Mutex<TcpStream>)| {
                let mut stream = stream.lock().unwrap();
                while let Some((number, task)) = next() {
                    let start = Instant::now();
                    send(&mut *stream, &Ask::Run(task))?;
                    match receive(&mut *stream)? {
                        Answer::Done { output, footer, parts } => {
                            let place = Place::Worker { address: address.clone(), output };
                            done.lock().unwrap().push((number, start.elapsed().as_secs_f64(), Output { piece: Piece { place, footer }, parts }));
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
            rows: done.iter().map(|(.., output)| rows(&output.piece.footer)).sum(),
            bytes: done.iter().map(|(.., output)| size(&output.piece.footer)).sum(),
        });
        self.outputs.push(done.into_iter().map(|(.., output)| output).collect());
        Ok(())
    }
}

fn open(piece: &Piece) -> Reader {
    match &piece.place {
        Place::Worker { address, output } => Reader::known(Remote { address: address.clone(), output: *output }, piece.footer.clone()),
~~~
~~~rust
    /// Gives each task to a worker who's free, once. If one dies, its task stays undone, and `need` will ask for another round.
    fn round(&mut self, stage: usize, mut tasks: Vec<(usize, Task)>) -> Result<()> {
        let start = Instant::now();
        // Large ones first. The small ones fill the gaps at the end.
        tasks.sort_by_key(|(_, task)| task.tables.iter().flat_map(|(_, pieces)| pieces).map(|piece| rows(&piece.footer)).sum::<u64>());
        let count = tasks.len();
        let (tasks, news) = (Mutex::new(tasks), Mutex::new(vec![]));
        let next = || tasks.lock().unwrap().pop();
        std::thread::scope(|scope| {
            for (worker, (_, stream)) in self.workers.iter().enumerate() {
                let (next, tasks, news) = (&next, &tasks, &news);
                scope.spawn(move || {
                    let mut stream = stream.lock().unwrap();
                    let Some(stream) = stream.as_mut() else { return };
                    while let Some((number, task)) = next() {
                        let start = Instant::now();
                        let answer = ask(stream, task);
                        let fine = matches!(answer, Ok(Answer::Done { .. }));
                        if matches!(answer, Ok(Answer::Failed(_) | Answer::Lost(_))) {
                            tasks.lock().unwrap().clear(); // the others would fail, too
                        }
                        news.lock().unwrap().push((worker, number, answer, start.elapsed().as_secs_f64()));
                        if !fine {
                            return;
                        }
                    }
                });
            }
        });
        let cost = &mut self.costs[stage];
        cost.tasks += count;
        cost.seconds += start.elapsed().as_secs_f64();
        let mut dead = HashSet::new();
        for (worker, number, answer, seconds) in news.into_inner().unwrap() {
            let address = &self.workers[worker].0;
            match answer {
                Ok(Answer::Done { output, footer, parts }) => {
                    let cost = &mut self.costs[stage];
                    cost.rows += rows(&footer);
                    cost.bytes += size(&footer);
                    cost.longest = cost.longest.max(seconds);
                    let place = Place::Worker { address: address.clone(), output };
                    self.outputs[stage][number] = Some(Output { worker, piece: Piece { place, footer }, parts });
                }
                Ok(Answer::Failed(why)) => return Err(bad(why)),
                Ok(Answer::Lost(address)) => drop(dead.insert(address)),
                Ok(_) | Err(_) => drop(dead.insert(address.clone())),
            }
        }
        dead.iter().for_each(|address| self.bury(address));
        if self.workers.iter().all(|(_, stream)| stream.lock().unwrap().is_none()) {
            return Err(bad("no worker is left"));
        }
        Ok(())
    }

    /// Never asks this worker again, and forgets all that it had.
    fn bury(&mut self, address: &str) {
        let Some(dead) = self.workers.iter().position(|(a, _)| a == address) else { return };
        if self.workers[dead].1.lock().unwrap().take().is_some() {
            eprintln!("{address} is gone");
        }
        self.outputs.iter_mut().flatten().for_each(|output| drop(output.take_if(|output| output.worker == dead)));
    }
}

/// Gives a worker a task, and waits. As long as it says that it's working, we're patient.
fn ask(stream: &mut TcpStream, task: Task) -> Result<Answer> {
    send(stream, &Ask::Run(task))?;
    loop {
        match receive(stream)? {
            Answer::Working => {}
            answer => return Ok(answer),
        }
    }
}

fn open(piece: &Piece, lost: &Arc<OnceLock<String>>) -> Reader {
    match &piece.place {
        Place::Worker { address, output } => Reader::known(Remote { address: address.clone(), output: *output, lost: lost.clone() }, piece.footer.clone()),
~~~

<!-- edit: cluster/src/main.rs -->
~~~rust
    let mut question = Run::new(&stages, &tables, workers, options)?;
~~~
~~~rust
    let mut question = Run::new(&stages, &tables, workers, options);
~~~

`need` is the heart of it. Read it like a sentence: *to have all outputs of this stage, find those that are missing; for them, I need all outputs of the stages before; then run the missing tasks, and look again.* Without failures, it goes through the stages just once. If a worker dies, `bury` makes holes in the lists of *all* stages, and `need` fills only those that somebody still asks for.

There are two traps. We fell into the first one ourselves, and only the gate's killing at random moments showed it. A join needs *two* stages before it. The first was complete, then a worker died while the second was being made, and took a piece of the first along. So after each step, `need` looks at all of them again.

The second trap is why there are `shares`. Say a large part was split in three, and one of the three tasks got lost, together with some outputs of the stage before. If we'd now decide *again* who gets what, the new cut might fall in another place. Then some rows would come twice, and others not at all. So a share is decided once. It says "the rows from tasks 4 to 9", and not where these rows are, because that changes.

### Step 4. Kill one

<!-- run: cargo build -q --release && PROGRAM=cluster uv run -q python py/compare.py 15 --local=3 && printf '%s\n' '# accident.sh SIGNAL SECONDS [OPTIONS]: four workers, and after some time one of them gets a signal' 'question="SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3"' 'workers=""' 'for i in 1 2 3 4; do target/release/worker 127.0.0.1:711$i > /dev/null & workers+=,127.0.0.1:711$i; done' 'sleep 0.5' '(sleep $2; kill -$1 $!) &' '/usr/bin/time -f "%e s" target/release/cluster data/shop "$question" --workers=${workers:1} $3' 'kill -9 $(jobs -p) 2> /dev/null' 'wait 2> /dev/null' | (cat > /tmp/accident.sh) && bash /tmp/accident.sh CONT 0 && bash /tmp/accident.sh KILL 0.3 && bash /tmp/accident.sh KILL 0.3 --analyze -->

~~~bash
cargo build -q --release
PROGRAM=cluster uv run -q python py/compare.py 15 --local=3
cat > /tmp/accident.sh <<'E'
# accident.sh SIGNAL SECONDS [OPTIONS]: four workers, and after some time one of them gets a signal
question="SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3"
workers=""
for i in 1 2 3 4; do target/release/worker 127.0.0.1:711$i > /dev/null & workers+=,127.0.0.1:711$i; done
sleep 0.5
(sleep $2; kill -$1 $!) &
/usr/bin/time -f "%e s" target/release/cluster data/shop "$question" --workers=${workers:1} $3
kill -9 $(jobs -p) 2> /dev/null
wait 2> /dev/null
E
bash /tmp/accident.sh CONT 0
bash /tmp/accident.sh KILL 0.3
bash /tmp/accident.sh KILL 0.3 --analyze
~~~

~~~text
$ cargo build -q --release
$ PROGRAM=cluster uv run -q python py/compare.py 15 --local=3
900 questions, all answers the same
$ cat > /tmp/accident.sh <<'E'
# accident.sh SIGNAL SECONDS [OPTIONS]: four workers, and after some time one of them gets a signal
question="SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3"
workers=""
for i in 1 2 3 4; do target/release/worker 127.0.0.1:711$i > /dev/null & workers+=,127.0.0.1:711$i; done
sleep 0.5
(sleep $2; kill -$1 $!) &
/usr/bin/time -f "%e s" target/release/cluster data/shop "$question" --workers=${workers:1} $3
kill -9 $(jobs -p) 2> /dev/null
wait 2> /dev/null
E
$ bash /tmp/accident.sh CONT 0
job	count(*)	sum(units)
191	3	200
423	3	200
905	3	200
1.27 s
$ bash /tmp/accident.sh KILL 0.3
127.0.0.1:7114 is gone
job	count(*)	sum(units)
191	3	200
423	3	200
905	3	200
1.46 s
/tmp/accident.sh: line 7: 3513133 Killed                  target/release/worker 127.0.0.1:711$i > /dev/null
$ bash /tmp/accident.sh KILL 0.3 --analyze
127.0.0.1:7114 is gone
stage   tasks       ms  longest       rows      kB out
    0      20      487      104    3966677     13239.4
    1       8      956      362         24         0.3
    2       1        4        4          3         0.0
1.45 s
/tmp/accident.sh: line 7: 3513272 Killed                  target/release/worker 127.0.0.1:711$i > /dev/null
~~~

The first run is without an accident. In the second, a worker died after 0.3 seconds, and the answer is the same, a fifth of a second later. The third run shows why: stage 0 has 16 tasks, and 20 were done. One was lost with the worker, and three that it had finished before were made again, because their rows were lost with it.

`rows` and `kB out` count these twice. The answer doesn't.

Now one that hangs. `STOP` freezes a process: its connections stay open, but it says nothing.

<!-- run: bash /tmp/accident.sh STOP 0.3 -->

~~~bash
bash /tmp/accident.sh STOP 0.3
~~~

~~~text
$ bash /tmp/accident.sh STOP 0.3
127.0.0.1:7114 is gone
job	count(*)	sum(units)
191	3	200
423	3	200
905	3	200
4.26 s
~~~

Right again, but three seconds later. That's the time in which we weren't sure.

## Break it

Three seconds are long. Why not a third of a second?

<!-- run: cp cluster/src/shelf.rs /tmp/shelf.rs && sed -i 's/Duration::from_secs(3)/Duration::from_millis(300)/' cluster/src/shelf.rs && cargo build -q --release && { bash /tmp/accident.sh CONT 0 || true; } && cp /tmp/shelf.rs cluster/src/shelf.rs && cargo build -q --release -->

~~~bash
cp cluster/src/shelf.rs /tmp/shelf.rs
sed -i 's/Duration::from_secs(3)/Duration::from_millis(300)/' cluster/src/shelf.rs
cargo build -q --release
bash /tmp/accident.sh CONT 0 || true
cp /tmp/shelf.rs cluster/src/shelf.rs && cargo build -q --release
~~~

~~~text
$ cp cluster/src/shelf.rs /tmp/shelf.rs
$ sed -i 's/Duration::from_secs(3)/Duration::from_millis(300)/' cluster/src/shelf.rs
$ cargo build -q --release
$ bash /tmp/accident.sh CONT 0 || true
127.0.0.1:7114 is gone
127.0.0.1:7113 is gone
127.0.0.1:7111 is gone
127.0.0.1:7112 is gone
Error: Custom { kind: InvalidData, error: "no worker is left" }
Command exited with non-zero status 1
0.68 s
$ cp /tmp/shelf.rs cluster/src/shelf.rs && cargo build -q --release
~~~

Nobody was ill, and all were declared dead, because a sign of life comes only twice a second. That's an exaggeration, but it happens for real: the workers are busy, the network is full, the signs come late, and healthy machines get buried. Their work goes to the others, which are then even busier. Too much patience costs seconds. Too little can cost everything.

## Check it

What if the *coordinator* dies? Its workers have files for it on their shelves. Look whether they stay:

<!-- run: question="SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3" && { target/release/worker 127.0.0.1:7121 > /dev/null & worker=$!; } && sleep 0.3 && files() { ls -l /proc/$worker/fd | grep -c deleted || true; } && { target/release/cluster data/shop "$question" --workers=127.0.0.1:7121 > /dev/null & boss=$!; } && sleep 2; echo "$(files) files while it works" && kill -9 $boss; sleep 3; echo "$(files) files after the coordinator's death" && target/release/cluster data/shop "$question" --workers=127.0.0.1:7121 | tail -1 && kill $worker -->

~~~bash
question="SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3"
target/release/worker 127.0.0.1:7121 > /dev/null & worker=$!
sleep 0.3
files() { ls -l /proc/$worker/fd | grep -c deleted || true; }
target/release/cluster data/shop "$question" --workers=127.0.0.1:7121 > /dev/null & boss=$!
sleep 2; echo "$(files) files while it works"
kill -9 $boss; sleep 3; echo "$(files) files after the coordinator's death"
target/release/cluster data/shop "$question" --workers=127.0.0.1:7121 | tail -1
kill $worker
~~~

~~~text
$ question="SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 3"
$ target/release/worker 127.0.0.1:7121 > /dev/null & worker=$!
$ sleep 0.3
$ files() { ls -l /proc/$worker/fd | grep -c deleted || true; }
$ target/release/cluster data/shop "$question" --workers=127.0.0.1:7121 > /dev/null & boss=$!
$ sleep 2; echo "$(files) files while it works"
5 files while it works
$ kill -9 $boss; sleep 3; echo "$(files) files after the coordinator's death"
bash: line 20: 3514039 Killed                  target/release/cluster data/shop "$question" --workers=127.0.0.1:7121 > /dev/null
0 files after the coordinator's death
$ target/release/cluster data/shop "$question" --workers=127.0.0.1:7121 | tail -1
905	3	200
$ kill $worker
~~~

The connection is the lease. When it breaks, the worker cleans up. The question itself is lost, and somebody has to ask it again. For a question that's fine. For a job that *writes* something, it isn't: it must be able to say "I've done this already". You built that in the last module: the number of the batch, in the same commit as the rows.

**Explain it:** Why can't you be sure that a machine is dead? What protects us if a "dead" one comes back? Why may a single death send you back two stages? Why must a second try use the same shares? What must be true for a task before you may run it twice? Which failures should *not* be tried again?

**Read.** The section *Fault Tolerance* in the [MapReduce paper](https://research.google.com/archive/mapreduce-osdi04.pdf) from lesson 01 (3.3). How do they make sure that a task that ran twice counts once? And look at *Backup Tasks* (3.6). You'll need that for the gate.

It's shared, it's balanced, and it survives. [Lesson 05](05-is-it-worth-it.md) asks whether it was worth it.
