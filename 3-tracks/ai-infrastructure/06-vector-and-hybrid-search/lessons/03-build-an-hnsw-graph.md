# 03 Build an HNSW graph

> AI infrastructure track: Vector and hybrid search · Time: ~8 h · Builds on: 02

## The problem

Exact search reads every vector for every question. On this corpus that's about 10 ms and a full trip through memory, and at 100 million vectors it would be over 8 seconds. The only way out is to skip most of the vectors, which raises an awkward question: how do you know which ones to skip without looking at them?

In AI 04 you typed `USING hnsw` and PostgreSQL built an index that did this. Then it returned almost nothing for a small tenant. This lesson builds the same kind of index, so you can see what it does, what it gives up, and where it can go wrong without telling you.

## The mental model

Link each post to some of its near neighbours, and a search becomes a walk: stand on a post, look at its links, step to whichever is closest to the question, repeat. It's how people find an address by asking for directions at each corner.

Walking there one short step at a time would take forever, so there are extra **layers**. Every node is on layer 0. About 1 in 16 is also on layer 1, 1 in 256 on layer 2, and so on. The upper layers are thin, so their links are long. Start at the top, get close in a few big steps, then drop down and search carefully.

~~~text
 layer 3   ●───────────────────────────●            29 nodes: motorways
           │                           │
 layer 2   ●────────●──────────────●───●            460
           │        │              │   │
 layer 1   ●──●─────●────●───●─────●───●──●         7,419
           │  │     │    │   │     │   │  │
 layer 0   ●●●●●●●●●●●●●●●●●●●●●●●●●●●●●●●●●●●●●     119,961: every street
~~~

This is a **hierarchical navigable small world** graph, HNSW.

| Term | Meaning here |
|---|---|
| **M** | How many links a new node makes on each layer. Layer 0 allows up to 2M |
| **ef** | How many candidates a search keeps while it walks. The dial between speed and accuracy |
| **ef_construction** | The same dial, used while building, to find good links |
| **Entry point** | The node on the highest layer, where every search starts |
| **Approximate** | It may miss a true neighbour, and it won't tell you when it does |

## The pattern

**Keep a frontier and a shortlist, and stop when the frontier can't improve the shortlist.** The frontier holds nodes you've met but not explored, nearest first. The shortlist holds the best `ef` you've met. When the nearest node on the frontier is further away than the worst on a full shortlist, stop. If you've written Dijkstra's algorithm, you'll recognise the shape. The difference is that Dijkstra's stopping rule is a proof, and this one is a bet.

## Build it

### Step 1: Walk a graph by hand

Six posts, with their similarity to a question. Links go both ways: A–B, A–C, B–D, C–E, E–F.

| Post | A | B | C | D | E | F |
|---|---|---|---|---|---|---|
| Similarity | 0.2 | 0.6 | 0.5 | 0.4 | 0.3 | 0.9 |

Start at A with `ef` = 1. Which post do you end on? Now try `ef` = 2, then `ef` = 3.

<details>
<summary>Answer</summary>

- **ef = 1:** from A you meet B (0.6), which becomes the shortlist, and C (0.5), which can't beat it and is dropped. B leads only to D (0.4), which is worse too. Nothing is left to explore, so you stop on **B**. The best answer, F, was never met.
- **ef = 2:** the shortlist is B, C. Exploring B finds D (0.4), no better than C. Exploring C finds E (0.3), no better either, so it's dropped. You stop with B and C, and still miss F.
- **ef = 3:** the shortlist is B, C, D. Exploring C finds E (0.3), which can't beat D (0.4) on a full shortlist, so it's dropped too. F is still missed. It takes `ef` = 4 to keep E, and then E leads to **F**.

The only road to F goes through posts that look worse than ones you already have. A greedy walk won't take it, and a bigger `ef` is how much worse you're willing to look before giving up.

</details>

### Step 2: Add a seeded generator

Which layers a node reaches is random. Seed it, so the same corpus always builds the same graph and a bad result can be reproduced. Create `vsearch/src/rng.rs`:

<!-- file: vsearch/src/rng.rs -->
~~~rust
/// A small seeded generator (SplitMix64), so a build can be repeated exactly.
#[derive(Clone, Debug)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Rng {
        Rng(seed)
    }

    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Uniform in (0, 1]: never 0, so its logarithm is always finite.
    pub fn unit(&mut self) -> f64 {
        ((self.next_u64() >> 11) + 1) as f64 / (1u64 << 53) as f64
    }

    /// From the normal distribution, by the Box-Muller transform.
    pub fn normal(&mut self) -> f32 {
        let radius = (-2.0 * self.unit().ln()).sqrt();
        (radius * (std::f64::consts::TAU * self.unit()).cos()) as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_published_sequence() {
        let mut rng = Rng::new(1234567);
        assert_eq!(rng.next_u64(), 6457827717110365317);
        assert_eq!(rng.next_u64(), 3203168211198807973);
    }
}
~~~

Add the new modules to `vsearch/src/lib.rs`:

<!-- file: vsearch/src/lib.rs -->
~~~rust
pub mod distance;
pub mod flat;
pub mod hnsw;
pub mod rng;
pub mod vectors;
~~~

`TopK` needs one more question: "are you full, and is everything you hold better than this?" That's the stopping rule. In `flat.rs`:

<!-- edit: vsearch/src/flat.rs -->
~~~rust
            *worst = hit;
        }
    }
~~~

Replace it with:

~~~rust
            *worst = hit;
        }
    }

    /// True when k hits are held and every one of them is better than `hit`.
    #[inline]
    pub fn is_full_and_beats(&self, hit: Hit) -> bool {
        self.heap.len() >= self.k && self.heap.peek().is_none_or(|worst| *worst < hit)
    }
~~~

### Step 3: Build the graph

Create `vsearch/src/hnsw.rs`:

<!-- file: vsearch/src/hnsw.rs -->
~~~rust
use std::{cmp::Reverse, collections::BinaryHeap};

use crate::{
    distance::dot,
    flat::{Hit, TopK},
    rng::Rng,
    vectors::Vectors,
};

#[derive(Clone, Copy, Debug)]
pub struct Params {
    /// Links a new node makes on each layer. Layer 0 keeps up to twice as many.
    pub m: usize,
    /// How many candidates to gather when choosing those links.
    pub ef_construction: usize,
    pub seed: u64,
}

/// A layered graph over vectors that are stored elsewhere.
pub struct Hnsw {
    params: Params,
    /// links[node][layer] lists the node's neighbours on that layer.
    links: Vec<Vec<Vec<u32>>>,
    entry: u32,
    rng: Rng,
}

/// Working memory for a search, reused so a query doesn't allocate or clear it.
#[derive(Default)]
pub struct Scratch {
    seen: Vec<u32>,
    round: u32,
    /// Dot products computed since the caller last reset this.
    pub compared: usize,
}

impl Scratch {
    fn start(&mut self, nodes: usize) {
        self.seen.resize(nodes, 0);
        self.round = self.round.wrapping_add(1);
        if self.round == 0 {
            self.seen.fill(0);
            self.round = 1;
        }
    }

    /// True the first time a node is met in this round.
    fn first_visit(&mut self, node: u32) -> bool {
        let mark = &mut self.seen[node as usize];
        let first = *mark != self.round;
        *mark = self.round;
        first
    }
}

impl Hnsw {
    pub fn new(params: Params) -> Hnsw {
        assert!(params.m >= 2 && params.ef_construction >= params.m);
        Hnsw {
            params,
            links: Vec::new(),
            entry: 0,
            rng: Rng::new(params.seed),
        }
    }

    pub fn build(vectors: &Vectors, params: Params) -> Hnsw {
        let mut graph = Hnsw::new(params);
        let mut scratch = Scratch::default();
        for _ in 0..vectors.len() {
            graph.insert(vectors, &mut scratch);
        }
        graph
    }

    pub fn len(&self) -> usize {
        self.links.len()
    }

    pub fn is_empty(&self) -> bool {
        self.links.is_empty()
    }

    fn top_layer(&self) -> usize {
        self.links[self.entry as usize].len() - 1
    }

    /// How many nodes reach each layer, from layer 0 up.
    pub fn layer_sizes(&self) -> Vec<usize> {
        (0..=self.top_layer())
            .map(|layer| self.links.iter().filter(|l| l.len() > layer).count())
            .collect()
    }

    /// Add the next vector: the node's number is its row in `vectors`.
    pub fn insert(&mut self, vectors: &Vectors, scratch: &mut Scratch) {
        let node = self.links.len() as u32;
        let query = vectors.row(node as usize);
        // Each layer holds about 1/m of the nodes of the layer below it.
        let layers = 1 + (-self.rng.unit().ln() / (self.params.m as f64).ln()) as usize;
        self.links.push(vec![Vec::new(); layers]);
        if node == 0 {
            return;
        }

        let top = self.top_layer();
        let mut near = vec![self.hit(vectors, query, self.entry, scratch)];
        for layer in (layers..=top).rev() {
            near = self.search_layer(vectors, query, &near, 1, layer, scratch);
        }
        for layer in (0..layers.min(top + 1)).rev() {
            let ef = self.params.ef_construction;
            near = self.search_layer(vectors, query, &near, ef, layer, scratch);
            let chosen = choose(vectors, &near, self.params.m);
            for hit in &chosen {
                self.link_back(vectors, hit.id, node, layer);
            }
            self.links[node as usize][layer] = chosen.iter().map(|h| h.id).collect();
        }
        if layers - 1 > top {
            self.entry = node;
        }
    }

    /// Add `to` to `from`'s neighbours, dropping the least useful if it's full.
    fn link_back(&mut self, vectors: &Vectors, from: u32, to: u32, layer: usize) {
        let room = self.params.m * if layer == 0 { 2 } else { 1 };
        let list = &mut self.links[from as usize][layer];
        list.push(to);
        if list.len() <= room {
            return;
        }
        let row = vectors.row(from as usize);
        let mut near: Vec<Hit> = list
            .iter()
            .map(|&id| Hit {
                id,
                score: dot(row, vectors.row(id as usize)),
            })
            .collect();
        near.sort();
        *list = choose(vectors, &near, room).iter().map(|h| h.id).collect();
    }

    fn hit(&self, vectors: &Vectors, query: &[f32], id: u32, scratch: &mut Scratch) -> Hit {
        scratch.compared += 1;
        Hit {
            id,
            score: dot(query, vectors.row(id as usize)),
        }
    }

    /// Walk one layer towards the query, keeping the best `ef` nodes met.
    fn search_layer(
        &self,
        vectors: &Vectors,
        query: &[f32],
        starts: &[Hit],
        ef: usize,
        layer: usize,
        scratch: &mut Scratch,
    ) -> Vec<Hit> {
        scratch.start(self.links.len());
        let mut best = TopK::new(ef);
        let mut frontier = BinaryHeap::new(); // nearest unexplored node on top
        for &hit in starts {
            scratch.first_visit(hit.id);
            best.push(hit);
            frontier.push(Reverse(hit));
        }
        while let Some(Reverse(next)) = frontier.pop() {
            if best.is_full_and_beats(next) {
                break; // everything left is further away than all we've kept
            }
            for &id in &self.links[next.id as usize][layer] {
                if scratch.first_visit(id) {
                    let hit = self.hit(vectors, query, id, scratch);
                    if !best.is_full_and_beats(hit) {
                        best.push(hit);
                        frontier.push(Reverse(hit));
                    }
                }
            }
        }
        best.into_sorted()
    }

    /// The best k found while keeping `ef` candidates. More ef: slower, more accurate.
    pub fn search(
        &self,
        vectors: &Vectors,
        query: &[f32],
        k: usize,
        ef: usize,
        scratch: &mut Scratch,
    ) -> Vec<Hit> {
        if self.is_empty() {
            return Vec::new();
        }
        let mut near = vec![self.hit(vectors, query, self.entry, scratch)];
        for layer in (1..=self.top_layer()).rev() {
            near = self.search_layer(vectors, query, &near, 1, layer, scratch);
        }
        near = self.search_layer(vectors, query, &near, ef.max(k), 0, scratch);
        near.truncate(k);
        near
    }

    /// Nodes that a walk along layer 0 can reach from the entry point.
    pub fn reachable(&self) -> usize {
        if self.is_empty() {
            return 0;
        }
        let mut seen = vec![false; self.len()];
        seen[self.entry as usize] = true;
        let (mut queue, mut count) = (vec![self.entry], 0);
        while let Some(node) = queue.pop() {
            count += 1;
            for &next in &self.links[node as usize][0] {
                if !std::mem::replace(&mut seen[next as usize], true) {
                    queue.push(next);
                }
            }
        }
        count
    }
}

/// Pick up to `m` links from candidates sorted nearest first. Skip a candidate that
/// is nearer to a link already picked than to the node: that link leads there anyway.
fn choose(vectors: &Vectors, near: &[Hit], m: usize) -> Vec<Hit> {
    let mut chosen: Vec<Hit> = Vec::with_capacity(m);
    for &candidate in near {
        if chosen.len() == m {
            break;
        }
        let row = vectors.row(candidate.id as usize);
        if chosen
            .iter()
            .all(|c| dot(row, vectors.row(c.id as usize)) < candidate.score)
        {
            chosen.push(candidate);
        }
    }
    chosen
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::flat::{recall, search};

    const PARAMS: Params = Params {
        m: 8,
        ef_construction: 64,
        seed: 1,
    };

    /// Tight clusters far apart, stored one after another: the hard case for a graph.
    fn clusters(count: usize, each: usize, dim: usize) -> Vectors {
        let mut rng = Rng::new(7);
        let mut numbers = Vec::new();
        for _ in 0..count {
            let centre: Vec<f32> = (0..dim).map(|_| rng.normal()).collect();
            for _ in 0..each {
                let row: Vec<f32> = centre.iter().map(|c| c + 0.15 * rng.normal()).collect();
                let length = row.iter().map(|x| x * x).sum::<f32>().sqrt();
                numbers.extend(row.iter().map(|x| x / length));
            }
        }
        Vectors::new(dim, numbers).unwrap()
    }

    #[test]
    fn finds_almost_everything_exact_search_finds() {
        let vectors = clusters(40, 100, 24);
        let graph = Hnsw::build(&vectors, PARAMS);
        assert_eq!(
            graph.reachable(),
            vectors.len(),
            "every node can be reached"
        );
        let mut scratch = Scratch::default();
        let mut total = 0.0;
        for q in (0..vectors.len()).step_by(20) {
            let query = vectors.row(q);
            let truth = search(&vectors, query, 10, dot);
            let found = graph.search(&vectors, query, 10, 64, &mut scratch);
            assert!(found.is_sorted() && found.len() == 10);
            total += recall(&found, &truth);
        }
        let (mean, compared) = (total / 200.0, scratch.compared / 200);
        println!(
            "recall@10 {mean:.3}, {compared} of {} compared",
            vectors.len()
        );
        assert!(mean > 0.95, "recall@10 is {mean:.3}");
        assert!(
            compared < vectors.len() / 4,
            "{compared} compared per query"
        );
    }

    #[test]
    fn links_stay_within_their_limits_and_layers() {
        let vectors = clusters(10, 100, 8);
        let graph = Hnsw::build(&vectors, PARAMS);
        for (node, layers) in graph.links.iter().enumerate() {
            for (layer, list) in layers.iter().enumerate() {
                assert!(list.len() <= if layer == 0 { 16 } else { 8 });
                for &next in list {
                    assert_ne!(next as usize, node, "a link to itself");
                    assert!(graph.links[next as usize].len() > layer);
                }
                let mut unique = list.clone();
                unique.sort_unstable();
                unique.dedup();
                assert_eq!(unique.len(), list.len(), "a repeated link");
            }
        }
    }

    #[test]
    fn small_graphs_are_exact() {
        for n in 0..20 {
            let vectors = Vectors::new(4, clusters(5, 4, 4).row_range(0, n)).unwrap();
            let graph = Hnsw::build(&vectors, PARAMS);
            let query = [0.5, 0.5, 0.5, 0.5];
            let found = graph.search(&vectors, &query, 5, 32, &mut Scratch::default());
            assert_eq!(found, search(&vectors, &query, 5, dot), "{n} nodes");
        }
    }
}
~~~

Take it in this order:

**`search_layer` is the walk from Step 1.** `frontier` is a max-heap turned round with `Reverse`, so the nearest node comes out first. `best` is the shortlist. The `break` is the bet.

**`Scratch` avoids clearing memory.** A search must not visit a node twice, so it needs a mark per node. Clearing 119,961 marks for each query would cost more than the walk. Instead each search has a round number, and a node counts as seen only if its mark equals the current round. When the counter wraps round to 0, and only then, everything is cleared.

**`insert` is a search that leaves links behind.**

1. Pick how many layers the node is on. `-ln(u) / ln(M)`, with `u` uniform in (0, 1], gives layer 1 or higher with probability 1/M, layer 2 or higher with 1/M², and so on.
2. Walk down the layers above the node with `ef` = 1, just to get close.
3. On each of its own layers, gather `ef_construction` candidates, choose up to M, and link both ways.

**`choose` is what makes the graph good.** The obvious choice is the M nearest candidates. `choose` skips a candidate that's nearer to a link it already has than to the node itself. If ten of your neighbours are copies of one another, one link to the group is enough, and the other nine are better spent on roads that lead elsewhere. Step 6 shows what happens without it.

**`link_back` can remove links.** Adding a node gives its neighbours one more link each. A neighbour that's over its limit chooses again among all it has and drops the rest. Remember this one: it causes the surprise in Step 7.

### Step 4: Test it against the exact answer

The tests build **clusters**: 40 tight groups, far apart, inserted one group after another. It's the hard case. Each new point's nearest neighbours are all in its own group, so a careless graph becomes 40 islands.

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml --lib hnsw -- --nocapture
~~~

<!-- run: cargo test --locked --manifest-path vsearch/Cargo.toml --lib hnsw -- --nocapture -->

~~~text
test hnsw::tests::small_graphs_are_exact ... ok
test hnsw::tests::links_stay_within_their_limits_and_layers ... ok
recall@10 0.954, 144 of 4000 compared
test hnsw::tests::finds_almost_everything_exact_search_finds ... ok
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 6 filtered out; finished in 1.72s
~~~

The walk compared 144 of 4,000 points and found 95.4% of the true top 10. The test also requires every node to be reachable, every list to be within its limit, and no link to lead to a node that isn't on that layer.

### Step 5: Build it over the real corpus

Teach the command-line tool a second command. In `vsearch/src/bin/vs.rs`:

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    flat::{self, Dot},
    vectors::Vectors,
};

const USAGE: &str = "usage: vs flat DATA_DIR";
~~~

Replace it with:

~~~rust
    flat::{self, Dot},
    hnsw::{Hnsw, Params, Scratch},
    vectors::Vectors,
};

const USAGE: &str = "usage: vs flat DATA_DIR | vs hnsw DATA_DIR M EF_CONSTRUCTION";
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        ["flat", data] => flat_bench(Path::new(data)),
        _ => Err(USAGE.into()),
~~~

Replace it with:

~~~rust
        ["flat", data] => flat_bench(Path::new(data)),
        ["hnsw", data, m, ef] => hnsw_bench(Path::new(data), m.parse()?, ef.parse()?),
        _ => Err(USAGE.into()),
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    Ok(())
}
~~~

Replace it with:

~~~rust
    Ok(())
}

fn hnsw_bench(data: &Path, m: usize, ef_construction: usize) -> Result<(), Box<dyn Error>> {
    let docs = Vectors::read(&data.join("docs.vec"))?;
    let queries = Vectors::read(&data.join("queries.vec"))?;
    let threads = std::thread::available_parallelism()?.get();
    let truth = flat::search_all(&docs, &queries, 10, dot, threads);

    let start = Instant::now();
    let graph = Hnsw::build(
        &docs,
        Params {
            m,
            ef_construction,
            seed: 1,
        },
    );
    println!("built in {:.1} s", start.elapsed().as_secs_f64());
    println!("nodes on each layer: {:?}", graph.layer_sizes());
    println!(
        "reachable on layer 0: {} of {}",
        graph.reachable(),
        graph.len()
    );

    println!("  ef  recall@10  compared   p50 us   p99 us");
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
        times.sort_by(f64::total_cmp);
        println!(
            "{ef:>4}  {:>9.4}  {:>8}  {:>7.0}  {:>7.0}",
            recall / queries.len() as f64,
            scratch.compared / queries.len(),
            times[times.len() / 2],
            times[times.len() * 99 / 100]
        );
    }
    Ok(())
}
~~~

It works out the exact answers first, then builds the graph and runs all 3,153 queries at six values of `ef`. The build uses one thread, and took under a minute on the reference laptop:

~~~bash
cargo run --release --locked --manifest-path vsearch/Cargo.toml --bin vs -- hnsw data 16 100
~~~

~~~text
built in 52.6 s
nodes on each layer: [119961, 7419, 460, 29, 2]
reachable on layer 0: 119960 of 119961
  ef  recall@10  compared   p50 us   p99 us
  10     0.8638       315       77      232
  20     0.9369       467      120      347
  40     0.9730       748      201      516
  80     0.9889      1269      359      801
 160     0.9949      2211      647     1333
 320     0.9977      3888     1202     2228
~~~

Read the `ef` 80 line. It compared the question with 1,269 posts out of 119,961, about 1%, and found 98.9% of the true top 10. The median query took 0.36 ms against 10.3 ms for exact search: about 29 times faster.

Two more things to see:

- **It compared 1% as many vectors but was only 29 times faster, not 95.** Exact search reads memory in a straight line, which the CPU predicts. The walk jumps to a random place for every comparison and waits for it. Lesson 04 measures that.
- **Accuracy gets expensive.** Going from 86% to 97% recall costs about 2.4 times the comparisons. Going from 98.9% to 99.8% costs another 3 times.

The layer sizes match the plan as well: each layer has about a sixteenth of the one below.

### Step 6: Break it: link to the nearest only

In `choose`, delete the `if` and its condition, so every candidate is taken until there are M. (Rename the unused parameter to `_vectors` to keep the compiler quiet.) That's the version most people would write first. Predict what happens to recall, then run the tests:

~~~bash
cargo test --locked --quiet --manifest-path vsearch/Cargo.toml --lib hnsw
~~~

~~~text
thread 'hnsw::tests::finds_almost_everything_exact_search_finds' (398911) panicked at src/hnsw.rs:272:9:
assertion `left == right` failed: every node can be reached
  left: 3991
 right: 4000
~~~

Nine points can't be reached. They exist, they're stored, and no question will ever find them. On the real corpus, the damage looks like this:

| ef | Recall, `choose` | Compared | Recall, nearest only | Compared |
|---|---|---|---|---|
| 40 | 0.9730 | 748 | 0.9563 | 669 |
| 80 | 0.9889 | 1,269 | 0.9764 | 1,105 |
| 160 | 0.9949 | 2,211 | 0.9877 | 1,915 |
| 320 | 0.9977 | 3,888 | 0.9937 | 3,393 |

It's worse, but it isn't a disaster, and that's what makes it dangerous. To reach about 99.4%, the broken graph compares 3,393 posts and the good one gets there with about 2,200. Nobody would notice from the results. They'd just raise `ef`, pay half as much again for every query, and never know why. The number that gives it away is `reachable`: 28 posts were lost instead of 1. Put the condition back.

### Step 7: Find the post nobody can find

Your good graph also says `119960 of 119961`. One post is missing. On the reference build it was post 948:

~~~text
What's the story behind Super Cow Powers?
~~~

Searching for that exact title, with `ef` as high as 1,000, returns "Whats the history behind the fork bomb?" at 0.63. The post itself would have scored 1.0.

Here's how it was lost. When it was inserted, it linked to its neighbours and they linked back. But nothing else in 119,961 posts is much like it. As those neighbours filled up, each chose its links again and dropped the odd one out, in `link_back`. The post still points at others. Nothing points at it, and a walk can only follow links forwards.

Now the uncomfortable part. **Recall didn't show it.** Post 948 isn't in the true top 10 of any of the 3,153 queries, so it cost nothing on the scoreboard. Recall only measures what your queries ask for. A structural check, like counting reachable nodes, sees what they don't.

What would you do about it? Write down your answer before you go on.

<details>
<summary>Three options</summary>

- **Refuse to drop a node's last incoming link.** It fixes the cause, but every insert must now track incoming links.
- **Check after building, and link lost nodes back in.** Cheap and simple, but it doesn't protect an index that keeps accepting writes.
- **Don't rely on one index.** A keyword index finds "Super Cow Powers" at once, because hardly any other post contains those words. That's the job of lessons 06 and 07, and the exercises come back to the first two.

</details>

## Check it

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml
cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings
~~~

<!-- run: cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings -->

All 9 tests pass. Your recall, comparison and layer numbers should match the lesson's closely, because the build is seeded. The times are your machine's own.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| Recall is stuck far below the lesson's, whatever `ef` is | `frontier` isn't reversed, so the walk explores the worst node first. Or `choose` compares the wrong way round |
| `every node can be reached` fails | `choose` or `link_back` has lost its diversity check |
| `index out of bounds` in `search_layer` | A node was linked on a layer it isn't on. Check the range of the second loop in `insert` |
| The build takes many minutes | A debug build. Use `--release` |
| Results differ from run to run | The generator isn't seeded, or equal scores aren't ordered by ID |

Next: [Read the recall and speed curve](04-read-the-recall-and-speed-curve.md).
