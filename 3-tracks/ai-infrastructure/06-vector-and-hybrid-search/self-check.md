# Vector and hybrid search · Self-check

Write an answer before reopening the lessons.

1. Why does this module scale every vector to length 1? What does the dot product mean then, and what goes wrong if one post skips the step?
2. Exact search was no faster on 16 threads than on 4 until you changed the order of the work. What was the limit, and what did the change do about it?
3. A new node in the graph links to a *diverse* set of neighbours, not the nearest ones. Draw four posts where the nearest-only choice cuts the graph apart.
4. Recall@10 is 0.99, and one post can never be found by any question. How can both be true? Which other search found that post, and why?
5. Two settings reach recall 0.99 at `ef` = 80 and 0.97 at `ef` = 80. Why can't you say which is better yet? What would you compare?
6. A graph search makes about 1% of the comparisons of an exact scan. Why isn't it 100 times faster?
7. Bytes lose precision, yet the final top ten was the same. What repaired it, and what did that cost?
8. In BM25, what does each of the three parts reward or punish: the word's rarity, its count in the post, and the post's length?
9. Why does reciprocal rank fusion ignore the scores? Give an example where adding raw scores goes wrong.
10. You tried five variants on the same questions and one is best by 0.004 nDCG. What two things should you do before you believe it?
11. A tenant has 54 posts out of 119,961. What happens to each plan: filter after, filtered walk, exact? Why does the budget depend on the size of the allowed set?
12. Put these in order and defend each neighbouring pair: tell the client "saved", append to the log, add to memory, `fsync`.
13. Why does each log record have a separate checksum for its length?
14. A post is deleted while a merge is copying it. Trace what your store does, and what a client would see if the check in `install` were missing.
15. Your crash test passes 400 kills. Name two bugs it might still miss, and say how you'd find each.
16. One search thread runs without a pause, and writes drop below one a second. Nothing is deadlocked. What's happening, and what is the fix?

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** The collection grows from 120,000 posts to 1.2 million, on the same machine. The vectors no longer fit into memory. What do you do, and what will it cost in quality?

<details>
<summary>One good answer</summary>

Make them smaller first. With one byte for each number and not four, they take a quarter of the space. If you then compare the best 20 once more with the exact vectors, nothing was lost: recall was 1.0000 in the [evidence](evidence/README.md), at a third of the time. The exact ones can stay on disk, because you only need 20 of them. If a quarter is still too much, product quantisation goes further, and there recall does drop. Measure how much, on your own questions.

Exact search over everything was limited by the speed of memory, so ten times the posts take ten times as long. The graph looks at about 1% of the posts, and that share gets smaller as they grow. And check your data for odd vectors before you compress: a single one that was too long spoiled the result for all others. [lesson 05](lessons/05-shrink-the-vectors.md), [lesson 02](lessons/02-search-every-vector.md) and [lesson 03](lessons/03-build-an-hnsw-graph.md)

</details>

**2.** You win 10,000 small customers with about 50 posts each. All of them search in the same index, filtered by customer. Your tests were done with a few big ones. What do you expect?

<details>
<summary>One good answer</summary>

Trouble, if you walk the graph and filter afterwards. The nearest posts belong to others, so the walk goes on and on. In the [evidence](evidence/README.md), a customer with 54 posts made it compare 120,035 vectors, more than the whole collection has, to find what 54 comparisons would have found.

For small customers, just read their posts: no graph, exact results, and quicker. For big ones the graph wins. The border between them is a number that you measure. A budget helps where you can't know beforehand: start with the graph, and change over when it has cost more than reading would have. [lesson 08](lessons/08-filter-without-starving-a-tenant.md)

</details>

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
