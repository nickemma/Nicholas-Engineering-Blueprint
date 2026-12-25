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

Use the [lessons](README.md) and [reference evidence](evidence/README.md) to check your reasoning.
