# 06 Small files

## The problem

People want fresh numbers, so a loader commits every minute. That's 1,440 files a day, and half a million a year, each with a few thousand rows. Every one of them costs at least one request, and at 30 milliseconds each, a question about a year first waits for hours of requests, and only then starts to calculate.

Large files are what readers want. Small files are what writers want. Both are right.

## The mental model

- **Let writers write small, and tidy up later.** A job reads many small files, and writes a few large ones with the same rows. That's **compaction**. The rows don't change, only where they are.
- **It's a replace, like a delete.** So it has the same danger. If somebody deletes a row while you're compacting, your large file still has it.
- **Appends don't disturb it.** New files are simply not part of this round.
- **When you write everything again anyway, sort it.** Rows that are asked for together should lie together. Then the bounds of each row group are narrow, and most of them can be skipped.
- **It costs.** Each row is written twice, or more often. The old files stay until the old versions expire. So don't do it for files that are already large enough.

## The pattern

Make the write cheap, and the read cheap *later*, in the background. Databases have done that for decades. You know the idea from the [storage engine](../../../storage-engines/03-rust-storage-engine/README.md), where it was called the same.

## Build it

First, the problem. 300 loads, of 2,000 rows each:

<!-- run: cargo build -q --release && rm -rf data/lake && lake() { target/release/lake data/lake "$@"; } && target/release/batches data/small 0 300 2000 && lake create events job:int tenant:text kind:text type:text happened:int units:int && for file in data/small/*.col; do lake append events $file > /dev/null; done && time LAG=30 lake sql "SELECT sum(units) FROM events WHERE tenant = 'tenant-150'" -->

~~~bash
cargo build -q --release
rm -rf data/lake
lake() { target/release/lake data/lake "$@"; }
target/release/batches data/small 0 300 2000
lake create events job:int tenant:text kind:text type:text happened:int units:int
for file in data/small/*.col; do lake append events $file > /dev/null; done
time LAG=30 lake sql "SELECT sum(units) FROM events WHERE tenant = 'tenant-150'"
~~~

~~~text
$ cargo build -q --release
$ rm -rf data/lake
$ lake() { target/release/lake data/lake "$@"; }
$ target/release/batches data/small 0 300 2000
$ lake create events job:int tenant:text kind:text type:text happened:int units:int
version 1: create, 0 rows
$ for file in data/small/*.col; do lake append events $file > /dev/null; done
$ time LAG=30 lake sql "SELECT sum(units) FROM events WHERE tenant = 'tenant-150'"
sum(units)
16515
303 requests to plan, 508 to answer, 1259 kB

real	0m1.435s
user	0m0.068s
sys	0m0.279s
~~~

More than 800 requests for 600,000 rows, which would fit into a single file of 3 MB. Even with 16 of them at once, you wait. And look at the first number: half of the requests are for *manifests*, before the first row is read.

<!-- edit: colfile/src/file.rs -->
~~~rust
    }

    /// The values of one column in one row group.
~~~
~~~rust
    }

    /// All columns of one row group.
    pub fn columns(&self, group: usize) -> Result<Vec<Column>> {
        (0..self.footer.schema.len()).map(|column| self.read(group, column)).collect()
    }

    /// The values of one column in one row group.
~~~

<!-- edit: lake/src/change.rs -->
~~~rust
use std::time::{Duration, SystemTime};
~~~
~~~rust
use std::time::{Duration, SystemTime};

const GROUP: usize = 100_000; // rows in a row group
~~~

<!-- edit: lake/src/change.rs -->
~~~rust
                Err(error) if error.kind() == ErrorKind::NotFound => {} // somebody replaced one of our files: look again
~~~
~~~rust
                Err(error) if error.kind() == ErrorKind::NotFound => {} // somebody replaced one of our files: look again
                done => return done,
            }
        }
        Err(bad("too many others change the same files"))
    }

    /// Makes few files with up to `rows` rows out of all smaller ones. With `sort`, their rows are in the order of this column.
    pub fn compact(&self, rows: u64, sort: Option<&str>) -> Result<Snapshot> {
        for _ in 0..10 {
            let now = self.snapshot(None)?;
            let pairs: Vec<(DataFile, Reader)> = self.files(&now)?.into_iter().zip(self.readers(&now)?).filter(|(file, _)| file.rows() < rows).collect();
            let [(_, first), _, ..] = &pairs[..] else { return Ok(now) };
            let parts = all(&pairs, |(_, file)| {
                let mut part = Batch { columns: file.columns(0)?, rows: file.footer.groups[0].rows as usize };
                for group in 1..file.footer.groups.len() {
                    part.append(&Batch { columns: file.columns(group)?, rows: file.footer.groups[group].rows as usize });
                }
                Ok(part)
            })?;
            let mut rest = parts.into_iter();
            let mut together = rest.next().unwrap();
            rest.for_each(|part| together.append(&part));
            if let Some(name) = sort {
                together = together.take(&together.columns[first.column(name)?].order());
            }
            let mut added = vec![];
            for start in (0..together.rows).step_by(rows as usize) {
                let (mut writer, end) = (writer_like(first)?, together.rows.min(start + rows as usize));
                for group in (start..end).step_by(GROUP) {
                    writer.write(&together.slice(group..end.min(group + GROUP)).columns)?;
                }
                added.push(self.upload(writer.finish()?, &now.columns)?);
            }
            let gone = pairs.iter().map(|(file, _)| file.name.as_str()).collect();
            match self.replace(&format!("compact {} files to {}", pairs.len(), added.len()), &gone, &added) {
                Err(error) if error.kind() == ErrorKind::NotFound => {} // somebody deleted rows in one of them: start again
~~~

<!-- edit: lake/src/main.rs -->
~~~rust
const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... [--batch=LOADER:NUMBER] | add TABLE NAME:TYPE | rename TABLE OLD NEW | drop TABLE NAME | delete TABLE CONDITION | expire TABLE VERSIONS | clean TABLE SECONDS | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~
~~~rust
const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... [--batch=LOADER:NUMBER] | add TABLE NAME:TYPE | rename TABLE OLD NEW | drop TABLE NAME | delete TABLE CONDITION | compact TABLE ROWS [--sort=COLUMN] | expire TABLE VERSIONS | clean TABLE SECONDS | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~

<!-- edit: lake/src/main.rs -->
~~~rust
        "delete" if rest.len() == 1 => done(table.delete(what, rest[0])?),
~~~
~~~rust
        "delete" if rest.len() == 1 => done(table.delete(what, rest[0])?),
        "compact" if rest.len() == 1 => done(table.compact(number(rest[0])?, option("--sort="))?),
~~~

`compact` takes all files with fewer rows than the number you give, puts their rows together in memory, and cuts the result into files of that size. (For more rows than fit into memory, you'd use the sort from [the engine](../../03-a-query-engine/lessons/09-more-data-than-memory.md).) The commit is the same `replace` as before, and the same loop starts again if it fails.

<!-- run: cargo build -q --release && lake() { target/release/lake data/lake "$@"; } && time LAG=30 lake compact events 1000000 && time LAG=30 lake sql "SELECT sum(units) FROM events WHERE tenant = 'tenant-150'" -->

~~~bash
cargo build -q --release
lake() { target/release/lake data/lake "$@"; }
time LAG=30 lake compact events 1000000
time LAG=30 lake sql "SELECT sum(units) FROM events WHERE tenant = 'tenant-150'"
~~~

~~~text
$ cargo build -q --release
$ lake() { target/release/lake data/lake "$@"; }
$ time LAG=30 lake compact events 1000000
version 302: compact 300 files to 1, 600000 rows

real	0m3.220s
user	0m0.397s
sys	0m0.855s
$ time LAG=30 lake sql "SELECT sum(units) FROM events WHERE tenant = 'tenant-150'"
sum(units)
16515
4 requests to plan, 12 to answer, 585 kB

real	0m0.208s
user	0m0.026s
sys	0m0.043s
~~~

The answer is the same, with 2 percent of the requests. Now the same rows once more, in another order. (There has to be more than one small file, or `compact` has nothing to do. So another load comes first.)

<!-- run: lake() { target/release/lake data/lake "$@"; } && for sort in tenant happened; do lake append events data/small/00000.col > /dev/null; lake compact events 1000000 --sort=$sort; for where in "tenant = 'tenant-150'" "happened < 1793492000000000"; do echo "sorted by $sort: $where"; lake sql "SELECT sum(units) FROM events WHERE $where" 2>&1 | tail -1; done; done -->

~~~bash
lake() { target/release/lake data/lake "$@"; }
for sort in tenant happened; do
  lake append events data/small/00000.col > /dev/null
  lake compact events 1000000 --sort=$sort
  for where in "tenant = 'tenant-150'" "happened < 1793492000000000"; do
    echo "sorted by $sort: $where"; lake sql "SELECT sum(units) FROM events WHERE $where" 2>&1 | tail -1
  done
done
~~~

~~~text
$ lake() { target/release/lake data/lake "$@"; }
$ for sort in tenant happened; do
  lake append events data/small/00000.col > /dev/null
  lake compact events 1000000 --sort=$sort
  for where in "tenant = 'tenant-150'" "happened < 1793492000000000"; do
    echo "sorted by $sort: $where"; lake sql "SELECT sum(units) FROM events WHERE $where" 2>&1 | tail -1
  done
done
version 304: compact 2 files to 1, 602000 rows
sorted by tenant: tenant = 'tenant-150'
4 requests to plan, 2 to answer, 51 kB
sorted by tenant: happened < 1793492000000000
4 requests to plan, 14 to answer, 2769 kB
version 306: compact 2 files to 1, 604000 rows
sorted by happened: tenant = 'tenant-150'
4 requests to plan, 14 to answer, 892 kB
sorted by happened: happened < 1793492000000000
4 requests to plan, 2 to answer, 261 kB
~~~

Each order is good for one of the questions, and it costs the other one something. A table can be sorted one way only. So first find out what people ask. If they ask both ways, there are orders that mix two columns, a bit from each in turn. Look for *Z-order* when you need it.

## Break it

Now let somebody delete a customer while the compaction is at work. `replace` protects you from that. Take its check away, and see from what:

<!-- run: lake() { target/release/lake data/lake "$@"; } && { race() { rm -rf data/lake; lake create events job:int tenant:text kind:text type:text happened:int units:int > /dev/null; lake append events data/small/000[0-3]*.col > /dev/null; LAG=300 target/release/lake data/lake compact events 1000000 > /dev/null & sleep 1.2; lake delete events "tenant = 'tenant-000'"; wait; lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-000'" 2> /dev/null | tail -1; }; } && cp lake/src/change.rs /tmp/change.rs && sed -i 's/if found < gone.len() {/if false {/' lake/src/change.rs && cargo build -q --release && race && cp /tmp/change.rs lake/src/change.rs && cargo build -q --release && race -->

~~~bash
lake() { target/release/lake data/lake "$@"; }
race() {
  rm -rf data/lake
  lake create events job:int tenant:text kind:text type:text happened:int units:int > /dev/null
  lake append events data/small/000[0-3]*.col > /dev/null
  LAG=300 target/release/lake data/lake compact events 1000000 > /dev/null & sleep 1.2
  lake delete events "tenant = 'tenant-000'"
  wait
  lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-000'" 2> /dev/null | tail -1
}
cp lake/src/change.rs /tmp/change.rs
sed -i 's/if found < gone.len() {/if false {/' lake/src/change.rs
cargo build -q --release && race
cp /tmp/change.rs lake/src/change.rs && cargo build -q --release && race
~~~

~~~text
$ lake() { target/release/lake data/lake "$@"; }
$ race() {
  rm -rf data/lake
  lake create events job:int tenant:text kind:text type:text happened:int units:int > /dev/null
  lake append events data/small/000[0-3]*.col > /dev/null
  LAG=300 target/release/lake data/lake compact events 1000000 > /dev/null & sleep 1.2
  lake delete events "tenant = 'tenant-000'"
  wait
  lake sql "SELECT count(*) FROM events WHERE tenant = 'tenant-000'" 2> /dev/null | tail -1
}
$ cp lake/src/change.rs /tmp/change.rs
$ sed -i 's/if found < gone.len() {/if false {/' lake/src/change.rs
$ cargo build -q --release && race
warning: variable `found` is assigned to, but never used
  --> lake/src/change.rs:22:33
   |
22 |             let (mut manifests, mut found) = (vec![], 0);
   |                                 ^^^^^^^^^
   |
   = note: consider using `_found` instead
   = note: `#[warn(unused_variables)]` (part of `#[warn(unused)]`) on by default

warning: value assigned to `found` is never read
  --> lake/src/change.rs:26:17
   |
26 |                 found += old.len();
   |                 ^^^^^^^^^^^^^^^^^^
   |
   = help: maybe it is overwritten before being read?
   = note: `#[warn(unused_assignments)]` (part of `#[warn(unused)]`) on by default

version 3: delete from 40 files, 66524 rows
13476
$ cp /tmp/change.rs lake/src/change.rs && cargo build -q --release && race
version 3: delete from 40 files, 66524 rows
0
~~~

Without the check, the deleted customer is back, because the compaction had read the old files before the delete. And not only that: the table now has the rows of *all* customers twice. Look at how `replace` works, and say why.

With the check, the compaction notices that its files are gone, starts again, and finds nothing left to do wrong. No row comes back.

## Check it

How often do you have to compact? Often enough that nobody waits, and not more often. Watch the space, too:

<!-- run: rm -rf data/lake && lake() { target/release/lake data/lake "$@"; } && lake create events job:int tenant:text kind:text type:text happened:int units:int > /dev/null && for file in data/small/000*.col; do lake append events $file > /dev/null; case $file in *[49]9.col) lake compact events 1000000 > /dev/null;; esac; done && lake log events | tail -1 && echo "$(du -sk data/lake | cut -f1) kB for $(du -skc $(ls -t data/lake/events/data/* | head -1) | tail -1 | cut -f1) kB of rows" && lake expire events 1; lake clean events 0 && du -sk data/lake | cut -f1 -->

~~~bash
rm -rf data/lake
lake() { target/release/lake data/lake "$@"; }
lake create events job:int tenant:text kind:text type:text happened:int units:int > /dev/null
for file in data/small/000*.col; do
  lake append events $file > /dev/null
  case $file in *[49]9.col) lake compact events 1000000 > /dev/null;; esac
done
lake log events | tail -1
echo "$(du -sk data/lake | cut -f1) kB for $(du -skc $(ls -t data/lake/events/data/* | head -1) | tail -1 | cut -f1) kB of rows"
lake expire events 1; lake clean events 0
du -sk data/lake | cut -f1
~~~

~~~text
$ rm -rf data/lake
$ lake() { target/release/lake data/lake "$@"; }
$ lake create events job:int tenant:text kind:text type:text happened:int units:int > /dev/null
$ for file in data/small/000*.col; do
  lake append events $file > /dev/null
  case $file in *[49]9.col) lake compact events 1000000 > /dev/null;; esac
done
$ lake log events | tail -1
version 103: compact 51 files to 1, 200000 rows
$ echo "$(du -sk data/lake | cut -f1) kB for $(du -skc $(ls -t data/lake/events/data/* | head -1) | tail -1 | cut -f1) kB of rows"
4100 kB for 1096 kB of rows
$ lake expire events 1; lake clean events 0
304 objects deleted
0 objects deleted
$ du -sk data/lake | cut -f1
1140
~~~

**Explain it:** Why do small files cost so much, even if there are few rows? Which of the two halves of the requests does the manifest cause? Why must a compaction give up if a row was deleted, but not if one was added? What does sorting change about a question for one customer? When may the old small files go?

**Read.** Jack Vanlightly, [*Beyond Indexes: How Open Table Formats Optimize Query Performance*](https://jack-vanlightly.com/blog/2025/10/8/beyond-indexes-how-open-table-formats-optimize-query-performance) (2025). Which of the ways to skip data that it describes do you have? Which ones are missing?

You have a table format. In [lesson 07](07-iceberg-by-hand.md), you open somebody else's.
