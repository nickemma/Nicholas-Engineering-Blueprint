# 03 Two writers at once

## The problem

Two loaders add their batch to the same table at the same moment. Both read version 7, both write version 8, and the second one covers the first. Try it with your table from lesson 02, eight loaders with five batches each:

<!-- run: cargo build -q --release && target/release/lake data/race create events job:int tenant:text kind:text type:text happened:int units:int && { for loader in 1 2 3 4 5 6 7 8; do (for i in 1 2 3 4 5; do LAG=20 target/release/lake data/race append events data/new/00000.col > /dev/null; done) & done; wait; } && target/release/lake data/race sql "SELECT count(*) FROM events" && rm -r data/race -->

~~~bash
cargo build -q --release
target/release/lake data/race create events job:int tenant:text kind:text type:text happened:int units:int
for loader in 1 2 3 4 5 6 7 8; do
  (for i in 1 2 3 4 5; do LAG=20 target/release/lake data/race append events data/new/00000.col > /dev/null; done) &
done; wait
target/release/lake data/race sql "SELECT count(*) FROM events"
rm -r data/race
~~~

~~~text
$ cargo build -q --release
$ target/release/lake data/race create events job:int tenant:text kind:text type:text happened:int units:int
version 1: create, 0 rows
$ for loader in 1 2 3 4 5 6 7 8; do
  (for i in 1 2 3 4 5; do LAG=20 target/release/lake data/race append events data/new/00000.col > /dev/null; done) &
done; wait
$ target/release/lake data/race sql "SELECT count(*) FROM events"
count(*)
100000
8 requests to plan, 0 to answer, 4 kB
$ rm -r data/race
~~~

Forty times 20,000 rows are 800,000. All forty appends reported success. Most of them are gone, and nobody was told.

## The mental model

- **Don't lock. Check at the end.** Locks need somebody who keeps them, and who notices when their owner has died. Here, everybody just works, and the write of the snapshot decides: "version 8, but only if there's no version 8". This is **optimistic concurrency**. It's cheap as long as writers rarely meet.
- **If you lose, look again.** The table has moved on. Read the new version, and ask whether your change still makes sense on top of it.
- **An append always makes sense.** It needs nothing from the old rows. So the loser keeps its uploaded files and its manifest, and only writes another snapshot. Hardly any work is lost.
- **Other changes may not.** If you wanted to replace a file that somebody else has just deleted, you have to start over. That comes in lesson 05.
- **No answer isn't "no".** The connection may break after the store has written your version and before you hear about it. If you simply try again, your batch is in the table twice. So put a mark on your work, to recognise it later.

## The pattern

Read, prepare, and commit with a condition. If it fails, read again and decide again. If you don't know whether it failed, look for your own mark.

## Build it

### Step 1. Commit

<!-- edit: lake/src/table.rs -->
~~~rust
use std::hash::{BuildHasher, RandomState};
use std::io::Result;
use std::time::SystemTime;
~~~
~~~rust
use std::collections::BTreeMap;
use std::hash::{BuildHasher, RandomState};
use std::io::Result;
use std::time::{Duration, SystemTime};
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
    pub version: u64,
~~~
~~~rust
    pub version: u64,
    pub id: String, // chosen by the writer, so that it can recognise its own work
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
    pub manifests: Vec<String>,
~~~
~~~rust
    pub manifests: Vec<String>,
    pub batches: BTreeMap<String, u64>, // for each loader, the number of its last batch
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
}

fn snapshot_name(version: u64) -> String {
~~~
~~~rust
}

fn now() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn snapshot_name(version: u64) -> String {
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
        self.write(Snapshot { version: 1, what: "create".to_string(), columns, ..Snapshot::default() })
    }

    fn write(&self, mut snapshot: Snapshot) -> Result<Snapshot> {
        snapshot.millis = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
        self.store.put(&snapshot_name(snapshot.version), serde_json::to_vec(&snapshot)?)?;
        Ok(snapshot)
~~~
~~~rust
        let first = Snapshot { version: 1, id: fresh(), millis: now(), what: "create".to_string(), columns, ..Snapshot::default() };
        match self.store.create(&snapshot_name(1), serde_json::to_vec(&first)?)? {
            true => Ok(first),
            false => Err(bad("there's a table with this name")),
        }
    }

    /// Makes the next version from the newest one. If somebody else was faster, `change` is asked again, with their version.
    /// If `change` says None, there's nothing to do.
    fn commit(&self, change: impl Fn(Snapshot) -> Result<Option<Snapshot>>) -> Result<Snapshot> {
        let (id, mut tried) = (fresh(), None);
        for round in 0.. {
            let newest = self.snapshot(None)?;
            // An earlier try may have worked, although nobody told us.
            for version in tried.unwrap_or(u64::MAX)..=newest.version {
                let there = self.snapshot(Some(version))?;
                if there.id == id {
                    return Ok(there);
                }
            }
            let version = newest.version + 1;
            let Some(next) = change(newest.clone())? else { return Ok(newest) };
            let next = Snapshot { version, id: id.clone(), millis: now(), ..next };
            match self.store.create(&snapshot_name(version), serde_json::to_vec(&next)?) {
                Ok(true) => return Ok(next),
                Err(error) if round >= 5 => return Err(error),
                Ok(false) | Err(_) => tried = Some(version),
            }
            std::thread::sleep(Duration::from_millis(RandomState::new().hash_one(0) % (10 << round.min(6)))); // not all at the same moment again
        }
        unreachable!()
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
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
~~~
~~~rust
    /// Adds .col files. Readers see all of them at once, or none. A batch with a number that was there before is not added again.
    pub fn append(&self, files: Vec<Vec<u8>>, batch: Option<(&str, u64)>) -> Result<Snapshot> {
        let added = all(&files, |bytes| self.upload(bytes.clone()))?;
        let manifest = self.manifest(&added)?;
        self.commit(|mut now| {
            if let Some((loader, number)) = batch {
                if now.batches.get(loader).is_some_and(|&last| last >= number) {
                    return Ok(None);
                }
                now.batches.insert(loader.to_string(), number);
            }
            if let Some(file) = added.iter().find(|file| file.footer.schema != now.columns) {
                return Err(bad(format!("the table has other columns than {:?}", file.footer.schema)));
            }
            now.manifests.push(manifest.clone());
            now.rows += added.iter().map(|file| file.rows()).sum::<u64>();
            Ok(Some(Snapshot { what: format!("append {} files", added.len()), ..now }))
        })
~~~

Read `commit` slowly, because the whole module stands on it:

1. It reads the newest version.
2. It looks at all versions since its last try. If one of them has its own `id`, that try worked after all.
3. It asks `change` for the next version. `change` is a function, so it can be asked again with other facts.
4. It creates the snapshot. If the name is taken, or if there was no answer, it waits for a short random time and starts again.

`create` had the same problem as `write`: two programs could create the same table. The condition repairs both.

### Step 2. Batches that count once

The `id` helps a program that's still alive. But what if the loader itself crashes after its commit, and starts again? It doesn't remember anything. So let it say who it is and which batch this is. The snapshot remembers the last number of each loader, *in the same write* as the rows. Either both are there, or none:

<!-- edit: lake/src/main.rs -->
~~~rust
const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~
~~~rust
const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... [--batch=LOADER:NUMBER] | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~

<!-- edit: lake/src/main.rs -->
~~~rust
    match *command {
        "create" => done(table.create(rest.iter().map(|column| parse(column)).collect::<Result<_>>()?)?),
        "append" => done(table.append(rest.iter().map(std::fs::read).collect::<Result<_>>()?)?),
~~~
~~~rust
    let option = |name: &str| options.iter().find_map(|option| option.strip_prefix(name));
    match *command {
        "create" => done(table.create(rest.iter().map(|column| parse(column)).collect::<Result<_>>()?)?),
        "append" => {
            let batch = option("--batch=").and_then(|batch| batch.split_once(':')).and_then(|(loader, number)| Some((loader, number.parse().ok()?)));
            done(table.append(rest.iter().map(std::fs::read).collect::<Result<_>>()?, batch)?)
        }
~~~

<!-- edit: lake/src/main.rs -->
~~~rust
            let version = options.iter().find_map(|option| option.strip_prefix("--version=")?.parse().ok());
~~~
~~~rust
            let version = option("--version=").and_then(|n| n.parse().ok());
~~~

To test a lost answer, you must be able to lose one:

<!-- edit: lake/src/store.rs -->
~~~rust
use std::io::Result;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed};
~~~
~~~rust
use std::io::{ErrorKind, Result};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed};
~~~

<!-- edit: lake/src/store.rs -->
~~~rust
    lag: Duration, // extra time for each request, because a store on your own machine answers too fast
~~~
~~~rust
    lag: Duration, // extra time for each request, because a store on your own machine answers too fast
    lose: Arc<AtomicBool>, // LOSE_REPLY=1: the first create() works, and then says that it failed
~~~

<!-- edit: lake/src/store.rs -->
~~~rust
        let lag = std::env::var("LAG").ok().and_then(|ms| ms.parse().ok()).unwrap_or(0);
        Ok(Store { inside, runtime: Arc::new(Runtime::new()?), folder: Path::from(folder), lag: Duration::from_millis(lag), requests: Arc::default(), bytes: Arc::default() })
~~~
~~~rust
        let lose = Arc::new(AtomicBool::new(std::env::var("LOSE_REPLY").is_ok()));
        let lag = std::env::var("LAG").ok().and_then(|ms| ms.parse().ok()).unwrap_or(0);
        Ok(Store { inside, runtime: Arc::new(Runtime::new()?), folder: Path::from(folder), lag: Duration::from_millis(lag), lose, requests: Arc::default(), bytes: Arc::default() })
~~~

<!-- edit: lake/src/store.rs -->
~~~rust
        match self.ask(self.inside.put_opts(&self.path(name), bytes.into(), PutMode::Create.into())) {
~~~
~~~rust
        match self.ask(self.inside.put_opts(&self.path(name), bytes.into(), PutMode::Create.into())) {
            Ok(_) if self.lose.swap(false, Relaxed) => Err(ErrorKind::TimedOut.into()),
~~~

### Step 3. Once more, with eight

<!-- run: cargo build -q --release && target/release/lake data/race create events job:int tenant:text kind:text type:text happened:int units:int && { time (for loader in 1 2 3 4 5 6 7 8; do (for i in 1 2 3 4 5; do LAG=20 target/release/lake data/race append events data/new/00000.col --batch=loader$loader:$i > /dev/null; done) & done; wait); } && target/release/lake data/race sql "SELECT count(*) FROM events" && target/release/lake data/race log events | tail -1 -->

~~~bash
cargo build -q --release
target/release/lake data/race create events job:int tenant:text kind:text type:text happened:int units:int
time (for loader in 1 2 3 4 5 6 7 8; do
  (for i in 1 2 3 4 5; do LAG=20 target/release/lake data/race append events data/new/00000.col --batch=loader$loader:$i > /dev/null; done) &
done; wait)
target/release/lake data/race sql "SELECT count(*) FROM events"
target/release/lake data/race log events | tail -1
~~~

~~~text
$ cargo build -q --release
$ target/release/lake data/race create events job:int tenant:text kind:text type:text happened:int units:int
version 1: create, 0 rows
$ time (for loader in 1 2 3 4 5 6 7 8; do
  (for i in 1 2 3 4 5; do LAG=20 target/release/lake data/race append events data/new/00000.col --batch=loader$loader:$i > /dev/null; done) &
done; wait)

real	0m4.552s
user	0m0.113s
sys	0m0.530s
$ target/release/lake data/race sql "SELECT count(*) FROM events"
count(*)
800000
43 requests to plan, 0 to answer, 37 kB
$ target/release/lake data/race log events | tail -1
version 41: append 1 files, 800000 rows
~~~

800,000, and 41 versions. Nobody waited for a lock. But look at the time: a single append takes about 0.2 seconds with this lag, so the five of each loader would need one second alone. The rest went into tries that lost.

Now the two accidents, a loader that repeats its last batch, and an answer that gets lost:

<!-- run: target/release/lake data/race append events data/new/00000.col --batch=loader3:5 && LOSE_REPLY=1 target/release/lake data/race append events data/new/00001.col && target/release/lake data/race sql "SELECT count(*) FROM events" -->

~~~bash
target/release/lake data/race append events data/new/00000.col --batch=loader3:5
LOSE_REPLY=1 target/release/lake data/race append events data/new/00001.col
target/release/lake data/race sql "SELECT count(*) FROM events"
~~~

~~~text
$ target/release/lake data/race append events data/new/00000.col --batch=loader3:5
version 41: append 1 files, 800000 rows
$ LOSE_REPLY=1 target/release/lake data/race append events data/new/00001.col
version 42: append 1 files, 820000 rows
$ target/release/lake data/race sql "SELECT count(*) FROM events"
count(*)
820000
44 requests to plan, 0 to answer, 37 kB
~~~

The first changed nothing: still version 41. The second is there exactly once, although its first try "failed".

## Break it

Take the mark away, and lose the answer again:

<!-- run: cp lake/src/table.rs /tmp/table.rs && sed -i 's/if there.id == id {/if false {/' lake/src/table.rs && cargo build -q --release 2> /dev/null && LOSE_REPLY=1 target/release/lake data/race append events data/new/00001.col && target/release/lake data/race sql "SELECT count(*) FROM events" && cp /tmp/table.rs lake/src/table.rs && cargo build -q --release -->

~~~bash
cp lake/src/table.rs /tmp/table.rs
sed -i 's/if there.id == id {/if false {/' lake/src/table.rs
cargo build -q --release 2> /dev/null
LOSE_REPLY=1 target/release/lake data/race append events data/new/00001.col
target/release/lake data/race sql "SELECT count(*) FROM events"
cp /tmp/table.rs lake/src/table.rs && cargo build -q --release
~~~

~~~text
$ cp lake/src/table.rs /tmp/table.rs
$ sed -i 's/if there.id == id {/if false {/' lake/src/table.rs
$ cargo build -q --release 2> /dev/null
$ LOSE_REPLY=1 target/release/lake data/race append events data/new/00001.col
version 44: append 1 files, 860000 rows
$ target/release/lake data/race sql "SELECT count(*) FROM events"
count(*)
860000
46 requests to plan, 0 to answer, 39 kB
$ cp /tmp/table.rs lake/src/table.rs && cargo build -q --release
~~~

40,000 rows more, for a file of 20,000. This isn't a rare case that only a book would think of. Libraries repeat requests by themselves when they get no answer, `object_store` too. So your first try may work, its repetition may say "already exists", and the "somebody else" who was faster was you.

## Check it

The same race on the real store, with fewer writers:

<!-- run: . ./store.env && url=s3://lake/race-$RANDOM && target/release/lake $url create events job:int tenant:text kind:text type:text happened:int units:int && { target/release/lake $url create events job:int 2>&1 | cut -c1-90 || true; } && { for loader in 1 2 3; do (for i in 1 2 3; do target/release/lake $url append events data/new/00000.col --batch=loader$loader:$i > /dev/null; done) & done; wait; } && target/release/lake $url sql "SELECT count(*) FROM events" && rm -r data/race -->

~~~bash
. ./store.env
url=s3://lake/race-$RANDOM
target/release/lake $url create events job:int tenant:text kind:text type:text happened:int units:int
target/release/lake $url create events job:int 2>&1 | cut -c1-90 || true
for loader in 1 2 3; do
  (for i in 1 2 3; do target/release/lake $url append events data/new/00000.col --batch=loader$loader:$i > /dev/null; done) &
done; wait
target/release/lake $url sql "SELECT count(*) FROM events"
rm -r data/race
~~~

~~~text
$ . ./store.env
$ url=s3://lake/race-$RANDOM
$ target/release/lake $url create events job:int tenant:text kind:text type:text happened:int units:int
version 1: create, 0 rows
$ target/release/lake $url create events job:int 2>&1 | cut -c1-90 || true
Error: Custom { kind: InvalidData, error: "there's a table with this name" }
$ for loader in 1 2 3; do
  (for i in 1 2 3; do target/release/lake $url append events data/new/00000.col --batch=loader$loader:$i > /dev/null; done) &
done; wait
$ target/release/lake $url sql "SELECT count(*) FROM events"
count(*)
180000
12 requests to plan, 0 to answer, 8 kB
$ rm -r data/race
~~~

**How many commits can such a table take?** Each one needs a few requests one after the other, so with real lag it's a handful per second, for the *whole table*, no matter how many machines you have. That's why loaders collect rows for a minute, and why streaming systems let one program commit for all.

**Explain it:** Why does the loser of a commit not have to upload its data again? What does `change` get when it's asked for the second time? Why must the number of the batch be in the same write as the rows? How can "it's already there" mean that you have won? What limits the number of commits per second?

**Read.** Michael Armbrust and others, [*Delta Lake: High-Performance ACID Table Storage over Cloud Object Stores*](https://www.vldb.org/pvldb/vol13/p3411-armbrust.pdf) (2020), sections 2 and 3. How do they commit in a store that has no conditional write?

The rows are safe. In [lesson 04](04-change-the-columns.md), somebody wants other columns.
