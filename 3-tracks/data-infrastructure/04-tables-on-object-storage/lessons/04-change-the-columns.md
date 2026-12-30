# 04 Change the columns

## The problem

`units` turns out to be a bad name. It should be `seconds`. Later, somebody adds a new column `units`, which means something else. The table has 40 TB in 200,000 files, and all of them have a column with the old name inside. Writing them all again would take days and cost real money, for a new name.

And if you *don't* write them again, what will a reader find in an old file when it looks for `units`?

## The mental model

- **A name is a label, not an identity.** Give each column a number when it's born. Files belong to numbers. Only the table knows which name a number has today.
- **Rename:** the table changes one label. No file is touched.
- **Add:** a new number. Old files don't have it, so their rows say "unknown".
- **Drop:** the number leaves the table. The bytes stay in the old files, and nobody looks at them any more.
- **A number is never used again.** Otherwise the bytes of a dropped column come back to life under the new one.

The same idea is in Iceberg, in Protocol Buffers and in Avro's aliases. Tables that go by name or by position have all been through the accident that you'll see below.

## The pattern

Refer to things by an identity that never changes and is never given away twice. Keep names for people.

## Build it

### Step 1. A file, seen through other columns

The reader gets a new view: "column 2 of the table is column 5 in this file, and column 3 isn't in here at all." The engine doesn't notice anything:

<!-- edit: colfile/src/file.rs -->
~~~rust
use crate::column::{Cell, Column, Type, Value};
~~~
~~~rust
use crate::column::{Cell, Column, Type, Value, Values};
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
    }

    pub fn column(&self, name: &str) -> Result<usize> {
~~~
~~~rust
    }

    /// The same rows with other columns. Each has a name, a type, and its old place, if this file has it at all.
    pub fn view(mut self, columns: &[(String, Type, Option<usize>)]) -> Reader {
        let nothing = Chunk { offset: 0, length: 0, crc: 0, low: None, high: None, bloom: 0 };
        for group in &mut self.footer.groups {
            group.chunks = columns.iter().map(|(_, _, place)| place.map_or(nothing.clone(), |i| group.chunks[i].clone())).collect();
        }
        self.footer.schema = columns.iter().map(|(name, kind, _)| (name.clone(), *kind)).collect();
        self
    }

    pub fn column(&self, name: &str) -> Result<usize> {
~~~

<!-- edit: colfile/src/file.rs -->
~~~rust
        let (rows, chunk) = (self.footer.groups[group].rows, &self.footer.groups[group].chunks[column]);
~~~
~~~rust
        let (rows, chunk) = (self.footer.groups[group].rows, &self.footer.groups[group].chunks[column]);
        if chunk.length == 0 {
            let empty = match self.footer.schema[column].1 {
                Type::Int => Values::Int(vec![0; rows as usize]),
                Type::Float => Values::Float(vec![0.0; rows as usize]),
                Type::Text => Values::Text((0..rows).map(|_| "").collect()),
            };
            return Ok(Column { values: empty, valid: Some(vec![false; rows as usize]) });
        }
~~~

A chunk of length 0 means "not there". Reading it gives a column of unknown values, without a request.

### Step 2. Numbers in the table

<!-- edit: lake/src/table.rs -->
~~~rust
    pub footer: Footer, // a copy, so that nobody has to ask the file for it
~~~
~~~rust
    pub ids: Vec<u32>,  // for each column of the file, which column of the table it is
    pub footer: Footer, // a copy, so that nobody has to ask the file for it
}

/// A column keeps its id for ever. The name is only for people.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Field {
    pub id: u32,
    pub name: String,
    pub kind: Type,
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
    pub columns: Vec<(String, Type)>,
~~~
~~~rust
    pub columns: Vec<Field>,
    pub last_id: u32, // no id is ever used again
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
        let first = Snapshot { version: 1, id: fresh(), millis: now(), what: "create".to_string(), columns, ..Snapshot::default() };
~~~
~~~rust
        let (last_id, columns) = (columns.len() as u32, (1..).zip(columns).map(|(id, (name, kind))| Field { id, name, kind }).collect());
        let first = Snapshot { version: 1, id: fresh(), millis: now(), what: "create".to_string(), columns, last_id, ..Snapshot::default() };
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
        let mut readers: Vec<Reader> = self.files(snapshot)?.into_iter().map(|file| Reader::known(self.store.object(&file.name, file.bytes), file.footer)).collect();
        if readers.is_empty() {
            let columns: Vec<(&str, Type)> = snapshot.columns.iter().map(|(name, kind)| (name.as_str(), *kind)).collect();
~~~
~~~rust
        let view = |file: DataFile| {
            let columns: Vec<_> = snapshot.columns.iter().map(|c| (c.name.clone(), c.kind, file.ids.iter().position(|&id| id == c.id))).collect();
            Reader::known(self.store.object(&file.name, file.bytes), file.footer).view(&columns)
        };
        let mut readers: Vec<Reader> = self.files(snapshot)?.into_iter().map(view).collect();
        if readers.is_empty() {
            let columns: Vec<(&str, Type)> = snapshot.columns.iter().map(|c| (c.name.as_str(), c.kind)).collect();
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
    pub fn upload(&self, bytes: Vec<u8>) -> Result<DataFile> {
        let mut footer = Reader::open(bytes.clone())?.footer;
~~~
~~~rust
    pub fn upload(&self, bytes: Vec<u8>, columns: &[Field]) -> Result<DataFile> {
        let mut footer = Reader::open(bytes.clone())?.footer;
        let id = |(name, kind): &(String, Type)| {
            let column = columns.iter().find(|c| c.name == *name && c.kind == *kind);
            column.map(|c| c.id).ok_or_else(|| bad(format!("the table has no column {name} of type {kind:?}")))
        };
        let ids = footer.schema.iter().map(id).collect::<Result<_>>()?;
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
        let file = DataFile { name: format!("data/{}.col", fresh()), bytes: bytes.len() as u64, footer };
        self.store.put(&file.name, bytes)?;
        Ok(file)
~~~
~~~rust
        let file = DataFile { name: format!("data/{}.col", fresh()), bytes: bytes.len() as u64, ids, footer };
        self.store.put(&file.name, bytes)?;
        Ok(file)
    }

    pub fn add_column(&self, name: &str, kind: Type) -> Result<Snapshot> {
        self.commit(|mut now| {
            if now.columns.iter().any(|c| c.name == name) {
                return Err(bad(format!("there's a column {name}")));
            }
            now.last_id += 1;
            now.columns.push(Field { id: now.last_id, name: name.to_string(), kind });
            Ok(Some(Snapshot { what: format!("add column {name}"), ..now }))
        })
    }

    pub fn rename_column(&self, old: &str, new: &str) -> Result<Snapshot> {
        self.commit(|mut now| {
            if now.columns.iter().any(|c| c.name == new) {
                return Err(bad(format!("there's a column {new}")));
            }
            let column = now.columns.iter_mut().find(|c| c.name == old).ok_or_else(|| bad(format!("no column {old}")))?;
            column.name = new.to_string();
            Ok(Some(Snapshot { what: format!("rename column {old} to {new}"), ..now }))
        })
    }

    pub fn drop_column(&self, name: &str) -> Result<Snapshot> {
        self.commit(|mut now| {
            let place = now.columns.iter().position(|c| c.name == name).ok_or_else(|| bad(format!("no column {name}")))?;
            now.columns.remove(place);
            Ok(Some(Snapshot { what: format!("drop column {name}"), ..now }))
        })
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
        let added = all(&files, |bytes| self.upload(bytes.clone()))?;
~~~
~~~rust
        let columns = self.snapshot(None)?.columns;
        let added = all(&files, |bytes| self.upload(bytes.clone(), &columns))?;
~~~

<!-- edit: lake/src/table.rs -->
~~~rust
            }
            if let Some(file) = added.iter().find(|file| file.footer.schema != now.columns) {
                return Err(bad(format!("the table has other columns than {:?}", file.footer.schema)));
            }
~~~
~~~rust
            }
~~~

`upload` translates names into numbers *once*, when the file arrives. From then on, the names inside the file mean nothing.

Look at `append`, too: it no longer insists on all columns. A loader that doesn't know the new column yet can go on. Its rows say "unknown" there.

### Step 3. Commands

<!-- edit: lake/src/main.rs -->
~~~rust
const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... [--batch=LOADER:NUMBER] | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~
~~~rust
const USAGE: &str = "usage: lake STORE create TABLE NAME:TYPE... | append TABLE FILE... [--batch=LOADER:NUMBER] | add TABLE NAME:TYPE | rename TABLE OLD NEW | drop TABLE NAME | log TABLE | files TABLE | sql QUESTION [--version=N]";
~~~

<!-- edit: lake/src/main.rs -->
~~~rust
        }
        "log" => all(&table.versions()?, |&version| table.snapshot(Some(version)))?.into_iter().for_each(done),
~~~
~~~rust
        }
        "add" if rest.len() == 1 => parse(rest[0]).and_then(|(name, kind)| table.add_column(&name, kind)).map(done)?,
        "rename" if rest.len() == 2 => done(table.rename_column(rest[0], rest[1])?),
        "drop" if rest.len() == 1 => done(table.drop_column(rest[0])?),
        "log" => all(&table.versions()?, |&version| table.snapshot(Some(version)))?.into_iter().for_each(done),
~~~

<!-- run: cargo build -q --release && rm -r data/lake && lake() { target/release/lake data/lake "$@"; } && lake create events job:int tenant:text kind:text type:text happened:int units:int && lake append events data/new/00000.col && lake rename events units seconds && { lake append events data/new/00001.col 2>&1 | cut -c1-120 || true; } && lake add events units:int && lake append events data/new/00001.col && lake sql "SELECT count(*), count(seconds), count(units) FROM events" && ls data/lake/events/data | wc -l -->

~~~bash
cargo build -q --release
rm -r data/lake
lake() { target/release/lake data/lake "$@"; }
lake create events job:int tenant:text kind:text type:text happened:int units:int
lake append events data/new/00000.col
lake rename events units seconds
lake append events data/new/00001.col 2>&1 | cut -c1-120 || true
lake add events units:int
lake append events data/new/00001.col
lake sql "SELECT count(*), count(seconds), count(units) FROM events"
ls data/lake/events/data | wc -l
~~~

~~~text
$ cargo build -q --release
$ rm -r data/lake
$ lake() { target/release/lake data/lake "$@"; }
$ lake create events job:int tenant:text kind:text type:text happened:int units:int
version 1: create, 0 rows
$ lake append events data/new/00000.col
version 2: append 1 files, 20000 rows
$ lake rename events units seconds
version 3: rename column units to seconds, 20000 rows
$ lake append events data/new/00001.col 2>&1 | cut -c1-120 || true
Error: Custom { kind: InvalidData, error: "the table has no column units of type Int" }
$ lake add events units:int
version 4: add column units, 20000 rows
$ lake append events data/new/00001.col
version 5: append 1 files, 40000 rows
$ lake sql "SELECT count(*), count(seconds), count(units) FROM events"
count(*)	count(seconds)	count(units)
40000	6387	6370
5 requests to plan, 2 to answer, 20 kB
$ ls data/lake/events/data | wc -l
2
~~~

- **The loader that still says `units`** was refused after the rename. Better an error than a guess.
- **After `add`**, it works again, and now its numbers land in the *new* column. Is that what its owner meant? A table can't know. It's the reason why teams agree on changes before they make them, as you did with the [checks in the pipeline](../../01-a-pipeline-that-people-rely-on/lessons/09-trust-the-numbers.md).
- **No data file** was written for the three changes.

## Break it

"The next number is the largest one plus one." That's what everybody writes first, and it's what you'd get without `last_id`:

<!-- run: cp lake/src/table.rs /tmp/table.rs && sed -i 's/now.last_id += 1;/now.last_id = now.columns.iter().map(|c| c.id).max().unwrap_or(0) + 1;/' lake/src/table.rs && cargo build -q --release && lake() { target/release/lake data/lake "$@"; } && lake drop events units && lake add events discount:int && lake sql "SELECT count(*), count(discount), max(discount) FROM events" && cp /tmp/table.rs lake/src/table.rs && cargo build -q --release && lake drop events discount && lake add events discount:int && lake sql "SELECT count(*), count(discount), max(discount) FROM events" -->

~~~bash
cp lake/src/table.rs /tmp/table.rs
sed -i 's/now.last_id += 1;/now.last_id = now.columns.iter().map(|c| c.id).max().unwrap_or(0) + 1;/' lake/src/table.rs
cargo build -q --release
lake() { target/release/lake data/lake "$@"; }
lake drop events units
lake add events discount:int
lake sql "SELECT count(*), count(discount), max(discount) FROM events"
cp /tmp/table.rs lake/src/table.rs && cargo build -q --release
lake drop events discount
lake add events discount:int
lake sql "SELECT count(*), count(discount), max(discount) FROM events"
~~~

~~~text
$ cp lake/src/table.rs /tmp/table.rs
$ sed -i 's/now.last_id += 1;/now.last_id = now.columns.iter().map(|c| c.id).max().unwrap_or(0) + 1;/' lake/src/table.rs
$ cargo build -q --release
$ lake() { target/release/lake data/lake "$@"; }
$ lake drop events units
version 6: drop column units, 40000 rows
$ lake add events discount:int
version 7: add column discount, 40000 rows
$ lake sql "SELECT count(*), count(discount), max(discount) FROM events"
count(*)	count(discount)	max(discount)
40000	6370	200
5 requests to plan, 1 to answer, 11 kB
$ cp /tmp/table.rs lake/src/table.rs && cargo build -q --release
$ lake drop events discount
version 8: drop column discount, 40000 rows
$ lake add events discount:int
version 9: add column discount, 40000 rows
$ lake sql "SELECT count(*), count(discount), max(discount) FROM events"
count(*)	count(discount)	max(discount)
40000	0	NULL
5 requests to plan, 0 to answer, 2 kB
~~~

Nobody has ever stored a discount. But thousands of rows have one, up to 200, because column 7 was `units` before it died. With `last_id`, the new column has the number 8, and it's empty.

Would a test have found this? Only one that drops the *last* column and adds another. Any other order works.

## Check it

What does an old version say about a column that has another name today?

<!-- run: lake() { target/release/lake data/lake "$@"; } && lake log events && lake sql "SELECT sum(units) FROM events" --version=2 && { lake sql "SELECT sum(units) FROM events" --version=3 2>&1 | cut -c1-90 || true; } && lake sql "SELECT sum(seconds) FROM events" --version=3 && LAG=30 lake sql "SELECT discount, count(*) FROM events GROUP BY discount" -->

~~~bash
lake() { target/release/lake data/lake "$@"; }
lake log events
lake sql "SELECT sum(units) FROM events" --version=2
lake sql "SELECT sum(units) FROM events" --version=3 2>&1 | cut -c1-90 || true
lake sql "SELECT sum(seconds) FROM events" --version=3
LAG=30 lake sql "SELECT discount, count(*) FROM events GROUP BY discount"
~~~

~~~text
$ lake() { target/release/lake data/lake "$@"; }
$ lake log events
version 1: create, 0 rows
version 2: append 1 files, 20000 rows
version 3: rename column units to seconds, 20000 rows
version 4: add column units, 20000 rows
version 5: append 1 files, 40000 rows
version 6: drop column units, 40000 rows
version 7: add column discount, 40000 rows
version 8: drop column discount, 40000 rows
version 9: add column discount, 40000 rows
$ lake sql "SELECT sum(units) FROM events" --version=2
sum(units)
313241
3 requests to plan, 1 to answer, 10 kB
$ lake sql "SELECT sum(units) FROM events" --version=3 2>&1 | cut -c1-90 || true
Error: Custom { kind: InvalidData, error: "no column units" }
$ lake sql "SELECT sum(seconds) FROM events" --version=3
sum(seconds)
313241
3 requests to plan, 1 to answer, 10 kB
$ LAG=30 lake sql "SELECT discount, count(*) FROM events GROUP BY discount"
discount	count(*)
NULL	40000
5 requests to plan, 0 to answer, 2 kB
~~~

Each version has its own names, and they fit to its own data. The last question needs no request at all to answer: the manifests already say that no file has a column number 8.

What about a change of *type*? From `int` to `float`, a reader could convert the old files while it reads. From `text` to `int` it can't: what's the number for "about twelve"? Iceberg allows a short list of such changes, and all of them only make a type wider. The clean way for everything else is a new column, and a job that fills it.

**Explain it:** What changes in the store when a column is renamed? What does an old file say about a column that was added later? Why must a number never be used twice? Why did only the last column show the mistake? What should a table do with a loader that uses an old name?

**Read.** The section on [*Schema Evolution*](https://iceberg.apache.org/spec/#schema-evolution) in Iceberg's specification. What are its rules for column projection? Compare them with your `view`.

So far, everything has only been added. In [lesson 05](05-deletes-and-old-versions.md), a customer wants to be forgotten.
