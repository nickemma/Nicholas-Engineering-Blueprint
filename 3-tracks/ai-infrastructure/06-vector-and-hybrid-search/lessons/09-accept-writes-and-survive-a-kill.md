# 09 Accept writes and survive a kill

> AI infrastructure track: Vector and hybrid search · Time: ~10 h · Builds on: 03, 06, 08

## The problem

Everything so far was built once, from files that never change. Real collections change all day. Someone posts, edits, deletes, and expects a search a moment later to agree.

HNSW makes this awkward. You can add a node, as lesson 03 did 119,961 times. You can't cleanly remove one: other nodes were linked *through* it, and taking it out can cut the graph in two. And all of it lives in memory. If the process dies, a post that a user was told is saved had better still be there.

This lesson builds a store that you can search while it's being written to, and that loses nothing it promised to keep. Then you'll kill it 200 times to check.

## The mental model

~~~text
 write ─▶ append to the log ─▶ fsync ─▶ add to memory ─▶ "saved"
                 │
                 │ 10,000 records: seal it
                 ▼
 000001.log + .graph    000002.log + .graph    000003.log  ◀── the only one that changes
 └──────── merge ─────────────────┘
                 ▼
          000004.log + .graph       without the posts that are gone

 MANIFEST: "sealed: 4, active: 3"   the one file that says which others count
~~~

| Term | Meaning here |
|---|---|
| **Log** | A file of changes, only ever added to at the end |
| **Segment** | The posts from one log, with their own graph and keyword index |
| **Seal** | Stop adding to a log, save its graph beside it, and start a new log |
| **Tombstone** | A mark that says a post is gone, while its data is still there |
| **Merge** | Rewrite several segments as one, leaving out what's gone |
| **Manifest** | The list of files that make up the store |
| **Durable** | Still there after the power fails |

A search asks every segment and combines the answers. Lucene, which is inside Elasticsearch, is built this way, and so are many vector databases. If you do the storage track, you'll meet the same shape there as an LSM tree.

## The pattern

**Never change a file that matters. Write a new one, make it durable, then switch to it in one step.** The switch is a rename, which either happened or didn't. A crash before it leaves the old state and some stray files. A crash after it leaves the new state and some stray files. There is no third case to handle, and stray files can be deleted, because the manifest doesn't list them.

The log is the one file that does change, and it changes in the safest way there is: only at the end.

## Build it

### Step 1: Decide the order

Handling a new post takes four actions. Put them in order, and for each neighbouring pair say what a crash between them would do if they were swapped:

- **A.** Tell the client "saved"
- **B.** Append the record to the log
- **C.** `fsync` the log
- **D.** Add the post to the graph and keyword index in memory

<details>
<summary>Answer</summary>

**B, C, D, A.**

- B before C: there's nothing to sync until it's written.
- C before D: with D first, another user could find a post, quote it, and then see it vanish when the power fails. Durable first, visible second.
- D before A: with A first, a client told "saved" could search and not find its own post.

A crash after C and before A leaves a post that was kept, though the client never heard so. That's allowed. The client doesn't know, so it tries again, and putting the same id twice gives the same result as once.

</details>

### Step 2: Write the log

Create `vsearch/src/log.rs`. First, how a record becomes bytes:

<!-- file: vsearch/src/log.rs -->
~~~rust
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::Path,
};

use crate::vectors::crc32;

/// A change to the collection. Files of these, in order, are the whole truth:
/// everything else can be rebuilt from them.
#[derive(Clone, Debug, PartialEq)]
pub enum Record {
    Put(Document),
    Delete(u32),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Document {
    pub id: u32,
    pub tenant: String,
    pub title: String,
    pub body: String,
    pub vector: Vec<f32>,
}

const MAGIC: &[u8; 4] = b"SWL1";
/// Each record starts with its length, a checksum of the length, and one of the rest.
const HEADER: usize = 12;

fn encode(record: &Record) -> Vec<u8> {
    let mut out = vec![0; HEADER];
    match record {
        Record::Delete(id) => {
            out.push(0);
            out.extend(id.to_le_bytes());
        }
        Record::Put(document) => {
            out.push(1);
            out.extend(document.id.to_le_bytes());
            for text in [&document.tenant, &document.title, &document.body] {
                out.extend((text.len() as u32).to_le_bytes());
                out.extend(text.as_bytes());
            }
            out.extend(document.vector.iter().flat_map(|x| x.to_le_bytes()));
        }
    }
    let length = ((out.len() - HEADER) as u32).to_le_bytes();
    out[..4].copy_from_slice(&length);
    out[4..8].copy_from_slice(&crc32(&length).to_le_bytes());
    let checksum = crc32(&out[HEADER..]).to_le_bytes();
    out[8..HEADER].copy_from_slice(&checksum);
    out
}

fn decode(mut data: &[u8]) -> Option<Record> {
    fn take<'a>(data: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
        let (head, tail) = data.split_at_checked(n)?;
        *data = tail;
        Some(head)
    }
    fn number(data: &mut &[u8]) -> Option<u32> {
        take(data, 4).map(|b| u32::from_le_bytes(b.try_into().unwrap()))
    }
    fn text(data: &mut &[u8]) -> Option<String> {
        let length = number(data)? as usize;
        String::from_utf8(take(data, length)?.to_vec()).ok()
    }

    let kind = take(&mut data, 1)?[0];
    let id = number(&mut data)?;
    match kind {
        0 if data.is_empty() => Some(Record::Delete(id)),
        1 => {
            let (tenant, title) = (text(&mut data)?, text(&mut data)?);
            let body = text(&mut data)?;
            let (numbers, rest) = data.as_chunks::<4>();
            rest.is_empty().then(|| {
                Record::Put(Document {
                    id,
                    tenant,
                    title,
                    body,
                    vector: numbers.iter().map(|b| f32::from_le_bytes(*b)).collect(),
                })
            })
        }
        _ => None,
    }
}
~~~

Each record carries two checksums, and the next function shows why. Add it to the end of the file:

<!-- append: vsearch/src/log.rs -->
~~~rust
/// Read the records, and how many bytes of the file they fill. A record cut off at
/// the very end is left out: the write that made it never finished, so nobody was
/// told it had. Damage anywhere else is an error, never a shorter answer.
fn decode_all(data: &[u8]) -> Result<(Vec<Record>, usize), String> {
    if data.get(..4) != Some(MAGIC) {
        return Err("not a log file".into());
    }
    let (mut records, mut at) = (Vec::new(), 4);
    loop {
        let rest = &data[at..];
        // A crash can also leave a tail of zeros: space that was never filled in.
        if rest.len() < HEADER || rest.iter().all(|&b| b == 0) {
            return Ok((records, at));
        }
        let word = |i: usize| u32::from_le_bytes(rest[i..i + 4].try_into().unwrap());
        if crc32(&rest[..4]) != word(4) {
            return Err(format!("damaged at byte {at}"));
        }
        let end = HEADER + word(0) as usize;
        let Some(payload) = rest.get(HEADER..end) else {
            return Ok((records, at)); // runs past the end of the file
        };
        if crc32(payload) != word(8) {
            if end == rest.len() {
                return Ok((records, at));
            }
            return Err(format!("damaged at byte {at}"));
        }
        records.push(decode(payload).ok_or(format!("unreadable record at byte {at}"))?);
        at += end;
    }
}
~~~

A log can be wrong in two very different ways:

- **Cut short.** The process died halfway through the last record. This is normal, nobody was told the record was saved, and it can be dropped.
- **Damaged.** A record that *was* saved can't be read any more. Dropping it would lose data silently, along with everything after it.

To tell them apart you have to trust the length, since it says where the record should end. With one checksum over everything, a damaged length would send you past the end of the file, and that looks exactly like a cut. So the length has its own.

Now the file itself, and the two small functions that make file *names* durable:

<!-- append: vsearch/src/log.rs -->
~~~rust
/// A log that is being written to.
pub struct Log {
    file: File,
    records: usize,
}

impl Log {
    pub fn create(path: &Path) -> io::Result<Log> {
        let mut file = File::create(path)?;
        file.write_all(MAGIC)?;
        file.sync_all()?;
        sync_dir(path)?;
        Ok(Log { file, records: 0 })
    }

    /// Open a log that may end in an unfinished record, and cut that record off.
    pub fn recover(path: &Path) -> io::Result<(Log, Vec<Record>)> {
        let (records, end) = load(path)?;
        let file = OpenOptions::new().append(true).open(path)?;
        file.set_len(end as u64)?;
        file.sync_all()?;
        let log = Log {
            file,
            records: records.len(),
        };
        Ok((log, records))
    }

    /// Add records. When this returns, they're on the disk.
    pub fn append(&mut self, records: &[Record]) -> io::Result<()> {
        let bytes: Vec<u8> = records.iter().flat_map(encode).collect();
        self.file.write_all(&bytes)?;
        self.file.sync_data()?;
        self.records += records.len();
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.records
    }

    pub fn is_empty(&self) -> bool {
        self.records == 0
    }
}

/// Read a sealed log, which has no excuse for an unfinished record.
pub fn read(path: &Path) -> io::Result<Vec<Record>> {
    let (records, end) = load(path)?;
    if end as u64 != fs::metadata(path)?.len() {
        return Err(invalid(path, "ends in an unfinished record"));
    }
    Ok(records)
}

fn load(path: &Path) -> io::Result<(Vec<Record>, usize)> {
    decode_all(&fs::read(path)?).map_err(|e| invalid(path, &e))
}

pub fn invalid(path: &Path, message: &str) -> io::Error {
    let text = format!("{}: {message}", path.display());
    io::Error::new(io::ErrorKind::InvalidData, text)
}

/// Make a file's *name* durable. Syncing the file only covers its contents.
pub fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path.parent().unwrap())?.sync_all()
}

/// Replace a small file so that a reader sees the old one or the new one.
pub fn replace(path: &Path, data: &[u8]) -> io::Result<()> {
    let temporary = path.with_extension("tmp");
    let mut file = File::create(&temporary)?;
    file.write_all(data)?;
    file.sync_all()?;
    fs::rename(&temporary, path)?;
    sync_dir(path)
}
~~~

Creating a file changes two things: the file, and the directory that lists it. `sync_all` on the file doesn't promise the second. A crash could leave a perfectly synced file with no name. That's what `sync_dir` is for.

And the tests:

<!-- append: vsearch/src/log.rs -->
~~~rust
#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> (Vec<Record>, Vec<u8>, Vec<usize>) {
        let put = |id: u32| {
            Record::Put(Document {
                id,
                tenant: "ada".into(),
                title: format!("title {id}"),
                body: "naïve ✓".into(),
                vector: vec![0.6, -0.8],
            })
        };
        let records = vec![put(1), Record::Delete(1), put(7)];
        let (mut data, mut ends) = (MAGIC.to_vec(), vec![4]);
        for record in &records {
            data.extend(encode(record));
            ends.push(data.len());
        }
        (records, data, ends)
    }

    #[test]
    fn a_cut_anywhere_keeps_every_finished_record() {
        let (records, data, ends) = sample();
        for cut in 4..=data.len() {
            let whole = ends.iter().filter(|&&end| end <= cut).count() - 1;
            let (got, end) = decode_all(&data[..cut]).unwrap();
            assert_eq!((got.as_slice(), end), (&records[..whole], ends[whole]));
            let mut padded = data[..ends[whole]].to_vec();
            padded.resize(cut + 50, 0);
            assert_eq!(
                decode_all(&padded).unwrap(),
                (got, end),
                "zeros after {end}"
            );
        }
    }

    #[test]
    fn damage_before_the_last_record_is_an_error() {
        let (_, data, ends) = sample();
        for at in 0..ends[2] {
            let mut bad = data.clone();
            bad[at] ^= 1;
            assert!(decode_all(&bad).is_err(), "flipped a bit in byte {at}");
        }
    }

    #[test]
    fn writing_goes_on_after_a_cut_record() {
        let (records, data, ends) = sample();
        let path = std::env::temp_dir().join(format!("vsearch-{}.log", std::process::id()));
        fs::write(&path, &data[..ends[2] + 20]).unwrap();
        assert!(read(&path).is_err(), "a sealed log has no cut record");
        let (mut log, found) = Log::recover(&path).unwrap();
        assert_eq!(found, records[..2]);
        log.append(&records[2..]).unwrap();
        assert_eq!((log.len(), read(&path).unwrap()), (3, records));
        fs::remove_file(path).unwrap();
    }
}
~~~

Add the module to `vsearch/src/lib.rs`:

<!-- edit: vsearch/src/lib.rs -->
~~~rust
pub mod judge;
pub mod posts;
~~~

Replace it with:

~~~rust
pub mod judge;
pub mod log;
pub mod posts;
~~~

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml --lib log
~~~

<!-- run: cargo test --locked --manifest-path vsearch/Cargo.toml --lib log -->

The first test cuts a log at **every byte** and requires every finished record back, and no more. The second flips a bit in every byte before the last record and requires an error each time.

### Step 3: Let the parts grow

Five earlier files need small changes. In `filter.rs`, the allowed set must grow as posts arrive and shrink as they're deleted:

<!-- edit: vsearch/src/filter.rs -->
~~~rust
/// The posts one search may return: a tenant's, for example.
pub struct Allowed {
    /// One bit per post, for asking about a post met along the way.
    bits: Vec<u64>,
    /// The same posts as a list, for visiting them all.
    rows: Vec<u32>,
    total: usize,
}

impl Allowed {
    pub fn new(total: usize, mut rows: Vec<u32>) -> Allowed {
        rows.sort_unstable();
        rows.dedup();
        let mut bits = vec![0; total.div_ceil(64)];
        for &row in &rows {
            bits[row as usize / 64] |= 1 << (row % 64);
        }
        Allowed { bits, rows, total }
    }
~~~

Replace it with:

~~~rust
/// The posts one search may return: a tenant's, for example.
#[derive(Default)]
pub struct Allowed {
    /// One bit per post, for asking about a post met along the way.
    bits: Vec<u64>,
    /// Every post ever allowed, for visiting them all. Some may be removed since.
    rows: Vec<u32>,
    count: usize,
}

impl Allowed {
    pub fn new(mut rows: Vec<u32>) -> Allowed {
        rows.sort_unstable();
        rows.dedup();
        let mut allowed = Allowed::default();
        rows.into_iter().for_each(|row| allowed.add(row));
        allowed
    }

    /// Allow one more post. Rows are added in order.
    pub fn add(&mut self, row: u32) {
        assert!(self.rows.last().is_none_or(|&last| last < row));
        self.bits.resize(row as usize / 64 + 1, 0);
        self.bits[row as usize / 64] |= 1 << (row % 64);
        self.rows.push(row);
        self.count += 1;
    }

    /// Stop allowing a post: how a deletion looks to every search.
    pub fn remove(&mut self, row: u32) {
        if self.contains(row) {
            self.bits[row as usize / 64] &= !(1 << (row % 64));
            self.count -= 1;
        }
    }
~~~

<!-- edit: vsearch/src/filter.rs -->
~~~rust
    pub fn contains(&self, row: u32) -> bool {
        self.bits[row as usize / 64] >> (row % 64) & 1 == 1
    }

    pub fn rows(&self) -> &[u32] {
        &self.rows
    }

    pub fn share(&self) -> f64 {
        self.rows.len() as f64 / self.total.max(1) as f64
    }
~~~

Replace it with:

~~~rust
    pub fn contains(&self, row: u32) -> bool {
        let word = self.bits.get(row as usize / 64).unwrap_or(&0);
        word >> (row % 64) & 1 == 1
    }

    pub fn len(&self) -> usize {
        self.count
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    pub fn iter(&self) -> impl Iterator<Item = u32> + '_ {
        self.rows.iter().copied().filter(|&row| self.contains(row))
    }

    /// The post added in place `n`, whether or not it's still allowed.
    pub fn nth(&self, n: u32) -> u32 {
        self.rows[n as usize]
    }
~~~

<!-- edit: vsearch/src/filter.rs -->
~~~rust
pub fn exact(query: &impl Near, k: usize, allowed: &Allowed, scratch: &mut Scratch) -> Vec<Hit> {
    scratch.compared += allowed.rows.len();
    flat::rescore(query, allowed.rows.iter().copied(), k)
}
~~~

Replace it with:

~~~rust
pub fn exact(query: &impl Near, k: usize, allowed: &Allowed, scratch: &mut Scratch) -> Vec<Hit> {
    scratch.compared += allowed.len();
    flat::rescore(query, allowed.iter(), k)
}
~~~

<!-- edit: vsearch/src/filter.rs -->
~~~rust
    // A comparison on a walk costs about three times one on a scan (lesson 04).
    let budget = allowed.rows.len() / 3;
    // Even an unfiltered walk makes more than `ef` comparisons.
~~~

Replace it with:

~~~rust
    // A comparison on a walk costs about three times one on a scan (lesson 04).
    let budget = allowed.len() / 3;
    // Even an unfiltered walk makes more than `ef` comparisons.
~~~

<!-- edit: vsearch/src/filter.rs -->
~~~rust
            let rows = (0..size).map(|_| (rng.next_u64() % 4000) as u32).collect();
            let allowed = Allowed::new(4000, rows);
            let mut total = 0.0;
~~~

Replace it with:

~~~rust
            let rows = (0..size).map(|_| (rng.next_u64() % 4000) as u32).collect();
            let allowed = Allowed::new(rows);
            let mut total = 0.0;
~~~

<!-- edit: vsearch/src/filter.rs -->
~~~rust
                let found = search(&graph, &full, 10, 64, &allowed, &mut scratch);
                let (rows, compared) = (allowed.rows().len(), scratch.compared);
                assert_eq!(found.len(), rows.min(10), "{rows} allowed");
~~~

Replace it with:

~~~rust
                let found = search(&graph, &full, 10, 64, &allowed, &mut scratch);
                let (rows, compared) = (allowed.len(), scratch.compared);
                assert_eq!(found.len(), rows.min(10), "{rows} allowed");
~~~

<!-- edit: vsearch/src/filter.rs -->
~~~rust
    #[test]
    fn filtering_afterwards_starves_a_small_tenant() {
~~~

Replace it with:

~~~rust
    #[test]
    fn a_removed_post_is_never_returned() {
        let mut allowed = Allowed::new(vec![3, 64, 200]);
        allowed.remove(64);
        allowed.remove(64);
        allowed.remove(5);
        assert_eq!(allowed.iter().collect::<Vec<_>>(), [3, 200]);
        assert_eq!((allowed.len(), allowed.nth(1)), (2, 64));
        assert!(!allowed.contains(64) && !allowed.contains(9999));
    }

    #[test]
    fn filtering_afterwards_starves_a_small_tenant() {
~~~

<!-- edit: vsearch/src/filter.rs -->
~~~rust
        let graph = Hnsw::build(&vectors, PARAMS);
        let allowed = Allowed::new(4000, (0..40).map(|i| i * 100).collect());
        let full = Full {
~~~

Replace it with:

~~~rust
        let graph = Hnsw::build(&vectors, PARAMS);
        let allowed = Allowed::new((0..40).map(|i| i * 100).collect());
        let full = Full {
~~~

Look at `remove`: **a deleted post is one that no search is allowed to return.** You built this in lesson 08. The walk still passes through the post's node, so the graph stays connected, and the post never becomes a result. That's the whole tombstone.

In `words.rs`, scores from different segments have to be comparable. A word that's rare in one segment may be common in another, so the counts are added up over all of them before anything is scored:

<!-- edit: vsearch/src/words.rs -->
~~~rust
    total_words: u64,
}
~~~

Replace it with:

~~~rust
    total_words: u64,
}

/// What BM25 needs to know about a whole collection, whichever indexes it's split
/// over. Scores from two indexes can be compared only if both used the same one.
#[derive(Clone, Debug, Default)]
pub struct Stats {
    posts: u64,
    words: u64,
    /// The question's different words, and how many posts contain each.
    with: Vec<(String, u64)>,
}

impl Stats {
    pub fn new(query: &str) -> Stats {
        let mut with: Vec<(String, u64)> = Vec::new();
        for word in words(query) {
            if with.iter().all(|(w, _)| *w != word) {
                with.push((word, 0));
            }
        }
        Stats {
            with,
            ..Stats::default()
        }
    }

    /// Count one index's posts in.
    pub fn include(&mut self, index: &Words) {
        self.posts += index.len() as u64;
        self.words += index.total_words;
        for (word, count) in &mut self.with {
            *count += u64::from(index.posts_with(word));
        }
    }
}

/// What finding a word is worth: a lot if few posts have it.
fn rarity(posts: u64, with: u64) -> f32 {
    let (posts, with) = (posts as f32, with as f32);
    (1.0 + (posts - with + 0.5) / (with + 0.5)).ln()
}
~~~

<!-- edit: vsearch/src/words.rs -->
~~~rust

    /// What finding this word is worth: a lot if few posts have it.
    pub fn rarity(&self, word: &str) -> f32 {
        let (all, with) = (self.len() as f32, self.posts_with(word) as f32);
        (1.0 + (all - with + 0.5) / (with + 0.5)).ln()
    }
~~~

Replace it with:

~~~rust

    pub fn rarity(&self, word: &str) -> f32 {
        rarity(self.len() as u64, u64::from(self.posts_with(word)))
    }
~~~

<!-- edit: vsearch/src/words.rs -->
~~~rust
    pub fn search(&self, query: &str, k: usize, tally: &mut Tally) -> Vec<Hit> {
        self.search_admitting(query, k, &|_| true, tally)
    }

    /// The same, but only posts that `admit` accepts can be results.
    pub fn search_admitting(
        &self,
        query: &str,
        k: usize,
~~~

Replace it with:

~~~rust
    pub fn search(&self, query: &str, k: usize, tally: &mut Tally) -> Vec<Hit> {
        let mut stats = Stats::new(query);
        stats.include(self);
        self.search_with(&stats, k, &|_| true, tally)
    }

    /// The same, as part of a larger collection described by `stats`. Only posts
    /// that `admit` accepts can be results.
    pub fn search_with(
        &self,
        stats: &Stats,
        k: usize,
~~~

<!-- edit: vsearch/src/words.rs -->
~~~rust
    ) -> Vec<Hit> {
        tally.scores.resize(self.len(), 0.0);
        let average = self.total_words as f32 / self.len().max(1) as f32;
        let mut seen: Vec<String> = Vec::new();
        for word in words(query) {
            if seen.contains(&word) {
                continue;
            }
            if let Some(&id) = self.ids.get(&word) {
                let rarity = self.rarity(&word);
                let list = &self.postings[id as usize];
                let (mut at, mut post) = (0, 0);
                while at < list.bytes.len() {
                    post += read_number(&list.bytes, &mut at);
                    let count = read_number(&list.bytes, &mut at) as f32;
                    let long = self.lengths[post as usize] as f32 / average;
                    let score = rarity * count * (K1 + 1.0) / (count + K1 * (1.0 - B + B * long));
                    let sum = &mut tally.scores[post as usize];
                    if *sum == 0.0 {
                        tally.touched.push(post);
                    }
                    *sum += score;
                }
                tally.read += list.posts as usize;
            }
            seen.push(word);
        }
~~~

Replace it with:

~~~rust
    ) -> Vec<Hit> {
        tally.scores.resize(tally.scores.len().max(self.len()), 0.0);
        let average = stats.words as f32 / stats.posts.max(1) as f32;
        for (word, with) in &stats.with {
            let Some(&id) = self.ids.get(word) else {
                continue;
            };
            let rarity = rarity(stats.posts, *with);
            let list = &self.postings[id as usize];
            let (mut at, mut post) = (0, 0);
            while at < list.bytes.len() {
                post += read_number(&list.bytes, &mut at);
                let count = read_number(&list.bytes, &mut at) as f32;
                let long = self.lengths[post as usize] as f32 / average;
                let score = rarity * count * (K1 + 1.0) / (count + K1 * (1.0 - B + B * long));
                let sum = &mut tally.scores[post as usize];
                if *sum == 0.0 {
                    tally.touched.push(post);
                }
                *sum += score;
            }
            tally.read += list.posts as usize;
        }
~~~

<!-- edit: vsearch/src/words.rs -->
~~~rust
    #[test]
    fn rare_words_and_short_posts_win() {
~~~

Replace it with:

~~~rust
    #[test]
    fn splitting_the_posts_does_not_change_a_score() {
        let posts = [
            "disk full",
            "disk disk log",
            "log rotate",
            "the disk log",
            "swap",
        ];
        let mut whole = Words::default();
        posts.iter().for_each(|p| whole.insert(p));
        let mut parts = [Words::default(), Words::default()];
        parts[0].insert(posts[0]);
        posts[1..].iter().for_each(|p| parts[1].insert(p));

        let mut stats = Stats::new("disk log");
        parts.iter().for_each(|p| stats.include(p));
        let mut tally = Tally::default();
        let mut hits = parts[0].search_with(&stats, 9, &|_| true, &mut tally);
        for hit in parts[1].search_with(&stats, 9, &|_| true, &mut tally) {
            hits.push(Hit {
                id: hit.id + 1,
                ..hit
            });
        }
        hits.sort();
        assert_eq!(hits, whole.search("disk log", 9, &mut tally));
    }

    #[test]
    fn rare_words_and_short_posts_win() {
~~~

<!-- edit: vsearch/src/words.rs -->
~~~rust
        assert_eq!(index.search("zebra", 4, &mut Tally::default()), []);
        let found = index.search_admitting("disk", 4, &|id| id == 0, &mut Tally::default());
        assert_eq!(found.len(), 1, "only the admitted post");
~~~

Replace it with:

~~~rust
        assert_eq!(index.search("zebra", 4, &mut Tally::default()), []);
        let mut stats = Stats::new("disk");
        stats.include(&index);
        let found = index.search_with(&stats, 4, &|id| id == 0, &mut Tally::default());
        assert_eq!(found.len(), 1, "only the admitted post");
~~~

The new test splits five posts over two indexes and requires *exactly* the scores that one index gives.

In `vectors.rs`, add a way to add a row:

<!-- edit: vsearch/src/vectors.rs -->
~~~rust
        Ok(Vectors { dim, numbers })
    }
~~~

Replace it with:

~~~rust
        Ok(Vectors { dim, numbers })
    }

    pub fn push(&mut self, row: &[f32]) {
        assert_eq!(row.len(), self.dim);
        self.numbers.extend_from_slice(row);
    }
~~~

In `hnsw.rs`, `save` can use the new `log::replace`, which also syncs the directory:

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
    flat::{Hit, TopK},
    rng::Rng,
~~~

Replace it with:

~~~rust
    flat::{Hit, TopK},
    log,
    rng::Rng,
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        data.extend(crc32(&data).to_le_bytes());
        let temporary = path.with_extension("tmp");
        let mut file = fs::File::create(&temporary)?;
        io::Write::write_all(&mut file, &data)?;
        file.sync_all()?;
        fs::rename(&temporary, path)
    }
~~~

Replace it with:

~~~rust
        data.extend(crc32(&data).to_le_bytes());
        log::replace(path, &data)
    }
~~~

And `vs.rs` has to follow the new `Allowed`:

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
                ),
                Allowed::new(docs.len(), rows.collect()),
                asked.step_by(if own { 8 } else { 30 }).collect(),
~~~

Replace it with:

~~~rust
                ),
                Allowed::new(rows.collect()),
                asked.step_by(if own { 8 } else { 30 }).collect(),
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
            format!("{}% at random", share * 100.0),
            Allowed::new(docs.len(), rows.collect()),
            (0..questions.len()).step_by(40).collect(),
~~~

Replace it with:

~~~rust
            format!("{}% at random", share * 100.0),
            Allowed::new(rows.collect()),
            (0..questions.len()).step_by(40).collect(),
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    for (name, allowed, asked) in &cases {
        println!("{name}: {} posts", allowed.rows().len());
        for way in ["filter after", "filtered walk", "exact", "walk or exact"] {
~~~

Replace it with:

~~~rust
    for (name, allowed, asked) in &cases {
        println!("{name}: {} posts", allowed.len());
        for way in ["filter after", "filtered walk", "exact", "walk or exact"] {
~~~

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml --lib
~~~

<!-- run: cargo test --locked --manifest-path vsearch/Cargo.toml --lib -->

### Step 4: Describe the store

`store.rs` is the biggest file in the module, so build it in five pieces. It compiles once they're all in. Start `vsearch/src/store.rs` with the manifest:

<!-- file: vsearch/src/store.rs -->
~~~rust
use std::{
    collections::HashMap,
    fs::{self, File},
    io,
    path::{Path, PathBuf},
    sync::{Mutex, RwLock, RwLockReadGuard, RwLockWriteGuard},
};

use serde::{Deserialize, Serialize};

use crate::{
    filter::{self, Allowed},
    flat::Hit,
    hnsw::{Full, Hnsw, Params, Scratch},
    judge::fuse,
    log::{self, Document, Log, Record, invalid},
    vectors::{Vectors, crc32},
    words::{Stats, Tally, Words},
};

/// Chosen in lesson 04.
const PARAMS: Params = Params {
    m: 16,
    ef_construction: 100,
    seed: 1,
};
/// How many posts each kind of search passes on to be fused (lesson 07).
const CANDIDATES: usize = 100;

/// Which files make up the store, oldest first. Any other file in the directory
/// was left by a seal or a merge that never finished.
#[derive(Clone, Serialize, Deserialize)]
struct Manifest {
    dim: usize,
    next: u32,
    sealed: Vec<u32>,
    active: u32,
}

fn log_path(dir: &Path, number: u32) -> PathBuf {
    dir.join(format!("{number:06}.log"))
}

fn graph_path(dir: &Path, number: u32) -> PathBuf {
    dir.join(format!("{number:06}.graph"))
}

impl Manifest {
    fn save(&self, dir: &Path) -> io::Result<()> {
        let text = serde_json::to_string(self)?;
        let line = format!("{:08x} {text}\n", crc32(text.as_bytes()));
        log::replace(&dir.join("MANIFEST"), line.as_bytes())
    }

    fn load(dir: &Path) -> io::Result<Manifest> {
        let path = dir.join("MANIFEST");
        let line = fs::read_to_string(&path)?;
        let (checksum, text) = line.trim_end().split_once(' ').unwrap_or_default();
        if checksum != format!("{:08x}", crc32(text.as_bytes())) {
            return Err(invalid(&path, "checksum mismatch"));
        }
        Ok(serde_json::from_str(text)?)
    }

    fn remove_leftovers(&self, dir: &Path) -> io::Result<()> {
        let mut keep = vec![dir.join("MANIFEST"), dir.join("LOCK")];
        keep.push(log_path(dir, self.active));
        for &number in &self.sealed {
            keep.extend([log_path(dir, number), graph_path(dir, number)]);
        }
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            let ours = ["log", "graph", "tmp"]
                .iter()
                .any(|e| path.extension() == Some(e.as_ref()));
            if ours && !keep.contains(&path) {
                fs::remove_file(path)?;
            }
        }
        Ok(())
    }
}
~~~

The manifest is replaced whole, never edited. `remove_leftovers` is all the cleaning up a crash needs.

Next, what a segment holds in memory:

<!-- append: vsearch/src/store.rs -->
~~~rust
struct Row {
    id: u32,
    title: String,
    part: usize,
}

/// One tenant's share of a segment. Each tenant has its own keyword index, so
/// nothing about its words can be read from another tenant's scores.
#[derive(Default)]
struct Part {
    allowed: Allowed,
    words: Words,
}

/// The posts from one log file, ready to search.
struct Segment {
    number: u32,
    rows: Vec<Row>,
    vectors: Vectors,
    graph: Hnsw,
    parts: Vec<Part>,
    tenants: HashMap<String, usize>,
}

impl Segment {
    fn new(number: u32, dim: usize) -> Segment {
        Segment {
            number,
            rows: Vec::new(),
            vectors: Vectors::new(dim, Vec::new()).unwrap(),
            graph: Hnsw::new(PARAMS),
            parts: Vec::new(),
            tenants: HashMap::new(),
        }
    }

    /// Add a post to everything but the graph.
    fn add(&mut self, post: &Document) {
        let row = self.rows.len() as u32;
        let part = *self.tenants.entry(post.tenant.clone()).or_insert_with(|| {
            self.parts.push(Part::default());
            self.parts.len() - 1
        });
        self.parts[part].allowed.add(row);
        self.parts[part]
            .words
            .insert(&format!("{} {}", post.title, post.body));
        self.vectors.push(&post.vector);
        self.rows.push(Row {
            id: post.id,
            title: post.title.clone(),
            part,
        });
    }

    fn remove(&mut self, row: u32) {
        let part = self.rows[row as usize].part;
        self.parts[part].allowed.remove(row);
    }

    fn part(&self, tenant: &str) -> Option<&Part> {
        self.tenants.get(tenant).map(|&part| &self.parts[part])
    }
}

/// Everything a search looks at.
struct State {
    /// Oldest first. Only the last one changes.
    segments: Vec<Segment>,
    /// Where each live post is: the segment's number, and the row in it.
    places: HashMap<u32, (u32, u32)>,
}

impl State {
    /// Make a record count, except in the graph.
    fn apply(&mut self, record: &Record) {
        let id = match record {
            Record::Put(post) => post.id,
            Record::Delete(id) => *id,
        };
        if let Some((number, row)) = self.places.remove(&id) {
            let old = self.segments.iter_mut().find(|s| s.number == number);
            old.unwrap().remove(row);
        }
        if let Record::Put(post) = record {
            let last = self.segments.last_mut().unwrap();
            self.places
                .insert(id, (last.number, last.rows.len() as u32));
            last.add(post);
        }
    }

    /// Bring the last segment's graph up to date with its rows.
    fn link(&mut self, scratch: &mut Scratch) {
        let last = self.segments.last_mut().unwrap();
        while last.graph.len() < last.rows.len() {
            last.graph.insert(&last.vectors, scratch);
        }
    }
}

/// What only one thread at a time may touch.
struct Writer {
    log: Log,
    manifest: Manifest,
    scratch: Scratch,
}

/// A merged segment that searches can't see yet.
struct Merged {
    segment: Segment,
    from: Vec<u32>,
}

/// Working memory for a search, reused between queries.
#[derive(Default)]
pub struct Memory {
    scratch: Scratch,
    tally: Tally,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Answer {
    pub id: u32,
    pub title: String,
    pub score: f32,
}
~~~

Two things to notice:

- **Every tenant has its own keyword index**, inside each segment. That closes the leak from the end of lesson 08: another tenant's words can't change your scores, because they aren't in your counts.
- **`apply` is the only place that decides what a record means.** Live writes use it, and so does recovery. If they had separate code, they'd disagree one day, and you'd find out after a crash.

A changed post is a delete and a put. `apply` clears the old row's bit, wherever that row is, and adds a new row at the end.

### Step 5: Open it, and recover

<!-- append: vsearch/src/store.rs -->
~~~rust
/// Posts that can be searched while they're being changed, and that survive a crash.
pub struct Store {
    dir: PathBuf,
    dim: usize,
    seal_at: usize,
    state: RwLock<State>,
    /// Passed through on the way to `state`, so searches can't keep a writer out.
    turn: Mutex<()>,
    /// Gone after a failed write: the disk may no longer match what we'd assume.
    writer: Mutex<Option<Writer>>,
    merging: Mutex<()>,
    /// Holds the directory's lock. The system releases it however the process ends.
    _lock: File,
}

impl Store {
    /// Open a store, or start one in an empty directory. A log is sealed once it
    /// holds `seal_at` records.
    pub fn open(dir: &Path, dim: usize, seal_at: usize) -> io::Result<Store> {
        fs::create_dir_all(dir)?;
        let lock = File::create(dir.join("LOCK"))?;
        lock.try_lock()
            .map_err(|_| invalid(dir, "already open in another process"))?;

        let manifest = match Manifest::load(dir) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Store::start(dir, dim)?,
            other => other?,
        };
        if manifest.dim != dim {
            return Err(invalid(dir, &format!("holds {}-d vectors", manifest.dim)));
        }
        manifest.remove_leftovers(dir)?;

        let mut state = State {
            segments: Vec::new(),
            places: HashMap::new(),
        };
        for &number in &manifest.sealed {
            state.segments.push(Segment::new(number, dim));
            for record in log::read(&log_path(dir, number))? {
                state.apply(&record);
            }
            let last = state.segments.last_mut().unwrap();
            last.graph = Hnsw::load(&graph_path(dir, number), &last.vectors)?;
        }
        let (log, records) = Log::recover(&log_path(dir, manifest.active))?;
        state.segments.push(Segment::new(manifest.active, dim));
        records.iter().for_each(|record| state.apply(record));
        let mut scratch = Scratch::default();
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

    fn start(dir: &Path, dim: usize) -> io::Result<Manifest> {
        // A log with anything in it means the manifest was lost, not never written.
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if entry.path().extension() == Some("log".as_ref()) && entry.metadata()?.len() > 4 {
                return Err(invalid(dir, "has logs but no MANIFEST"));
            }
        }
        let manifest = Manifest {
            dim,
            next: 2,
            sealed: Vec::new(),
            active: 1,
        };
        Log::create(&log_path(dir, 1))?;
        manifest.save(dir)?;
        Ok(manifest)
    }
}
~~~

Recovery is short because the logs, read in order, *are* the state. Sealed logs come with a saved graph. The active log doesn't, so its posts are linked again, at most 10,000 of them.

Three refusals matter here:

- A second process can't open the store. Two writers would overwrite each other's records. The lock belongs to the process, so `kill -9` releases it too, which a "lock file exists" check wouldn't do.
- Logs without a manifest are an error. Quietly starting an empty store would be much worse, because the next step deletes files that aren't listed.
- A damaged log is an error, from `log.rs`.

### Step 6: Write and seal

<!-- append: vsearch/src/store.rs -->
~~~rust
/// Writing.
impl Store {
    /// Apply changes in order. When this returns Ok they're on the disk, and every
    /// search from now on sees them. After an error, some of them may have been kept.
    pub fn write(&self, records: &[Record]) -> io::Result<()> {
        for record in records {
            if let Record::Put(post) = record {
                self.check(&post.vector)?;
            }
        }
        self.with_writer(|writer| {
            writer.log.append(records)?;
            for record in records {
                let mut state = self.change();
                state.apply(record);
                state.link(&mut writer.scratch);
            }
            if writer.log.len() >= self.seal_at {
                self.seal(writer)?;
            }
            Ok(())
        })
    }

    fn look(&self) -> RwLockReadGuard<'_, State> {
        drop(self.turn.lock().unwrap());
        self.state.read().unwrap()
    }

    /// Wait for the searches under way, while holding up any that come after.
    fn change(&self) -> RwLockWriteGuard<'_, State> {
        let _turn = self.turn.lock().unwrap();
        self.state.write().unwrap()
    }

    fn with_writer<T>(&self, work: impl FnOnce(&mut Writer) -> io::Result<T>) -> io::Result<T> {
        let mut slot = self.writer.lock().unwrap();
        let mut writer = slot
            .take()
            .ok_or_else(|| io::Error::other("an earlier write failed: reopen the store"))?;
        let done = work(&mut writer)?;
        *slot = Some(writer);
        Ok(done)
    }

    /// A dot product ranks by direction only if every vector has length 1.
    fn check(&self, vector: &[f32]) -> io::Result<()> {
        let length = vector.iter().map(|x| x * x).sum::<f32>().sqrt();
        // Written so that NaN fails it too.
        let sound = vector.len() == self.dim && (length - 1.0).abs() < 1e-3;
        sound.then_some(()).ok_or_else(|| {
            let text = format!("{} numbers of length {length}", vector.len());
            io::Error::new(io::ErrorKind::InvalidInput, text)
        })
    }

    /// Turn the log being written into a finished segment, and start another.
    fn seal(&self, writer: &mut Writer) -> io::Result<()> {
        let mut manifest = writer.manifest.clone();
        let (full, fresh) = (manifest.active, manifest.next);
        {
            let state = self.look();
            let last = state.segments.last().unwrap();
            last.graph
                .save(&graph_path(&self.dir, full), &last.vectors)?;
        }
        let log = Log::create(&log_path(&self.dir, fresh))?;
        manifest.sealed.push(full);
        manifest.active = fresh;
        manifest.next += 1;
        manifest.save(&self.dir)?; // from here on, the new files count
        (writer.log, writer.manifest) = (log, manifest);
        let mut state = self.change();
        state.segments.push(Segment::new(fresh, self.dim));
        Ok(())
    }
}
~~~

`write` follows your order from Step 1. A few more decisions are in there:

- **A batch shares one `fsync`.** That's the slow part of a write, so 100 posts in one batch cost little more than one. A batch isn't all-or-nothing, though: a crash can keep its first few records.
- **After an error, writing stops for good.** `with_writer` takes the writer out and puts it back only on success. If `fsync` fails, the system may already have thrown the data away, and a second `fsync` can say all is well. Reopening reads what's really there.
- **`check` refuses vectors that aren't length 1.** Lesson 05 showed one such vector ruining recall for everybody.
- **`look` and `change` pass through a `turn`** before they reach the real lock. Step 10 shows why.

Read `seal` once more, line by line, asking "what if it died here?" Until `manifest.save`, the new files aren't listed and the old log is still the active one. After it, they are.

### Step 7: Merge

Every search asks every segment, and deleted posts still take up space. So now and then, rewrite the sealed segments as one:

<!-- append: vsearch/src/store.rs -->
~~~rust
/// Merging.
impl Store {
    /// Rewrite all sealed segments as one, without the posts that are gone.
    /// Searches and writes go on meanwhile. Says whether there was anything to do.
    pub fn merge(&self) -> io::Result<bool> {
        let _only_one = self.merging.lock().unwrap();
        let Some(merged) = self.prepare_merge()? else {
            return Ok(false);
        };
        self.install(merged)?;
        Ok(true)
    }

    fn prepare_merge(&self) -> io::Result<Option<Merged>> {
        let Some((from, number)) = self.with_writer(|writer| {
            let manifest = &mut writer.manifest;
            Ok((manifest.sealed.len() >= 2).then(|| {
                manifest.next += 1;
                (manifest.sealed.clone(), manifest.next - 1)
            }))
        })?
        else {
            return Ok(None);
        };
        // The last put of each post, unless a delete came after it.
        let mut posts: Vec<Option<Record>> = Vec::new();
        let mut latest: HashMap<u32, usize> = HashMap::new();
        for &number in &from {
            for record in log::read(&log_path(&self.dir, number))? {
                let old = match &record {
                    Record::Put(post) => latest.insert(post.id, posts.len()),
                    Record::Delete(id) => latest.remove(id),
                };
                if let Some(old) = old {
                    posts[old] = None;
                }
                if matches!(record, Record::Put(_)) {
                    posts.push(Some(record));
                }
            }
        }
        let posts: Vec<Record> = posts.into_iter().flatten().collect();

        let mut log = Log::create(&log_path(&self.dir, number))?;
        for some in posts.chunks(1000) {
            log.append(some)?;
        }
        let mut segment = Segment::new(number, self.dim);
        let mut scratch = Scratch::default();
        for post in &posts {
            if let Record::Put(post) = post {
                segment.add(post);
                segment.graph.insert(&segment.vectors, &mut scratch);
            }
        }
        segment
            .graph
            .save(&graph_path(&self.dir, number), &segment.vectors)?;
        Ok(Some(Merged { segment, from }))
    }

    fn install(&self, merged: Merged) -> io::Result<()> {
        let Merged { mut segment, from } = merged;
        let old = self.with_writer(|writer| {
            let mut manifest = writer.manifest.clone();
            manifest.sealed.retain(|number| !from.contains(number));
            manifest.sealed.insert(0, segment.number);
            manifest.save(&self.dir)?;
            writer.manifest = manifest;

            let mut state = self.change();
            for row in 0..segment.rows.len() as u32 {
                // Posts changed since the merge began live elsewhere, or nowhere.
                match state.places.get_mut(&segment.rows[row as usize].id) {
                    Some(place) if from.contains(&place.0) => *place = (segment.number, row),
                    _ => segment.remove(row),
                }
            }
            let (old, mut kept): (Vec<_>, Vec<_>) = std::mem::take(&mut state.segments)
                .into_iter()
                .partition(|s| from.contains(&s.number));
            kept.insert(0, segment);
            state.segments = kept;
            Ok(old)
        })?;
        for segment in old {
            fs::remove_file(log_path(&self.dir, segment.number))?;
            fs::remove_file(graph_path(&self.dir, segment.number))?;
        }
        Ok(())
    }
}
~~~

Building the new graph takes over a minute for 110,000 posts, and nobody waits for it. `prepare_merge` reads files that will never change, so it needs no lock. Only `install` stops the others, for as long as it takes to swap.

That leaves a gap. **A post can be deleted while the merge is copying it.** The copy is then out of date before anyone has seen it. So `install` checks every row again: if the post's current place isn't in one of the segments being replaced, it has changed since, and the copy is marked as gone.

Deletes themselves aren't copied to the new log. That's safe only because the merge takes *all* the sealed segments. If it took some, an older one left out could still hold the post, and it would come back.

### Step 8: Search all of it

<!-- append: vsearch/src/store.rs -->
~~~rust
/// Reading.
impl Store {
    /// The best k of one tenant's posts, by meaning and by words.
    pub fn search(
        &self,
        tenant: &str,
        text: &str,
        vector: &[f32],
        k: usize,
        memory: &mut Memory,
    ) -> io::Result<Vec<Answer>> {
        self.check(vector)?;
        let state = self.look();
        let parts = || {
            state
                .segments
                .iter()
                .filter_map(|s| Some((s, s.part(tenant)?)))
        };
        let mut stats = Stats::new(text);
        parts().for_each(|(_, part)| stats.include(&part.words));

        let (mut meaning, mut words) = (Vec::new(), Vec::new());
        for (segment, part) in parts() {
            let named = |hit: Hit, row: u32| Hit {
                id: segment.rows[row as usize].id,
                ..hit
            };
            let query = Full {
                vectors: &segment.vectors,
                query: vector,
            };
            let near = filter::search(
                &segment.graph,
                &query,
                CANDIDATES,
                CANDIDATES,
                &part.allowed,
                &mut memory.scratch,
            );
            meaning.extend(near.into_iter().map(|hit| named(hit, hit.id)));
            let live = |post| part.allowed.contains(part.allowed.nth(post));
            let found = part
                .words
                .search_with(&stats, CANDIDATES, &live, &mut memory.tally);
            words.extend(
                found
                    .into_iter()
                    .map(|hit| named(hit, part.allowed.nth(hit.id))),
            );
        }
        for list in [&mut meaning, &mut words] {
            list.sort();
            list.truncate(CANDIDATES);
        }
        let answers = fuse(&[&meaning, &words], k).into_iter().map(|hit| {
            let (number, row) = state.places[&hit.id];
            let segment = state.segments.iter().find(|s| s.number == number).unwrap();
            Answer {
                id: hit.id,
                title: segment.rows[row as usize].title.clone(),
                score: hit.score,
            }
        });
        Ok(answers.collect())
    }

    /// Every live post's id and title, in order of id.
    pub fn posts(&self) -> Vec<(u32, String)> {
        let state = self.look();
        let live = state.segments.iter().flat_map(|segment| {
            let allowed = segment.parts.iter().flat_map(|part| part.allowed.iter());
            allowed.map(|row| &segment.rows[row as usize])
        });
        let mut posts: Vec<_> = live.map(|row| (row.id, row.title.clone())).collect();
        posts.sort();
        posts
    }

    /// How many rows each segment holds, dead ones included.
    pub fn segments(&self) -> Vec<usize> {
        let state = self.look();
        state.segments.iter().map(|s| s.rows.len()).collect()
    }
}
~~~

Each segment gives its best 100 by meaning and by words. The lists are cut to 100 each, and lesson 07's fusion does the rest. Inside a segment a post is a row number, and outside it's an id. `named` translates before anything leaves the loop.

One small inaccuracy is left on purpose. The keyword counts still include deleted posts until a merge removes them, so scores shift slightly when it does. Lucene does the same.

Now the tests:

<!-- append: vsearch/src/store.rs -->
~~~rust
#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::rng::Rng;

    const DIM: usize = 8;

    /// An empty directory, removed when the test ends.
    struct Temporary(PathBuf);

    impl Temporary {
        fn new(name: &str) -> Temporary {
            let path = std::env::temp_dir().join(format!("vsearch-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            Temporary(path)
        }
    }

    impl Drop for Temporary {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn post(id: u32, version: usize, rng: &mut Rng) -> Document {
        let mut vector: Vec<f32> = (0..DIM).map(|_| rng.normal()).collect();
        let length = vector.iter().map(|x| x * x).sum::<f32>().sqrt();
        vector.iter_mut().for_each(|x| *x /= length);
        Document {
            id,
            tenant: ["ada", "bo"][id as usize % 2].into(),
            title: format!("post{id} version{version}"),
            body: "disk full".into(),
            vector,
        }
    }

    fn titles(model: &BTreeMap<u32, Document>) -> Vec<(u32, String)> {
        model.iter().map(|(&id, p)| (id, p.title.clone())).collect()
    }

    #[test]
    fn matches_a_simple_model_through_seals_merges_and_restarts() {
        let dir = Temporary::new("model");
        let mut rng = Rng::new(5);
        let mut model: BTreeMap<u32, Document> = BTreeMap::new();
        let mut store = Store::open(&dir.0, DIM, 50).unwrap();
        let mut memory = Memory::default();
        for step in 0..1500 {
            let id = (rng.next_u64() % 200) as u32;
            if rng.unit() < 0.3 {
                model.remove(&id);
                store.write(&[Record::Delete(id)]).unwrap();
            } else {
                let new = post(id, step, &mut rng);
                model.insert(id, new.clone());
                store.write(&[Record::Put(new)]).unwrap();
            }
            if step % 170 == 0 {
                store.merge().unwrap();
                assert!(store.segments().len() <= 2);
            }
            if step % 130 == 0 {
                drop(store);
                store = Store::open(&dir.0, DIM, 50).unwrap();
            }
            if step % 50 == 0 {
                assert_eq!(store.posts(), titles(&model), "after step {step}");
                for (id, post) in &model {
                    let ask = |tenant, m: &mut Memory| {
                        store
                            .search(tenant, &post.title, &post.vector, 10, m)
                            .unwrap()
                    };
                    let answers = ask(&post.tenant, &mut memory);
                    assert_eq!((answers[0].id, &answers[0].title), (*id, &post.title));
                    for answer in &answers {
                        assert_eq!(answer.title, model[&answer.id].title);
                        assert_eq!(answer.id % 2, id % 2, "another tenant's post");
                    }
                }
            }
        }
    }

    #[test]
    fn a_change_made_during_a_merge_is_not_undone_by_it() {
        let dir = Temporary::new("merge");
        let mut rng = Rng::new(6);
        let store = Store::open(&dir.0, DIM, 10).unwrap();
        for id in 0..40 {
            store.write(&[Record::Put(post(id, 1, &mut rng))]).unwrap();
        }
        let merged = store.prepare_merge().unwrap().unwrap();
        let changed = post(3, 2, &mut rng);
        store
            .write(&[Record::Delete(2), Record::Put(changed)])
            .unwrap();
        let before = store.posts();
        store.install(merged).unwrap();
        assert_eq!(store.posts(), before);
        assert!(!before.iter().any(|(id, _)| *id == 2));
        assert!(before.contains(&(3, "post3 version2".into())));
        drop(store);
        assert_eq!(Store::open(&dir.0, DIM, 10).unwrap().posts(), before);
    }

    #[test]
    fn files_that_no_manifest_lists_are_removed_and_a_lost_manifest_is_an_error() {
        let dir = Temporary::new("files");
        let mut rng = Rng::new(7);
        let open = || Store::open(&dir.0, DIM, 10);
        let store = open().unwrap();
        for id in 0..25 {
            store.write(&[Record::Put(post(id, 1, &mut rng))]).unwrap();
        }
        assert!(open().is_err(), "one process at a time");
        let before = store.posts();
        // Stop a merge just before the manifest names its files.
        store.prepare_merge().unwrap().unwrap();
        drop(store);
        assert!(log_path(&dir.0, 4).exists());
        assert_eq!(open().unwrap().posts(), before);
        assert!(!log_path(&dir.0, 4).exists());

        fs::remove_file(dir.0.join("MANIFEST")).unwrap();
        assert!(open().is_err());
        assert!(log_path(&dir.0, 1).exists(), "nothing was thrown away");
    }

    #[test]
    fn vectors_that_would_break_the_ranking_are_refused() {
        let dir = Temporary::new("vectors");
        let mut rng = Rng::new(8);
        let store = Store::open(&dir.0, DIM, 10).unwrap();
        let good = post(1, 1, &mut rng);
        for change in [20.0, 0.0, f32::NAN, f32::INFINITY] {
            let mut bad = good.clone();
            bad.vector.iter_mut().for_each(|x| *x *= change);
            assert!(store.write(&[Record::Put(bad)]).is_err(), "x {change}");
        }
        let mut short = good.clone();
        short.vector = vec![1.0];
        assert!(
            store
                .write(&[Record::Put(good), Record::Put(short)])
                .is_err()
        );
        assert!(store.posts().is_empty(), "all of a batch, or none");
        store.write(&[Record::Delete(9)]).unwrap();
    }
}
~~~

<!-- edit: vsearch/src/lib.rs -->
~~~rust
pub mod rng;
pub mod vectors;
~~~

Replace it with:

~~~rust
pub mod rng;
pub mod store;
pub mod vectors;
~~~

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml --lib store
~~~

<!-- run: cargo test --locked --manifest-path vsearch/Cargo.toml --lib store -->

The first test makes 1,500 random changes to the store and to a plain `BTreeMap`, reopening and merging along the way, and requires them to agree. A map is too simple to be wrong. That's what makes it a good judge.

### Step 9: Kill it 200 times

Those tests close the store politely. A real crash doesn't. Create `vsearch/src/bin/crash.rs`:

<!-- file: vsearch/src/bin/crash.rs -->
~~~rust
//! Kill a process that's writing, over and over, and check what it left behind.
use std::{
    collections::BTreeMap,
    env,
    error::Error,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::Duration,
};

use vsearch::{
    log::{Document, Record},
    rng::Rng,
    store::Store,
};

const DIM: usize = 16;
const SEAL_AT: usize = 10;
const LARGEST_BATCH: usize = 5;

/// Change number `n` is always the same one, so nobody has to remember it.
fn change(n: usize) -> Record {
    let mut rng = Rng::new(n as u64 + 1);
    let id = (rng.next_u64() % 300) as u32;
    if rng.unit() < 0.3 {
        return Record::Delete(id);
    }
    let mut vector: Vec<f32> = (0..DIM).map(|_| rng.normal()).collect();
    let length = vector.iter().map(|x| x * x).sum::<f32>().sqrt();
    vector.iter_mut().for_each(|x| *x /= length);
    Record::Put(Document {
        id,
        tenant: format!("tenant{}", id % 3),
        title: format!("change {n}"),
        body: "disk full ".repeat(id as usize),
        vector,
    })
}

/// Write from change `n` on until killed, saying how far it got after each write.
fn child(dir: &Path, mut n: usize) -> Result<(), Box<dyn Error>> {
    let store = Store::open(dir, DIM, SEAL_AT)?;
    thread::scope(|s| {
        s.spawn(|| {
            loop {
                if !store.merge().expect("merge") {
                    thread::sleep(Duration::from_millis(1));
                }
            }
        });
        loop {
            let batch: Vec<Record> = (n..n + 1 + n % LARGEST_BATCH).map(change).collect();
            store.write(&batch).expect("write");
            n += batch.len();
            println!("{n}");
        }
    })
}

/// Every file's size.
fn files(dir: &Path) -> BTreeMap<PathBuf, u64> {
    let entries = fs::read_dir(dir).into_iter().flatten().flatten();
    entries
        .map(|e| (e.path(), e.metadata().map_or(0, |m| m.len())))
        .collect()
}

/// Whether any file in `old` has gone.
fn lost(old: &BTreeMap<PathBuf, u64>, new: &BTreeMap<PathBuf, u64>) -> bool {
    old.keys().any(|path| !new.contains_key(path))
}

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let (dir, rounds) = match args.as_slice() {
        ["child", dir, n] => return child(Path::new(dir), n.parse()?),
        [dir, rounds] => (Path::new(dir), rounds.parse::<usize>()?),
        _ => return Err("usage: crash STORE_DIR ROUNDS".into()),
    };

    let (mut model, mut n) = (BTreeMap::new(), 0);
    let (mut unsaid, mut merged, mut unfinished, mut cut) = (0, 0, 0, 0);
    let mut kept = files(dir);
    let mut rng = Rng::new(1);
    for round in 1..=rounds {
        let mut child = Command::new(env::current_exe()?)
            .args(["child".as_ref(), dir.as_os_str(), n.to_string().as_ref()])
            .stdout(Stdio::piped())
            .spawn()?;
        thread::sleep(Duration::from_micros(5_000 + rng.next_u64() % 400_000));
        if let Some(status) = child.try_wait()? {
            return Err(format!("round {round}: the writer stopped by itself, {status}").into());
        }
        child.kill()?; // SIGKILL: it can't be caught, and nothing gets to clean up
        child.wait()?;
        let mut said = String::new();
        child.stdout.take().unwrap().read_to_string(&mut said)?;
        let promised: usize = said.lines().last().map_or(Ok(n), str::parse)?;

        let before = files(dir);
        let store = Store::open(dir, DIM, SEAL_AT)?;
        let after = files(dir);
        merged += usize::from(lost(&kept, &before));
        unfinished += usize::from(lost(&before, &after));
        cut += usize::from(
            before
                .iter()
                .any(|(p, size)| after.get(p).is_some_and(|s| s < size)),
        );

        // All that was promised must be there, and at most the one write that was
        // under way when the kill came.
        let posts: BTreeMap<u32, String> = store.posts().into_iter().collect();
        while n < promised {
            apply(&mut model, n);
            n += 1;
        }
        while model != posts {
            if n == promised + LARGEST_BATCH {
                let text = format!("round {round}: the store doesn't match change {promised}");
                return Err(text.into());
            }
            apply(&mut model, n);
            n += 1;
        }
        unsaid += usize::from(n > promised);

        // Start each round with little to merge. Otherwise the work piles up until no
        // merge can finish before the next kill, and its last steps go untested.
        store.merge()?;
        if !store.posts().into_iter().eq(model.clone()) {
            return Err(format!("round {round}: a merge changed the posts").into());
        }
        kept = files(dir);
    }
    println!(
        "{rounds} kills, {n} changes, {} posts: nothing lost",
        model.len()
    );
    println!("a write was kept but not yet confirmed: {unsaid} times");
    println!("a merge finished before the kill: {merged} times");
    println!("a seal or merge was left unfinished: {unfinished} times");
    println!("a record was cut short: {cut} times");
    Ok(())
}

fn apply(model: &mut BTreeMap<u32, String>, n: usize) {
    match change(n) {
        Record::Put(post) => model.insert(post.id, post.title),
        Record::Delete(id) => model.remove(&id),
    };
}
~~~

It starts a copy of itself that writes as fast as it can and prints how far it got. After a random moment it sends `SIGKILL`, opens the store, compares, merges, and compares again. Every change can be worked out from its number, so the parent knows what should be there without having watched.

The rule it checks has two sides. Everything that was confirmed must be there. And at most **one** unconfirmed write may be there too, whole or in part.

~~~bash
cargo build --release --locked --manifest-path vsearch/Cargo.toml
CRASH=$(find vsearch/target/release -maxdepth 1 -name crash)
$CRASH data/crash 200
~~~

<!-- run: cargo build --release --locked --manifest-path vsearch/Cargo.toml && find vsearch/target/release -maxdepth 1 -name crash -exec {} data/crash 40 \; | grep "nothing lost" -->

~~~text
200 kills, 10435 changes, 206 posts: nothing lost
a write was kept but not yet confirmed: 191 times
a merge finished before the kill: 74 times
a seal or merge was left unfinished: 147 times
a record was cut short: 0 times
~~~

Don't stop at "nothing lost". **A crash test is only as good as the moments it hits**, so look at the other lines. In 74 rounds a merge finished, and 147 kills left a seal or a merge half done. No record was cut short in this run. It's rare, because a small `write` goes into the kernel's memory almost at once. The test in Step 2 that cuts at every byte covers it instead.

Those lines are there because an earlier version of this program was fooled. It never merged between rounds. Segments piled up until no merge could finish before the next kill, and each round threw the work away and left a bigger pile. With a bug planted that deletes the old files *before* the manifest is replaced, that version often passed **400 kills**. It was testing nothing, and it said so nowhere. This version finds the same bug after about 50 kills on average. That's 2 in 100, so even now, 50 clean kills would prove little.

**Now a question.** Take the `self.file.sync_data()?;` line out of `Log::append`. Does this test fail?

<details>
<summary>Answer</summary>

No. It passes, and gets through twice as many changes, because it spends less time waiting for the disk. Try it, then put the line back.

`write` hands the bytes to the kernel. Killing your process doesn't touch the kernel, and it writes them out later. Only a power cut or a kernel crash loses them. **A kill test can't tell you that an `fsync` is missing.**

</details>

So check the order instead. You used `strace` in Core 06 lesson 05:

~~~bash
strace -f -yy -e trace=write,fdatasync,fsync,rename,unlink -o trace.txt \
  timeout -s KILL 2 $CRASH child data/traced 0 > /dev/null
grep -m1 -B5 -A15 "graph" trace.txt | cut -c1-110
rm -r data/traced
~~~

The last write of a full log, and the seal that follows it, with the thread numbers and long arguments cut:

~~~text
write(4<…/000001.log>, …)                          = 2484
fdatasync(4<…/000001.log>)                         = 0
write(5<…/000001.tmp>, "SWG1…", …)                 = 228
fsync(5<…/000001.tmp>)                             = 0
rename("…/000001.tmp", "…/000001.graph")           = 0
fsync(6<data/traced>)                              = 0
write(5<…/000002.log>, "SWL1", 4)                  = 4
fsync(5<…/000002.log>)                             = 0
fsync(6<data/traced>)                              = 0
write(6<…/MANIFEST.tmp>, "a558ad42 {…", …)         = 53
fsync(6<…/MANIFEST.tmp>)                           = 0
rename("…/MANIFEST.tmp", "…/MANIFEST")             = 0
fsync(7<data/traced>)                              = 0
write(1</dev/null>, "10\n", 3)                     = 3
~~~

Go down it with your answer from Step 1. The log is synced before the number is printed. The graph, the new log and the directory are all synced before `MANIFEST` is renamed. If any of those syncs came after it, no kill would ever show it, and one power cut might.

### Step 10: Search while it changes

Add two commands to `vs.rs`:

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
use std::{env, error::Error, path::Path, time::Instant};
~~~

Replace it with:

~~~rust
use std::{
    env,
    error::Error,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    time::Instant,
};
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    judge::{found, fuse, gain, mean, ndcg, reciprocal_rank},
    posts::{Post, read_posts, read_questions},
    product::Product,
    rng::Rng,
    vectors::Vectors,
~~~

Replace it with:

~~~rust
    judge::{found, fuse, gain, mean, ndcg, reciprocal_rank},
    log::{Document, Record},
    posts::{Post, Question, read_posts, read_questions},
    product::Product,
    rng::Rng,
    store::{Memory, Store},
    vectors::Vectors,
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
  vs judge DATA_DIR GRAPH even|odd      score each search against people's judgements
  vs filter DATA_DIR GRAPH              four ways to search part of the corpus";
~~~

Replace it with:

~~~rust
  vs judge DATA_DIR GRAPH even|odd      score each search against people's judgements
  vs filter DATA_DIR GRAPH              four ways to search part of the corpus
  vs load DATA_DIR STORE_DIR            fill a store with most of the corpus
  vs live DATA_DIR STORE_DIR            search it while it's written to and merged";
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        ["filter", data, graph] => filter_bench(Path::new(data), Path::new(graph)),
        ["words", data] => words_bench(Path::new(data)),
~~~

Replace it with:

~~~rust
        ["filter", data, graph] => filter_bench(Path::new(data), Path::new(graph)),
        ["load", data, store] => load(Path::new(data), Path::new(store)),
        ["live", data, store] => live(Path::new(data), Path::new(store)),
        ["words", data] => words_bench(Path::new(data)),
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        }
    }
    Ok(())
}
~~~

Replace it with:

~~~rust
        }
    }
    Ok(())
}

const SEAL_AT: usize = 10_000;
/// Every fortieth post is left out of `load`, for `live` to add.
const LATER: usize = 40;

fn documents(data: &Path) -> Result<Vec<Record>, Box<dyn Error>> {
    let vectors = Vectors::read(&data.join("docs.vec"))?;
    let posts = read_posts(&data.join("docs.jsonl"), vectors.len())?;
    let documents = posts.into_iter().enumerate().map(|(i, post)| {
        Record::Put(Document {
            id: post.id,
            tenant: post.forum,
            title: post.title,
            body: post.text,
            vector: vectors.row(i).to_vec(),
        })
    });
    Ok(documents.collect())
}

fn load(data: &Path, dir: &Path) -> Result<(), Box<dyn Error>> {
    let mut posts = documents(data)?;
    let mut place = 0..;
    posts.retain(|_| place.next().unwrap() % LATER != 0);
    let dim = Vectors::read(&data.join("queries.vec"))?.dim();
    let store = Store::open(dir, dim, SEAL_AT)?;
    let start = Instant::now();
    for some in posts.chunks(100) {
        store.write(some)?;
    }
    let seconds = start.elapsed().as_secs_f64();
    println!("{} posts in {seconds:.1} s", posts.len());
    println!("segments: {:?}", store.segments());
    Ok(())
}

/// Ask questions one after another, each in its own forum, for as long as `busy`.
fn ask(
    name: &str,
    store: &Store,
    questions: &[Question],
    vectors: &Vectors,
    busy: impl Fn(usize) -> bool,
) -> Result<(), Box<dyn Error>> {
    let mut memory = Memory::default();
    let mut times = Vec::new();
    while busy(times.len()) {
        // A step that visits every question, but not forum by forum.
        let q = times.len() * 1009 % questions.len();
        let question = &questions[q];
        let start = Instant::now();
        store.search(
            &question.forum,
            &question.text,
            vectors.row(q),
            10,
            &mut memory,
        )?;
        times.push(start.elapsed().as_secs_f64() * 1e3);
    }
    times.sort_by(f64::total_cmp);
    let n = times.len();
    println!(
        "{name:<16} {n:>6} searches: p50 {:>5.2} ms, p99 {:>6.2} ms, max {:>6.1} ms",
        times[n / 2],
        times[n * 99 / 100],
        times[n - 1]
    );
    Ok(())
}

fn live(data: &Path, dir: &Path) -> Result<(), Box<dyn Error>> {
    let later: Vec<Record> = documents(data)?.into_iter().step_by(LATER).collect();
    let vectors = Vectors::read(&data.join("queries.vec"))?;
    let questions = read_questions(&data.join("queries.jsonl"))?;
    let start = Instant::now();
    let store = Store::open(dir, vectors.dim(), SEAL_AT)?;
    println!("opened in {:.1} s", start.elapsed().as_secs_f64());

    let quiet = |n| n < 2000;
    let idle = |name: &str| {
        println!("segments: {:?}", store.segments());
        ask(name, &store, &questions, &vectors, quiet)
    };
    let working = AtomicBool::new(true);
    let during = |name: &str| {
        ask(name, &store, &questions, &vectors, |n| {
            n == 0 || working.load(Ordering::Relaxed)
        })
    };

    idle("nothing else")?;
    std::thread::scope(|s| {
        s.spawn(|| {
            let (start, mut written) = (Instant::now(), 0);
            while start.elapsed().as_secs() < 10 {
                let post = &later[written % later.len()];
                store.write(std::slice::from_ref(post)).expect("write");
                written += 1;
            }
            println!("{} writes/s", written / 10);
            working.store(false, Ordering::Relaxed);
        });
        during("while writing")
    })?;
    working.store(true, Ordering::Relaxed);
    std::thread::scope(|s| {
        s.spawn(|| {
            let start = Instant::now();
            store.merge().expect("merge");
            println!("merged in {:.1} s", start.elapsed().as_secs_f64());
            working.store(false, Ordering::Relaxed);
        });
        during("while merging")
    })?;
    idle("after the merge")
}
~~~

`load` fills a store with 39 of every 40 posts. `live` asks questions without pause, first alone, then while another thread adds the rest one at a time, then during a merge:

~~~bash
cargo build --release --locked --manifest-path vsearch/Cargo.toml
VS=$(find vsearch/target/release -maxdepth 1 -name vs)
$VS load data data/store
~~~

<!-- run: cargo build --release --locked --manifest-path vsearch/Cargo.toml -->

~~~text
116961 posts in 39.0 s
segments: [10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 6961]
~~~

Twelve small graphs took less time to build than lesson 04's single big one, which needed 45 to 52 seconds, and that's *with* keyword indexes and durable logs. Inserting into a small graph takes a shorter walk.

~~~bash
$VS live data data/store
~~~

~~~text
opened in 5.8 s
segments: [10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 6961]
nothing else       2000 searches: p50  2.53 ms, p99   5.21 ms, max    8.5 ms
171 writes/s
while writing      3111 searches: p50  3.20 ms, p99   6.45 ms, max   19.9 ms
merged in 75.3 s
while merging     21830 searches: p50  3.32 ms, p99   7.45 ms, max   21.8 ms
segments: [110000, 8680]
after the merge    2000 searches: p50  1.77 ms, p99   6.22 ms, max    9.6 ms
~~~

- **Twelve segments cost more to search than one big one and one small one:** 1.4 times as much here, and 1.7 to 1.9 times in three other runs. That's what a merge buys. It's far from twelve times, because a small graph takes a shorter walk, and the keyword half reads the same postings however they're split.
- **Writing and merging barely show.** The median rises by less than a millisecond, and the slowest search stays under 25 ms.
- **Writes are slow one at a time.** Each waits for its own `fsync` and for the search under way. `load` managed about 3,000 a second by sending 100 at once.

Now see what `turn` is for. Predict what happens to the writes without it, then delete this line from `look`, rebuild, and run `load` and `live` again with a new store directory:

~~~rust
        drop(self.turn.lock().unwrap());
~~~

~~~text
nothing else       2000 searches: p50  2.23 ms, p99   4.06 ms, max    7.0 ms
0 writes/s
while writing      4618 searches: p50  2.31 ms, p99   4.28 ms, max   10.1 ms
~~~

**Seven writes in ten seconds.** The searches look slightly better than before, and an ordinary dashboard of search latency would show nothing wrong.

Nothing is deadlocked. One thread searches in a loop, so it lets go of the lock and takes it again a moment later. The waiting writer is woken, needs a few microseconds to start running, and finds the lock taken. Rust's `RwLock` makes no promise about who goes next.

The turnstile fixes it with one extra lock. A writer holds `turn` *while it waits*, so new searches queue behind it and the ones under way run out. Put the line back.

### Step 11: Break it: trust the copy

In `install`, replace the whole `match` with one that believes the merged copy:

~~~rust
                let id = segment.rows[row as usize].id;
                state.places.insert(id, (segment.number, row));
~~~

The compiler warns that `segment` no longer needs to be `mut`. That's a hint: nothing marks its rows as gone any more. Predict which of your checks notice: the unit tests, the kills, both, or neither.

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml --lib store
~~~

~~~text
thread 'store::tests::a_change_made_during_a_merge_is_not_undone_by_it' (433776) panicked at src/store.rs:658:9:
assertion `left == right` failed
  left: [(0, "post0 version1"), (1, "post1 version1"), (2, "post2 version1"), (3, "post3 version1"), (3, "post3 version2"), …]
 right: [(0, "post0 version1"), (1, "post1 version1"), (3, "post3 version2"), (4, "post4 version1"), …]
~~~

Post 2 was deleted during the merge, and it's back. Post 3 was edited, and now it's there twice.

Two unit tests catch it. So do the kills, usually within a few rounds: `a merge changed the posts`.

Look at *which* line of `crash.rs` notices, though. It's the comparison after the parent's own merge. The comparison that comes first, right after opening the store, never fails. **What's on the disk is right all along.** The delete is in a later log, and replaying the logs in order applies it again. Only the process that did the merge has the wrong answer. In production, a deleted document would come back for some hours and disappear at the next deploy, before anyone could look into it.

Each check has a kind of bug it can't see:

| Check | Can't see |
|---|---|
| Unit tests that close the store politely | Steps in the wrong order |
| Killing it and reopening | A missing `fsync`, or a wrong answer that a restart repairs |
| Reading the `strace` output | Whether the data itself is right |

You need all three, and you need to know which one covers what. Put the `match` back.

## Check it

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml
cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings
~~~

<!-- run: cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings -->

All 31 tests pass, 200 kills lose nothing, and writes go through while a search loop is running. Afterwards, free the space with `rm -r data/store data/crash`.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `already open in another process` | An earlier run is still going. Find it with `pgrep -a vs` |
| `an earlier write failed: reopen the store` | The first error is the one that matters. Often the disk is full: check `df -h` |
| `built over different vectors` when opening | The graph was saved before the last posts were added, or a sealed log was changed |
| `damaged at byte …` | The file itself is wrong. Don't delete it: copy it, and restore from a backup |
| `has logs but no MANIFEST` | The manifest was moved or deleted. Nothing has been removed, so put it back |
| The store grows and never shrinks | `merge` isn't being called, or there's only one sealed segment |
| Writes hang while searches are fast | The `turn` is missing from `look` |

Next: [Run the search gate](10-run-the-search-gate.md).
