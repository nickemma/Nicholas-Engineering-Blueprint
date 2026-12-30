# 01 What a bucket promises

## The problem

A directory looks like a bucket: names, and bytes behind them. So people copy programs from one to the other, and most of the time it works. But a program that relied on renaming a file, on adding to its end, or on asking "is it there already?" is now wrong. You'll only find out on the day when two of them run at once.

Before you build on something, find out what it promises.

## The mental model

- **An object is written whole, or not at all.** Nobody ever sees half of one. You can't change a byte in the middle, and you can't add to the end. You can only replace it.
- **There are no directories.** `events/data/1.col` is one long name with slashes in it. "List a folder" means: give me all names that start like this.
- **There's no rename.** What tools call a rename is a copy and a delete, for each object. A folder with 10,000 files takes 20,000 requests, and in the middle, half of it is here and half there.
- **Every request costs time and money.** In Amazon's S3, 10 to 50 milliseconds until the first byte, and a fraction of a cent per thousand requests. After that, the bytes come fast. One request for 1 MB costs about as much as one for 1 kB.
- **But you may ask often at the same time.** A hundred requests at once take hardly longer than one.
- **Read your own writes:** after a write is confirmed, everybody sees it. S3 has promised that since 2020. Older books say otherwise.
- **"Only if there's none":** a write can carry a condition. That's the only tool in the box that can decide between two writers. We'll build everything on it.

## The pattern

Few requests, many at once, and nothing but whole objects. Whatever must happen only once has to be *one* conditional write.

## Build it

### Step 1. Talk to it by hand

S3 is HTTP. `curl` can sign the requests, so look at a few:

<!-- run: . ./store.env && s3() { curl -s --aws-sigv4 aws:amz:us-east-1:s3 --user lab:lab-secret -w '%{http_code}\n' "$@"; } && s3 -X PUT --data-binary 'the first ten bytes, and more' $AWS_ENDPOINT/lake/hello && s3 -r 4-8 $AWS_ENDPOINT/lake/hello && s3 -X PUT --data-binary 'another one' -H 'If-None-Match: *' $AWS_ENDPOINT/lake/hello | tail -c 4 && s3 -X PUT --data-binary 'another one' -H 'If-None-Match: *' $AWS_ENDPOINT/lake/new-$RANDOM && { s3 "$AWS_ENDPOINT/lake?list-type=2&prefix=he" | grep -o '<Key>[^<]*'; } -->

~~~bash
. ./store.env
s3() { curl -s --aws-sigv4 aws:amz:us-east-1:s3 --user lab:lab-secret -w '%{http_code}\n' "$@"; }
s3 -X PUT --data-binary 'the first ten bytes, and more' $AWS_ENDPOINT/lake/hello
s3 -r 4-8 $AWS_ENDPOINT/lake/hello
s3 -X PUT --data-binary 'another one' -H 'If-None-Match: *' $AWS_ENDPOINT/lake/hello | tail -c 4
s3 -X PUT --data-binary 'another one' -H 'If-None-Match: *' $AWS_ENDPOINT/lake/new-$RANDOM
s3 "$AWS_ENDPOINT/lake?list-type=2&prefix=he" | grep -o '<Key>[^<]*'
~~~

~~~text
$ . ./store.env
$ s3() { curl -s --aws-sigv4 aws:amz:us-east-1:s3 --user lab:lab-secret -w '%{http_code}\n' "$@"; }
$ s3 -X PUT --data-binary 'the first ten bytes, and more' $AWS_ENDPOINT/lake/hello
200
$ s3 -r 4-8 $AWS_ENDPOINT/lake/hello
first206
$ s3 -X PUT --data-binary 'another one' -H 'If-None-Match: *' $AWS_ENDPOINT/lake/hello | tail -c 4
412
$ s3 -X PUT --data-binary 'another one' -H 'If-None-Match: *' $AWS_ENDPOINT/lake/new-$RANDOM
200
$ s3 "$AWS_ENDPOINT/lake?list-type=2&prefix=he" | grep -o '<Key>[^<]*'
<Key>hello
~~~

- **206** is "a part of it", the five bytes from 4 to 8. That's all a columnar file needs.
- **412** is "precondition failed": `If-None-Match: *` means "only if there's nothing with this name".

### Step 2. The store in Rust

`object_store` is the library that DataFusion, Delta Lake and others use. It's asynchronous, and your engine isn't, so a small layer waits for each request in the thread that asked. It counts, too, and it can be slow on purpose. A store on your own machine answers in under a millisecond, and that would teach you the wrong things.

<!-- file: lake/src/store.rs -->
~~~rust
//! Objects in a bucket, or in a directory that keeps the same promises. Counts every request.
use colfile::file::Source;
use object_store::aws::AmazonS3Builder;
use object_store::local::LocalFileSystem;
use object_store::path::Path;
use object_store::{Error, ObjectStore, ObjectStoreExt, PutMode};
use std::io::Result;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tokio::runtime::Runtime;

#[derive(Clone)]
pub struct Store {
    inside: Arc<dyn ObjectStore>,
    runtime: Arc<Runtime>,
    folder: Path, // all names below are relative to this
    lag: Duration, // extra time for each request, because a store on your own machine answers too fast
    pub requests: Arc<AtomicU64>,
    pub bytes: Arc<AtomicU64>, // how many came down
}

/// What a listing says about an object.
pub struct Found {
    pub name: String,
    pub bytes: u64,
    pub changed: SystemTime,
}

impl Store {
    /// A directory, or s3://bucket/folder with the usual AWS_ variables.
    pub fn open(url: &str) -> Result<Store> {
        let (inside, folder): (Arc<dyn ObjectStore>, &str) = match url.strip_prefix("s3://") {
            Some(rest) => {
                let (bucket, folder) = rest.split_once('/').unwrap_or((rest, ""));
                (Arc::new(AmazonS3Builder::from_env().with_bucket_name(bucket).build()?), folder)
            }
            None => {
                std::fs::create_dir_all(url)?;
                (Arc::new(LocalFileSystem::new_with_prefix(url)?), "")
            }
        };
        let lag = std::env::var("LAG").ok().and_then(|ms| ms.parse().ok()).unwrap_or(0);
        Ok(Store { inside, runtime: Arc::new(Runtime::new()?), folder: Path::from(folder), lag: Duration::from_millis(lag), requests: Arc::default(), bytes: Arc::default() })
    }

    /// The same store, with all names below this folder.
    pub fn folder(&self, name: &str) -> Store {
        Store { folder: self.path(name), ..self.clone() }
    }

    fn path(&self, name: &str) -> Path {
        Path::from(format!("{}/{name}", self.folder))
    }

    /// Waits for one request. The calling thread sleeps, and others can ask at the same time.
    fn ask<T>(&self, request: impl Future<Output = object_store::Result<T>>) -> object_store::Result<T> {
        self.requests.fetch_add(1, Relaxed);
        std::thread::sleep(self.lag);
        self.runtime.block_on(request)
    }

    pub fn get(&self, name: &str) -> Result<Vec<u8>> {
        let path = self.path(name);
        let bytes = self.ask(async { self.inside.get(&path).await?.bytes().await })?;
        self.bytes.fetch_add(bytes.len() as u64, Relaxed);
        Ok(bytes.to_vec())
    }

    /// Writes an object, whether there was one with this name or not.
    pub fn put(&self, name: &str, bytes: Vec<u8>) -> Result<()> {
        self.ask(self.inside.put(&self.path(name), bytes.into())).map(|_| ())?;
        Ok(())
    }

    /// Writes an object only if there's none with this name. False: there was one.
    pub fn create(&self, name: &str, bytes: Vec<u8>) -> Result<bool> {
        match self.ask(self.inside.put_opts(&self.path(name), bytes.into(), PutMode::Create.into())) {
            Ok(_) => Ok(true),
            Err(Error::AlreadyExists { .. }) => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    pub fn delete(&self, name: &str) -> Result<()> {
        match self.ask(self.inside.delete(&self.path(name))) {
            Ok(()) | Err(Error::NotFound { .. }) => Ok(()), // that's what S3 says, too
            Err(error) => Err(error.into()),
        }
    }

    /// The objects in a folder, sorted by name, and the folders in it.
    pub fn list(&self, folder: &str) -> Result<(Vec<Found>, Vec<String>)> {
        let path = self.path(folder);
        let list = self.ask(self.inside.list_with_delimiter(Some(&path)))?;
        let name = |path: &Path| path.filename().unwrap_or_default().to_string();
        let mut objects: Vec<_> = list.objects.iter().map(|o| Found { name: name(&o.location), bytes: o.size, changed: o.last_modified.into() }).collect();
        objects.sort_by(|a, b| a.name.cmp(&b.name));
        Ok((objects, list.common_prefixes.iter().map(name).collect()))
    }

    /// An object of which only parts will be read.
    pub fn object(&self, name: &str, bytes: u64) -> Object {
        Object { store: self.clone(), path: self.path(name), bytes }
    }
}

pub struct Object {
    store: Store,
    path: Path,
    bytes: u64,
}

impl Source for Object {
    fn size(&self) -> Result<u64> {
        Ok(self.bytes)
    }

    fn read_at(&self, offset: u64, length: usize) -> Result<Vec<u8>> {
        let bytes = self.store.ask(self.store.inside.get_range(&self.path, offset..offset + length as u64))?;
        self.store.bytes.fetch_add(length as u64, Relaxed);
        Ok(bytes.to_vec())
    }
}

/// Does something with each item, 32 at the same time. The results are in the order of the items.
pub fn all<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> Result<R> + Sync) -> Result<Vec<R>> {
    let (next, results) = (AtomicUsize::new(0), Mutex::new(vec![]));
    std::thread::scope(|scope| {
        for _ in 0..items.len().min(32) {
            scope.spawn(|| while let Some((i, item)) = { let i = next.fetch_add(1, Relaxed); items.get(i).map(|item| (i, item)) } {
                let result = work(item);
                results.lock().unwrap().push((i, result));
            });
        }
    });
    let mut results = results.into_inner().unwrap();
    results.sort_by_key(|(i, _)| *i);
    results.into_iter().map(|(_, result)| result).collect()
}
~~~

<!-- edit: lake/src/lib.rs -->
~~~rust
//! Tables on object storage.
~~~
~~~rust
//! Tables on object storage.
pub mod store;
~~~

- **`impl Source for Object`:** in the [columnar module](../../02-columnar-storage/README.md), your reader took "anything that you can read a range from". Here's the third kind, after files and bytes.
- **`create` returns `false`, not an error**, if somebody else was first. It's an answer, and the caller has to deal with it.
- **`all`** starts up to 32 threads for a list of small jobs. They spend their time waiting, so it doesn't matter that you have only 8 cores.

### Step 3. What does waiting cost?

<!-- file: lake/examples/wait.rs -->
~~~rust
//! What do 100 small objects cost, and one large one?
use lake::store::{Store, all};
use std::sync::atomic::Ordering::Relaxed;
use std::time::Instant;

fn main() -> std::io::Result<()> {
    let store = Store::open(&std::env::args().nth(1).expect("wait URL"))?.folder("wait");
    let names: Vec<String> = (0..100).map(|i| format!("small-{i:03}")).collect();
    all(&names, |name| store.put(name, vec![7; 10_000]))?;
    store.put("large", vec![7; 1_000_000])?;
    let time = |what: &str, work: &dyn Fn() -> std::io::Result<()>| {
        let (start, before) = (Instant::now(), store.requests.load(Relaxed));
        work()?;
        println!("{what:30} {:4} requests {:6} ms", store.requests.load(Relaxed) - before, start.elapsed().as_millis());
        std::io::Result::Ok(())
    };
    time("one object of 1 MB", &|| store.get("large").map(|_| ()))?;
    time("100 of 10 kB, one by one", &|| names.iter().try_for_each(|name| store.get(name).map(|_| ())))?;
    time("100 of 10 kB, 32 at once", &|| all(&names, |name| store.get(name)).map(|_| ()))
}
~~~

`LAG=30` gives each request 30 more milliseconds, which is about what you'd see from a real bucket:

<!-- run: cargo build -q --release --examples && . ./store.env && LAG=30 target/release/examples/wait s3://lake/try -->

~~~bash
cargo build -q --release --examples
. ./store.env
LAG=30 target/release/examples/wait s3://lake/try
~~~

~~~text
$ cargo build -q --release --examples
$ . ./store.env
$ LAG=30 target/release/examples/wait s3://lake/try
one object of 1 MB                1 requests     37 ms
100 of 10 kB, one by one        100 requests   3320 ms
100 of 10 kB, 32 at once        100 requests    136 ms
~~~

The same megabyte takes 90 times as long in small pieces, one after the other. 32 at once repair most of that, but you still pay for 100 requests. Remember this picture when somebody asks why a table with a million small files is slow.

## Break it

Two writers want to write version 8 of something. The obvious code looks first whether version 8 is there. Then it writes. Try that, and the conditional write next to it:

<!-- file: lake/examples/race.rs -->
~~~rust
//! Two writers want the same name. Each round should have one winner.
use lake::store::{Store, all};

fn main() -> std::io::Result<()> {
    let store = Store::open(&std::env::args().nth(1).expect("race URL"))?.folder("race");
    for how in ["look first, then write", "create"] {
        let mut winners = [0; 3];
        for round in 0..100 {
            let name = format!("{how}-{}-{round}", std::process::id());
            let won = all(&["ada", "ben"], |writer| match how {
                "create" => store.create(&name, writer.as_bytes().to_vec()),
                _ if store.get(&name).is_ok() => Ok(false),
                _ => store.put(&name, writer.as_bytes().to_vec()).map(|()| true),
            })?;
            winners[won.iter().filter(|&&won| won).count()] += 1;
        }
        println!("{how}: {} rounds with one winner, {} with two, {} with none", winners[1], winners[2], winners[0]);
    }
    Ok(())
}
~~~

<!-- run: cargo build -q --release --examples && . ./store.env && target/release/examples/race s3://lake/try && target/release/examples/race data/try -->

~~~bash
cargo build -q --release --examples
. ./store.env
target/release/examples/race s3://lake/try
target/release/examples/race data/try
~~~

~~~text
$ cargo build -q --release --examples
$ . ./store.env
$ target/release/examples/race s3://lake/try
look first, then write: 0 rounds with one winner, 100 with two, 0 with none
create: 100 rounds with one winner, 0 with two, 0 with none
$ target/release/examples/race data/try
look first, then write: 3 rounds with one winner, 97 with two, 0 with none
create: 100 rounds with one winner, 0 with two, 0 with none
~~~

With "look first", both writers look, both see nothing, and both write. Both are told that it worked. One of them has lost its work, and *neither* knows. That's called a **lost update**, and there's no error message for it. (Our two writers start at the same moment, which makes it the rule and not the exception. At work it's one time in ten thousand, and then nobody believes you.)

With `create`, the store decides. Exactly one wins, and the other one knows.

The last two lines come from a plain directory. The library builds the same promise there from a hard link, which also fails if the name is taken. So in most lessons, a directory is good enough.

## Check it

<!-- run: strace -f -e trace=link,linkat,rename,renameat -o /tmp/trace target/release/examples/race data/try > /dev/null && grep -c 'link.*EEXIST' /tmp/trace; grep -m1 'link.*EEXIST' /tmp/trace | grep -o '= -1.*' -->

~~~bash
strace -f -e trace=link,linkat,rename,renameat -o /tmp/trace target/release/examples/race data/try > /dev/null
grep -c 'link.*EEXIST' /tmp/trace; grep -m1 'link.*EEXIST' /tmp/trace | grep -o '= -1.*'
~~~

~~~text
$ strace -f -e trace=link,linkat,rename,renameat -o /tmp/trace target/release/examples/race data/try > /dev/null
$ grep -c 'link.*EEXIST' /tmp/trace; grep -m1 'link.*EEXIST' /tmp/trace | grep -o '= -1.*'
100
= -1 EEXIST (File exists)
~~~

A hundred rounds, and in each one a loser. The file system says `EEXIST`, S3 says 412, and your `create` says `false`.

**Explain it:** What does a rename cost in a bucket, and what can other programs see in the middle? Why's one request for 1 MB better than a hundred for 10 kB? Why can two programs both think that they've written version 8? Which promise makes `create` different? What does a columnar file need that a CSV file doesn't?

**Read.** Amazon's page on [*Amazon S3 data consistency model*](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html#ConsistencyModel) and the one on [*conditional writes*](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html). What happens in S3 when two conditional writes arrive at the same moment?

You have objects that appear whole, and one way to decide who's first. In [lesson 02](02-a-table-is-a-list-of-files.md), that becomes a table.
