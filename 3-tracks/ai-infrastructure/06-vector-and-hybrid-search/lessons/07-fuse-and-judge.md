# 07 Fuse the results and judge them

> AI infrastructure track: Vector and hybrid search · Time: ~7 h · Builds on: 06

## The problem

You have two searches that disagree. Until now, "good" meant "agrees with exact search", and that only tests whether the *index* works. It says nothing about whether the ten posts would help anyone. Exact search over poor embeddings scores a recall of 1.0.

At the end of lesson 06 you picked between two settings by looking at one query. This lesson replaces looking with counting. 3,153 questions come with posts that people marked as duplicates, and that's an answer key made by humans.

## The mental model

~~~text
 question ─┬─▶ by meaning ──▶ ranked 100 ─┐
           │                              ├─ fuse by position ─▶ ranked 100
           └─▶ by words ────▶ ranked 100 ─┘                          │
                                                                     ▼
                 people's marks for this question ───────────▶ scores per question
                                                                     │
                                               average, and how sure we are of it
~~~

| Term | Meaning here |
|---|---|
| **Relevance judgement** | A person's mark saying this post answers this question |
| **found@100** | The share of a question's marked posts that are anywhere in the first 100 |
| **MRR@10** | Mean reciprocal rank: 1 if the first result is marked, 1/2 if the second is, and so on. 0 if none of ten are |
| **nDCG@10** | Rewards every marked post in the first ten, more for higher places, as a share of the best possible |
| **Reciprocal rank fusion (RRF)** | Give each post 1 ÷ (60 + its place) from each list, and add them up |
| **Bootstrap** | Redraw the questions at random many times, to see how much the average depends on which ones you happened to have |

Why fuse **places** and not scores? A cosine similarity runs up to 1, and nearly everything falls between 0.6 and 0.9. A BM25 score has no upper limit, and depends on how many words the question has. Adding them means nothing. A place means the same thing in both lists.

## The pattern

**Choose on one half, report on the other.** Every time you try a setting and keep the best, you fit it a little to the questions you tried it on. Try enough settings and one wins by luck. So make your choices on half the questions, and use the other half once, for the number you tell people.

## Build it

### Step 1: Fuse and score by hand

By meaning, the first three posts are 7, 1, 2. By words, they're 8, 1, 3. People marked only post 1.

1. Which post is first after fusion?
2. What's the reciprocal rank before and after?

<details>
<summary>Answer</summary>

1. Post 1 gets 1/62 from each list, 0.0323 in total. Posts 7 and 8 each get 1/61 from one list, 0.0164. **Post 1 is first**: two lists agreeing that it's quite good beats one list saying it's best.
2. Before, post 1 is second in both, so 0.5. After, 1.0.

</details>

### Step 2: Write the measures

Create `vsearch/src/judge.rs`:

<!-- file: vsearch/src/judge.rs -->
~~~rust
use std::collections::HashMap;

use crate::{flat::Hit, rng::Rng};

/// Merge ranked lists by reciprocal rank fusion. Only positions count, so lists
/// whose scores mean different things can be combined.
pub fn fuse(lists: &[&[Hit]], k: usize) -> Vec<Hit> {
    const SOFTEN: f32 = 60.0;
    let mut scores: HashMap<u32, f32> = HashMap::new();
    for list in lists {
        for (place, hit) in list.iter().enumerate() {
            *scores.entry(hit.id).or_default() += 1.0 / (SOFTEN + 1.0 + place as f32);
        }
    }
    let mut merged: Vec<Hit> = scores
        .into_iter()
        .map(|(id, score)| Hit { id, score })
        .collect();
    merged.sort();
    merged.truncate(k);
    merged
}

/// How well one answer's first ten match what people marked as relevant.
/// 1.0 means every place that could hold a relevant post does.
pub fn ndcg(answer: &[Hit], relevant: &[u32]) -> f64 {
    let worth = |place: usize| 1.0 / (place as f64 + 2.0).log2();
    let got: f64 = answer
        .iter()
        .take(10)
        .enumerate()
        .filter(|(_, hit)| relevant.contains(&hit.id))
        .map(|(place, _)| worth(place))
        .sum();
    let best: f64 = (0..relevant.len().min(10)).map(worth).sum();
    if best == 0.0 { 0.0 } else { got / best }
}

/// 1 for a relevant post in first place, 1/2 for second, and so on up to ten.
pub fn reciprocal_rank(answer: &[Hit], relevant: &[u32]) -> f64 {
    let place = answer
        .iter()
        .take(10)
        .position(|hit| relevant.contains(&hit.id));
    place.map_or(0.0, |p| 1.0 / (p as f64 + 1.0))
}

/// The share of the relevant posts that are anywhere in the answer.
pub fn found(answer: &[Hit], relevant: &[u32]) -> f64 {
    let hits = answer.iter().filter(|h| relevant.contains(&h.id)).count();
    hits as f64 / relevant.len().max(1) as f64
}

pub fn mean(values: &[f64]) -> f64 {
    values.iter().sum::<f64>() / values.len().max(1) as f64
}

/// The average gain of `new` over `old`, query by query, and a range that holds
/// the middle 95% of the gains found by drawing the queries again at random.
pub fn gain(new: &[f64], old: &[f64], draws: usize) -> (f64, f64, f64) {
    let gains: Vec<f64> = new.iter().zip(old).map(|(n, o)| n - o).collect();
    let mut rng = Rng::new(1);
    let mut means: Vec<f64> = (0..draws)
        .map(|_| {
            let sum: f64 = (0..gains.len())
                .map(|_| gains[rng.next_u64() as usize % gains.len()])
                .sum();
            sum / gains.len() as f64
        })
        .collect();
    means.sort_by(f64::total_cmp);
    (
        mean(&gains),
        means[draws * 25 / 1000],
        means[draws * 975 / 1000],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(ids: &[u32]) -> Vec<Hit> {
        ids.iter().map(|&id| Hit { id, score: 0.0 }).collect()
    }

    #[test]
    fn agreement_beats_one_good_place() {
        let merged = fuse(&[&list(&[7, 1, 2]), &list(&[8, 1, 3])], 10);
        assert_eq!(merged[0].id, 1, "second in both lists");
        assert_eq!(
            (merged[1].id, merged[2].id),
            (7, 8),
            "a tie: lower id first"
        );
        assert_eq!(merged.len(), 5);
    }

    #[test]
    fn measures_match_values_worked_out_by_hand() {
        let answer = list(&[4, 9, 5]);
        // Relevant posts in places 1 and 3, out of three that exist.
        let want = (1.0 + 0.5) / (1.0 + 1.0 / 3f64.log2() + 0.5);
        assert!((ndcg(&answer, &[4, 5, 6]) - want).abs() < 1e-12);
        assert_eq!(ndcg(&list(&[4, 5, 6]), &[6, 4, 5]), 1.0);
        assert_eq!(reciprocal_rank(&answer, &[9]), 0.5);
        assert_eq!(found(&answer, &[4, 5, 6, 7]), 0.5);
        assert_eq!(ndcg(&answer, &[1]), 0.0);
    }

    #[test]
    fn a_real_gain_is_told_apart_from_noise() {
        let mut rng = Rng::new(4);
        let old: Vec<f64> = (0..1000).map(|_| rng.unit()).collect();
        let better: Vec<f64> = old.iter().map(|o| o + 0.02 * rng.unit()).collect();
        let shuffled: Vec<f64> = old
            .iter()
            .map(|o| o + 0.2 * f64::from(rng.normal()))
            .collect();
        let (_, low, _) = gain(&better, &old, 1000);
        assert!(low > 0.0, "a small gain on every query is real");
        let (_, low, high) = gain(&shuffled, &old, 1000);
        assert!(low < 0.0 && high > 0.0, "noise alone isn't");
    }
}
~~~

`gain` compares two methods **question by question**. Some questions are easy for every method and some are impossible, and that spread is much bigger than any difference between methods. Subtracting per question removes it. Then it draws the questions again, 2,000 times, with repeats, and works out the average gain each time. If the middle 95% of those averages includes zero, the gain could be down to which questions you had.

Update `vsearch/src/lib.rs`:

<!-- file: vsearch/src/lib.rs -->
~~~rust
pub mod bytes;
pub mod distance;
pub mod flat;
pub mod hnsw;
pub mod judge;
pub mod posts;
pub mod product;
pub mod rng;
pub mod vectors;
pub mod words;
~~~

In `vsearch/src/bin/vs.rs`, add a command that runs all the methods over half the questions:

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    hnsw::{Full, Hnsw, Near, Params, Scratch},
    posts::{Post, read_posts, read_questions},
~~~

Replace it with:

~~~rust
    hnsw::{Full, Hnsw, Near, Params, Scratch},
    judge::{found, fuse, gain, mean, ndcg, reciprocal_rank},
    posts::{Post, read_posts, read_questions},
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
  vs shrink DATA_DIR                    recall, speed and size of compressed vectors
  vs words DATA_DIR [WORDS]             keyword index: its size and speed, or a search";
~~~

Replace it with:

~~~rust
  vs shrink DATA_DIR                    recall, speed and size of compressed vectors
  vs words DATA_DIR [WORDS]             keyword index: its size and speed, or a search
  vs judge DATA_DIR GRAPH even|odd      score each search against people's judgements";
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        ["curve", data, graph, "bytes"] => curve(Path::new(data), Path::new(graph), true),
        ["words", data] => words_bench(Path::new(data)),
~~~

Replace it with:

~~~rust
        ["curve", data, graph, "bytes"] => curve(Path::new(data), Path::new(graph), true),
        ["judge", data, graph, half @ ("even" | "odd")] => {
            judge(Path::new(data), Path::new(graph), *half == "odd")
        }
        ["words", data] => words_bench(Path::new(data)),
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust

fn index_words(data: &Path) -> Result<(Vec<Post>, Words), Box<dyn Error>> {
    let vectors = Vectors::read(&data.join("docs.vec"))?.len();
~~~

Replace it with:

~~~rust

/// A title is worth `titles` copies of itself; the body counts once.
fn index_words(data: &Path, titles: usize) -> Result<(Vec<Post>, Words), Box<dyn Error>> {
    let vectors = Vectors::read(&data.join("docs.vec"))?.len();
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    for post in &posts {
        index.insert(&format!("{} {}", post.title, post.text));
    }
~~~

Replace it with:

~~~rust
    for post in &posts {
        let title = format!("{} ", post.title).repeat(titles);
        index.insert(&(title + &post.text));
    }
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
fn words_search(data: &Path, query: &str) -> Result<(), Box<dyn Error>> {
    let (posts, index) = index_words(data)?;
    for word in vsearch::words::words(query) {
~~~

Replace it with:

~~~rust
fn words_search(data: &Path, query: &str) -> Result<(), Box<dyn Error>> {
    let (posts, index) = index_words(data, 1)?;
    for word in vsearch::words::words(query) {
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
    let start = Instant::now();
    let (posts, index) = index_words(data)?;
    let seconds = start.elapsed().as_secs_f64();
~~~

Replace it with:

~~~rust
    let start = Instant::now();
    let (posts, index) = index_words(data, 1)?;
    let seconds = start.elapsed().as_secs_f64();
~~~

<!-- edit: vsearch/src/bin/vs.rs -->
~~~rust
        tally.read / questions.len()
    );
    Ok(())
}
~~~

Replace it with:

~~~rust
        tally.read / questions.len()
    );
    Ok(())
}

/// Answers from one method, best 100 for each question.
type Answers = Vec<Vec<Hit>>;

/// Run `search` for each question, shared out between threads.
fn each(count: usize, search: impl Fn(usize) -> Vec<Hit> + Sync) -> Answers {
    let mut answers = vec![Vec::new(); count];
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get());
    let share = count.div_ceil(threads).max(1);
    std::thread::scope(|s| {
        for (t, chunk) in answers.chunks_mut(share).enumerate() {
            let search = &search;
            s.spawn(move || {
                for (i, answer) in chunk.iter_mut().enumerate() {
                    *answer = search(t * share + i);
                }
            });
        }
    });
    answers
}

fn judge(data: &Path, graph: &Path, odd: bool) -> Result<(), Box<dyn Error>> {
    let docs = Vectors::read(&data.join("docs.vec"))?;
    let vectors = Vectors::read(&data.join("queries.vec"))?;
    let graph = Hnsw::load(graph, &docs)?;
    let (_, plain) = index_words(data, 1)?;
    let (_, titled) = index_words(data, 3)?;
    let questions = read_questions(&data.join("queries.jsonl"))?;
    // Questions come in forum order, so taking every other one halves each forum.
    let rows: Vec<usize> = (usize::from(odd)..questions.len()).step_by(2).collect();

    let meaning = each(rows.len(), |i| {
        let full = Full {
            vectors: &docs,
            query: vectors.row(rows[i]),
        };
        graph.search(&full, 100, 100, &mut Scratch::default())
    });
    let by_words = |index: &Words| {
        each(rows.len(), |i| {
            index.search(&questions[rows[i]].text, 100, &mut Tally::default())
        })
    };
    let (plain, titled) = (by_words(&plain), by_words(&titled));
    let both = |words: &Answers| each(rows.len(), |i| fuse(&[&meaning[i], &words[i]], 100));
    let (both_plain, both_titled) = (both(&plain), both(&titled));

    let score = |answers: &Answers, measure: fn(&[Hit], &[u32]) -> f64| -> Vec<f64> {
        let pairs = answers.iter().zip(&rows);
        pairs
            .map(|(a, &row)| measure(a, &questions[row].relevant))
            .collect()
    };
    let baseline = score(&meaning, ndcg);
    println!("{} questions", rows.len());
    println!("                   nDCG@10  MRR@10  found@100   nDCG gain over meaning");
    for (name, answers) in [
        ("meaning", &meaning),
        ("words", &plain),
        ("words, title x3", &titled),
        ("both", &both_plain),
        ("both, title x3", &both_titled),
    ] {
        let quality = score(answers, ndcg);
        let (average, low, high) = gain(&quality, &baseline, 2000);
        println!(
            "{name:<17}  {:>7.4} {:>7.4}  {:>9.4}   {average:+.4} ({low:+.4} to {high:+.4})",
            mean(&quality),
            mean(&score(answers, reciprocal_rank)),
            mean(&score(answers, found)),
        );
    }
    let ranks = |a: &Answers| -> Vec<bool> {
        let rank = score(a, reciprocal_rank);
        rank.iter().map(|&r| r > 0.0).collect()
    };
    let pairs: Vec<(bool, bool)> = ranks(&meaning).into_iter().zip(ranks(&plain)).collect();
    let count = |m, w| pairs.iter().filter(|&&p| p == (m, w)).count();
    println!(
        "a relevant post in the first ten: found by both {}, only by meaning {}, only by words {}, by neither {}",
        count(true, true),
        count(true, false),
        count(false, true),
        count(false, false)
    );
    Ok(())
}
~~~

It also tries counting each title three times in the keyword index, because a word in the title should say more about a post than one in the body.

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml --lib judge
~~~

<!-- run: cargo test --locked --manifest-path vsearch/Cargo.toml --lib judge -->

### Step 3: Choose on the even half

Before you run it, predict the order of the three: meaning, words, and both.

~~~bash
cargo build --release --locked --manifest-path vsearch/Cargo.toml --bin vs
VS=$(find vsearch/target/release -maxdepth 1 -name vs)
$VS judge data data/m16-ef100.graph even
~~~

~~~text
1577 questions
                   nDCG@10  MRR@10  found@100   nDCG gain over meaning
meaning             0.3067  0.3068     0.6453   +0.0000 (+0.0000 to +0.0000)
words               0.2949  0.2988     0.5566   -0.0118 (-0.0340 to +0.0094)
words, title x3     0.3056  0.3078     0.5703   -0.0010 (-0.0228 to +0.0195)
both                0.3152  0.3075     0.7053   +0.0086 (-0.0058 to +0.0221)
both, title x3      0.3136  0.3052     0.7079   +0.0070 (-0.0069 to +0.0196)
a relevant post in the first ten: found by both 451, only by meaning 305, only by words 211, by neither 610
~~~

Take it a column at a time:

- **nDCG: words and meaning are level.** A formula from the 1990s and a neural network score 0.295 and 0.307, and the range of the difference runs from −0.034 to +0.009. That range includes zero, so you can't say from this which is better.
- **Counting titles three times** helps words on their own (0.306 against 0.295), and doesn't help the combination.
- **found@100 is where fusion pays.** Together they bring 70.5% of the marked posts into the first hundred, against 64.5% and 55.7% alone.

So choose **both, with plain titles**. It has the highest nDCG of the five, and there's nothing extra to explain. Write the choice down before the next step.

### Step 4: Report on the odd half

~~~bash
$VS judge data data/m16-ef100.graph odd
~~~

~~~text
1576 questions
                   nDCG@10  MRR@10  found@100   nDCG gain over meaning
meaning             0.3123  0.3038     0.6640   +0.0000 (+0.0000 to +0.0000)
words               0.3132  0.3161     0.5648   +0.0009 (-0.0210 to +0.0228)
words, title x3     0.3201  0.3205     0.5738   +0.0078 (-0.0141 to +0.0286)
both                0.3262  0.3106     0.7240   +0.0139 (-0.0004 to +0.0280)
both, title x3      0.3203  0.3066     0.7255   +0.0080 (-0.0057 to +0.0215)
a relevant post in the first ten: found by both 462, only by meaning 318, only by words 223, by neither 573
~~~

This is what an honest report looks like:

> On 1,576 questions not used for choosing, fusing both searches brought 72.4% of the marked duplicates into the first hundred, up from 66.4% for meaning alone. Ranking quality in the first ten was 0.326 against 0.312, a gain of 0.014, but the 95% range (−0.0004 to +0.028) just includes zero, so we don't claim it.

The coverage gain is about 6 points in both halves. The ranking gain is small, and one of these halves can't prove it. (All 3,153 questions together put it at +0.011, with a range from +0.001 to +0.021: probably real, and certainly small.)

MRR backs that up: how high the *first* marked post comes hardly moves, and on the odd half words alone do slightly better.

That tells you what fusion is *for* here. It isn't a much better top ten. It's a better hundred to hand to something slower and more careful, such as a model that reads each post beside the question.

### Step 5: See why it works

The last line of each run counts the questions where a marked post reached the first ten. From the odd half:

| Found by | Questions |
|---|---|
| Both | 462 |
| Only meaning | 318 |
| Only words | 223 |
| Neither | 573 |

Two searches with nearly equal scores are right about **different questions**. More than half of the ones either gets right are missed by the other. If they'd failed on the same questions, fusing them would have been pointless however good each one was. When you combine systems, how different their mistakes are matters as much as how good they are.

And 573 questions, over a third, get no marked post in the first ten from either. Some of those are real failures. Others aren't: people marked the duplicates they noticed, not every post that would have helped. An unmarked post counts as wrong here even if it's perfect. So use these scores to compare methods, not as the share of people who'd be happy.

### Step 6: Settle lesson 06's question

Which did you choose, `B` = 0.75 or 0? Set it to `0.0` once more, rebuild, and judge the even half:

~~~bash
$VS judge data data/m16-ef100.graph even | grep '^words '
~~~

| Keyword search | nDCG@10 | found@100 |
|---|---|---|
| As built | 0.2949 | 0.5566 |
| No length normalisation (`B` = 0) | 0.2150 | 0.4613 |
| No rarity (`rarity` = 1) | 0.2523 | 0.4337 |

Turning length off costs more than a quarter of the quality, more than turning rarity off. Yet the battery query looked fine without it, perhaps better. One query you happened to think of is one draw out of thousands. If you kept the note from lesson 06, compare it with this table.

Put `B` back.

### Step 7: Ask what approximation costs

The graph isn't exact. Does the 1% of neighbours it misses matter to people? Over all 3,153 questions, exact search by meaning scores 0.3118 and the graph with `ef` 100 scores 0.3095. The difference is 0.0023, with a range from 0.0010 to 0.0039.

That range *doesn't* include zero, so the loss is real. It's also tiny: a fifth of what fusion gains, and nobody would see it. **"Real" and "worth caring about" are different questions.** The bootstrap answers only the first.

## Check it

~~~bash
cargo test --locked --manifest-path vsearch/Cargo.toml
cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings
~~~

<!-- run: cargo clippy --locked --manifest-path vsearch/Cargo.toml --all-targets -- -D warnings -->

All 20 tests pass, and both halves give the lesson's figures. Nothing in them is random from run to run.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| nDCG above 1 | The best possible score is worked out over fewer posts than the answer can match |
| Fusion scores below both of its inputs | Places are counted from the wrong end, or the lists aren't sorted best first |
| Results differ between runs | `fuse` collects from a `HashMap`, whose order changes. The sort must break ties by post number |
| Every method scores near zero | `relevant` holds the forum's own post IDs, not the row numbers. Run `corpus/fetch.py` again |

Next: [Filter without starving a tenant](08-filter-without-starving-a-tenant.md).
