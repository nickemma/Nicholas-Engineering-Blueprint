# 08 Filter without starving a tenant

> AI infrastructure track: Vector and hybrid search · Time: ~6 h · Builds on: 07

## The problem

In AI 04 lesson 03, a tenant with 521 rows shared an HNSW index with one that had 5,000, and its searches came back nearly empty. The fix there was to stop using the index: search one tenant's rows exactly. It was the right call for 521 rows. It won't do for a tenant with a million.

Now you own the index, so you can do better. Hardly any real search is over everything. It's "this customer's documents", "posts from this year", "products in stock". The filter is part of the question, and bolting it on afterwards is how tenants starve.

The four forums will stand in for tenants. Unix has 47,382 posts and webmasters has 17,405.

## The mental model

Three ways to search only some of the posts:

~~~text
 filter after      search all ─▶ best 80 ─▶ drop what isn't allowed ─▶ maybe 10, maybe 0
 filtered walk     walk all, but only allowed posts count as results; keep going until full
 exact             ignore the graph; compare with every allowed post
~~~

| Term | Meaning here |
|---|---|
| **Allowed set** | The posts this search may return |
| **Share** | The allowed set's size as a part of the corpus |
| **Starvation** | Getting too few results, or none, though good ones exist |
| **Budget** | How much work one plan may do before you switch to another |

A filtered walk still walks *through* posts it can't return, because the road to an allowed post may run across them.

## The pattern

**When you can't predict which plan is cheaper, start the one that might be and set a limit.** If it finishes within the limit, you've won. If not, switch to the plan whose cost you know. You lose at most the budget, and you never need a good estimate. Databases pick plans from statistics, and AI 04 lesson 03 showed what happens when the statistics mislead them.

## Build it

### Step 1: Predict where each plan fails

Assume a search at `ef` = 80 compares about 1,270 posts, and allowed posts are spread evenly. For a tenant with 1% of the corpus, about 1,200 posts, estimate:

1. How many results does "filter after" give?
2. How many comparisons does "exact" need?
3. A filtered walk needs 80 allowed posts on its shortlist before it can stop. Roughly how many posts must it meet to find them?

<details>
<summary>Answer</summary>

1. 1% of 80 candidates: **0.8 of a result** on average. Usually none, or one.
2. About **1,200**, slightly fewer than an unfiltered walk.
3. At least 80 ÷ 0.01 = 8,000. In practice several times more, because it meets many posts that are too far away to matter. Step 5 measures 43,000.

</details>

### Step 2: Let the walk refuse results

In `hnsw.rs`, a search now takes a function that says whether a node may be a result, and it can be given a limit on comparisons:

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust

/// Working memory for a search, reused so a query doesn't allocate or clear it.
~~~

Replace it with:

~~~rust

/// Admits every node.
fn any(_: u32) -> bool {
    true
}

/// Working memory for a search, reused so a query doesn't allocate or clear it.
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
    pub compared: usize,
}
~~~

Replace it with:

~~~rust
    pub compared: usize,
    /// Give up once `compared` reaches this.
    pub(crate) limit: Option<usize>,
}
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
            self.round = 1;
        }
    }
~~~

Replace it with:

~~~rust
            self.round = 1;
        }
    }

    pub(crate) fn spent(&self) -> bool {
        self.limit.is_some_and(|limit| self.compared >= limit)
    }
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        for layer in (layers..=top).rev() {
            near = self.search_layer(query, &near, 1, layer, scratch);
        }
        for layer in (0..layers.min(top + 1)).rev() {
            let ef = self.params.ef_construction;
            near = self.search_layer(query, &near, ef, layer, scratch);
            let chosen = choose(vectors, &near, self.params.m);
~~~

Replace it with:

~~~rust
        for layer in (layers..=top).rev() {
            near = self.search_layer(query, &near, 1, layer, &any, scratch);
        }
        for layer in (0..layers.min(top + 1)).rev() {
            let ef = self.params.ef_construction;
            near = self.search_layer(query, &near, ef, layer, &any, scratch);
            let chosen = choose(vectors, &near, self.params.m);
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust

    /// Walk one layer towards the query, keeping the best `ef` nodes met.
    fn search_layer(
~~~

Replace it with:

~~~rust

    /// Walk one layer towards the query, keeping the best `ef` nodes that `admit`
    /// accepts. Others are still walked through: they may lead to ones it accepts.
    fn search_layer(
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        layer: usize,
        scratch: &mut Scratch,
~~~

Replace it with:

~~~rust
        layer: usize,
        admit: &impl Fn(u32) -> bool,
        scratch: &mut Scratch,
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
            scratch.first_visit(hit.id);
            best.push(hit);
            frontier.push(Reverse(hit));
        }
        while let Some(Reverse(next)) = frontier.pop() {
            if best.is_full_and_beats(next) {
~~~

Replace it with:

~~~rust
            scratch.first_visit(hit.id);
            if admit(hit.id) {
                best.push(hit);
            }
            frontier.push(Reverse(hit));
        }
        while let Some(Reverse(next)) = frontier.pop() {
            if scratch.spent() {
                break; // the caller will throw this answer away
            }
            if best.is_full_and_beats(next) {
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
                if !best.is_full_and_beats(hit) {
                    best.push(hit);
                    frontier.push(Reverse(hit));
~~~

Replace it with:

~~~rust
                if !best.is_full_and_beats(hit) {
                    if admit(id) {
                        best.push(hit);
                    }
                    frontier.push(Reverse(hit));
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
    ) -> Vec<Hit> {
        if self.is_empty() {
~~~

Replace it with:

~~~rust
    ) -> Vec<Hit> {
        self.search_admitting(query, k, ef, &any, scratch)
    }

    /// The same, but only nodes that `admit` accepts can be results.
    pub fn search_admitting(
        &self,
        query: &impl Near,
        k: usize,
        ef: usize,
        admit: &impl Fn(u32) -> bool,
        scratch: &mut Scratch,
    ) -> Vec<Hit> {
        if self.is_empty() {
~~~

<!-- edit: vsearch/src/hnsw.rs -->
~~~rust
        for layer in (1..=self.top_layer()).rev() {
            near = self.search_layer(query, &near, 1, layer, scratch);
        }
        near = self.search_layer(query, &near, ef.max(k), 0, scratch);
        near.truncate(k);
~~~

Replace it with:

~~~rust
        for layer in (1..=self.top_layer()).rev() {
            near = self.search_layer(query, &near, 1, layer, &any, scratch);
        }
        near = self.search_layer(query, &near, ef.max(k), 0, admit, scratch);
        near.truncate(k);
~~~

Look at where `admit` is asked. A refused node doesn't go on the shortlist, but **it still goes on the frontier**. If it were dropped completely, the walk could never cross another tenant's posts, and a tenant whose posts aren't linked to each other would be unreachable.

`rescore` in `flat.rs` becomes slightly more general, so it can score any list of posts:

<!-- edit: vsearch/src/flat.rs -->
~~~rust

/// Score a shortlist again with the real vectors, and keep the best k.
pub fn rescore(query: &impl Near, shortlist: &[Hit], k: usize) -> Vec<Hit> {
    let mut top = TopK::new(k);
    for &Hit { id, .. } in shortlist {
        top.push(Hit {
~~~

Replace it with:

~~~rust

/// Score the given posts with the real vectors, and keep the best k.
pub fn rescore(query: &impl Near, ids: impl Iterator<Item = u32>, k: usize) -> Vec<Hit> {
    let mut top = TopK::new(k);
    for id in ids {
        top.push(Hit {
~~~

### Step 3: Choose with a budget

Create `vsearch/src/filter.rs`:

<!-- file: vsearch/src/filter.rs -->
~~~rust
use crate::{
    flat::{self, Hit},
    hnsw::{Hnsw, Near, Scratch},
};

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

    #[inline]
    pub fn contains(&self, row: u32) -> bool {
        self.bits[row as usize / 64] >> (row % 64) & 1 == 1
    }

    pub fn rows(&self) -> &[u32] {
        &self.rows
    }

    pub fn share(&self) -> f64 {
        self.rows.len() as f64 / self.total.max(1) as f64
    }
}

/// Search everything, then drop what isn't allowed. Kept to show why not to.
pub fn filter_after(
    graph: &Hnsw,
    query: &impl Near,
    k: usize,
    ef: usize,
    allowed: &Allowed,
    scratch: &mut Scratch,
) -> Vec<Hit> {
    let mut found = graph.search(query, ef, ef, scratch);
    found.retain(|hit| allowed.contains(hit.id));
    found.truncate(k);
    found
}

/// Compare the query with the allowed posts and nothing else.
pub fn exact(query: &impl Near, k: usize, allowed: &Allowed, scratch: &mut Scratch) -> Vec<Hit> {
    scratch.compared += allowed.rows.len();
    flat::rescore(query, allowed.rows.iter().copied(), k)
}

/// Walk the graph while that's cheaper than comparing every allowed post, and
/// switch as soon as it isn't.
pub fn search(
    graph: &Hnsw,
    query: &impl Near,
    k: usize,
    ef: usize,
    allowed: &Allowed,
    scratch: &mut Scratch,
) -> Vec<Hit> {
    // A comparison on a walk costs about three times one on a scan (lesson 04).
    let budget = allowed.rows.len() / 3;
    // Even an unfiltered walk makes more than `ef` comparisons.
    if budget > ef {
        scratch.limit = Some(scratch.compared + budget);
        let found = graph.search_admitting(query, k, ef, &|id| allowed.contains(id), scratch);
        let spent = scratch.spent();
        scratch.limit = None;
        if !spent {
            return found;
        }
    }
    exact(query, k, allowed, scratch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        flat::recall,
        hnsw::{Full, Params},
        rng::Rng,
        vectors::Vectors,
    };

    const PARAMS: Params = Params {
        m: 8,
        ef_construction: 64,
        seed: 1,
    };

    fn random(rows: usize, dim: usize, rng: &mut Rng) -> Vectors {
        let numbers = (0..rows * dim).map(|_| rng.normal()).collect();
        Vectors::new(dim, numbers).unwrap()
    }

    #[test]
    fn every_tenant_gets_full_and_private_answers() {
        let mut rng = Rng::new(8);
        let vectors = random(4000, 12, &mut rng);
        let graph = Hnsw::build(&vectors, PARAMS);
        let questions = random(30, 12, &mut rng);
        let mut scratch = Scratch::default();
        for size in [0, 1, 5, 40, 400, 2000, 4000] {
            let rows = (0..size).map(|_| (rng.next_u64() % 4000) as u32).collect();
            let allowed = Allowed::new(4000, rows);
            let mut total = 0.0;
            for q in 0..questions.len() {
                let full = Full {
                    vectors: &vectors,
                    query: questions.row(q),
                };
                scratch.compared = 0;
                let found = search(&graph, &full, 10, 64, &allowed, &mut scratch);
                let (rows, compared) = (allowed.rows().len(), scratch.compared);
                assert_eq!(found.len(), rows.min(10), "{rows} allowed");
                assert!(found.iter().all(|hit| allowed.contains(hit.id)));
                // One node's links at most past the budget, then a full scan.
                assert!(compared <= rows + rows / 3 + 16, "{rows}: {compared}");
                total += recall(&found, &exact(&full, 10, &allowed, &mut scratch));
            }
            assert!(total / 30.0 > 0.95, "{size}: recall {}", total / 30.0);
        }
    }

    #[test]
    fn filtering_afterwards_starves_a_small_tenant() {
        let mut rng = Rng::new(8);
        let vectors = random(4000, 12, &mut rng);
        let graph = Hnsw::build(&vectors, PARAMS);
        let allowed = Allowed::new(4000, (0..40).map(|i| i * 100).collect());
        let full = Full {
            vectors: &vectors,
            query: vectors.row(1),
        };
        let mut scratch = Scratch::default();
        assert!(filter_after(&graph, &full, 10, 64, &allowed, &mut scratch).len() < 3);
        assert_eq!(
            search(&graph, &full, 10, 64, &allowed, &mut scratch).len(),
            10
        );
    }
}
~~~

`Allowed` stores the same set twice. The bits answer "is this post allowed?" in one step, for the walk. The list says "give me all of them", for the exact plan.

In `search`, the budget is a third of the allowed posts. Lesson 04 measured a comparison on a walk at about 250 ns and one on a scan at about 86, so by then the walk has cost as much as scanning everything allowed. If it hasn't finished, scan. **You never pay much more than twice the exact cost, whatever the tenant or the question.**

Note `scratch.limit = None` after the walk. `Scratch` is reused, and a limit left behind would silently cut short whichever search used it next.

The keyword index needs the filter too. It has no starvation problem, because it scores every post that contains the words and drops the others before choosing the top k. In `words.rs`:

<!-- edit: vsearch/src/words.rs -->
~~~rust
    pub fn search(&self, query: &str, k: usize, tally: &mut Tally) -> Vec<Hit> {
        tally.scores.resize(self.len(), 0.0);
~~~

Replace it with:

~~~rust
    pub fn search(&self, query: &str, k: usize, tally: &mut Tally) -> Vec<Hit> {
        self.search_admitting(query, k, &|_| true, tally)
    }

    /// The same, but only posts that `admit` accepts can be results.
    pub fn search_admitting(
        &self,
        query: &str,
        k: usize,
        admit: &impl Fn(u32) -> bool,
        tally: &mut Tally,
    ) -> Vec<Hit> {
        tally.scores.resize(self.len(), 0.0);
~~~

<!-- edit: vsearch/src/words.rs -->
~~~rust
            let score = std::mem::take(&mut tally.scores[id as usize]);
            top.push(Hit { id, score });
        }
~~~

Replace it with:

~~~rust
            let score = std::mem::take(&mut tally.scores[id as usize]);
            if admit(id) {
                top.push(Hit { id, score });
            }
        }
~~~

<!-- edit: vsearch/src/words.rs -->
~~~rust
        assert_eq!(index.search("zebra", 4, &mut Tally::default()), []);
    }
~~~

Replace it with:

~~~rust
        assert_eq!(index.search("zebra", 4, &mut Tally::default()), []);
        let found = index.search_admitting("disk", 4, &|id| id == 0, &mut Tally::default());
        assert_eq!(found.len(), 1, "only the admitted post");
    }
~~~

And in `vsearch/src/lib.rs`:

<!-- file: vsearch/src/lib.rs -->
~~~rust
pub mod bytes;
pub mod distance;
pub mod filter;
pub mod flat;
pub mod hnsw;
pub mod judge;
pub mod posts;
pub mod product;
pub mod rng;
pub mod vectors;
pub mod words;
~~~

### Step 4: Test the promises

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml --lib filter
~~~

The first test tries tenants of 0 to 4,000 posts and requires, for every question: as many results as exist, up to ten; **none from outside the allowed set**; and never more comparisons than the allowed set, plus a third, plus one node's links. The second shows that filtering afterwards gives a small tenant fewer than 3 results where 10 exist.

### Step 5: Measure all four

In `vsearch/src/bin/vs.rs`:

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    distance::{dot, dot_plain, dot_portable},
    flat::{self, Dot, Hit},
~~~

Replace it with:

~~~rust
    distance::{dot, dot_plain, dot_portable},
    filter::{self, Allowed},
    flat::{self, Dot, Hit},
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    product::Product,
    vectors::Vectors,
~~~

Replace it with:

~~~rust
    product::Product,
    rng::Rng,
    vectors::Vectors,
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
  vs words DATA_DIR [WORDS]             keyword index: its size and speed, or a search
  vs judge DATA_DIR GRAPH even|odd      score each search against people's judgements";
~~~

Replace it with:

~~~rust
  vs words DATA_DIR [WORDS]             keyword index: its size and speed, or a search
  vs judge DATA_DIR GRAPH even|odd      score each search against people's judgements
  vs filter DATA_DIR GRAPH              four ways to search part of the corpus";
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        }
        ["words", data] => words_bench(Path::new(data)),
~~~

Replace it with:

~~~rust
        }
        ["filter", data, graph] => filter_bench(Path::new(data), Path::new(graph)),
        ["words", data] => words_bench(Path::new(data)),
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
                    let near = graph.search(&bytes.query(full.query), ef, ef, &mut scratch);
                    flat::rescore(&full, &near, 10)
                }
~~~

Replace it with:

~~~rust
                    let near = graph.search(&bytes.query(full.query), ef, ef, &mut scratch);
                    flat::rescore(&full, near.iter().map(|h| h.id), 10)
                }
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        for (sum, length) in recall.iter_mut().zip(LISTS).skip(1) {
            *sum += flat::recall(&flat::rescore(&full, &list[..length], 10), truth);
        }
~~~

Replace it with:

~~~rust
        for (sum, length) in recall.iter_mut().zip(LISTS).skip(1) {
            *sum += flat::recall(
                &flat::rescore(&full, list[..length].iter().map(|h| h.id), 10),
                truth,
            );
        }
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        count(false, false)
    );
    Ok(())
}
~~~

Replace it with:

~~~rust
        count(false, false)
    );
    Ok(())
}

fn filter_bench(data: &Path, graph: &Path) -> Result<(), Box<dyn Error>> {
    let docs = Vectors::read(&data.join("docs.vec"))?;
    let vectors = Vectors::read(&data.join("queries.vec"))?;
    let graph = Hnsw::load(graph, &docs)?;
    let posts = read_posts(&data.join("docs.jsonl"), docs.len())?;
    let questions = read_questions(&data.join("queries.jsonl"))?;

    // (name, the posts allowed, the questions asked)
    let mut cases: Vec<(String, Allowed, Vec<usize>)> = Vec::new();
    for forum in ["unix", "webmasters"] {
        for own in [true, false] {
            let rows = posts.iter().filter(|p| p.forum == forum).map(|p| p.id);
            let asked = (0..questions.len()).filter(|&q| (questions[q].forum == forum) == own);
            cases.push((
                format!(
                    "{forum}, {} questions",
                    if own { "its own" } else { "others'" }
                ),
                Allowed::new(docs.len(), rows.collect()),
                asked.step_by(if own { 8 } else { 30 }).collect(),
            ));
        }
    }
    let mut rng = Rng::new(9);
    for share in [0.1, 0.01, 0.0005] {
        let rows = (0..docs.len() as u32).filter(|_| rng.unit() < share);
        cases.push((
            format!("{}% at random", share * 100.0),
            Allowed::new(docs.len(), rows.collect()),
            (0..questions.len()).step_by(40).collect(),
        ));
    }

    println!("                            results  recall@10  compared   p50 us   max us");
    let mut scratch = Scratch::default();
    for (name, allowed, asked) in &cases {
        println!("{name}: {} posts", allowed.rows().len());
        for way in ["filter after", "filtered walk", "exact", "walk or exact"] {
            let (mut results, mut recall, mut compared) = (0, 0.0, 0);
            let mut times = Vec::new();
            for &q in asked {
                let full = Full {
                    vectors: &docs,
                    query: vectors.row(q),
                };
                let truth = filter::exact(&full, 10, allowed, &mut scratch);
                scratch.compared = 0;
                let s = &mut scratch;
                let start = Instant::now();
                let found = match way {
                    "filter after" => filter::filter_after(&graph, &full, 10, 80, allowed, s),
                    "filtered walk" => {
                        graph.search_admitting(&full, 10, 80, &|id| allowed.contains(id), s)
                    }
                    "exact" => filter::exact(&full, 10, allowed, s),
                    _ => filter::search(&graph, &full, 10, 80, allowed, s),
                };
                times.push(start.elapsed().as_secs_f64() * 1e6);
                results += found.len();
                recall += flat::recall(&found, &truth);
                compared += scratch.compared;
            }
            times.sort_by(f64::total_cmp);
            let n = asked.len();
            println!(
                "  {way:<24}  {:>7.1}  {:>9.4}  {:>8}  {:>7.0}  {:>7.0}",
                results as f64 / n as f64,
                recall / n as f64,
                compared / n,
                times[n / 2],
                times[n - 1]
            );
        }
    }
    Ok(())
}
~~~

<!-- run: cargo test --locked --manifest-path vsearch/Cargo.toml --lib filter -->

It asks each forum's own questions and other forums' questions, then tries tenants picked at random:

~~~bash
cargo build --release --locked --manifest-path vsearch/Cargo.toml --bin vs
VS=$(find vsearch/target/release -maxdepth 1 -name vs)
$VS filter data data/m16-ef100.graph
~~~

~~~text
                            results  recall@10  compared   p50 us   max us
unix, its own questions: 47382 posts
  filter after                 10.0     0.9836      1318      376      692
  filtered walk                10.0     0.9903      1564      408     1523
  exact                        10.0     1.0000     47382     4295     5536
  walk or exact                10.0     0.9903      1564      411     1501
unix, others' questions: 47382 posts
  filter after                  2.6     0.2586      1211      369      542
  filtered walk                10.0     0.9914     12738     3544    10927
  exact                        10.0     1.0000     47382     4300     4814
  walk or exact                10.0     0.9986     26504     3657    10955
webmasters, its own questions: 17405 posts
  filter after                 10.0     0.9969      1180      290      538
  filtered walk                10.0     0.9984      1501      300     3533
  exact                        10.0     1.0000     17405     1350     1658
  walk or exact                10.0     0.9984      1684      316     3094
webmasters, others' questions: 17405 posts
  filter after                  1.5     0.1449      1283      397      606
  filtered walk                10.0     0.9888     22347     6043    18453
  exact                        10.0     1.0000     17405     1303     2188
  walk or exact                10.0     1.0000     21720     3210     3935
10% at random: 12061 posts
  filter after                  7.8     0.7646      1247      356      499
  filtered walk                10.0     0.9962      8279     2326     3429
  exact                        10.0     1.0000     12061     2275     2857
  walk or exact                10.0     1.0000     16087     3411     3993
1% at random: 1205 posts
  filter after                  0.5     0.0519      1247      341      474
  filtered walk                10.0     1.0000     43104    13198    16784
  exact                        10.0     1.0000      1205       87      330
  walk or exact                10.0     1.0000      1614      208      418
0.05% at random: 54 posts
  filter after                  0.0     0.0025      1247      322      570
  filtered walk                10.0     1.0000    120035    85272    90043
  exact                        10.0     1.0000        54        3        4
  walk or exact                10.0     1.0000        54        3       34
~~~

Go through the failures one by one:

- **Filter after is fast and wrong.** It looks perfect for a forum's own questions, because the nearest posts to a Unix question are mostly Unix posts. Ask webmasters' posts something about Android, and it returns 1.5 results where there should be 10. It would pass a demo, and starve whoever asks the unusual question.
- **A filtered walk is right and sometimes terribly slow.** For the tenant with 54 posts, it compared **120,035**, which is every post in the corpus. It needed 80 allowed posts to fill its shortlist, and there are only 54, so it could never stop.
- **Exact is right and steady.** It costs 4 ms for a big tenant whatever the question, about ten times what a good walk costs.
- **Walk or exact is never far off.** It's as fast as the walk when the walk goes well, and falls back when it doesn't. It isn't always the fastest: at 10% it's slower than both plans it chooses between, because it paid for some of each. But its worst case here was about 2.5 times the best correct plan, and each simple plan has a case where it's far worse than that.

### Step 6: See why size isn't enough

It's tempting to write a simpler rule: "exact below 10% of the corpus, walk above". Compare two rows of the table for the **same tenant**:

| Webmasters, 14.5% of the corpus | Filtered walk, median | Exact, median |
|---|---|---|
| Its own questions | 300 µs | 1,350 µs |
| Others' questions | 6,043 µs | 1,303 µs |

The share is identical, and the right plan is the opposite. What matters is whether the question lands near the tenant's posts, and nothing knows that before the search starts. The walk itself finds out, and the budget lets you act on it.

### Step 7: Break it: walk without a budget

Replace the budget line with `let budget = usize::MAX / 2;`, so the walk never gives up. Results stay correct. Predict whether a test fails:

~~~text
thread 'filter::tests::every_tenant_gets_full_and_private_answers' (421585) panicked at src/filter.rs:129:17:
0: 3754
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace
~~~

Only the comparison count catches it. Every answer was right, so a test that looked at results alone would pass.

Now think like AI 04. Creating a tenant with a handful of documents costs an attacker nothing. Without the budget, each search in it makes the server compare all 119,961 vectors and takes about 82 ms of a core. That's over 2,000 times the comparisons the tenant's own data needs. Twelve such searches a second would keep one core fully busy. The budget is a performance fix, and it's a defence against resource abuse as well. Put it back.

### Step 8: Notice what still leaks

The filter guarantees that no result comes from another tenant. It doesn't guarantee that nothing *about* other tenants gets out. Look at `rarity` in `words.rs`: it counts how many posts contain a word **across the whole index**. If another tenant uploads a thousand documents about "Project Falcon", your score for "falcon" falls, and you can see the scores.

That's a small leak, but it's real. There are two clean answers: an index per tenant, which costs memory for many small ones, or never returning raw scores. The fused score from lesson 07 depends only on places, so it hides most of this. In the capstone you'll choose one and write down why.

## Check it

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml
cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings
~~~

<!-- run: cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings -->

All 22 tests pass, and in the table "walk or exact" returns 10.0 results in every case.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| Small tenants get fewer results than they have posts | Refused nodes aren't put on the frontier, or the fallback to `exact` is missing |
| An ordinary search suddenly has poor recall after a filtered one | `scratch.limit` was left set |
| Results from another tenant | `admit` is checked on the frontier and not on the shortlist, or the starting nodes skip the check |
| Every filtered search is slow | `ef` is larger than the budget for all your tenants, so it always scans. That's right for small ones |

Next: [Accept writes and survive a kill](09-accept-writes-and-survive-a-kill.md).
