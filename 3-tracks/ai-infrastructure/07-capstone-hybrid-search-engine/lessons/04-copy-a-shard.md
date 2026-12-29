# 04 Copy a shard

> Hybrid search engine capstone · Week 2 · Time: ~8 h · Builds on: 03, AI 06 lesson 09, Core 07

## The problem

Each post is in exactly one place. When that process dies, a quarter of every answer is gone until it's back, and when that disk dies, a quarter of the posts are gone for good.

So keep a second copy of each shard. That's easy to say, and then the questions start. How does the copy keep up with changes? What does it do after a crash halfway through copying? Who takes writes? And how do you know the two are the same?

## The mental model

AI 06's store already has what a copy needs. Everything is in files, a sealed file never changes, the active log only grows, and a manifest says which files count.

~~~text
 LEADER's directory                         COPY's directory
 ┌───────────────────────────┐              ┌───────────────────────────┐
 │ MANIFEST: 1, 2, active 3  │ ── 1. ask ─▶ │ MANIFEST: 1, active 2     │
 │ 000001.log  000001.graph  │              │ 000001.log  000001.graph  │
 │ 000002.log  000002.graph  │ ── 2. rest ▶ │ 000002.log ·······        │  the end of the log it was on
 │ 000003.log ····           │ ── 3. new ─▶ │ 000002.graph 000003.log   │  whole files
 └───────────────────────────┘              │ MANIFEST ◀── 4. last      │  now they count
      takes every write                     └───────────────────────────┘
~~~

| Term | Meaning here |
|---|---|
| **Leader** | The one replica that takes writes. Fixed: it's chosen by you, not by a vote |
| **Copy** | A replica that asks its leader for whatever is missing, ten times a second |
| **Position** | How far the copy has got: a manifest, and a number of bytes in the active log |
| **Behind** | How long ago the copy last knew it had everything |

What you get, and what you don't:

| Happens | Search | Write | Confirmed posts |
|---|---|---|---|
| The copy dies | Goes on | Goes on | Safe |
| The leader dies | Goes on, from the copy | Waits until it's back | Safe on its disk |
| The leader's **disk** dies | Goes on, from the copy | Waits for you to act | The last moment's may be lost |

The last cell is a choice. "Confirmed" means it's on the leader's disk, not on both. [Exercise 2](../exercises.md) changes that, and shows what it costs.

## The pattern

**Copy the files, and publish them last.** A copy is a store like any other, so it recovers like any other: whatever its manifest doesn't name was never there.

## Build it

### Step 1: Think of the bad moments

The leader never waits for the copy. It seals, merges and deletes files whenever it likes. For each of these, decide what the copy should do:

1. The copy has the list, and the leader merges files 1 and 2 into 4 before the copy has fetched file 2.
2. The copy was off for an hour. The log it was following has been sealed, merged and deleted.
3. The leader has written a record to its log, but hasn't synced it to the disk yet. The copy asks for the end of the log.
4. Somebody starts the copy of shard 2 with the address of shard 3.

<details>
<summary>Answers</summary>

1. File 2 is gone, so start again with a fresh list. What was already fetched isn't in any manifest, and will be cleaned up.
2. The same as a new copy: the list has files it doesn't have, so fetch them whole.
3. Leave the record out. If the power fails now, the leader comes back without it, and the copy would hold a post that never existed.
4. Refuse. Every store gets a random number when it's created, and copies share their leader's.

</details>

### Step 2: Let a log say how much of it is safe

Update `vsearch/src/log.rs`:

<!-- edit: vsearch/src/log.rs -->
~~~rust

/// A log that is being written to.
~~~

Replace it with:

~~~rust

/// Read records that were cut out of a log, from the end of one to the end of another.
pub fn decode_part(data: &[u8]) -> io::Result<Vec<Record>> {
    let data = [MAGIC, data].concat();
    match decode_all(&data) {
        Ok((records, end)) if end == data.len() => Ok(records),
        Ok(_) => Err(io::Error::other("part of a record is missing")),
        Err(e) => Err(io::Error::other(e)),
    }
}

/// A log that is being written to.
~~~

<!-- edit: vsearch/src/log.rs -->
~~~rust
    records: usize,
}
~~~

Replace it with:

~~~rust
    records: usize,
    bytes: u64,
}
~~~

<!-- edit: vsearch/src/log.rs -->
~~~rust
        sync_dir(path)?;
        Ok(Log { file, records: 0 })
    }
~~~

Replace it with:

~~~rust
        sync_dir(path)?;
        Ok(Log {
            file,
            records: 0,
            bytes: MAGIC.len() as u64,
        })
    }
~~~

<!-- edit: vsearch/src/log.rs -->
~~~rust
            records: records.len(),
        };
~~~

Replace it with:

~~~rust
            records: records.len(),
            bytes: end as u64,
        };
~~~

<!-- edit: vsearch/src/log.rs -->
~~~rust
        self.records += records.len();
        Ok(())
    }
~~~

Replace it with:

~~~rust
        self.records += records.len();
        self.bytes += bytes.len() as u64;
        Ok(())
    }

    /// How much of the file is on the disk, and whole.
    pub fn bytes(&self) -> u64 {
        self.bytes
    }
~~~

`bytes` only moves after `sync_data` has returned. That's question 3.

### Step 3: Copy a store

`Source` is wherever files come from. In the tests it's another store in the same process, and in `vsd` it's HTTP. Update `vsearch/src/store.rs`. Type `catch_up` slowly, because its order is the lesson:

<!-- edit: vsearch/src/store.rs -->
~~~rust
    fs::{self, File},
    io,
    path::{Path, PathBuf},
~~~

Replace it with:

~~~rust
    fs::{self, File},
    hash::{BuildHasher, RandomState},
    io::{self, Read, Seek},
    mem,
    path::{Path, PathBuf},
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
/// was left by a seal or a merge that never finished.
#[derive(Clone, Serialize, Deserialize)]
struct Manifest {
    dim: usize,
~~~

Replace it with:

~~~rust
/// was left by a seal or a merge that never finished.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Manifest {
    /// Drawn at random for a new store, and the same in every copy of it.
    #[serde(default)]
    id: u64,
    dim: usize,
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust

impl Manifest {
~~~

Replace it with:

~~~rust

fn file_name(path: &Path) -> String {
    path.file_name().unwrap().to_string_lossy().into_owned()
}

impl Manifest {
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
    fn load(dir: &Path) -> io::Result<Manifest> {
        let path = dir.join("MANIFEST");
        let line = fs::read_to_string(&path)?;
        let (checksum, text) = line.trim_end().split_once(' ').unwrap_or_default();
        if checksum != format!("{:08x}", crc32(text.as_bytes())) {
            return Err(invalid(&path, "checksum mismatch"));
        }
~~~

Replace it with:

~~~rust
    fn load(dir: &Path) -> io::Result<Manifest> {
        Manifest::parse(&fs::read_to_string(dir.join("MANIFEST"))?)
    }

    fn parse(line: &str) -> io::Result<Manifest> {
        let (checksum, text) = line.trim_end().split_once(' ').unwrap_or_default();
        if checksum != format!("{:08x}", crc32(text.as_bytes())) {
            return Err(invalid(Path::new("MANIFEST"), "checksum mismatch"));
        }
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
        manifest.remove_leftovers(dir)?;

        let mut state = State {
~~~

Replace it with:

~~~rust
        manifest.remove_leftovers(dir)?;
        let (state, writer) = Store::load(dir, manifest)?;
        Ok(Store {
            dir: dir.to_path_buf(),
            dim,
            seal_at,
            state: RwLock::new(state),
            turn: Mutex::new(()),
            writer: Mutex::new(Some(writer)),
            merging: Mutex::new(()),
            _lock: lock,
        })
    }

    /// Read back everything a manifest lists.
    fn load(dir: &Path, manifest: Manifest) -> io::Result<(State, Writer)> {
        let dim = manifest.dim;
        let mut state = State {
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
        state.link(&mut scratch);

        Ok(Store {
            dir: dir.to_path_buf(),
            dim,
            seal_at,
            state: RwLock::new(state),
            turn: Mutex::new(()),
            writer: Mutex::new(Some(Writer {
                log,
                manifest,
                scratch,
            })),
            merging: Mutex::new(()),
            _lock: lock,
        })
    }
~~~

Replace it with:

~~~rust
        state.link(&mut scratch);
        let writer = Writer {
            log,
            manifest,
            scratch,
        };
        Ok((state, writer))
    }
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
        let manifest = Manifest {
            dim,
~~~

Replace it with:

~~~rust
        let manifest = Manifest {
            id: RandomState::new().hash_one(dir), // every RandomState has its own keys
            dim,
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
        self.with_writer(|writer| {
            writer.log.append(records)?;
            for record in records {
                let mut state = self.change();
                state.apply(record);
                state.link(&mut writer.scratch);
            }
            if writer.log.len() >= self.seal_at {
~~~

Replace it with:

~~~rust
        self.with_writer(|writer| {
            self.add(writer, records)?;
            if writer.log.len() >= self.seal_at {
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
            Ok(())
        })
    }
~~~

Replace it with:

~~~rust
            Ok(())
        })
    }

    fn add(&self, writer: &mut Writer, records: &[Record]) -> io::Result<()> {
        writer.log.append(records)?;
        for record in records {
            let mut state = self.change();
            state.apply(record);
            state.link(&mut writer.scratch);
        }
        Ok(())
    }
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
            }
            let (old, mut kept): (Vec<_>, Vec<_>) = std::mem::take(&mut state.segments)
                .into_iter()
~~~

Replace it with:

~~~rust
            }
            let (old, mut kept): (Vec<_>, Vec<_>) = mem::take(&mut state.segments)
                .into_iter()
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
            fs::remove_file(graph_path(&self.dir, segment.number))?;
        }
        Ok(())
    }
}
~~~

Replace it with:

~~~rust
            fs::remove_file(graph_path(&self.dir, segment.number))?;
        }
        Ok(())
    }
}

/// Where a copy gets its files from.
pub trait Source {
    fn manifest(&self) -> io::Result<String>;
    /// A file from byte `from` on, or None if the store no longer has it.
    fn read(&self, name: &str, from: u64) -> io::Result<Option<Vec<u8>>>;
}

impl Source for Store {
    fn manifest(&self) -> io::Result<String> {
        fs::read_to_string(self.dir.join("MANIFEST"))
    }

    fn read(&self, name: &str, from: u64) -> io::Result<Option<Vec<u8>>> {
        let (manifest, bytes) = self.position()?;
        let active = log_path(&self.dir, manifest.active);
        let mut listed = manifest.sealed.iter().flat_map(|&n| {
            let paths = [log_path(&self.dir, n), graph_path(&self.dir, n)];
            paths.into_iter()
        });
        let path = self.dir.join(name);
        if path != active && !listed.any(|p| p == path) {
            return Ok(None);
        }
        let mut file = match File::open(&path) {
            // Merged away since we looked. Once it's open, it can be read to its end.
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            other => other?,
        };
        // Past `bytes` there may be a write that a power cut could still take back.
        let end = match path == active {
            true => bytes,
            false => file.metadata()?.len(),
        };
        let size = end.checked_sub(from);
        let size = size.ok_or_else(|| io::Error::other("the copy is ahead of its leader"))?;
        file.seek(io::SeekFrom::Start(from))?;
        let mut data = Vec::new();
        file.take(size).read_to_end(&mut data)?;
        Ok(Some(data))
    }
}

/// Copying.
impl Store {
    fn position(&self) -> io::Result<(Manifest, u64)> {
        self.with_writer(|writer| Ok((writer.manifest.clone(), writer.log.bytes())))
    }

    /// Fetch what the leader has and this copy hasn't. True means that this copy now
    /// has everything the leader had when it was asked. False means that the leader
    /// moved on meanwhile: try again. Nothing else may write to a copy.
    pub fn catch_up(&self, leader: &impl Source) -> io::Result<bool> {
        let _only_one = self.merging.lock().unwrap();
        let (mine, bytes) = self.position()?;
        let theirs = Manifest::parse(&leader.manifest()?)?;
        let same = theirs.id == mine.id;
        if !same && !(mine.sealed.is_empty() && bytes == 4) {
            return Err(invalid(&self.dir, "is a copy of some other store"));
        }
        if theirs.dim != self.dim {
            let text = format!("the leader holds {}-d vectors", theirs.dim);
            return Err(invalid(&self.dir, &text));
        }
        // The end of the log this copy has been following, which may be sealed by now.
        if same && (theirs.active == mine.active || theirs.sealed.contains(&mine.active)) {
            let name = file_name(&log_path(&self.dir, mine.active));
            let Some(new) = leader.read(&name, bytes)? else {
                return Ok(false); // merged away since we got the list
            };
            let records = log::decode_part(&new)?;
            if !records.is_empty() {
                self.with_writer(|writer| self.add(writer, &records))?;
            }
        }
        if theirs == mine {
            return Ok(true);
        }
        // Whole files next. None of them count until the manifest names them.
        let have = |n: u32| same && (n == mine.active || mine.sealed.contains(&n));
        let mut missing = Vec::new();
        for &number in &theirs.sealed {
            if !have(number) {
                missing.push(log_path(&self.dir, number));
            }
            if !(same && mine.sealed.contains(&number)) {
                missing.push(graph_path(&self.dir, number));
            }
        }
        if !have(theirs.active) {
            missing.push(log_path(&self.dir, theirs.active));
        }
        for path in missing {
            let Some(data) = leader.read(&file_name(&path), 0)? else {
                return Ok(false);
            };
            log::replace(&path, &data)?;
        }
        // Built to one side, while searches go on in the old state.
        let (state, writer) = Store::load(&self.dir, theirs.clone())?;
        self.with_writer(|old| {
            theirs.save(&self.dir)?;
            *old = writer;
            // The old state is dropped later, when no search is held up by it.
            Ok(mem::replace(&mut *self.change(), state))
        })?;
        theirs.remove_leftovers(&self.dir)?;
        Ok(true)
    }
}
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
mod tests {
    use std::collections::BTreeMap;
~~~

Replace it with:

~~~rust
mod tests {
    use std::{cell::Cell, collections::BTreeMap};
~~~

<!-- edit: vsearch/src/store.rs -->
~~~rust
        store.write(&[Record::Delete(9)]).unwrap();
    }
}
~~~

Replace it with:

~~~rust
        store.write(&[Record::Delete(9)]).unwrap();
    }

    /// A leader that something happens to each time it's asked for anything.
    struct Eventful<'a, F: Fn(usize) -> io::Result<()>> {
        leader: &'a Store,
        asked: Cell<usize>,
        event: F,
    }

    impl<F: Fn(usize) -> io::Result<()>> Eventful<'_, F> {
        fn happen(&self) -> io::Result<()> {
            self.asked.set(self.asked.get() + 1);
            (self.event)(self.asked.get())
        }
    }

    impl<F: Fn(usize) -> io::Result<()>> Source for Eventful<'_, F> {
        fn manifest(&self) -> io::Result<String> {
            self.happen()?;
            self.leader.manifest()
        }

        fn read(&self, name: &str, from: u64) -> io::Result<Option<Vec<u8>>> {
            self.happen()?;
            self.leader.read(name, from)
        }
    }

    fn catch_up_fully(copy: &Store, leader: &impl Source) {
        while !copy.catch_up(leader).unwrap() {}
    }

    /// Every file but the lock, with its contents.
    fn files(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        let paths = fs::read_dir(dir).unwrap().map(|e| e.unwrap().path());
        let ours = paths.filter(|p| !p.ends_with("LOCK"));
        ours.map(|p| (p.file_name().unwrap().into(), fs::read(p).unwrap()))
            .collect()
    }

    #[test]
    fn a_copy_ends_up_with_the_same_files_and_answers() {
        let (dir, copy_dir) = (Temporary::new("leader"), Temporary::new("copy"));
        let mut rng = Rng::new(9);
        let leader = Store::open(&dir.0, DIM, 10).unwrap();
        let mut copy = Store::open(&copy_dir.0, DIM, 10).unwrap();
        let mut memory = Memory::default();
        for step in 0..300 {
            let id = (rng.next_u64() % 40) as u32;
            let change = match rng.unit() < 0.3 {
                true => Record::Delete(id),
                false => Record::Put(post(id, step, &mut rng)),
            };
            leader.write(&[change]).unwrap();
            if rng.unit() < 0.05 {
                leader.merge().unwrap();
            }
            if rng.unit() < 0.05 {
                drop(copy);
                copy = Store::open(&copy_dir.0, DIM, 10).unwrap();
            }
            if rng.unit() < 0.1 {
                catch_up_fully(&copy, &leader);
                assert_eq!(files(&dir.0), files(&copy_dir.0), "after step {step}");
                assert_eq!(leader.posts(), copy.posts());
                let ask = post(1, step, &mut rng);
                let mut search = |store: &Store| {
                    let found = store.search("bo", "disk", &ask.vector, 10, &mut memory);
                    found.unwrap()
                };
                assert_eq!(search(&leader), search(&copy));
            }
        }
    }

    #[test]
    fn copying_survives_being_cut_off_and_a_leader_that_moves_on() {
        let mut rng = Rng::new(10);
        for stop_at in (1..100).step_by(4) {
            let (dir, copy_dir) = (Temporary::new("busy"), Temporary::new("cut"));
            let leader = Store::open(&dir.0, DIM, 10).unwrap();
            let posts: Vec<_> = (0..200)
                .map(|id| Record::Put(post(id % 30, 1, &mut rng)))
                .collect();
            let next = Cell::new(0);
            let write = |count: usize| {
                let some = &posts[next.get()..next.get() + count];
                leader.write(some).unwrap();
                next.set(next.get() + count);
            };
            write(35);
            let copy = Store::open(&copy_dir.0, DIM, 10).unwrap();
            catch_up_fully(&copy, &leader);
            write(23);
            // Between any two questions, the leader seals a log or merges them all.
            let moving = Eventful {
                leader: &leader,
                asked: Cell::new(0),
                event: |asked| {
                    if asked == stop_at {
                        return Err(io::Error::other("cut off"));
                    }
                    if asked < 12 {
                        write(7);
                    }
                    if asked < 12 && asked % 3 == 0 {
                        leader.merge()?;
                    }
                    Ok(())
                },
            };
            let done = loop {
                match copy.catch_up(&moving) {
                    Ok(_) if moving.asked.get() > 14 => break true,
                    Ok(_) => {}
                    Err(error) => {
                        assert_eq!(error.to_string(), "cut off");
                        break false;
                    }
                }
            };
            drop(copy);
            let copy = Store::open(&copy_dir.0, DIM, 10).unwrap();
            catch_up_fully(&copy, &leader);
            assert_eq!(files(&dir.0), files(&copy_dir.0), "cut off at {stop_at}");
            assert_eq!(leader.posts(), copy.posts());
            if done {
                assert!(stop_at > 12, "nothing happened");
                return;
            }
        }
        panic!("it never finishes");
    }

    #[test]
    fn a_copy_of_something_else_is_left_alone() {
        let names = ["one", "other", "copied"];
        let [one, other, dir] = names.map(Temporary::new);
        let mut rng = Rng::new(11);
        let [one, other, copy] = [&one, &other, &dir].map(|d| Store::open(&d.0, DIM, 10).unwrap());
        for id in 0..3 {
            one.write(&[Record::Put(post(id, 1, &mut rng))]).unwrap();
            other.write(&[Record::Put(post(id, 2, &mut rng))]).unwrap();
        }
        catch_up_fully(&copy, &one);
        let before = copy.posts();
        assert!(copy.catch_up(&other).is_err(), "another store");
        copy.write(&[Record::Delete(1)]).unwrap(); // which nobody should do
        assert!(copy.catch_up(&one).is_err(), "ahead of its leader");
        assert_eq!(before, one.posts());
        assert_eq!(copy.posts().len(), 2);
    }
}
~~~

- **The list comes first, then the data.** Everything on the list was finished before the copy asked. In the other order, a log could be sealed in between, and the copy would keep a shortened one for good.
- **`theirs.save` comes after every file.** Until then, a crash leaves the old manifest with all its files, and some extra ones that `remove_leftovers` deletes.
- **Any change to the list means reading everything back.** `load` is what `open` does. It's wasteful, because a seal re-reads files that haven't changed. It's also a function you already trust, and at 30,000 posts it takes 3 to 5 seconds, while searches go on in the old state. At 30 million you'd keep the unchanged segments.
- **`Eventful` is a leader with bad timing.** Whenever the copy asks for something, it writes, seals or merges first, and at one chosen moment it hangs up. The test tries many moments.

~~~bash
cargo test --release --manifest-path vsearch/Cargo.toml --lib store
~~~

<!-- run: cargo test --release --manifest-path vsearch/Cargo.toml --lib store -->

All seven tests pass, in about 10 seconds. The copy test compares the two directories byte for byte.

### Step 4: Copy over HTTP

Update `shard/Cargo.toml`. `ureq` is a small HTTP client that blocks, which suits a thread that does one thing at a time:

<!-- edit: shard/Cargo.toml -->
~~~toml
[dependencies]
axum = { version = "0.8.9", default-features = false, features = ["http1", "json", "tokio"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1.50", features = ["macros", "net", "rt-multi-thread", "signal", "sync", "time"] }
vsearch = { path = "../vsearch" }
~~~

Replace it with:

~~~toml
[dependencies]
axum = { version = "0.8.9", default-features = false, features = ["http1", "json", "query", "tokio"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1.50", features = ["macros", "net", "rt-multi-thread", "signal", "sync", "time"] }
ureq = { version = "3.6", default-features = false }
vsearch = { path = "../vsearch" }
~~~

Create `shard/src/copy.rs`:

<!-- file: shard/src/copy.rs -->
~~~rust
//! Keeping a copy: ask the leader, over and over, for whatever is missing.
use std::{
    io,
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use ureq::Agent;
use vsearch::store::{Source, Store};

const PAUSE: Duration = Duration::from_millis(100);

pub struct Copying {
    pub leader: String,
    /// When this copy last had everything. None until it has, since it started.
    complete: Mutex<Option<Instant>>,
    agent: Agent,
}

impl Copying {
    pub fn new(leader: &str) -> Copying {
        let config = Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(1)))
            .timeout_global(Some(Duration::from_secs(30)))
            .build();
        Copying {
            leader: leader.into(),
            complete: Mutex::new(None),
            agent: config.into(),
        }
    }

    /// The leader may have changed since then, or not: there's no way to tell from here.
    pub fn behind_ms(&self) -> Option<u64> {
        let complete = *self.complete.lock().unwrap();
        complete.map(|at| at.elapsed().as_millis() as u64)
    }

    pub fn run(&self, store: &Store) {
        let mut last = String::new();
        loop {
            // Count from before asking: a write may come in just after the answer.
            let asked = Instant::now();
            let now = match store.catch_up(self) {
                Ok(false) => continue,
                Ok(true) => {
                    *self.complete.lock().unwrap() = Some(asked);
                    "up to date".into()
                }
                Err(error) => error.to_string(),
            };
            if now != last {
                eprintln!("copying {}: {now}", self.leader);
                last = now;
            }
            thread::sleep(PAUSE);
        }
    }

    fn get(&self, name: &str, from: u64) -> io::Result<Option<Vec<u8>>> {
        let url = format!("http://{}/files/{name}?from={from}", self.leader);
        match self.agent.get(url).call() {
            Err(ureq::Error::StatusCode(410)) => Ok(None),
            other => {
                let mut body = other.map_err(io::Error::other)?.into_body();
                let all = body.with_config().limit(u64::MAX).read_to_vec();
                all.map(Some).map_err(io::Error::other)
            }
        }
    }
}

impl Source for Copying {
    fn manifest(&self) -> io::Result<String> {
        let data = self.get("MANIFEST", 0)?.unwrap_or_default();
        String::from_utf8(data).map_err(io::Error::other)
    }

    fn read(&self, name: &str, from: u64) -> io::Result<Option<Vec<u8>>> {
        self.get(name, from)
    }
}
~~~

Look at what `behind_ms` can and can't say. If the leader is unreachable, it grows, and there are two explanations: the leader is dead and nothing has changed, or the network between you is, and a thousand posts have. The copy can't tell them apart. Core 07 made the same point, and here it decides what you may promise. So the copy reports the number, and lesson 05 decides what to do with it.

Update `shard/src/lib.rs`:

<!-- edit: shard/src/lib.rs -->
~~~rust
//! One replica of one shard: an AI 06 store behind HTTP.
use std::{
~~~

Replace it with:

~~~rust
//! One replica of one shard: an AI 06 store behind HTTP.
pub mod copy;

use std::{
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
    Json, Router,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
~~~

Replace it with:

~~~rust
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
    log::{Document, Record},
    store::{Candidates, Memory, Store},
};
~~~

Replace it with:

~~~rust
    log::{Document, Record},
    store::{Candidates, Memory, Source, Store},
};

use copy::Copying;
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
    spare: Mutex<Vec<Memory>>,
}
~~~

Replace it with:

~~~rust
    spare: Mutex<Vec<Memory>>,
    /// Set if this is a copy. A leader has nobody to follow.
    pub copying: Option<Copying>,
}
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
    /// Run at most `running` searches at once, with `waiting` more in line.
    pub fn new(store: Store, running: usize, waiting: usize) -> Arc<Shard> {
        Arc::new(Shard {
~~~

Replace it with:

~~~rust
    /// Run at most `running` searches at once, with `waiting` more in line.
    pub fn new(
        store: Store,
        running: usize,
        waiting: usize,
        copying: Option<Copying>,
    ) -> Arc<Shard> {
        Arc::new(Shard {
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
            spare: Mutex::new(Vec::new()),
        })
~~~

Replace it with:

~~~rust
            spare: Mutex::new(Vec::new()),
            copying,
        })
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
        .route("/write", post(write))
        .route("/health", get(health))
~~~

Replace it with:

~~~rust
        .route("/write", post(write))
        .route("/files/{name}", get(file))
        .route("/health", get(health))
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust

async fn search(
~~~

Replace it with:

~~~rust

/// What was found, and how old this replica's posts may be.
#[derive(Serialize)]
struct Found {
    #[serde(flatten)]
    candidates: Candidates,
    behind_ms: u64,
}

async fn search(
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
    Json(question): Json<Question>,
) -> Reply<Candidates> {
    let budget = headers
~~~

Replace it with:

~~~rust
    Json(question): Json<Question>,
) -> Reply<Found> {
    let behind_ms = match &shard.copying {
        None => 0,
        // An empty copy would answer "nothing found", and be believed.
        Some(copying) => copying
            .behind_ms()
            .ok_or((StatusCode::MISDIRECTED_REQUEST, "still copying".into()))?,
    };
    let budget = headers
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
    });
    found.await?.map(Json).map_err(failure)
}

async fn write(State(shard): State<Arc<Shard>>, Json(changes): Json<Vec<Change>>) -> Reply<Value> {
    let count = changes.len();
~~~

Replace it with:

~~~rust
    });
    let candidates = found.await?.map_err(failure)?;
    Ok(Json(Found {
        candidates,
        behind_ms,
    }))
}

async fn write(State(shard): State<Arc<Shard>>, Json(changes): Json<Vec<Change>>) -> Reply<Value> {
    if shard.copying.is_some() {
        return Err((StatusCode::MISDIRECTED_REQUEST, "this is a copy".into()));
    }
    let count = changes.len();
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust

async fn health(State(shard): State<Arc<Shard>>) -> Json<Value> {
    Json(json!({
        "segments": shard.store.segments(),
~~~

Replace it with:

~~~rust

#[derive(Deserialize)]
struct Part {
    from: u64,
}

/// One of the store's files, for a copy to fetch.
async fn file(
    State(shard): State<Arc<Shard>>,
    Path(name): Path<String>,
    Query(part): Query<Part>,
) -> Result<Vec<u8>, Failure> {
    let read = task::spawn_blocking(move || match name.as_str() {
        "MANIFEST" => shard.store.manifest().map(|text| Some(text.into_bytes())),
        name => shard.store.read(name, part.from),
    });
    let data = read.await.expect("reading a file doesn't panic");
    data.map_err(failure)?
        .ok_or((StatusCode::GONE, "not part of the store any more".into()))
}

async fn health(State(shard): State<Arc<Shard>>) -> Json<Value> {
    let copying = shard.copying.as_ref();
    Json(json!({
        "copies": copying.map(|c| c.leader.clone()),
        "behind_ms": copying.map_or(Some(0), Copying::behind_ms),
        "segments": shard.store.segments(),
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
        let store = Store::open(&dir, 2, 100).unwrap();
        (Shard::new(store, running, waiting), Temporary(dir))
    }
~~~

Replace it with:

~~~rust
        let store = Store::open(&dir, 2, 100).unwrap();
        (Shard::new(store, running, waiting, None), Temporary(dir))
    }
~~~

<!-- edit: shard/src/lib.rs -->
~~~rust
    #[tokio::test]
    async fn work_that_cannot_be_done_in_time_is_refused() {
~~~

Replace it with:

~~~rust
    #[tokio::test]
    async fn a_copy_takes_no_writes_and_no_searches_until_it_is_complete() {
        let (leader, _dir) = shard("leader", 1, 0);
        let posts = json!([put(7, "disk full", [1.0, 0.0])]);
        assert_eq!(call(&leader, "/write", 0, posts.clone()).await.0, 200);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let gone = format!("http://{address}/files/000009.log?from=0");
        tokio::spawn(axum::serve(listener, router(leader)).into_future());

        let dir = Temporary(env::temp_dir().join(format!("shard-{}-copy", process::id())));
        let _ = fs::remove_dir_all(&dir.0);
        let store = Store::open(&dir.0, 2, 100).unwrap();
        let copy = Shard::new(store, 1, 0, Some(Copying::new(&address)));
        let question = json!({ "tenant": "ada", "text": "disk", "vector": null });
        let early = call(&copy, "/search", 1000, question.clone()).await;
        assert_eq!(early, (421, "still copying".into()));

        let working = Arc::clone(&copy);
        std::thread::spawn(move || working.copying.as_ref().unwrap().run(&working.store));
        let mut reply = early;
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(20)).await;
            reply = call(&copy, "/search", 1000, question.clone()).await;
            if reply.0 == 200 {
                break;
            }
        }
        let found: Value = serde_json::from_str(&reply.1).unwrap();
        assert_eq!(found["words"][0]["id"], 7);
        assert!(found["behind_ms"].as_u64().unwrap() < 5000);
        assert_eq!(call(&copy, "/write", 0, posts).await.0, 421);
        let status = task::spawn_blocking(move || ureq::get(gone).call().unwrap_err()).await;
        assert!(matches!(status.unwrap(), ureq::Error::StatusCode(410)));
    }

    #[tokio::test]
    async fn work_that_cannot_be_done_in_time_is_refused() {
~~~

**A copy that has never been complete refuses to search.** An empty one would answer "nothing found", quickly and confidently. The refusal is a 421, "you've asked the wrong server", and not the 503 that a busy leader gives. Lesson 05 will treat the two differently.

Replace `shard/src/main.rs`:

<!-- file: shard/src/main.rs -->
~~~rust
use std::{env, error::Error, net::SocketAddr, path::Path, sync::Arc, thread, time::Duration};

use shard::{Shard, copy::Copying, router};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
};
use vsearch::store::Store;

const USAGE: &str = "usage:
  vsd STORE_DIR DIM ADDRESS [SEAL_AT]
  vsd STORE_DIR DIM ADDRESS copy LEADER_ADDRESS";
/// Merge once this many logs have been sealed.
const MERGE_AT: usize = 4;

fn merge_forever(store: &Store) {
    loop {
        // The last segment is the one being written to.
        if store.segments().len() > MERGE_AT
            && let Err(error) = store.merge()
        {
            eprintln!("merge: {error}");
        }
        thread::sleep(Duration::from_secs(1));
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let (mut seal_at, mut copying) = (10_000, None);
    let (dir, dim, address) = match args.as_slice() {
        [dir, dim, address] => (dir, dim, address),
        [dir, dim, address, "copy", leader] => {
            copying = Some(Copying::new(leader));
            (dir, dim, address)
        }
        [dir, dim, address, at] => {
            seal_at = at.parse()?;
            (dir, dim, address)
        }
        _ => return Err(USAGE.into()),
    };
    let address: SocketAddr = address.parse()?;
    if !address.ip().is_loopback() {
        return Err("there's no authentication here: listen on loopback only".into());
    }
    let store = Store::open(Path::new(dir), dim.parse()?, seal_at)?;
    let cores = thread::available_parallelism()?.get();
    let running = (cores / 4).max(1);
    let shard = Shard::new(store, running, 8 * running, copying);

    let working = Arc::clone(&shard);
    thread::spawn(move || match &working.copying {
        // A copy gets its merged segments from the leader, like everything else.
        Some(copying) => copying.run(&working.store),
        None => merge_forever(&working.store),
    });

    let mut stop = signal(SignalKind::terminate())?;
    let listener = TcpListener::bind(address).await?;
    eprintln!("{dir}: listening on {}", listener.local_addr()?);
    axum::serve(listener, router(shard))
        .with_graceful_shutdown(async move {
            stop.recv().await;
        })
        .await?;
    eprintln!("{dir}: every request answered, stopping");
    Ok(())
}
~~~

~~~bash
cargo test --release --manifest-path shard/Cargo.toml
cargo build --release --manifest-path shard/Cargo.toml
~~~

<!-- run: cargo test --release --manifest-path shard/Cargo.toml && cargo clippy --release --all-targets --manifest-path shard/Cargo.toml -- -D warnings && cargo build --release --manifest-path shard/Cargo.toml -->

### Step 5: Four shards, eight processes

Update `lab/cluster.py`:

<!-- edit: lab/cluster.py -->
~~~python

Usage: python3 lab/cluster.py STORES_DIR SHARDS [FIRST_PORT]
"""

import signal
~~~

Replace it with:

~~~python

Usage: python3 lab/cluster.py STORES_DIR SHARDS [FIRST_PORT] [--copies]
"""

import json
import signal
~~~

<!-- edit: lab/cluster.py -->
~~~python
DIM = "384"
~~~

Replace it with:

~~~python
DIM = "384"
COPIES = 10  # a copy's port is its leader's plus this
~~~

<!-- edit: lab/cluster.py -->
~~~python

def start(store: Path, port: int) -> subprocess.Popen:
    return subprocess.Popen([vsd(), str(store), DIM, f"127.0.0.1:{port}"])


def wait_until_up(port: int, process: subprocess.Popen, seconds: float = 60) -> None:
    """A shard answers once it has read its store back."""
    deadline = time.monotonic() + seconds
~~~

Replace it with:

~~~python

def start(store: Path, port: int, *more: str) -> subprocess.Popen:
    return subprocess.Popen([vsd(), str(store), DIM, f"127.0.0.1:{port}", *more])


def wait_until_up(port: int, process: subprocess.Popen, seconds: float = 60) -> None:
    """A shard answers once it has read its store back, and a copy once it's complete."""
    deadline = time.monotonic() + seconds
~~~

<!-- edit: lab/cluster.py -->
~~~python
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1).close()
            return
        except OSError:
            time.sleep(0.1)
    raise SystemExit(f"the shard on port {port} isn't answering")
~~~

Replace it with:

~~~python
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as answer:
                if json.load(answer)["behind_ms"] is not None:
                    return
        except OSError:
            pass
        time.sleep(0.1)
    raise SystemExit(f"the shard on port {port} isn't answering")
~~~

<!-- edit: lab/cluster.py -->
~~~python
def main() -> None:
    stores, count = Path(sys.argv[1]), int(sys.argv[2])
    first = int(sys.argv[3]) if len(sys.argv) > 3 else 7001
    stores.mkdir(parents=True, exist_ok=True)
    # By default `kill` would end this program and leave the shards running.
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    ports = range(first, first + count)
    shards = [start(stores / f"shard{i}", port) for i, port in enumerate(ports)]
    try:
        for port, shard in zip(ports, shards, strict=True):
            wait_until_up(port, shard)
        print("ready:", ",".join(f"127.0.0.1:{port}" for port in ports), flush=True)
        shards[0].wait()
~~~

Replace it with:

~~~python
def main() -> None:
    args = [arg for arg in sys.argv[1:] if arg != "--copies"]
    copies = "--copies" in sys.argv
    stores, count = Path(args[0]), int(args[1])
    first = int(args[2]) if len(args) > 2 else 7001
    stores.mkdir(parents=True, exist_ok=True)
    # By default `kill` would end this program and leave the shards running.
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    ports = list(range(first, first + count))
    shards = [start(stores / f"shard{i}", port) for i, port in enumerate(ports)]
    if copies:
        for i in range(count):
            leader = f"127.0.0.1:{ports[i]}"
            ports.append(ports[i] + COPIES)
            shards.append(start(stores / f"copy{i}", ports[-1], "copy", leader))
    try:
        for port, shard in zip(ports, shards, strict=True):
            wait_until_up(port, shard)
        print("ready:", ",".join(f"127.0.0.1:{port}" for port in ports[:count]), flush=True)
        if copies:
            print("copies:", ",".join(f"127.0.0.1:{port}" for port in ports[count:]), flush=True)
        shards[0].wait()
~~~

<!-- run: python3 -m py_compile lab/cluster.py && rm -r lab/__pycache__ -->

Start with new, empty stores, so each gets a random number of its own. (The old ones all have 0.)

~~~bash
python3 lab/cluster.py stores/pairs 4 7001 --copies     # a terminal of its own
~~~

~~~bash
FOUR=127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003,127.0.0.1:7004
COPIES=127.0.0.1:7011,127.0.0.1:7012,127.0.0.1:7013,127.0.0.1:7014
./searchctl load data $FOUR
curl -s localhost:7001/health; echo; curl -s localhost:7011/health; echo
./searchctl compare data $FOUR $COPIES
~~~

~~~text
119961 posts in 31.8 s
{"behind_ms":0,"copies":null,"searching":0,"segments":[10000,10000,9991]}
{"behind_ms":3,"copies":"127.0.0.1:7001","searching":0,"segments":[10000,10000,9991]}
      nDCG@10   p50 ms   p99 ms
A      0.3353     2.54     5.45
B      0.3353     2.61     5.29
B - A: +0.0000 nDCG (+0.0000 to +0.0000)
same ten in the same order: 100%, posts in common: 10.0 of 10
~~~

In lesson 02, four shards and one index had the same quality and different answers. These two have the same *answers*, all 3,153 of them, because they have the same files. Stop the cluster and check:

~~~bash
for i in 0 1 2 3; do diff -r -x LOCK stores/pairs/shard$i stores/pairs/copy$i && echo "shard $i: same files"; done
~~~

The load took half as long again as in lesson 02 (31.8 s against 21.2 s), because one machine now does everything twice. During it, the copies were typically 1.1 s behind, and at worst 6.1 s.

### Step 6: Kill them, over and over

Create `lab/killcopy.py`. It writes without a pause, kills the copy or the leader at random moments, and starts them again:

<!-- file: lab/killcopy.py -->
~~~python
"""Kill a leader and its copy, over and over, during writes. Then compare them.

Usage: python3 lab/killcopy.py EMPTY_DIR [KILLS]
"""

import json
import math
import random
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import cluster

DIM = 16
LEADER, COPY = 7201, 7202
POSTS = 300


def call(port: int, path: str, body: object = None) -> dict:
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}", data, {"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def change(n: int) -> dict:
    """Change number n is always the same one."""
    rng = random.Random(n)
    post = rng.randrange(POSTS)
    if rng.random() < 0.3:
        return {"delete": post}
    vector = [rng.gauss(0, 1) for _ in range(DIM)]
    length = math.hypot(*vector)
    return {
        "put": {
            "id": post,
            "tenant": "ada",
            "title": f"change{n}",
            "body": "disk full " * post,
            "vector": [x / length for x in vector],
        }
    }


class Writer(threading.Thread):
    """Sends changes in order, each until the leader confirms it."""

    def __init__(self) -> None:
        super().__init__()
        self.titles: dict[int, str] = {}
        self.sent = 0
        self.stop = False

    def run(self) -> None:
        while not self.stop:
            changes = [change(self.sent + i) for i in range(5)]
            try:
                call(LEADER, "/write", changes)
            except (OSError, urllib.error.HTTPError):
                time.sleep(0.02)
                continue
            for one in changes:
                if "put" in one:
                    self.titles[one["put"]["id"]] = one["put"]["title"]
                else:
                    self.titles.pop(one["delete"], None)
            self.sent += len(changes)


def start(folder: Path, port: int, *more: str) -> subprocess.Popen:
    store, address = str(folder / str(port)), f"127.0.0.1:{port}"
    return subprocess.Popen(
        [cluster.vsd(), store, str(DIM), address, *more], stderr=subprocess.DEVNULL
    )


def files(folder: Path) -> dict[str, bytes]:
    try:
        return {p.name: p.read_bytes() for p in folder.iterdir() if p.name != "LOCK"}
    except FileNotFoundError:  # one was removed while we were reading
        return {}


def halfway(folder: Path) -> bool:
    """Whether there are files here that no manifest names yet."""
    manifest = json.loads((folder / "MANIFEST").read_text().split(" ", 1)[1])
    listed = {f"{n:06}.log" for n in [*manifest["sealed"], manifest["active"]]}
    return any(p.suffix in (".log", ".tmp") and p.name not in listed for p in folder.iterdir())


def main() -> None:
    folder, kills = Path(sys.argv[1]), int(sys.argv[2]) if len(sys.argv) > 2 else 100
    if folder.exists() and any(folder.iterdir()):
        raise SystemExit(f"{folder} isn't empty")
    commands = {LEADER: ["20"], COPY: ["copy", f"127.0.0.1:{LEADER}"]}
    running = {port: start(folder, port, *more) for port, more in commands.items()}
    writer, rng, cut = Writer(), random.Random(1), 0
    try:
        for port, process in running.items():
            cluster.wait_until_up(port, process)
        writer.start()
        for _ in range(kills):
            time.sleep(rng.uniform(0.02, 0.6))
            port = COPY if rng.random() < 0.7 else LEADER
            running[port].kill()
            running[port].wait()
            cut += port == COPY and halfway(folder / str(COPY))
            running[port] = start(folder, port, *commands[port])
            if port == LEADER:
                cluster.wait_until_up(port, running[port])
        writer.stop = True
        writer.join()
        cluster.wait_until_up(COPY, running[COPY])
        while files(folder / str(LEADER)) != files(folder / str(COPY)):
            time.sleep(0.2)
        # A copy writes a change to its file first and to its memory afterwards. So wait until it has
        # looked at the leader once more, from beginning to end, since the files were the same.
        same = time.monotonic()
        while (behind := call(COPY, "/health")["behind_ms"]) is None or behind > (time.monotonic() - same) * 1000:
            time.sleep(0.02)
        for post in range(POSTS):
            title = writer.titles.get(post)
            query = {"tenant": "ada", "text": title or "change", "vector": None}
            words = call(COPY, "/search", query)["words"]
            if title and [w["id"] for w in words] != [post]:
                raise SystemExit(f"post {post} was confirmed as {title}, and found: {words}")
    finally:
        writer.stop = True
        for process in running.values():
            process.kill()
            process.wait()
    print(f"{writer.sent} changes, {kills} kills, {cut} of them while the copy was fetching files")
    print("the copy has the same files, and every confirmed post")


if __name__ == "__main__":
    main()
~~~

~~~bash
python3 lab/killcopy.py /tmp/kill
~~~

<!-- run: python3 lab/killcopy.py stores/kill 20 && rm -r stores lab/__pycache__ -->

~~~text
5405 changes, 100 kills, 49 of them while the copy was fetching files
the copy has the same files, and every confirmed post
~~~

About half of all the kills landed while files were being fetched. **Always count that.** A crash test that never hits the dangerous moment passes for the wrong reason.

### Step 7: Break it: publish first

In `catch_up`, move `theirs.save(&self.dir)?;` up, to just before the comment `// Whole files next.` The copy looks better informed: it knows at once what it ought to have. Build `shard`, and run the kill test in a new directory:

~~~text
the shard on port 7202 stopped: status 1
~~~

Start that copy by hand and it says why:

~~~text
Error: Os { code: 2, kind: NotFound, message: "No such file or directory" }
~~~

Its manifest names a file it was killed before fetching. It can't start, and it won't get better by itself: it needs a person at three in the morning. Put the line back, and run `rm -r /tmp/kill`.

### Step 8: Lose the leader

Practise the bad day while it's a good one. Make a pair from one of your shards:

~~~bash
mkdir -p stores/pair && cp -r stores/pairs/shard0 stores/pair/leader
VSD=shard/target/release/vsd
$VSD stores/pair/leader 384 127.0.0.1:7201 & LEADER=$!
$VSD stores/pair/copy 384 127.0.0.1:7202 copy 127.0.0.1:7201 & COPY=$!
~~~

Ask the copy for its health until `behind_ms` is a number. That took about 3 seconds for 30,000 posts, from nothing. Now kill the leader without warning, and try both kinds of request:

~~~bash
kill -9 $LEADER
J='content-type: application/json'
curl -s localhost:7202/health; echo
curl -s localhost:7202/search -H "$J" -d '{"tenant":"unix","text":"eating my disk","vector":null}' | head -c 150; echo
curl -s localhost:7202/write -H "$J" -d '[{"delete":1}]' -w ' %{http_code}\n'
~~~

~~~text
{"behind_ms":4938,"copies":"127.0.0.1:7201","searching":0,"segments":[10000,10000,9991]}
{"meaning":[],"words":[{"id":19954,"title":"Show human readable file size in du","score":14.893921},{"id":26163,"title":"What could be the bottleneck 
this is a copy 421
~~~

Searches go on. Writes don't, and nobody will fix that but you. The copy's directory is an ordinary store, so making it the leader takes one restart, on the old leader's address:

~~~bash
kill $COPY; wait $COPY
$VSD stores/pair/copy 384 127.0.0.1:7201 & LEADER=$!
until curl -sf localhost:7201/health > /dev/null; do sleep 0.1; done
curl -s localhost:7201/write -H "$J" -d '[{"delete":1}]' -w ' %{http_code}\n'
~~~

~~~text
{"written":1} 200
~~~

Why not let a program do it? **Because a program can't tell a dead leader from a silent one.** Promote the copy while the old leader still runs, and you have two, each confirming writes that the other never sees. Doing it safely takes a vote among at least three, which is what Raft is for. This capstone stops here on purpose: search stays up without it, and a wrong promotion is worse than a write that waits.

Two rules for whoever does it by hand:

1. Make sure that the old leader is dead, and can't be started again by accident.
2. When it's back, give it an **empty directory** and start it as a copy. Its old log may hold confirmed writes that never reached the copy. Read them out first if you need them.

~~~bash
kill $LEADER; rm -r stores/pair
~~~

## Check it

~~~bash
cargo test --release --manifest-path vsearch/Cargo.toml --lib store
cargo test --release --manifest-path shard/Cargo.toml
python3 lab/killcopy.py /tmp/kill && rm -r /tmp/kill
~~~

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `is a copy of some other store` | The copy was started with the wrong leader's address, or its leader's directory was replaced |
| `the copy is ahead of its leader` | Something wrote to the copy, or the leader lost the end of its log. Empty the copy's directory and let it start again |
| `built over different vectors` | A log was copied without its end. The list has to be fetched before the log |
| `behind_ms` keeps growing | `vsd` prints the reason once each time it changes |
| The kill test never ends | The copy is behind and not catching up. Start it by hand on `/tmp/kill/7202` and read what it prints |

Next: [Survive the slow and the dead](05-survive-the-slow-and-the-dead.md).
