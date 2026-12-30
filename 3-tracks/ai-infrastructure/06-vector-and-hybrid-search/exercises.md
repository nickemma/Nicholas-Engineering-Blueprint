# Vector and hybrid search · Exercises

This page has three exercises, and none has solution code. They extend the `vsearch` crate you built, so work on a branch:

~~~bash
git switch -c extend/vsearch
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes. Run the gate again when you finish an exercise: your changes must not break any check or let a negative control pass.

The numbers come from the reference run on the real corpus, on one laptop. Counts should match yours closely. Timings won't, so compare before and after in one session.

## Exercise 1: never lose a post (about 3 hours)

1. **What you're doing:** fixing the graph that lost post 948 in lesson 03. `link_back` drops a node's least useful links when its list is full, and nothing asks whether a dropped link was the only way to reach that post. Make sure it never drops the last one.
2. **The finished result:**
   - The graph knows how many layer 0 links lead to each node, and keeps that right through every insert.
   - When `link_back` would drop a node's last incoming link, it keeps it and gives up another link instead, one whose target has others.
   - A test that builds a crowd of similar vectors with a few loners among them, and requires every node to be reachable. It must fail on the lesson's code.
3. **A sample session.** Before and after, from `vs build data 16 100`:

   ~~~text
   before: 52.9 s, 1461 compared per insert, 11.2 MB, 119960 of 119961 reachable
   after:  48.0 s, 1461 compared per insert, 11.2 MB, 119961 of 119961 reachable
   ~~~

   The five seconds are drift between runs, not a gain: the comparisons are identical. Searching for post 948 with its own vector:

   ~~~text
   before, ef 1000: 28434 at 0.628
   after,  ef 10:   948 at 1.000
   ~~~

   `vs curve` shows the same recall at every `ef`, to four decimals. One post in 119,961 can't move it.
4. **Done when:**
   1. All 119,961 posts are reachable, and the recall curve hasn't got worse.
   2. Your test fails when you weaken the guard so that it lets the last link go.
   3. The test also counts incoming links from scratch and requires the same numbers you've been keeping.
   4. Your note says what happens if *every* link in a full list is somebody's last one. Decide on purpose. The reference goes one over the limit. An early version of it would have crashed.
5. **The trap to know about:** reachable doesn't mean found. In the reference, 5 of 5,999 sampled posts still weren't in the top ten for their own vector at `ef` = 80, with the guard and without it. The guard promises a road, not that a short walk will take it.
6. **Stretch goal:** two loners that link only to each other each have an incoming link, and nobody else can reach either. Build that case, then find a check that catches it. What would it cost on every insert?
7. **Hints:** lesson 03, step 7. `reachable` is the judge. A loaded graph needs the counts too, and they can be worked out from the links, so the file format doesn't have to change.

## Exercise 2: survive a wild number (about 2 hours)

1. **What you're doing:** defending `Bytes::encode` against the vector from lesson 05 that was 20 times too long. The scale comes from the largest number in the corpus. Take it from a high percentile instead, and let the few numbers above it be cut off at the edge.
2. **The finished result:**
   - `encode` picks its scale from a percentile of the numbers' sizes, without sorting all 46 million of them.
   - A table of recall for several percentiles, on the good corpus and on the damaged one.
   - A sentence that says which percentile you chose and why.
3. **A sample session.** The `bytes` row of `vs shrink`, from the reference, which looks at every 47th number:

   | Scale from | Corpus | No rescoring | 20 | 50 | 100 | 200 |
   |---|---|---|---|---|---|---|
   | The largest (lesson 05) | good | 0.9747 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
   | The largest (lesson 05) | damaged | 0.7117 | 0.8930 | 0.9839 | 0.9962 | 0.9994 |
   | 99.99% | good | 0.9753 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
   | 99.99% | damaged | 0.9718 | 0.9956 | 0.9965 | 0.9972 | 0.9972 |
   | 99.9% | good | 0.9354 | 0.9953 | 1.0000 | 1.0000 | 1.0000 |
   | 99% | good | 0.7759 | 0.9427 | 0.9921 | 0.9978 | 0.9997 |

   "High percentile" has to mean very high. Cutting off 1 number in 100 does nearly as much harm as the wild vector did, because the biggest numbers are the ones that decide a dot product.
4. **Done when:**
   1. On the damaged corpus, recall without rescoring is within 0.01 of the good corpus's.
   2. On the good corpus, rescoring 20 still gives 1.0000.
   3. Your note explains the damaged row at 99.99%. It stops at 0.9972, however many posts are rescored. Find out what's missing before you read the trap.
5. **The trap to know about:** the table's "truth" is exact search over the damaged corpus, and there post 500 comes **first for all 316 questions**. On the good corpus, it's in the top ten for one of them. So the bytes lose recall in the few cases where they *don't* return the bad post. Clamping protects everybody else's numbers. It doesn't stop a vector of the wrong length from winning. Only refusing it does, as lesson 09's `check` will.
6. **Stretch goal:** use a separate scale for each of the 384 positions. Work out how a query has to be scaled for the dot product to stay right, then measure whether it's worth it.
7. **Hints:** lesson 05, steps 2 and 8. `select_nth_unstable_by` finds one percentile without a full sort, and a sample is enough. Take care that the step you sample with isn't a divisor of 384, or you'll always read the same positions.

## Exercise 3: skip what can't matter (about 5 hours)

1. **What you're doing:** making keyword search stop reading lists that can't change the answer. In lesson 06, a query read 264,587 postings, most of them for words like "the". Once ten good posts are known, a post that contains only "the" and "is" has no chance, and there's no need to look at it.
2. **The finished result:**
   - Each list is divided into blocks of 128 postings. A block records where it ends, its last post, and enough to work out the **most** any posting in it could score.
   - A search that walks the lists side by side, post by post. It stops using a word to *find* posts once that word, together with all the weaker ones, can't lift a post into the top k. It still looks the word up for posts that another word found, jumping over whole blocks to get there.
   - The old search, kept under another name as the judge.
   - A test that runs both on hundreds of made-up queries, with and without a filter, for several k. It requires **exactly** the same answers, scores included.
3. **A sample session.** All 3,153 questions, with the answers compared one by one:

   ~~~text
   best  postings read      p50 ms    p99 ms
     10    264587 all         1.92      3.78
     10     49851 skip        0.36      1.95
    100    264587 all         1.95      3.80
    100    109362 skip        0.74      3.21
   ~~~

   A fifth of the reading and a fifth of the time for the top 10. The gain halves for the top 100, because the hundredth best score is easier to beat. Fusion uses 100, so that's the row your store would see.
4. **Done when:**
   1. Every one of the 3,153 answers is identical to the old search's, at k = 10 and at k = 100.
   2. The postings read fall by more than half at k = 10.
   3. All the lesson's tests pass, including the one that splits the posts over two indexes.
   4. Your note explains why the slowest queries gain much less than the typical one.
5. **The trap to know about:** it's tempting to store each block's best *finished* score. That score depends on the average post length, which changes with every post you add, and in a store with segments it depends on the others too. The reference's broken copy did this and lost the right answer: for one word, it returned a post scoring 5.32 when the best was 5.94. Store what the score is made from, such as the highest count and the shortest post, and work out the bound when you search.
6. **Stretch goal:** use the bounds of single blocks, not only of whole lists, to skip posts that the strongest words found. Measure how much more it saves on the slowest queries.
7. **Hints:** lesson 06, steps 2 to 4. The published idea is called MaxScore, and its block version Block-Max. Two details decide whether you get *exactly* the same answers. Equal scores are ordered by id, so skip a post only when its bound is strictly worse. And adding the same numbers in a different order can change the last digit, so add each post's parts in the question's order, and leave a little room in the bounds.

Compare your work with the [reference evidence](evidence/README.md) for the module itself.
