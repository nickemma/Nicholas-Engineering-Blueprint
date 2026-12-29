# 05 Deletes and old versions

## The problem

A customer leaves, and the law gives you 30 days to delete everything about them. Their rows are spread over all files, between the rows of all others. And your files never change.

It gets worse: you've been proud of old versions. Every one of them still has that customer in it.

## The mental model

- **Copy on write.** A file with a row that must go is written again without it. The new version points to the copy. One row costs a whole file.
- **The other way, merge on read:** write a small list of deleted rows next to the file, and let every reader leave them out. Deleting is cheap then, and reading gets more expensive with every list. Iceberg can do both. You build the first.
- **A delete can lose more than a race.** It has read version 7, and built new files from the files of version 7. If somebody else replaced one of these files in the meantime, the copy is out of date. So the commit isn't "is there a version 8?" but "are my files still in the table?". If not, start again from the beginning.
- **Expire:** forgetting old versions is the only thing that really deletes. An object may go when no version points to it any more.
- **Orphans:** objects that no version ever pointed to, from loaders that died and commits that lost. To find them, compare what's *there* with what's *known*.
- **But a file that nobody knows may belong to somebody who isn't done yet.** Only age tells them apart, and age is a guess.

## The pattern

Deleting takes two steps, and between them there's time: first nobody points to it, then it goes. In the wrong order, or without the time in between, somebody will be left holding an address where nothing is.

## Build it

### Step 1. One thing from the engine

The engine can already say whether a condition may match a row group. A delete needs that, too, so take the function out of `Scan`:

<!-- edit: engine/src/run.rs -->
~~~rust
impl Scan<'_> {
    /// False: no row of this group can match, say the bounds and Bloom filters.
    fn may_match(&self, file: &Reader, group: usize, condition: &Expr) -> Result<bool> {
        let Expr::Binary(left, op, right) = condition else { return Ok(true) };
        let (column, op, value) = match (&**left, op, &**right) {
            (_, Op::And, _) => return Ok(self.may_match(file, group, left)? && self.may_match(file, group, right)?),
            (Expr::Column(c), op, Expr::Const(value)) => (self.columns[*c], *op, value),
            (Expr::Const(value), op, Expr::Column(c)) => {
                let turned = match op { Op::Lt => Op::Gt, Op::Le => Op::Ge, Op::Gt => Op::Lt, Op::Ge => Op::Le, other => *other };
                (self.columns[*c], turned, value)
            }
            _ => return Ok(true),
        };
        match op {
            Op::Eq => file.may_equal(group, column, value),
            Op::Lt | Op::Le => Ok(file.may_have(group, column, None, Some(value))),
            Op::Gt | Op::Ge => Ok(file.may_have(group, column, Some(value), None)),
            _ => Ok(true),
        }
~~~
~~~rust
/// False: no row of this group can match, say the bounds and Bloom filters. `columns` are the places in the file.
pub fn may_match(file: &Reader, columns: &[usize], group: usize, condition: &Expr) -> Result<bool> {
    let Expr::Binary(left, op, right) = condition else { return Ok(true) };
    let (column, op, value) = match (&**left, op, &**right) {
        (_, Op::And, _) => return Ok(may_match(file, columns, group, left)? && may_match(file, columns, group, right)?),
        (Expr::Column(c), op, Expr::Const(value)) => (columns[*c], *op, value),
        (Expr::Const(value), op, Expr::Column(c)) => {
            let turned = match op { Op::Lt => Op::Gt, Op::Le => Op::Ge, Op::Gt => Op::Lt, Op::Ge => Op::Le, other => *other };
            (columns[*c], turned, value)
        }
        _ => return Ok(true),
    };
    match op {
        Op::Eq => file.may_equal(group, column, value),
        Op::Lt | Op::Le => Ok(file.may_have(group, column, None, Some(value))),
        Op::Gt | Op::Ge => Ok(file.may_have(group, column, Some(value), None)),
        _ => Ok(true),
~~~

<!-- edit: engine/src/run.rs -->
~~~rust
            if !self.may_match(file, g, keep)? {
~~~
~~~rust
            if !may_match(file, self.columns, g, keep)? {
~~~

### Step 2. Replace, delete, expire, clean

<!-- file: lake/src/change.rs -->
~~~rust
//! Changes that take files away.
use crate::store::all;
use crate::table::{DataFile, Snapshot, Table, snapshot_name};
use colfile::bytes::bad;
use colfile::column::Type;
use colfile::file::{Reader, Writer};
use engine::batch::Batch;
use engine::catalog::Catalog;
use engine::plan::{Expr, Plan};
use engine::run::may_match;
use engine::{sql, vector};
use std::collections::HashSet;
use std::io::{ErrorKind, Result};
use std::time::{Duration, SystemTime};

impl Table {
    /// Replaces files by others. If one of them doesn't belong to the table any more, that's a NotFound, and nothing changes.
    fn replace(&self, what: &str, gone: &HashSet<&str>, added: &[DataFile]) -> Result<Snapshot> {
        self.commit(|mut now| {
            let (mut manifests, mut found) = (vec![], 0);
            for (name, files) in now.manifests.iter().zip(all(&now.manifests, |name| self.read::<Vec<DataFile>>(name))?) {
                let (old, stay): (Vec<_>, Vec<_>) = files.into_iter().partition(|file| gone.contains(file.name.as_str()));
                now.rows -= old.iter().map(DataFile::rows).sum::<u64>();
                found += old.len();
                match (old.len(), stay.len()) {
                    (0, _) => manifests.push(name.clone()),
                    (_, 0) => {}
                    _ => manifests.push(self.manifest(&stay)?),
                }
            }
            if found < gone.len() {
                return Err(ErrorKind::NotFound.into());
            }
            if !added.is_empty() {
                manifests.push(self.manifest(added)?);
                now.rows += added.iter().map(DataFile::rows).sum::<u64>();
            }
            Ok(Some(Snapshot { what: what.to_string(), manifests, ..now }))
        })
    }

    /// Deletes all rows for which the condition is true. `name` is what the table is called in the condition.
    pub fn delete(&self, name: &str, condition: &str) -> Result<Snapshot> {
        for _ in 0..10 {
            let now = self.snapshot(None)?;
            let (files, mut catalog) = (self.files(&now)?, Catalog::default());
            catalog.add(name, self.readers(&now)?)?;
            let condition = filter(sql::plan(&format!("SELECT count(*) FROM {name} WHERE {condition}"), &catalog)?)?;
            let readers = &catalog.table(name)?.files;
            let pairs: Vec<_> = files.iter().zip(readers).collect();
            let rewritten = all(&pairs, |(file, reader)| Ok(without(reader, &condition)?.map(|bytes| (file.name.as_str(), bytes))))?;
            let rewritten: Vec<_> = rewritten.into_iter().flatten().collect();
            if rewritten.is_empty() {
                return Ok(now);
            }
            let gone = rewritten.iter().map(|(name, _)| *name).collect();
            let bytes: Vec<&Vec<u8>> = rewritten.iter().filter_map(|(_, bytes)| bytes.as_ref()).collect();
            let added = all(&bytes, |bytes| self.upload(bytes.to_vec(), &now.columns))?;
            match self.replace(&format!("delete from {} files", rewritten.len()), &gone, &added) {
                Err(error) if error.kind() == ErrorKind::NotFound => {} // somebody replaced one of our files: look again
                done => return done,
            }
        }
        Err(bad("too many others change the same files"))
    }

    /// Forgets all versions but the last few, and deletes what only they needed.
    pub fn expire(&self, keep: usize) -> Result<usize> {
        let versions = self.versions()?;
        let (old, stay) = versions.split_at(versions.len().saturating_sub(keep.max(1)));
        let (old_objects, needed) = (self.objects(old)?, self.objects(stay)?);
        let snapshots: Vec<String> = old.iter().map(|&version| snapshot_name(version)).collect();
        let dead: Vec<&String> = old_objects.difference(&needed).collect();
        // First the versions. If we stop in the middle, no version points to something that's gone.
        all(&snapshots, |name| self.store.delete(name))?;
        all(&dead, |name| self.store.delete(name))?;
        Ok(snapshots.len() + dead.len())
    }

    /// Deletes objects that no version knows, if they're older than this. Younger ones may belong to somebody who isn't done.
    pub fn clean(&self, age: Duration) -> Result<usize> {
        let mut there = vec![];
        for folder in ["data", "manifests"] {
            there.extend(self.store.list(folder)?.0.into_iter().map(|found| (format!("{folder}/{}", found.name), found.changed)));
        }
        let needed = self.objects(&self.versions()?)?; // after the listing: what's committed in between is needed
        let limit = SystemTime::now() - age;
        there.retain(|(name, changed)| *changed < limit && !needed.contains(name));
        all(&there, |(name, _)| self.store.delete(name))?;
        Ok(there.len())
    }

    /// All manifests and data files of these versions.
    fn objects(&self, versions: &[u64]) -> Result<HashSet<String>> {
        let snapshots = all(versions, |&version| self.snapshot(Some(version)))?;
        let manifests: HashSet<String> = snapshots.into_iter().flat_map(|snapshot| snapshot.manifests).collect();
        let names: Vec<String> = manifests.iter().cloned().collect();
        let files = all(&names, |name| self.read::<Vec<DataFile>>(name))?;
        Ok(manifests.into_iter().chain(files.into_iter().flatten().map(|file| file.name)).collect())
    }
}

/// The condition of `SELECT count(*) FROM t WHERE ...`. Its columns are the places in the table.
fn filter(plan: Plan) -> Result<Expr> {
    match plan {
        Plan::Filter { keep, .. } => Ok(keep),
        Plan::Project { input, .. } | Plan::Group { input, .. } => filter(*input),
        _ => Err(bad("this needs a condition")),
    }
}

/// A writer for the same columns, with Bloom filters where the old file has them.
fn writer_like(file: &Reader) -> Result<Writer<Vec<u8>>> {
    let schema: Vec<(&str, Type)> = file.footer.schema.iter().map(|(name, kind)| (name.as_str(), *kind)).collect();
    let has_bloom = |c: usize| file.footer.groups.iter().any(|group| group.chunks[c].bloom > 0);
    let writer = Writer::new(vec![], &schema)?;
    Ok((0..schema.len()).filter(|&c| has_bloom(c)).fold(writer, |writer, c| writer.bloom(schema[c].0)))
}

/// The file without the rows that match. None: no row does. Some(None): all rows do.
fn without(file: &Reader, condition: &Expr) -> Result<Option<Option<Vec<u8>>>> {
    let places: Vec<usize> = (0..file.footer.schema.len()).collect();
    let mut keep = vec![]; // for each group, the rows that stay. None: all
    for (group, rows) in file.footer.groups.iter().map(|g| g.rows).enumerate() {
        if !may_match(file, &places, group, condition)? {
            keep.push(None);
            continue;
        }
        // Only the columns of the condition. The others aren't looked at.
        let used = |c: usize| !condition.uses_only(&|i| i != c);
        let columns = places.iter().map(|&c| if used(c) { file.read(group, c) } else { Ok(colfile::column::Column::ints([])) }).collect::<Result<_>>()?;
        let mask = vector::test(condition, &Batch { columns, rows: rows as usize })?;
        let stay: Vec<u32> = (0..rows).filter(|&row| !mask.yes[row as usize]).collect();
        keep.push((stay.len() < rows as usize).then_some(stay));
    }
    if keep.iter().all(Option::is_none) {
        return Ok(None);
    }
    let (mut writer, mut any) = (writer_like(file)?, false);
    for (group, stay) in keep.iter().enumerate().filter(|(_, stay)| stay.as_ref().is_none_or(|stay| !stay.is_empty())) {
        let columns = places.iter().map(|&c| file.read(group, c)).collect::<Result<Vec<_>>>()?;
        writer.write(&columns.iter().map(|c| stay.as_ref().map_or_else(|| c.clone(), |stay| c.take(stay))).collect::<Vec<_>>())?;
        any = true;
    }
    Ok(Some(if any { Some(writer.finish()?) } else { None }))
}
~~~

<!-- edit: lake/src/lib.rs -->
~~~rust
//! Tables on object storage.
~~~
~~~rust
//! Tables on object storage.
pub mod change;
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
fn snapshot_name(version: u64) -> String {
~~~
~~~rust
pub(crate) fn snapshot_name(version: u64) -> String {
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
    fn commit(&self, change: impl Fn(Snapshot) -> Result<Option<Snapshot>>) -> Result<Snapshot> {
~~~
~~~rust
    pub(crate) fn commit(&self, change: impl Fn(Snapshot) -> Result<Option<Snapshot>>) -> Result<Snapshot> {
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
    fn read<T: DeserializeOwned>(&self, name: &str) -> Result<T> {
~~~
~~~rust
    pub(crate) fn read<T: DeserializeOwned>(&self, name: &str) -> Result<T> {
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
    fn manifest(&self, files: &[DataFile]) -> Result<String> {
~~~
~~~rust
    pub(crate) fn manifest(&self, files: &[DataFile]) -> Result<String> {
~~~

- **`replace`** is the commit for everything that takes files away. It looks for them in the newest version each time that it's asked. If one is missing, it answers `NotFound`, and `delete` starts from the beginning.
- **`without`** reads only the columns of the condition. If no row matches, the file stays as it is. If all match, there's no new file.
- **An unknown condition deletes nothing.** `yes` is only true for rows of which we're sure.
- **`expire`** deletes the versions *first*, and what they pointed to afterwards. If it dies in between, there are orphans. The other way round, there'd be versions that point to nothing.
- **`clean`** makes the list of objects first, and then reads the versions. Why's that the right order? Think of a commit between the two.

<!-- edit: lake/src/main.rs -->
~~~rust
use std::sync::atomic::Ordering::Relaxed;

const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... [--batch=LOADER:NUMBER] | add TABLE NAME:TYPE | rename TABLE OLD NEW | drop TABLE NAME | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~
~~~rust
use std::sync::atomic::Ordering::Relaxed;
use std::time::Duration;

const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... [--batch=LOADER:NUMBER] | add TABLE NAME:TYPE | rename TABLE OLD NEW | drop TABLE NAME | delete TABLE CONDITION | expire TABLE VERSIONS | clean TABLE SECONDS | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~

<!-- edit: lake/src/main.rs -->
~~~rust
        "drop" if rest.len() == 1 => done(table.drop_column(rest[0])?),
~~~
~~~rust
        "drop" if rest.len() == 1 => done(table.drop_column(rest[0])?),
        "delete" if rest.len() == 1 => done(table.delete(what, rest[0])?),
        "expire" if rest.len() == 1 => println!("{} objects deleted", table.expire(number(rest[0])? as usize)?),
        "clean" if rest.len() == 1 => println!("{} objects deleted", table.clean(Duration::from_secs(number(rest[0])?))?),
~~~

<!-- edit: lake/src/main.rs -->
~~~rust
}

fn parse(column: &str) -> Result<(String, Type)> {
~~~
~~~rust
}

fn number(text: &str) -> Result<u64> {
    text.parse().map_err(|_| bad(format!("{text} isn't a number")))
}

fn parse(column: &str) -> Result<(String, Type)> {
~~~

<!-- run: cargo build -q --release && rm -r data/lake && lake() { target/release/lake data/lake "$@"; } && lake create events job:int tenant:text kind:text type:text happened:int units:int && for i in 0 1 2 3 4; do lake append events data/new/000$i*.col; done && lake sql "SELECT count(*), sum(units) FROM events WHERE NOT tenant = 'tenant-007'" && du -sk data/lake/events/data | cut -f1 && lake delete events "job = 777" && du -sk data/lake/events/data | cut -f1 && lake delete events "tenant = 'tenant-007'" && du -sk data/lake/events/data | cut -f1 && lake sql "SELECT count(*), sum(units) FROM events" -->

~~~bash
cargo build -q --release
rm -r data/lake
lake() { target/release/lake data/lake "$@"; }
lake create events job:int tenant:text kind:text type:text happened:int units:int
for i in 0 1 2 3 4; do lake append events data/new/000$i*.col; done
lake sql "SELECT count(*), sum(units) FROM events WHERE NOT tenant = 'tenant-007'"
du -sk data/lake/events/data | cut -f1
lake delete events "job = 777"
du -sk data/lake/events/data | cut -f1
lake delete events "tenant = 'tenant-007'"
du -sk data/lake/events/data | cut -f1
lake sql "SELECT count(*), sum(units) FROM events"
~~~

~~~text
$ cargo build -q --release
$ rm -r data/lake
$ lake() { target/release/lake data/lake "$@"; }
$ lake create events job:int tenant:text kind:text type:text happened:int units:int
version 1: create, 0 rows
$ for i in 0 1 2 3 4; do lake append events data/new/000$i*.col; done
version 2: append 10 files, 200000 rows
version 3: append 10 files, 400000 rows
version 4: append 10 files, 600000 rows
version 5: append 10 files, 800000 rows
version 6: append 10 files, 1000000 rows
$ lake sql "SELECT count(*), sum(units) FROM events WHERE NOT tenant = 'tenant-007'"
count(*)	sum(units)
985498	14886513
8 requests to plan, 100 to answer, 1077 kB
$ du -sk data/lake/events/data | cut -f1
5604
$ lake delete events "job = 777"
version 7: delete from 1 files, 999997 rows
$ du -sk data/lake/events/data | cut -f1
5720
$ lake delete events "tenant = 'tenant-007'"
version 8: delete from 50 files, 985495 rows
$ du -sk data/lake/events/data | cut -f1
11380
$ lake sql "SELECT count(*), sum(units) FROM events"
count(*)	sum(units)
985495	14886506
4 requests to plan, 50 to answer, 484 kB
~~~

Three rows cost a file of 120 kB. The customer has rows in every file, so all 50 were written again, and the table takes twice the space. Sums and counts are what they should be, except for the three rows of job 777.

So is the customer gone?

<!-- run: lake() { target/release/lake data/lake "$@"; } && lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-007'" && lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-007'" --version=6 && lake expire events 1 && lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-007'" --version=6 2>&1 | grep -c "NotFound\|No such file" && du -sk data/lake/events/data | cut -f1 && grep -l tenant-007 data/lake/events/data/* | wc -l -->

~~~bash
lake() { target/release/lake data/lake "$@"; }
lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-007'"
lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-007'" --version=6
lake expire events 1
lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-007'" --version=6 2>&1 | grep -c "NotFound\|No such file"
du -sk data/lake/events/data | cut -f1
grep -l tenant-007 data/lake/events/data/* | wc -l
~~~

~~~text
$ lake() { target/release/lake data/lake "$@"; }
$ lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-007'"
count(*)
0
4 requests to plan, 50 to answer, 625 kB
$ lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-007'" --version=6
count(*)
14502
7 requests to plan, 50 to answer, 632 kB
$ lake expire events 1
65 objects deleted
$ lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-007'" --version=6 2>&1 | grep -c "NotFound\|No such file"
1
$ du -sk data/lake/events/data | cut -f1
5664
$ grep -l tenant-007 data/lake/events/data/* | wc -l
0
~~~

Only after `expire` can you say yes. And at work, not even then: the bucket may keep deleted objects for a while, and there are backups. "We've deleted it" is a sentence about all copies.

## Break it

A loader needs a while: with a second for each request, it takes seven until its commit. In the middle, somebody runs the clean-up, and thinks that one second is old enough:

<!-- run: lake() { target/release/lake data/lake "$@"; } && { LAG=1000 target/release/lake data/lake append events data/new/00000.col data/new/00001.col & sleep 4.6; } && lake clean events 1 && wait && lake sql "SELECT count(*) FROM events" && { lake sql "SELECT kind, count(*) FROM events GROUP BY kind" 2>&1 | grep -v requests | cut -c1-110 || true; } -->

~~~bash
lake() { target/release/lake data/lake "$@"; }
LAG=1000 target/release/lake data/lake append events data/new/00000.col data/new/00001.col & sleep 4.6
lake clean events 1
wait
lake sql "SELECT count(*) FROM events"
lake sql "SELECT kind, count(*) FROM events GROUP BY kind" 2>&1 | grep -v requests | cut -c1-110 || true
~~~

~~~text
$ lake() { target/release/lake data/lake "$@"; }
$ LAG=1000 target/release/lake data/lake append events data/new/00000.col data/new/00001.col & sleep 4.6
$ lake clean events 1
2 objects deleted
$ wait
version 9: append 2 files, 1025495 rows
$ lake sql "SELECT count(*) FROM events"
count(*)
1025495
5 requests to plan, 0 to answer, 46 kB
$ lake sql "SELECT kind, count(*) FROM events GROUP BY kind" 2>&1 | grep -v requests | cut -c1-110 || true
kind	count(*)
Error: Custom { kind: InvalidData, error: "Object at location /home/ada/table-lab/d
~~~

The clean-up saw two data files that no version knew. They were orphans, by every rule. Then the loader committed, without a problem. Now the table points to files that don't exist. Counting still works, because the manifest knows the number of rows, so it may take days until somebody notices. And there's no way back: the rows are gone.

That's why Iceberg's clean-up takes *three days* as its default, and warns you about less. The age must be longer than the longest job that you'll ever run.

Take the damage out of the table. Nothing can read these files, so go back to the version before:

<!-- run: last=$(ls data/lake/events/snapshots | tail -1) && rm data/lake/events/snapshots/$last && target/release/lake data/lake log events -->

~~~bash
last=$(ls data/lake/events/snapshots | tail -1)
rm data/lake/events/snapshots/$last
target/release/lake data/lake log events
~~~

~~~text
$ last=$(ls data/lake/events/snapshots | tail -1)
$ rm data/lake/events/snapshots/$last
$ target/release/lake data/lake log events
version 8: delete from 50 files, 985495 rows
~~~

(Deleting a version by hand is only allowed here because you know that nobody else is working on this table. Usually you'd commit a new version with the old content.)

## Check it

A delete that meets another delete. Both want rows from the same files:

<!-- run: lake() { target/release/lake data/lake "$@"; } && lake sql "SELECT count(*) FROM events WHERE NOT tenant = 'tenant-008' AND NOT tenant = 'tenant-009'" && { LAG=30 target/release/lake data/lake delete events "tenant = 'tenant-008'" & } && { LAG=30 target/release/lake data/lake delete events "tenant = 'tenant-009'" & } && wait && lake sql "SELECT count(*) FROM events" && lake clean events 0 && lake sql "SELECT count(*), sum(units) FROM events" -->

~~~bash
lake() { target/release/lake data/lake "$@"; }
lake sql "SELECT count(*) FROM events WHERE NOT tenant = 'tenant-008' AND NOT tenant = 'tenant-009'"
LAG=30 target/release/lake data/lake delete events "tenant = 'tenant-008'" &
LAG=30 target/release/lake data/lake delete events "tenant = 'tenant-009'" &
wait
lake sql "SELECT count(*) FROM events"
lake clean events 0
lake sql "SELECT count(*), sum(units) FROM events"
~~~

~~~text
$ lake() { target/release/lake data/lake "$@"; }
$ lake sql "SELECT count(*) FROM events WHERE NOT tenant = 'tenant-008' AND NOT tenant = 'tenant-009'"
count(*)
958777
4 requests to plan, 50 to answer, 625 kB
$ LAG=30 target/release/lake data/lake delete events "tenant = 'tenant-008'" &
$ LAG=30 target/release/lake data/lake delete events "tenant = 'tenant-009'" &
$ wait
version 9: delete from 50 files, 972424 rows
version 10: delete from 50 files, 958777 rows
$ lake sql "SELECT count(*) FROM events"
count(*)
958777
4 requests to plan, 0 to answer, 45 kB
$ lake clean events 0
52 objects deleted
$ lake sql "SELECT count(*), sum(units) FROM events"
count(*)	sum(units)
958777	14474840
4 requests to plan, 50 to answer, 472 kB
~~~

Both have worked, one after the other. The one that lost had to write all its copies twice, and `clean` swept up the first ones. If two jobs do that to a large table all day, neither gets anywhere. Then it's time for merge on read, or for one job that does both.

**Explain it:** What does deleting one row cost, and what would the other way cost? Why isn't "is there a version 8 already?" enough for a delete? In which order does `expire` delete, and why? What's the difference between an expired file and an orphan? How old must an orphan be?

**Read.** Iceberg's page on [*Maintenance*](https://iceberg.apache.org/docs/latest/maintenance/). Which of these jobs have you built? Which one does lesson 06 add?

Fifty files for a million rows, and every append adds more. [Lesson 06](06-small-files.md) makes them few again.
