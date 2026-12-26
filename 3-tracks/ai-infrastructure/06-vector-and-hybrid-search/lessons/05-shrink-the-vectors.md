# 05 Shrink the vectors

> AI infrastructure track: Vector and hybrid search · Time: ~7 h · Builds on: 04

## The problem

Lessons 02 and 04 ended in the same place: the CPU is fast enough, and spends its time waiting for vectors to arrive. There are two ways out. Fetch fewer vectors, which is what the graph does, or make each one smaller.

Size also decides what you can afford. 119,961 vectors take 184 MB, which is nothing. At 100 million they'd take 154 GB, and they'd all have to be in memory, because a graph search jumps around too much to read them from disk one at a time. Shrink each vector to a quarter and it's a different, much cheaper machine.

The question is how much accuracy you give up. Less than you'd expect, if you do it in two steps.

## The mental model

A stored vector doesn't have to be right. It has to be right *enough to make a shortlist*. Then you fetch the real vectors for that shortlist, and only those, and score them properly.

~~~text
 119,961 small vectors ──scan or walk──▶ shortlist of 20 ──▶ best 10
        46 MB, rough                        │
                                            ▼
                                  20 original vectors, exact
~~~

| Term | Meaning here |
|---|---|
| **Quantisation** | Storing numbers with fewer bits, by rounding them to a small set of values |
| **Scalar quantisation** | Rounding each number on its own, here to one signed byte |
| **Product quantisation (PQ)** | Cutting a vector into pieces and storing, for each piece, the number of the nearest entry in a codebook |
| **Codebook** | 256 typical pieces, learned from the data. One byte can name any of them |
| **Rescoring** | Scoring a shortlist again with the original vectors |

## The pattern

**Be cheap and roughly right first, then exact on the few that matter.** You'll see it again: lesson 07 fuses two rough rankings, and large search systems put a slow, careful model behind a fast one. What makes it work is that the first step only has to get the right answers *onto* the list. It doesn't have to put them in order.

## Build it

### Step 1: Work one out by hand

The largest number in this corpus's vectors is 0.4927. Map it to 127, the largest signed byte.

1. What do you multiply by to turn a number into a byte?
2. The typical (median) number is 0.0286. Which byte does it become?
3. The byte is turned back into a number. How far off can it be?

<details>
<summary>Answer</summary>

1. 127 ÷ 0.4927 ≈ 257.7.
2. 0.0286 × 257.7 ≈ 7.4, so it's stored as **7**.
3. One step is 1 ÷ 257.7 ≈ 0.0039, and rounding is off by at most half a step, about 0.0019. For a typical number that's an error of up to 7%.

Every number is a bit wrong. But a score adds up 384 products, and the errors are as often too high as too low, so they mostly cancel.

</details>

### Step 2: Let the graph search any stored form

The search in `hnsw.rs` calls `dot` on `f32` rows directly. It doesn't need to know that. It needs two things: a score for a node, and a way to fetch that node early. Say that in a trait.

In `hnsw.rs`:

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
    pub seed: u64,
}
~~~

Replace it with:

~~~rust
    pub seed: u64,
}

/// A question that can be compared with stored vectors, however they're stored.
pub trait Near {
    fn score(&self, id: u32) -> f32;
    fn prefetch(&self, id: u32);
}

/// A question compared with the original vectors.
pub struct Full<'a> {
    pub vectors: &'a Vectors,
    pub query: &'a [f32],
}

impl Near for Full<'_> {
    fn score(&self, id: u32) -> f32 {
        dot(self.query, self.vectors.row(id as usize))
    }

    fn prefetch(&self, id: u32) {
        prefetch(self.vectors.row(id as usize));
    }
}
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        let node = self.links.len() as u32;
        let query = vectors.row(node as usize);
        // Each layer holds about 1/m of the nodes of the layer below it.
~~~

Replace it with:

~~~rust
        let node = self.links.len() as u32;
        let query = &Full {
            vectors,
            query: vectors.row(node as usize),
        };
        // Each layer holds about 1/m of the nodes of the layer below it.
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        let top = self.top_layer();
        let mut near = vec![self.hit(vectors, query, self.entry, scratch)];
        for layer in (layers..=top).rev() {
            near = self.search_layer(vectors, query, &near, 1, layer, scratch);
        }
        for layer in (0..layers.min(top + 1)).rev() {
            let ef = self.params.ef_construction;
            near = self.search_layer(vectors, query, &near, ef, layer, scratch);
            let chosen = choose(vectors, &near, self.params.m);
~~~

Replace it with:

~~~rust
        let top = self.top_layer();
        let mut near = vec![self.hit(query, self.entry, scratch)];
        for layer in (layers..=top).rev() {
            near = self.search_layer(query, &near, 1, layer, scratch);
        }
        for layer in (0..layers.min(top + 1)).rev() {
            let ef = self.params.ef_construction;
            near = self.search_layer(query, &near, ef, layer, scratch);
            let chosen = choose(vectors, &near, self.params.m);
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust

    fn hit(&self, vectors: &Vectors, query: &[f32], id: u32, scratch: &mut Scratch) -> Hit {
        scratch.compared += 1;
        Hit {
            id,
            score: dot(query, vectors.row(id as usize)),
        }
~~~

Replace it with:

~~~rust

    fn hit(&self, query: &impl Near, id: u32, scratch: &mut Scratch) -> Hit {
        scratch.compared += 1;
        Hit {
            id,
            score: query.score(id),
        }
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        &self,
        vectors: &Vectors,
        query: &[f32],
        starts: &[Hit],
~~~

Replace it with:

~~~rust
        &self,
        query: &impl Near,
        starts: &[Hit],
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
                if scratch.first_visit(id) {
                    prefetch(vectors.row(id as usize));
                    fresh.push(id);
~~~

Replace it with:

~~~rust
                if scratch.first_visit(id) {
                    query.prefetch(id);
                    fresh.push(id);
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
            for &id in &fresh {
                let hit = self.hit(vectors, query, id, scratch);
                if !best.is_full_and_beats(hit) {
~~~

Replace it with:

~~~rust
            for &id in &fresh {
                let hit = self.hit(query, id, scratch);
                if !best.is_full_and_beats(hit) {
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        &self,
        vectors: &Vectors,
        query: &[f32],
        k: usize,
~~~

Replace it with:

~~~rust
        &self,
        query: &impl Near,
        k: usize,
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        }
        let mut near = vec![self.hit(vectors, query, self.entry, scratch)];
        for layer in (1..=self.top_layer()).rev() {
            near = self.search_layer(vectors, query, &near, 1, layer, scratch);
        }
        near = self.search_layer(vectors, query, &near, ef.max(k), 0, scratch);
        near.truncate(k);
~~~

Replace it with:

~~~rust
        }
        let mut near = vec![self.hit(query, self.entry, scratch)];
        for layer in (1..=self.top_layer()).rev() {
            near = self.search_layer(query, &near, 1, layer, scratch);
        }
        near = self.search_layer(query, &near, ef.max(k), 0, scratch);
        near.truncate(k);
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
            let truth = search(&vectors, query, 10, dot);
            let found = graph.search(&vectors, query, 10, 64, &mut scratch);
            assert!(found.is_sorted() && found.len() == 10);
~~~

Replace it with:

~~~rust
            let truth = search(&vectors, query, 10, dot);
            let full = Full {
                vectors: &vectors,
                query,
            };
            let found = graph.search(&full, 10, 64, &mut scratch);
            assert!(found.is_sorted() && found.len() == 10);
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
            let query = [0.5, 0.5, 0.5, 0.5];
            let found = graph.search(&vectors, &query, 5, 32, &mut Scratch::default());
            assert_eq!(found, search(&vectors, &query, 5, dot), "{n} nodes");
~~~

Replace it with:

~~~rust
            let query = [0.5, 0.5, 0.5, 0.5];
            let full = Full {
                vectors: &vectors,
                query: &query,
            };
            let found = graph.search(&full, 5, 32, &mut Scratch::default());
            assert_eq!(found, search(&vectors, &query, 5, dot), "{n} nodes");
~~~

Most of this is mechanical: `vectors, query` becomes `query` wherever only a score was needed. Building still uses the original vectors, so the links are as good as before, and `cargo test` will tell you if you slipped.

`&impl Near` is resolved when the program is compiled, so each stored form gets its own copy of the search with the scoring built in. A `&dyn Near` would look up which function to call for each of the 1,269 comparisons.

`prefetch` should now take rows of any type. In `distance.rs`:

<!-- edit: vsearch/src/distance.rs -->
~~~rust
#[inline]
pub fn prefetch(row: &[f32]) {
    #[cfg(target_arch = "x86_64")]
~~~

Replace it with:

~~~rust
#[inline]
pub fn prefetch<T>(row: &[T]) {
    #[cfg(target_arch = "x86_64")]
~~~

The encoders need all the numbers at once. In `vectors.rs`:

<!-- edit: vsearch/src/vectors.rs -->
~~~rust
        self.numbers.is_empty()
    }
~~~

Replace it with:

~~~rust
        self.numbers.is_empty()
    }

    /// Every number, row after row.
    pub fn numbers(&self) -> &[f32] {
        &self.numbers
    }
~~~

### Step 3: One byte per number

Create `vsearch/src/bytes.rs`:

<!-- file: vsearch/src/bytes.rs -->
~~~rust
use crate::{distance::prefetch, hnsw::Near, vectors::Vectors};

/// Each number stored as one signed byte: a quarter of the memory of an f32.
pub struct Bytes {
    dim: usize,
    /// Multiply by this to turn a number into a byte.
    scale: f32,
    codes: Vec<i8>,
}

impl Bytes {
    /// The largest number in the corpus maps to 127, and the rest in proportion.
    pub fn encode(vectors: &Vectors) -> Bytes {
        let largest = vectors.numbers().iter().fold(0.0f32, |m, x| m.max(x.abs()));
        let scale = if largest > 0.0 { 127.0 / largest } else { 1.0 };
        Bytes {
            dim: vectors.dim(),
            scale,
            codes: to_bytes(vectors.numbers(), scale),
        }
    }

    pub fn len(&self) -> usize {
        self.codes.len() / self.dim
    }

    pub fn is_empty(&self) -> bool {
        self.codes.is_empty()
    }

    pub fn row(&self, i: usize) -> &[i8] {
        &self.codes[i * self.dim..(i + 1) * self.dim]
    }

    pub fn query(&self, query: &[f32]) -> ByteQuery<'_> {
        ByteQuery {
            bytes: self,
            query: to_bytes(query, self.scale),
        }
    }
}

fn to_bytes(numbers: &[f32], scale: f32) -> Vec<i8> {
    // A query can hold a number larger than any in the corpus. `as` clamps it.
    numbers.iter().map(|x| (x * scale).round() as i8).collect()
}

/// One question, ready to be compared with stored rows.
pub struct ByteQuery<'a> {
    bytes: &'a Bytes,
    query: Vec<i8>,
}

impl Near for ByteQuery<'_> {
    fn score(&self, id: u32) -> f32 {
        let total = dot_bytes(&self.query, self.bytes.row(id as usize));
        total as f32 / (self.bytes.scale * self.bytes.scale)
    }

    fn prefetch(&self, id: u32) {
        prefetch(self.bytes.row(id as usize));
    }
}

/// Whole-number addition gives the same answer in any order, so the compiler is
/// free to use every lane without being shown how.
#[inline(always)]
fn dot_any(a: &[i8], b: &[i8]) -> i32 {
    a.iter()
        .zip(b)
        .map(|(&x, &y)| i32::from(x) * i32::from(y))
        .sum()
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
fn dot_avx2(a: &[i8], b: &[i8]) -> i32 {
    dot_any(a, b)
}

#[inline]
pub fn dot_bytes(a: &[i8], b: &[i8]) -> i32 {
    debug_assert_eq!(a.len(), b.len());
    #[cfg(target_arch = "x86_64")]
    if is_x86_feature_detected!("avx2") {
        // SAFETY: the CPU has just reported the feature.
        return unsafe { dot_avx2(a, b) };
    }
    dot_any(a, b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{distance::dot, rng::Rng};

    #[test]
    fn a_byte_score_is_close_to_the_real_one() {
        let mut rng = Rng::new(3);
        let numbers: Vec<f32> = (0..200 * 48).map(|_| rng.normal() / 7.0).collect();
        let vectors = Vectors::new(48, numbers).unwrap();
        let bytes = Bytes::encode(&vectors);
        // Each byte is off by at most half a step.
        let step = 1.0 / bytes.scale;
        for q in 0..20 {
            let query = bytes.query(vectors.row(q));
            let size: f32 = vectors.row(q).iter().map(|x| x.abs() + step).sum();
            for id in 0..200 {
                let row = vectors.row(id);
                let other: f32 = row.iter().map(|x| x.abs()).sum();
                let gap = (query.score(id as u32) - dot(vectors.row(q), row)).abs();
                assert!(gap <= step / 2.0 * (size + other), "gap {gap}");
            }
        }
    }

    #[test]
    fn extreme_bytes_do_not_overflow() {
        let low = vec![-128i8; 4096];
        assert_eq!(dot_bytes(&low, &low), 128 * 128 * 4096);
    }
}
~~~

Compare `dot_any` with lesson 02's `dot_lanes`. This is the plain, obvious loop, with no lanes written out, and the compiler vectorises it by itself. Whole-number addition gives the same result in any order, so it's free to rearrange. For `f32` it wasn't, and you had to spell the new order out.

One test checks the error bound from Step 1 on real comparisons. The other checks the worst case for overflow: 4,096 products of −128 × −128 still fit in an `i32`.

### Step 4: One byte for eight numbers

Bytes save a factor of four. Product quantisation goes much further. Cut a vector into 48 pieces of 8 numbers. For each position, learn 256 typical pieces from the data. Then store which one each piece looks most like: 48 bytes in place of 1,536.

~~~text
 384 numbers:  [ 8 numbers | 8 numbers | 8 numbers | ... 48 pieces ]
                    │            │           │
 nearest entry in   ▼            ▼           ▼
 that codebook:   no. 17       no. 203     no. 88      → 48 bytes
~~~

Create `vsearch/src/product.rs`:

<!-- file: vsearch/src/product.rs -->
~~~rust
use std::thread;

use crate::{
    distance::{dot, prefetch},
    hnsw::Near,
    rng::Rng,
    vectors::Vectors,
};

/// Entries in each codebook: as many as one byte can name.
const ENTRIES: usize = 256;

/// Product quantisation: cut a vector into pieces, and store for each piece the
/// number of the most similar entry in that piece's codebook.
pub struct Product {
    pieces: usize,
    width: usize,
    /// pieces x ENTRIES x width numbers.
    books: Vec<f32>,
    /// One byte per piece, row after row.
    codes: Vec<u8>,
}

impl Product {
    pub fn train(vectors: &Vectors, pieces: usize, sample: usize, rounds: usize) -> Product {
        assert!(vectors.dim().is_multiple_of(pieces) && vectors.len() >= ENTRIES);
        let width = vectors.dim() / pieces;
        let mut rng = Rng::new(1);
        let rows: Vec<usize> = (0..sample)
            .map(|_| rng.next_u64() as usize % vectors.len())
            .collect();

        let threads = thread::available_parallelism().map_or(1, |n| n.get());
        let mut books = vec![0.0; pieces * ENTRIES * width];
        let share = pieces.div_ceil(threads);
        thread::scope(|s| {
            for (t, chunk) in books.chunks_mut(share * ENTRIES * width).enumerate() {
                let rows = &rows;
                s.spawn(move || {
                    for (i, book) in chunk.chunks_mut(ENTRIES * width).enumerate() {
                        let at = (t * share + i) * width;
                        let points: Vec<&[f32]> = rows
                            .iter()
                            .map(|&r| &vectors.row(r)[at..at + width])
                            .collect();
                        k_means(&points, width, rounds, at as u64, book);
                    }
                });
            }
        });

        let mut product = Product {
            pieces,
            width,
            books,
            codes: Vec::new(),
        };
        let mut codes = vec![0; vectors.len() * pieces];
        let share = vectors.len().div_ceil(threads);
        thread::scope(|s| {
            for (t, chunk) in codes.chunks_mut(share * pieces).enumerate() {
                let product = &product;
                s.spawn(move || {
                    for (i, code) in chunk.chunks_mut(pieces).enumerate() {
                        product.encode(vectors.row(t * share + i), code);
                    }
                });
            }
        });
        product.codes = codes;
        product
    }

    fn book(&self, piece: usize) -> &[f32] {
        let size = ENTRIES * self.width;
        &self.books[piece * size..(piece + 1) * size]
    }

    fn encode(&self, row: &[f32], code: &mut [u8]) {
        for (piece, (part, byte)) in row.chunks(self.width).zip(code).enumerate() {
            *byte = nearest(part, self.book(piece), self.width).0 as u8;
        }
    }

    /// Work out every piece-to-entry product once. A score is then one lookup per
    /// piece, with no multiplication at all.
    pub fn query(&self, query: &[f32]) -> ProductQuery<'_> {
        let mut table = Vec::with_capacity(self.pieces * ENTRIES);
        for (piece, part) in query.chunks(self.width).enumerate() {
            table.extend(self.book(piece).chunks(self.width).map(|e| dot(part, e)));
        }
        ProductQuery {
            product: self,
            table,
        }
    }
}

pub struct ProductQuery<'a> {
    product: &'a Product,
    table: Vec<f32>,
}

impl Near for ProductQuery<'_> {
    fn score(&self, id: u32) -> f32 {
        let at = id as usize * self.product.pieces;
        self.product.codes[at..at + self.product.pieces]
            .iter()
            .zip(self.table.as_chunks::<ENTRIES>().0)
            .map(|(&byte, row)| row[byte as usize])
            .sum()
    }

    fn prefetch(&self, id: u32) {
        prefetch(&self.product.codes[id as usize * self.product.pieces..]);
    }
}

fn distance(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| (x - y) * (x - y)).sum()
}

fn nearest(point: &[f32], book: &[f32], width: usize) -> (usize, f32) {
    book.chunks(width)
        .map(|entry| distance(point, entry))
        .enumerate()
        .min_by(|a, b| a.1.total_cmp(&b.1))
        .unwrap()
}

/// Lloyd's algorithm: give each point to its nearest entry, move each entry to the
/// middle of its points, and repeat.
fn k_means(points: &[&[f32]], width: usize, rounds: usize, seed: u64, book: &mut [f32]) {
    let mut rng = Rng::new(seed);
    let mut random = || points[rng.next_u64() as usize % points.len()];
    for entry in book.chunks_mut(width) {
        entry.copy_from_slice(random());
    }
    for _ in 0..rounds {
        let mut sums = vec![0.0; book.len()];
        let mut counts = [0u32; ENTRIES];
        for point in points {
            let (entry, _) = nearest(point, book, width);
            counts[entry] += 1;
            let sum = &mut sums[entry * width..(entry + 1) * width];
            sum.iter_mut().zip(*point).for_each(|(s, x)| *s += x);
        }
        for (i, entry) in book.chunks_mut(width).enumerate() {
            if counts[i] == 0 {
                entry.copy_from_slice(random()); // nobody chose it: start it elsewhere
            } else {
                let sum = &sums[i * width..(i + 1) * width];
                let count = counts[i] as f32;
                entry.iter_mut().zip(sum).for_each(|(e, s)| *e = s / count);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_table_score_equals_the_score_of_the_decoded_vector() {
        let mut rng = Rng::new(5);
        let numbers: Vec<f32> = (0..600 * 16).map(|_| rng.normal()).collect();
        let vectors = Vectors::new(16, numbers).unwrap();
        let product = Product::train(&vectors, 4, 600, 5);
        assert_eq!(product.codes.len(), 600 * 4);
        let query = product.query(vectors.row(0));
        for id in 0..600 {
            let decoded: Vec<f32> = (0..4)
                .flat_map(|p| {
                    let entry = product.codes[id * 4 + p] as usize;
                    product.book(p)[entry * 4..(entry + 1) * 4].to_vec()
                })
                .collect();
            let want = dot(vectors.row(0), &decoded);
            assert!((query.score(id as u32) - want).abs() < 1e-4);
        }
    }

    #[test]
    fn training_moves_entries_closer_to_the_data() {
        let mut rng = Rng::new(6);
        let numbers: Vec<f32> = (0..2000 * 8).map(|_| rng.normal()).collect();
        let vectors = Vectors::new(8, numbers).unwrap();
        let error = |rounds| {
            let product = Product::train(&vectors, 2, 2000, rounds);
            (0..vectors.len())
                .flat_map(|r| [(r, 0), (r, 1)])
                .map(|(r, p)| nearest(&vectors.row(r)[p * 4..p * 4 + 4], product.book(p), 4).1)
                .sum::<f32>()
        };
        assert!(error(8) < 0.8 * error(0));
    }
}
~~~

- **`k_means` learns a codebook.** Start with 256 random pieces from the data. Give every piece to its nearest entry, move each entry to the average of what it was given, and repeat. An entry that nobody chose is started again somewhere else.
- **`query` is where the speed comes from.** For one question there are only 48 × 256 = 12,288 different piece-to-entry products. Work them all out once. After that, scoring any stored vector is 48 table lookups and additions, with no multiplication.

### Step 5: Shortlist, then rescore

Two small functions in `flat.rs`:

<!-- edit: vsearch/src/flat.rs -->
~~~rust

use crate::vectors::Vectors;
~~~

Replace it with:

~~~rust

use crate::{hnsw::Near, vectors::Vectors};
~~~

<!-- edit: vsearch/src/flat.rs -->
~~~rust
            score: dot(query, vectors.row(i)),
        });
~~~

Replace it with:

~~~rust
            score: dot(query, vectors.row(i)),
        });
    }
    top.into_sorted()
}

/// The same search over any stored form of the vectors.
pub fn scan(query: &impl Near, rows: usize, k: usize) -> Vec<Hit> {
    let mut top = TopK::new(k);
    for id in 0..rows as u32 {
        top.push(Hit {
            id,
            score: query.score(id),
        });
    }
    top.into_sorted()
}

/// Score a shortlist again with the real vectors, and keep the best k.
pub fn rescore(query: &impl Near, shortlist: &[Hit], k: usize) -> Vec<Hit> {
    let mut top = TopK::new(k);
    for &Hit { id, .. } in shortlist {
        top.push(Hit {
            id,
            score: query.score(id),
        });
~~~

Update `vsearch/src/lib.rs`:

<!-- file: vsearch/src/lib.rs -->
~~~rust
pub mod bytes;
pub mod distance;
pub mod flat;
pub mod hnsw;
pub mod product;
pub mod rng;
pub mod vectors;
~~~

And two measurements in `vsearch/src/bin/vs.rs`. `shrink` compares the stored forms with a plain scan, and `curve` can now walk the graph over bytes:

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
use vsearch::{
    distance::{dot, dot_plain, dot_portable},
    flat::{self, Dot},
    hnsw::{Hnsw, Params, Scratch},
    vectors::Vectors,
~~~

Replace it with:

~~~rust
use vsearch::{
    bytes::Bytes,
    distance::{dot, dot_plain, dot_portable},
    flat::{self, Dot, Hit},
    hnsw::{Full, Hnsw, Near, Params, Scratch},
    product::Product,
    vectors::Vectors,
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
  vs build DATA_DIR M EF_CONSTRUCTION   build a graph and save it
  vs curve DATA_DIR GRAPH               recall and speed at several values of ef";
~~~

Replace it with:

~~~rust
  vs build DATA_DIR M EF_CONSTRUCTION   build a graph and save it
  vs curve DATA_DIR GRAPH [bytes]       recall and speed at several values of ef
  vs shrink DATA_DIR                    recall, speed and size of compressed vectors";
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        ["build", data, m, ef] => build(Path::new(data), m.parse()?, ef.parse()?),
        ["curve", data, graph] => curve(Path::new(data), Path::new(graph)),
        _ => Err(USAGE.into()),
~~~

Replace it with:

~~~rust
        ["build", data, m, ef] => build(Path::new(data), m.parse()?, ef.parse()?),
        ["curve", data, graph] => curve(Path::new(data), Path::new(graph), false),
        ["curve", data, graph, "bytes"] => curve(Path::new(data), Path::new(graph), true),
        ["shrink", data] => shrink(Path::new(data)),
        _ => Err(USAGE.into()),
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust

fn curve(data: &Path, graph: &Path) -> Result<(), Box<dyn Error>> {
    let docs = Vectors::read(&data.join("docs.vec"))?;
~~~

Replace it with:

~~~rust

fn curve(data: &Path, graph: &Path, use_bytes: bool) -> Result<(), Box<dyn Error>> {
    let docs = Vectors::read(&data.join("docs.vec"))?;
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    let graph = Hnsw::load(graph, &docs)?;
~~~

Replace it with:

~~~rust
    let graph = Hnsw::load(graph, &docs)?;
    let bytes = use_bytes.then(|| Bytes::encode(&docs));
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        for (q, truth) in truth.iter().enumerate() {
            let start = Instant::now();
            let found = graph.search(&docs, queries.row(q), 10, ef, &mut scratch);
            times.push(start.elapsed().as_secs_f64() * 1e6);
~~~

Replace it with:

~~~rust
        for (q, truth) in truth.iter().enumerate() {
            let full = Full {
                vectors: &docs,
                query: queries.row(q),
            };
            let start = Instant::now();
            let found = match &bytes {
                None => graph.search(&full, 10, ef, &mut scratch),
                Some(bytes) => {
                    let near = graph.search(&bytes.query(full.query), ef, ef, &mut scratch);
                    flat::rescore(&full, &near, 10)
                }
            };
            times.push(start.elapsed().as_secs_f64() * 1e6);
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
            total * 1e3 / scratch.compared as f64
        );
    }
    Ok(())
}
~~~

Replace it with:

~~~rust
            total * 1e3 / scratch.compared as f64
        );
    }
    Ok(())
}

/// Scan with a compressed form, then rescore shortlists of several lengths.
fn measure<Q: Near>(
    (docs, queries, truth): (&Vectors, &Vectors, &[Vec<Hit>]),
    name: &str,
    size: usize,
    prepare: impl Fn(usize) -> Q,
) {
    const LISTS: [usize; 5] = [10, 20, 50, 100, 200];
    let mut recall = [0.0; LISTS.len()];
    let mut times = Vec::new();
    for (q, truth) in truth.iter().enumerate() {
        let full = Full {
            vectors: docs,
            query: queries.row(q),
        };
        let start = Instant::now();
        let list = flat::scan(&prepare(q), docs.len(), 200);
        times.push(start.elapsed().as_secs_f64() * 1e3);
        // The first column is the compressed order itself, with no rescoring.
        recall[0] += flat::recall(&list[..10], truth);
        for (sum, length) in recall.iter_mut().zip(LISTS).skip(1) {
            *sum += flat::recall(&flat::rescore(&full, &list[..length], 10), truth);
        }
    }
    times.sort_by(f64::total_cmp);
    print!("{name:<12} {size:>5} {:>7.2} ", times[times.len() / 2]);
    recall
        .iter()
        .for_each(|r| print!(" {:.4}", r / truth.len() as f64));
    println!();
}

fn shrink(data: &Path) -> Result<(), Box<dyn Error>> {
    let docs = Vectors::read(&data.join("docs.vec"))?;
    let all = Vectors::read(&data.join("queries.vec"))?;
    // Every tenth query, so all four forums are represented.
    let rows = (0..all.len()).step_by(10).flat_map(|q| all.row(q));
    let queries = Vectors::new(all.dim(), rows.copied().collect())?;
    let threads = std::thread::available_parallelism()?.get();
    let truth = flat::search_all(&docs, &queries, 10, dot, threads);
    let known = (&docs, &queries, truth.as_slice());

    println!("                              recall@10 after rescoring the best");
    println!("form         bytes  p50 ms    none     20     50    100    200");
    measure(known, "f32", docs.dim() * 4, |q| Full {
        vectors: &docs,
        query: queries.row(q),
    });
    let bytes = Bytes::encode(&docs);
    measure(known, "bytes", docs.dim(), |q| bytes.query(queries.row(q)));
    for pieces in [96, 48, 24] {
        let start = Instant::now();
        let product = Product::train(&docs, pieces, 20_000, 10);
        let trained = start.elapsed().as_secs_f64();
        measure(known, &format!("product {pieces}"), pieces, |q| {
            product.query(queries.row(q))
        });
        eprintln!("  (trained and encoded in {trained:.1} s)");
    }
    Ok(())
}
~~~

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml --lib
~~~

<!-- run: cargo test --locked --manifest-path vsearch/Cargo.toml --lib -->

All 14 tests pass.

### Step 6: See what each byte buys

Predict two things: the recall of bytes **without** rescoring, and how long a shortlist it takes to get back to 1.0.

~~~bash
cargo build --release --locked --manifest-path vsearch/Cargo.toml --bin vs
VS=$(find vsearch/target/release -maxdepth 1 -name vs)
$VS shrink data
~~~

~~~text
                              recall@10 after rescoring the best
form         bytes  p50 ms    none     20     50    100    200
f32           1536   12.68  1.0000 1.0000 1.0000 1.0000 1.0000
bytes          384    4.19  0.9747 1.0000 1.0000 1.0000 1.0000
product 96      96    8.55  0.7725 0.9551 0.9978 1.0000 1.0000
product 48      48    4.21  0.6044 0.7937 0.9383 0.9801 0.9949
product 24      24    2.19  0.4168 0.5892 0.7687 0.8696 0.9364
~~~

Read the `bytes` row first. On their own, bytes find 97.5% of the true top 10. Rescore the best **20** and the answers are identical to exact search on every query tried, in a third of the time and a quarter of the memory. For a corpus this size it's hard to find a reason not to.

Then the `product` rows:

- **The first column looks terrible,** 60% at 48 bytes. The shortlist rescues it: 98% with 100 rescored, 99.5% with 200. The right answers were near the top all along, just out of order.
- **Fewer bytes didn't mean faster.** 48 bytes took the same 4.2 ms as 384. Bytes are compared many at a time with SIMD, while each PQ piece is a separate table lookup. The limit has moved from memory back to arithmetic.

So PQ isn't a speed trick here. It's a **memory** trick, and you can see when you'd need it:

| Vectors | `f32` | Bytes | PQ, 48 bytes |
|---|---|---|---|
| 119,961 | 184 MB | 46 MB | 5.8 MB |
| 100 million | 154 GB | 38 GB | 4.8 GB |

On this corpus, saving another 40 MB isn't worth losing 2% of the answers. At 100 million it's the difference between a special machine and an ordinary one. (Production libraries also use smaller codebooks that fit in SIMD registers, which wins the speed back.)

### Step 7: Walk the graph over bytes

~~~bash
for i in 1 2; do
  $VS curve data data/m16-ef100.graph
  $VS curve data data/m16-ef100.graph bytes
done
~~~

From two alternating rounds, the median time per query:

| ef | Recall, `f32` | Recall, bytes | `f32` | Bytes |
|---|---|---|---|---|
| 10 | 0.8638 | 0.8545 | 65, 79 µs | 46, 48 µs |
| 40 | 0.9730 | 0.9726 | 172, 178 µs | 138, 132 µs |
| 80 | 0.9889 | 0.9889 | 298, 310 µs | 242, 261 µs |
| 160 | 0.9949 | 0.9951 | 642, 560 µs | 448, 447 µs |

Same recall from `ef` 20 upwards, and faster. (At `ef` 10 the shortlist is only 10 long, so rescoring has nothing extra to choose from.)

But look at how much faster. Exact search gained a factor of three from smaller vectors, and the graph gained roughly 16 to 30% from `ef` 40 up. Exact search was limited by how many bytes a second memory can deliver, its **bandwidth**. The graph is limited by how long each separate trip takes, its **latency**, and a trip for 384 bytes takes nearly as long as one for 1,536. The same fix helps two programs differently, because they were waiting for different things.

Memory use is the clearer win. The walk touches only the 46 MB of bytes and the links. The original vectors are needed for `ef` rows per query, so they could stay on disk.

### Step 8: Break it with one bad vector

`Bytes::encode` sets its scale from the largest number in the corpus. Lesson 01 made every vector length 1, so no number is ever above 1. Suppose one post slips through unscaled, because someone added a second import script and forgot. Multiply post 500 by 20 and leave the other 119,960 alone:

~~~bash
mkdir -p bad && cp data/queries.vec bad/
PYTHONPATH=corpus python3 - <<'PY'
from pathlib import Path
import vecfile
dim, numbers = vecfile.read(Path("data/docs.vec"))
for i in range(500 * dim, 501 * dim):
    numbers[i] *= 20
vecfile.write(Path("bad/docs.vec"), dim, numbers.tobytes())
PY
$VS shrink bad | grep -E '^(form|f32|bytes)'
~~~

Predict the damage to the `bytes` row before you look:

| Corpus | No rescoring | 20 | 50 | 100 | 200 |
|---|---|---|---|---|---|
| As it should be | 0.9747 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
| One vector 5 times too long | 0.9247 | 0.9994 | 1.0000 | 1.0000 | 1.0000 |
| One vector 20 times too long | 0.7117 | 0.8930 | 0.9839 | 0.9962 | 0.9994 |

One post in 119,961 took recall from 97% to 71% **for every query**. The largest number set the scale, so everyone else's numbers were squeezed into the few values around zero. The `f32` row still says 1.0000, so exact search gives no hint. (There's a second bug that no column shows. Post 500 now comes *first* for all 316 questions, in the exact search too. The table compares with a truth that is itself wrong.)

Shared settings worked out from the data, like a scale or a codebook, let one bad record hurt all the others. Two defences: refuse a vector that isn't length 1 when it arrives, which lesson 09 does, or set the scale from a high percentile and clamp the rest, which is one of the exercises. Delete the `bad` directory when you're done.

## Check it

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml
cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings
~~~

<!-- run: cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings -->

`shrink` gives 1.0000 for bytes with 20 rescored, and the recall figures match the lesson's.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| Bytes give a recall near zero | The query was scaled differently from the corpus. Both must use the same `scale` |
| Recall is right but bytes are no faster | A debug build, or a CPU without AVX2 |
| `product` recall is far below the lesson's | Not enough training: check the sample size and rounds, and that each piece uses its own codebook |
| Recall suddenly dropped for every query | Look for one vector that isn't length 1, as in Step 8 |

Next: [Rank words with BM25](06-rank-words-with-bm25.md).
