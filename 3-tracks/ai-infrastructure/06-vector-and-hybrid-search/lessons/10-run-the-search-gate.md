# 10 Run the search gate

> AI infrastructure track: Vector and hybrid search · Time: ~2 h · Builds on: 09

## The problem

Nine lessons built nine pieces, and each was checked on the day it was written. Since then, later lessons have edited earlier files. `Allowed` was rewritten in lesson 09, `rescore` in lesson 08, `search` in `words.rs` twice. Does everything still work, together, from a clean start?

And a second question: would your tests notice if it didn't?

## The mental model

~~~text
 your workspace ──▶ formatting, Clippy, 31 Rust tests, 5 Python tests    does each part work?
                ──▶ a made-up collection through every command            do they work together?
                ──▶ 100 kills                                            does it keep its promises?
                ──▶ 10 copies, one bug in each ──▶ must FAIL             would you notice?
~~~

Each negative control puts back one bug that a lesson warned you about:

| Control | The bug it puts back | What must catch it |
|---|---|---|
| Nearest links only | Choosing neighbours by distance alone (lesson 03) | The test that every node can be reached |
| Graph of other vectors | Loading a graph without checking what it was built over (04) | The save and load test |
| Bytes cut, not rounded | Dropping the fraction when shrinking a number (05) | The error bound on byte scores |
| Post length ignored | BM25 that doesn't discount long posts (06) | BM25 worked out by hand |
| Raw scores added up | Fusing scores that mean different things (07) | The fusion test |
| Walk without a budget | A filtered walk that never gives up (08) | The limit on comparisons |
| Rarity per segment | Each segment counting only its own posts (09) | The split-index test |
| Any vector accepted | Storing a vector that isn't length 1 (05, 09) | The refusal test |
| Merged copy trusted | Not checking for changes made during a merge (09) | The merge test |
| Old files removed first | Deleting before the manifest is replaced (09) | The kills |

## The pattern

**Test the tests.** Passing tests show that the code does what they ask. Negative controls show that they ask the right things. Speed is printed for you to read, but it isn't part of the verdict: a number from your laptop can't pass or fail someone else's.

## Build it

### Step 1: Look at the made-up collection

The gate can't download 113 MB or wait for embeddings, so it makes up 24,000 posts with 64-number vectors. Before you run it, read `collection.py` in the module's `gate/` directory. Half of its 400 questions name a code that appears in one post, with a vector that points nowhere useful. The other half have a good vector and only common words.

Predict `found@100` for meaning, for words, and for both together.

<details>
<summary>Answer</summary>

About **0.5, 0.5 and 1.0**. Each search can answer one half and is lost on the other. Fusion has to keep what each one finds.

Real questions are never this clean. Lesson 07 measured a gain of 6 points, not 50. This collection isn't there to estimate quality. It's built so that a broken fusion can't hide.

</details>

### Step 2: Run the gate

From the workspace root:

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/06-vector-and-hybrid-search/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ai-infrastructure/06-vector-and-hybrid-search/gate/run.sh" "$PWD" -->

It takes about a minute. Here is a run with some of the tables cut:

~~~text
== corpus (Python)
.....
----------------------------------------------------------------------
Ran 5 tests in 1.177s

OK
== vsearch (Rust)

running 31 tests
...............................
test result: ok. 31 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 6.36s

== every search, on a made-up collection
24000 made-up posts, 400 questions
data/m16-ef100.graph: 2.1 s, 1153 compared per insert, 2.1 MB, 24000 of 24000 reachable
  ef  recall@10  compared   p50 us   p99 us  ns/compared
  10     0.6568       274       19       59           79
  20     0.7368       400       25       64           67
  40     0.8142       607       44      105           79
  80     0.8927       968       88      216           98
 160     0.9460      1687      167      382          103
 320     0.9827      3321      318      767          102
200 questions
                   nDCG@10  MRR@10  found@100   nDCG gain over meaning
meaning             0.5000  0.5000     0.5000   +0.0000 (+0.0000 to +0.0000)
words               0.5000  0.5000     0.5000   +0.0000 (-0.1400 to +0.1400)
words, title x3     0.5000  0.5000     0.5000   +0.0000 (-0.1400 to +0.1400)
both                0.6940  0.5868     1.0000   +0.1940 (+0.1084 to +0.2817)
both, title x3      0.6940  0.5868     1.0000   +0.1940 (+0.1084 to +0.2817)
a relevant post in the first ten: found by both 0, only by meaning 100, only by words 100, by neither 0
…
                            results  recall@10  compared   p50 us   max us
unix, its own questions: 11987 posts
  filter after                 10.0     0.8667      1015       95      252
  filtered walk                10.0     0.9222      1509      128      277
  exact                        10.0     1.0000     11987      295      809
  walk or exact                10.0     0.9222      1509      110      643
…
0.05% at random: 11 posts
  filter after                  0.1     0.0100      1265      160      207
  filtered walk                10.0     1.0000     24057    10705    11232
  exact                        10.0     1.0000        11        0        1
  walk or exact                10.0     1.0000        11        0        1
23400 posts in 3.5 s
segments: [10000, 10000, 3400]
opened in 0.4 s
segments: [10000, 10000, 3400]
nothing else       2000 searches: p50  0.63 ms, p99   1.42 ms, max   10.1 ms
285 writes/s
while writing     13644 searches: p50  0.71 ms, p99   1.75 ms, max    4.8 ms
merged in 2.3 s
while merging      3349 searches: p50  0.70 ms, p99   1.61 ms, max    3.3 ms
segments: [20000, 6258]
after the merge    2000 searches: p50  0.42 ms, p99   1.04 ms, max    2.1 ms
== negative controls
negative control: nearest links only -> every node can be reached
negative control: graph of other vectors -> a_saved_graph_gives
negative control: bytes cut, not rounded -> gap
negative control: post length ignored -> Hit {
negative control: rarity per segment -> splitting_the_posts
negative control: raw scores added up -> a tie: lower id first
negative control: walk without a budget -> every_tenant_gets
negative control: any vector accepted -> x 20
negative control: merged copy trusted -> a_change_made_during
negative control: old files removed first -> No such file
== kills
100 kills, 6640 changes, 208 posts: nothing lost
a write was kept but not yet confirmed: 90 times
a merge finished before the kill: 58 times
a seal or merge was left unfinished: 83 times
a record was cut short: 0 times
search gate: pass
~~~

The last line must be `search gate: pass`.

### Step 3: Read what it decided on

Most of what it prints is for you. The verdict rests on a few things:

- **Recall** at `ef` = 320 must be at least 0.95. Half the questions point nowhere, and those are the hardest for a graph, so recall at 80 is lower than on the real corpus.
- **Fusion** must find over 95% of the answers in both halves, while each search alone finds under 60%.
- **"Walk or exact"** must return 10 results for all seven allowed sets, with recall of at least 0.85.
- **The merge** must leave one sealed segment and the active one.
- **The kills** must lose nothing. They must also have finished a merge *and* interrupted one, because lesson 09 showed what a crash test that hits neither is worth.

### Step 4: Weaken a test on purpose

Your code is right, so the gate passes. Now see what the controls are for. In the tests of `vsearch/src/store.rs`, find `vectors_that_would_break_the_ranking_are_refused` and delete its `for change in …` loop. That's the kind of thing that happens in a hurried clean-up. Nothing is broken, and all 31 tests still pass. Run the gate again:

~~~text
negative control: raw scores added up -> a tie: lower id first
negative control: walk without a budget -> every_tenant_gets

running 1 test
.
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 30 filtered out; finished in 0.02s

gate: the any vector accepted control passed; it must fail
~~~

With the loop gone, nobody would notice if the store started accepting vectors of any length. No ordinary test run would have told you. Put the loop back.

### Step 5: Write down what this doesn't show

Before you go on, write four or five sentences in your notes on what the gate does **not** prove. Then compare:

<details>
<summary>One answer</summary>

- **Durability.** Kills don't test `fsync`, as lesson 09 showed. Nothing here cuts the power.
- **Quality on real text.** The collection is made up. Lesson 07's numbers, on questions people judged, are the ones that count, and they cover four forums in English.
- **Embedding.** The gate never runs the model. Swapping it for another one would need every vector to be made again, and nothing here would notice if you forgot some.
- **Speed.** It's printed, never judged. A change that makes search ten times slower would pass.
- **More than one machine.** If this process stops, search stops. If the disk dies, everything is gone.

The [capstone](../../07-capstone-hybrid-search-engine/README.md) takes on the last one.

</details>

## Check it

`search gate: pass`, with ten `negative control:` lines above it.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `gate: expected the lesson's code in …` | Your code differs from the lesson's where a control makes its change. Make that line match, then run it again |
| `the … control passed; it must fail` | The test for that bug no longer catches it. Compare it with the lesson's version |
| `the … control failed without: …` | It failed for another reason, often a compile error. The output above says which |
| `cargo test --offline` can't find a crate | The first build didn't finish. Run the gate again with a network connection |
| `so this run proved little` | On a very slow disk, no merge finishes between kills. Run it again with nothing else using the disk |

You've finished the module. Try the [exercises](../exercises.md), then answer the [self-check](../self-check.md) from memory.
