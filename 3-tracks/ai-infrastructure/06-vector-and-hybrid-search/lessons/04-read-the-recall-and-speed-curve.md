# 04 Read the recall and speed curve

> AI infrastructure track: Vector and hybrid search · Time: ~6 h · Builds on: 03

## The problem

"Is this index good?" has no answer. "At 98% recall, how long does a search take, and what did the index cost to build?" has one. An HNSW graph has three dials, `M`, `ef_construction` and `ef`, and most people copy their values from a blog post written about different data. You can do better, because you have the answer key from lesson 02.

There's also a debt from lesson 03. The graph compared 1% as many vectors as exact search and was only about 29 times faster. Where did the rest go?

## The mental model

Every setting of `ef` gives one point: this much recall for this much time. Join the points for one graph and you have its **curve**. Changing `ef` moves you along a curve. Changing `M` or `ef_construction` means a new build, and gives a different curve.

~~~text
 recall
 1.00 │                     ___________ ● ef 320
      │            ___●─────
      │        ●──   ef 80               moving along the curve: ef, chosen per query
      │     ●                            moving to another curve: M, ef_construction,
 0.86 │   ● ef 10                        chosen once, when you build
      └────────────────────────────────▶ time per query
~~~

| Dial | When you set it | More of it buys | And costs |
|---|---|---|---|
| `ef` | Every query | Recall | Query time |
| `M` | At build | Recall at the same `ef`, fewer lost posts | Memory, build time, more comparisons per step |
| `ef_construction` | At build | Better links for the same memory | Build time only |

## The pattern

**Compare curves, not points.** "Graph A is faster" means nothing if it also finds less. Fix the recall you need, then compare the time each graph takes to reach it. And count something exact beside every timing. Comparisons per query are the same on every run and every machine. Milliseconds aren't.

## Build it

### Step 1: Save the graph

Building takes the best part of a minute, and you're about to try nine graphs. Save them. A graph file is useless, or worse, with any vectors but its own: every link would lead to the wrong post, and the search would still return ten confident results. So the file carries a checksum of the vectors it was built over.

In `vectors.rs`:

<!-- edit: vsearch/src/vectors.rs -->
~~~rust
        &self.numbers[i * self.dim..(i + 1) * self.dim]
    }
~~~

Replace it with:

~~~rust
        &self.numbers[i * self.dim..(i + 1) * self.dim]
    }

    /// Changes if any number, or their order, does.
    pub fn checksum(&self) -> u32 {
        let bytes: Vec<u8> = self.numbers.iter().flat_map(|x| x.to_le_bytes()).collect();
        crc32(&bytes)
    }
~~~

In `hnsw.rs`:

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
use std::{cmp::Reverse, collections::BinaryHeap};
~~~

Replace it with:

~~~rust
use std::{cmp::Reverse, collections::BinaryHeap, fs, io, path::Path};
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
    rng::Rng,
    vectors::Vectors,
};
~~~

Replace it with:

~~~rust
    rng::Rng,
    vectors::{Vectors, crc32},
};
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust

    /// Nodes that a walk along layer 0 can reach from the entry point.
~~~

Replace it with:

~~~rust

    /// Save the graph, stamped with the checksum of the vectors it was built over.
    pub fn save(&self, path: &Path, vectors: &Vectors) -> io::Result<()> {
        let mut data = b"SWG1".to_vec();
        let mut put = |n: u32| data.extend(n.to_le_bytes());
        put(vectors.checksum());
        put(self.params.m as u32);
        put(self.params.ef_construction as u32);
        put(self.entry);
        put(self.len() as u32);
        for layers in &self.links {
            put(layers.len() as u32);
            for list in layers {
                put(list.len() as u32);
                list.iter().for_each(|&id| put(id));
            }
        }
        data.extend(crc32(&data).to_le_bytes());
        let temporary = path.with_extension("tmp");
        let mut file = fs::File::create(&temporary)?;
        io::Write::write_all(&mut file, &data)?;
        file.sync_all()?;
        fs::rename(&temporary, path)
    }

    /// Load a graph for searching. Every number in it is checked before it's used.
    pub fn load(path: &Path, vectors: &Vectors) -> io::Result<Hnsw> {
        parse(&fs::read(path)?, vectors).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("{}: {e}", path.display()),
            )
        })
    }

    /// Nodes that a walk along layer 0 can reach from the entry point.
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        count
    }
}
~~~

Replace it with:

~~~rust
        count
    }
}

fn parse(data: &[u8], vectors: &Vectors) -> Result<Hnsw, String> {
    let (body, crc) = data.split_last_chunk::<4>().ok_or("too short")?;
    if crc32(body) != u32::from_le_bytes(*crc) {
        return Err("checksum mismatch".into());
    }
    let mut words = body
        .strip_prefix(b"SWG1")
        .ok_or("not a graph file")?
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| u32::from_le_bytes(*b));
    let mut next = || words.next().ok_or("ends early");

    if next()? != vectors.checksum() {
        return Err("built over different vectors".into());
    }
    let (m, ef_construction) = (next()? as usize, next()? as usize);
    let (entry, count) = (next()?, next()? as usize);
    if count != vectors.len() || (count > 0 && entry as usize >= count) {
        return Err(format!("{count} nodes don't match the vectors"));
    }
    let mut links: Vec<Vec<Vec<u32>>> = Vec::with_capacity(count);
    for _ in 0..count {
        let layers = next()?;
        let mut node = Vec::new();
        for _ in 0..layers {
            let length = next()?;
            let list: Result<Vec<u32>, _> = (0..length).map(|_| next()).collect();
            node.push(list?);
        }
        links.push(node);
    }
    for (node, layers) in links.iter().enumerate() {
        for (layer, list) in layers.iter().enumerate() {
            let sound = |&id: &u32| links.get(id as usize).is_some_and(|l| l.len() > layer);
            if !list.iter().all(sound) {
                return Err(format!("node {node} has a link that leads nowhere"));
            }
        }
        if layers.is_empty() || layers.len() > links[entry as usize].len() {
            return Err(format!("node {node} has {} layers", layers.len()));
        }
    }
    let params = Params {
        m,
        ef_construction,
        seed: 0,
    };
    Ok(Hnsw {
        links,
        entry,
        ..Hnsw::new(params)
    })
}
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
    #[test]
    fn small_graphs_are_exact() {
~~~

Replace it with:

~~~rust
    #[test]
    fn a_saved_graph_gives_the_same_answers_or_an_error() {
        let vectors = clusters(5, 40, 8);
        let graph = Hnsw::build(&vectors, PARAMS);
        let path = std::env::temp_dir().join(format!("graph-{}", std::process::id()));
        graph.save(&path, &vectors).unwrap();
        let loaded = Hnsw::load(&path, &vectors).unwrap();
        assert_eq!((&graph.links, graph.entry), (&loaded.links, loaded.entry));

        let good = fs::read(&path).unwrap();
        fs::remove_file(&path).unwrap();
        for at in (0..good.len()).step_by(97) {
            let mut bad = good.clone();
            bad[at] ^= 1;
            assert!(parse(&bad, &vectors).is_err(), "flipped a bit in byte {at}");
            assert!(parse(&good[..at], &vectors).is_err(), "cut at byte {at}");
        }
        let error = parse(&good, &clusters(5, 40, 9)).err().unwrap();
        assert_eq!(error, "built over different vectors");
    }

    #[test]
    fn small_graphs_are_exact() {
~~~

`parse` trusts nothing in the file. It checks the checksum, then the vectors, then that every link leads to a node that exists **on that layer**. The search indexes straight into those lists, so a bad link would otherwise be a panic in the middle of someone's query, long after the bad file was loaded.

### Step 2: Split building from measuring

Replace `vsearch/src/bin/vs.rs`, so that building and measuring are separate commands:

<!-- file: vsearch/src/bin/vs.rs -->
~~~rust
use std::{env, error::Error, path::Path, time::Instant};

use vsearch::{
    distance::{dot, dot_plain, dot_portable},
    flat::{self, Dot},
    hnsw::{Hnsw, Params, Scratch},
    vectors::Vectors,
};

const USAGE: &str = "usage:
  vs flat DATA_DIR                      time exact search
  vs build DATA_DIR M EF_CONSTRUCTION   build a graph and save it
  vs curve DATA_DIR GRAPH               recall and speed at several values of ef";

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["flat", data] => flat_bench(Path::new(data)),
        ["build", data, m, ef] => build(Path::new(data), m.parse()?, ef.parse()?),
        ["curve", data, graph] => curve(Path::new(data), Path::new(graph)),
        _ => Err(USAGE.into()),
    }
}

fn flat_bench(data: &Path) -> Result<(), Box<dyn Error>> {
    let docs = Vectors::read(&data.join("docs.vec"))?;
    let queries = Vectors::read(&data.join("queries.vec"))?;
    let bytes = docs.len() * docs.dim() * 4;
    println!(
        "{} vectors x {} = {:.0} MB",
        docs.len(),
        docs.dim(),
        bytes as f64 / 1e6
    );
    let sample = 200.min(queries.len());
    let versions: [(&str, Dot); 3] = [
        ("plain", dot_plain),
        ("portable", dot_portable),
        ("best", dot),
    ];
    for (name, version) in versions {
        let mut times: Vec<f64> = (0..sample)
            .map(|q| {
                let start = Instant::now();
                std::hint::black_box(flat::search(&docs, queries.row(q), 10, version));
                start.elapsed().as_secs_f64()
            })
            .collect();
        times.sort_by(f64::total_cmp);
        let p50 = times[sample / 2];
        println!(
            "{name:>9}: p50 {:.2} ms, {:.1} GB/s",
            p50 * 1e3,
            bytes as f64 / p50 / 1e9
        );
    }
    for threads in [1, 2, 4, 8, 16] {
        // The same work for every thread, so each run lasts about as long.
        let count = (150 * threads).min(queries.len());
        let batch = Vectors::new(queries.dim(), queries.row_range(0, count))?;
        let start = Instant::now();
        std::hint::black_box(flat::search_all(&docs, &batch, 10, dot, threads));
        let seconds = start.elapsed().as_secs_f64();
        println!(
            "{threads:>2} threads: {:.0} queries/s, {:.1} GB/s",
            count as f64 / seconds,
            (bytes * count) as f64 / seconds / 1e9
        );
    }
    Ok(())
}

fn build(data: &Path, m: usize, ef_construction: usize) -> Result<(), Box<dyn Error>> {
    let docs = Vectors::read(&data.join("docs.vec"))?;
    let start = Instant::now();
    let mut graph = Hnsw::new(Params {
        m,
        ef_construction,
        seed: 1,
    });
    let mut scratch = Scratch::default();
    for _ in 0..docs.len() {
        graph.insert(&docs, &mut scratch);
    }
    let seconds = start.elapsed().as_secs_f64();
    let path = data.join(format!("m{m}-ef{ef_construction}.graph"));
    graph.save(&path, &docs)?;
    println!(
        "{}: {seconds:.1} s, {} compared per insert, {:.1} MB, {} of {} reachable",
        path.display(),
        scratch.compared / docs.len(),
        std::fs::metadata(&path)?.len() as f64 / 1e6,
        graph.reachable(),
        graph.len()
    );
    Ok(())
}

fn curve(data: &Path, graph: &Path) -> Result<(), Box<dyn Error>> {
    let docs = Vectors::read(&data.join("docs.vec"))?;
    let queries = Vectors::read(&data.join("queries.vec"))?;
    let threads = std::thread::available_parallelism()?.get();
    let truth = flat::search_all(&docs, &queries, 10, dot, threads);
    let graph = Hnsw::load(graph, &docs)?;

    println!("  ef  recall@10  compared   p50 us   p99 us  ns/compared");
    let mut scratch = Scratch::default();
    for ef in [10, 20, 40, 80, 160, 320] {
        scratch.compared = 0;
        let mut recall = 0.0;
        let mut times = Vec::with_capacity(queries.len());
        for (q, truth) in truth.iter().enumerate() {
            let start = Instant::now();
            let found = graph.search(&docs, queries.row(q), 10, ef, &mut scratch);
            times.push(start.elapsed().as_secs_f64() * 1e6);
            recall += flat::recall(&found, truth);
        }
        let total: f64 = times.iter().sum();
        times.sort_by(f64::total_cmp);
        println!(
            "{ef:>4}  {:>9.4}  {:>8}  {:>7.0}  {:>7.0}  {:>11.0}",
            recall / queries.len() as f64,
            scratch.compared / queries.len(),
            times[times.len() / 2],
            times[times.len() * 99 / 100],
            total * 1e3 / scratch.compared as f64
        );
    }
    Ok(())
}
~~~

`curve` also prints **ns/compared**: all the search time divided by all the comparisons. It turns "29 times instead of 95" into something you can look into.

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml --lib hnsw
cargo build --release --locked --manifest-path vsearch/Cargo.toml --bin vs
VS=$(find vsearch/target/release -maxdepth 1 -name vs)
$VS build data 16 100
$VS curve data data/m16-ef100.graph
~~~

<!-- run: cargo test --locked --manifest-path vsearch/Cargo.toml --lib hnsw -->

### Step 3: Turn the build dials

Before you run this, predict: which matters more for recall at `ef` 80, doubling `M` or doubling `ef_construction`?

~~~bash
for m in 8 16 32; do for efc in 50 100 200; do
  $VS build data $m $efc
done; done
~~~

It takes 7 to 10 minutes, so let it run while you read on. Every build is seeded, so apart from the seconds your lines should match these:

| M | ef_construction | Compared per insert | File | Posts lost |
|---|---|---|---|---|
| 8 | 50 | 528 | 6.9 MB | 72 |
| 8 | 100 | 927 | 7.2 MB | 19 |
| 8 | 200 | 1,650 | 7.3 MB | 7 |
| 16 | 50 | 753 | 9.6 MB | 5 |
| 16 | 100 | 1,461 | 11.2 MB | 1 |
| 16 | 200 | 2,686 | 12.0 MB | 1 |
| 32 | 50 | 873 | 10.9 MB | 1 |
| 32 | 100 | 1,849 | 14.2 MB | 1 |
| 32 | 200 | 3,683 | 17.0 MB | 1 |

Now measure each one. Run these one at a time, with nothing else going on:

~~~bash
for g in data/*.graph; do echo "== $g"; $VS curve data $g; done
~~~

| M | ef_construction | Recall at `ef` 80 | Compared per query to reach 99% |
|---|---|---|---|
| 8 | 50 | 0.9539 | more than 320 `ef` |
| 8 | 100 | 0.9690 | 2,100 |
| 8 | 200 | 0.9732 | 1,570 |
| 16 | 50 | 0.9790 | 2,550 |
| 16 | 100 | 0.9889 | 1,440 |
| 16 | 200 | 0.9912 | 1,300 |
| 32 | 50 | 0.9846 | 2,070 |
| 32 | 100 | 0.9935 | 1,470 |
| 32 | 200 | 0.9969 | 1,310 |

(The last column is read off each curve, by drawing a straight line between the two nearest points.)

Look at the middle column first. At `ef` 80, the biggest graph wins: 0.9969 against 0.9912 for the one with half the links. If you stopped there, you'd pick `M` = 32.

Now the last column. To actually *reach* 99%, `M` = 32 needs 1,310 comparisons and `M` = 16 needs 1,300. **There's no difference.** The bigger graph didn't search better. It looked at more posts at the same `ef`, and `ef` isn't a unit of work. That's why you compare curves.

What the table does say:

- **`M` = 8 is too thin here.** It needs more work for the same recall, and with weak links it loses up to 72 posts.
- **`ef_construction` buys real quality.** From 100 to 200, `M` = 16 needs about 10% fewer comparisons per query, for 84% more work at build time.
- **Doubling `M` didn't double the file.** `choose` stops when no candidate leads anywhere new, so most lists never fill up.

For the rest of this module, use **`M` = 16 and `ef_construction` = 100**. It needs about 11% more comparisons per query than `ef_construction` = 200, and roughly half the work per insert. That matters in lesson 09, when writes arrive while people are searching. For an index built once and read for months, you'd choose 200.

These values are right for 119,961 titles from this model. On other data, run the sweep again. That's the skill here, not the numbers.

### Step 4: Find the missing speed

Back to the debt. The walk compared 1% as many posts, so it should have been about 95 times faster, and was 29. Work out the cost of **one comparison** in each case:

| Where the vector comes from | One comparison |
|---|---|
| Already in the core's own cache (lesson 02) | 50 ns |
| Memory, read in order (exact search) | 86 ns |
| Memory, wherever the graph leads | about 265 ns |

It's the same arithmetic each time, and five times slower from first row to last. To see what the CPU does in that time, use the `perftools` image you built in [Core 06 lesson 04](../../../../2-core/06-linux-networking-and-profiling/lessons/04-perf-the-whole-machines-view.md). `-i` leaves out the threads that compute the answer key:

~~~bash
cp "$VS" vs-before
docker run --rm --privileged --pid=host -v "$PWD":"$PWD" -w "$PWD" perftools \
  perf stat -i -e cycles:u,instructions:u,cache-misses:u ./vs-before curve data data/m16-ef100.graph
~~~

The counters from the reference run:

~~~text
       35560328742      cycles:u
       13989383421      instructions:u                   #    0.39  insn per cycle
         905696775      cache-misses:u
~~~

**0.39 instructions per cycle.** This CPU can finish several in every cycle, so most of the time it's finishing none. `perf record` on the same run puts 68% of the time in the dot product, and a tempting conclusion would be to write a faster dot product. It would hardly help. The time is charged to that function because that's where the program *waits* for the vector to arrive.

### Step 5: Ask for memory before you need it

Exact search doesn't wait as much because the CPU notices the straight line and fetches ahead. It can't guess where a graph leads. But you know: when the walk opens a node, it's about to compare every one of its neighbours. So ask for all of them first, then start on the first one.

In `distance.rs`:

<!-- edit: vsearch/src/distance.rs -->
~~~rust

#[cfg(test)]
~~~

Replace it with:

~~~rust

/// Start bringing a vector's first cache line in from memory, without waiting.
#[inline]
pub fn prefetch(row: &[f32]) {
    #[cfg(target_arch = "x86_64")]
    {
        use std::arch::x86_64::{_MM_HINT_T0, _mm_prefetch};
        // SAFETY: a prefetch is only a hint, and `row` is a valid address anyway.
        unsafe { _mm_prefetch::<_MM_HINT_T0>(row.as_ptr().cast()) };
    }
    #[cfg(not(target_arch = "x86_64"))]
    let _ = row;
}

#[cfg(test)]
~~~

And in `hnsw.rs`:

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
use crate::{
    distance::dot,
    flat::{Hit, TopK},
~~~

Replace it with:

~~~rust
use crate::{
    distance::{dot, prefetch},
    flat::{Hit, TopK},
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        let mut best = TopK::new(ef);
        let mut frontier = BinaryHeap::new(); // nearest unexplored node on top
~~~

Replace it with:

~~~rust
        let mut best = TopK::new(ef);
        let mut fresh = Vec::with_capacity(2 * self.params.m);
        let mut frontier = BinaryHeap::new(); // nearest unexplored node on top
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
            }
            for &id in &self.links[next.id as usize][layer] {
                if scratch.first_visit(id) {
                    let hit = self.hit(vectors, query, id, scratch);
                    if !best.is_full_and_beats(hit) {
                        best.push(hit);
                        frontier.push(Reverse(hit));
                    }
                }
~~~

Replace it with:

~~~rust
            }
            // Ask for every new neighbour's vector first, then use them: while one
            // is being compared, the rest are already on their way from memory.
            fresh.clear();
            for &id in &self.links[next.id as usize][layer] {
                if scratch.first_visit(id) {
                    prefetch(vectors.row(id as usize));
                    fresh.push(id);
                }
            }
            for &id in &fresh {
                let hit = self.hit(vectors, query, id, scratch);
                if !best.is_full_and_beats(hit) {
                    best.push(hit);
                    frontier.push(Reverse(hit));
                }
~~~

A prefetch is only a hint. It never changes a result, and it can't crash even on a bad address, though Rust still marks it `unsafe` because it takes a raw pointer.

Run the tests, rebuild, and compare **by alternating** the old program with the new one:

~~~bash
cargo test --locked --quiet --manifest-path vsearch/Cargo.toml --lib
cargo build --release --locked --manifest-path vsearch/Cargo.toml --bin vs
for i in 1 2 3; do
  echo "before $(./vs-before curve data data/m16-ef100.graph | grep '^  80')"
  echo "after  $($VS curve data data/m16-ef100.graph | grep '^  80')"
done
~~~

Alternating matters. A laptop gets hot and slows down, and other programs wake up. During the reference work, the *same* program measured 330 µs in one session and 370 µs in the next. If you time all the "before" runs and then all the "after" runs, you may be measuring the weather.

Three alternating rounds on the reference machine, at `ef` 80:

| Round | Before | One cache line asked for early | All 24 lines |
|---|---|---|---|
| 1 | 326 µs | 269 µs | 276 µs |
| 2 | 328 µs | 275 µs | 276 µs |
| 3 | 324 µs | 261 µs | 272 µs |

About 18% faster, every time. One line early is enough: once the program starts reading a vector, the CPU sees the straight line and fetches the rest by itself. Asking for all 24 lines gains nothing.

The recall and comparison columns are exactly the same before and after. If they'd moved, you'd have changed the algorithm, not its speed.

### Step 6: Know what you turned down

One more idea was tested and rejected. `links` is a list of lists of lists, so finding a node's neighbours means following three pointers. Packing layer 0 into one flat array saved about 5%, repeatably. It also makes inserting more complicated, and lesson 09 changes this structure again. A 5% gain wasn't worth it, so it stayed out. Write decisions like this down, with the number. Otherwise someone will spend a week finding it again.

The bigger prize is in the table from Step 4. Every comparison drags in 1,536 bytes. Lesson 05 makes the vectors smaller.

### Step 7: Break it: the right graph, the wrong vectors

Delete the check for `built over different vectors` in `parse` (keep a bare `next()?;`, so the numbers after it still line up). Then imagine an ordinary accident: someone rebuilds the corpus with the forums joined in a different order. It has the same posts, the same model, the same count and the same file size. Only the row numbers changed.

Predict the recall at `ef` 80, which was 0.9889. The reference run:

~~~text
  ef  recall@10  compared   p50 us   p99 us  ns/compared
  10     0.0056       354       69      167          210
  20     0.0097       617      134      331          235
  40     0.0181      1111      243      471          231
  80     0.0340      2032      418      861          220
 160     0.0621      3714      777     1572          224
 320     0.1140      6748     1456     2663          228
~~~

3.4%. There was no error and no crash, and the speed looks normal. Every search returned ten posts, in order, with believable scores. With the check in place, the same command says:

~~~text
Error: Custom { kind: InvalidData, error: "data/m16-ef100.graph: built over different vectors" }
~~~

Whenever two files only make sense together, put something in one that identifies the other. Put the check back.

## Check it

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml
cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings
~~~

<!-- run: cargo test --locked --manifest-path vsearch/Cargo.toml -->
<!-- run: cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings -->

All 10 tests pass, `m16-ef100.graph` loads in under a second, and `curve` gives 0.9889 at `ef` 80. You can delete the other eight graphs.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `built over different vectors` | `docs.vec` changed after the graph was built. Build the graph again |
| Recall changed after adding the prefetch | The two loops don't do the same work as the one they replaced. `first_visit` must run once per neighbour |
| The prefetch makes no difference | A debug build, or the whole corpus fits in your CPU's cache. Compare ns/compared with the table in Step 4 |
| `perf` prints `<not supported>` | Your virtual machine doesn't pass the CPU's counters through. Use ns/compared instead: it tells the same story |

Next: [Shrink the vectors](05-shrink-the-vectors.md).
