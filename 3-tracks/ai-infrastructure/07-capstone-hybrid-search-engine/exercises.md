# Capstone: a hybrid search engine · Exercises

This page has three exercises, and none has solution code. They extend the engine you built, so work on a branch:

~~~bash
cd ~/switchyard-search-engine
git switch -c extend/search-engine
~~~

All of it is optional practice. The capstone is done when [the gate](gate/README.md) passes. Run the gate again when you finish an exercise: your changes must not break any check or let a negative control pass. The numbers come from the reference, on one laptop.

## Exercise 1: score words as if there were one index (about 4 hours)

1. **What you're doing:** closing a gap that lesson 02 measured and left open. Each shard works out how rare a word is from its own posts, so four shards put most answers in another order than one index does. The textbook fix asks every shard for its counts first, and then searches: two round trips. Do it in **one**.
2. **The finished result:**
   - Along with each post in `words`, a shard sends what its score was made of: how often the post has each word of the question, and how long it is. Once per answer, it also sends its counts: posts, words, and posts with each word.
   - The coordinator adds up the counts of all shards, works out BM25 again for the posts it received, and only then merges.
   - A way to turn it off, so that you can compare both in one sitting.
3. **A sample session.** `searchctl compare`, with one index as A and four shards as B:

   ~~~text
   each shard's own counts
   A      0.3345     4.08     8.80
   B      0.3352     3.54     7.66
   B - A: +0.0007 nDCG (-0.0013 to +0.0029)
   same ten in the same order: 19%, posts in common: 9.5 of 10
   counts of all shards
   A      0.3345     4.05     9.08
   B      0.3348     3.51     6.54
   B - A: +0.0003 nDCG (-0.0012 to +0.0018)
   same ten in the same order: 80%, posts in common: 9.8 of 10
   ~~~

4. **Done when:**
   1. At least three quarters of the answers have the same ten posts in the same order as one index.
   2. A test takes posts that are split over two shards very unevenly, and requires the scores you'd get from one index.
   3. Your note says why 20% of the answers still differ, though the word scores no longer do. (Which of the two searches is approximate?)
   4. Your note answers the question that matters: quality didn't move, so would you ship this? What would have to change about the *data* for your answer to change?
5. **The trap to know about:** the shard has already chosen its best 100 by its own counts before you score them again. A post that a shard ranked 101st can't come back. That's harmless with posts spread by hash. Say what would happen if one shard held a single tenant.
6. **Hints:** AI 06 lesson 06 for the formula, lesson 09 for `Stats`, which already adds up counts over segments. The order of the question's words is the same on every shard.

## Exercise 2: on both disks before "saved" (about 5 hours)

1. **What you're doing:** changing what "written" promises. In lesson 04 it means "on the leader's disk", so when that disk dies, the last moment's confirmed posts go with it. Make a leader wait until its copy has them too.
2. **The finished result:**
   - A leader started with an extra word, `both`, confirms a write only when its copy has it on disk. Without the word, nothing changes.
   - No new message from the copy to the leader. The one it already sends is enough: a copy that asks for a log "from byte 9,000" has the first 9,000.
   - The copy asks, and the leader holds the question until there's news, for up to a second. Otherwise each write would wait for the copy's next look, a tenth of a second.
   - A lab, `lab/losedisk.py`: write without a pause, kill the leader, **delete its directory**, make the copy the leader, and look for every confirmed post.
3. **A sample session,** 15 rounds of each, sealing after every 20 records so that much is going on:

   ~~~text
   leader only
   15 disks lost, 2145 changes confirmed: 545 confirmed posts gone, in 15 rounds
   a write took 15.3 ms, p99 101.2 ms
   both
   15 disks lost, 1020 changes confirmed: 0 confirmed posts gone, in 0 rounds
   a write took 30.6 ms, p99 227.7 ms
   ~~~

   And with no copy running:

   ~~~text
   the copy hasn't got it 503 2.010820
   ~~~

4. **Done when:**
   1. Your lab loses confirmed posts with the lesson's code in every round, and none with yours.
   2. The kill test and the chaos run still pass, with leaders started either way.
   3. Your note says what you paid. Writes take twice as long, and there's something worse: **now either machine can stop them.** The lesson's design loses data when one disk dies, and yours refuses writes when one process does. Which is right for a search engine whose posts also live in a database? And for that database?
5. **The trap to know about:** the first version of the reference's lab found 6 posts gone, in 5 of 15 rounds, *with* the fix. Nothing was lost. The last batch before the kill had never been confirmed, but had reached the copy, where it rightly replaced older versions of the same posts. Leave the unconfirmed batch out of the count, as lesson 06 does.
6. **Stretch goal:** when the copy has been away for 10 seconds, let the leader confirm on its own again, and say so in `/health`. Many databases offer this. Work out in which order two failures must now come for a confirmed post to be lost.
7. **Hints:** positions can be compared: a later log has a higher number, and more bytes in the same log is further. `tokio::sync::watch` has `wait_for`. Be careful with a copy that asks for a new log from byte 0. It may not have the end of the one before.

## Exercise 3: add a fifth shard while people search (about 8 hours)

1. **What you're doing:** removing the limit from lesson 02 that the number of shards can't change. With `hash % 4`, a fifth shard would send four posts out of five to a new home. Put a layer in between: a post belongs to one of 64 **buckets**, for good, and a small map says which shard has each bucket. Growing means moving a few buckets.
2. **The finished result:**
   - `bucket(id)` is `hash % 64`, and the map starts as `bucket % 4`. Check that this leaves every post exactly where it is now. Why does it?
   - `GET /posts?buckets=0,4,8` on a shard, which returns the live posts of those buckets, whole.
   - `POST /grow` on the coordinator, with the new shard's leader and copy. It takes about a fifth of the buckets, some from each shard, and for each group: holds up writes to it, copies its posts, changes the map, and lets the writes go on, to the new home. The old posts are deleted at the very end.
   - Searches never stop, and never miss a post.
3. **A sample session.** 100 searches a second and a steady stream of single writes, while the reference grew from four shards to five:

   ~~~text
   posts on each shard: [29991, 29990, 29990, 29990, 0]
   {'done': True} 26.8 s
     sent   p50 ms   p99 ms   p99.9 ms   max ms   failed   missing
     2500      6.5     56.4      149.3    179.7        0   map[]
   323 writes, median 21 ms, slowest 4945 ms
   posts on each shard: [24435, 24434, 24432, 24432, 22551] 120284
   written and not found: []
   ~~~

   The total is the 119,961 there were and the 323 that were written meanwhile. nDCG@10 was 0.3351 before and after.
4. **Done when:**
   1. The numbers add up as they do here: no post lost, none left in two places, and every search complete.
   2. Every post written during the move is found after it.
   3. A test grows a small cluster while a writer keeps changing the *same* few posts, and requires the last confirmed version of each. Look *while* it grows, not only at the end. The reference's first test looked at the end, and still passed with the locks taken out: the next write to each post had already covered up the lost one.
   4. Your note says what happens if the coordinator dies halfway. In the reference, the map is only in memory, so it would forget the move. What has to be saved, and at which moment?
5. **The trap to know about:** for a while, a post is in two places. A search that sees both must show it once. Worse, a search can ask the new shard *before* the post arrives and the old one *after* it was deleted, and see neither. So wait, between the last copy and the first delete, for longer than a search can take and longer than a copy may be behind.
6. **Stretch goal:** the slowest write waited 5 seconds, because its bucket was locked for the whole copy. Copy first without a lock, then lock and copy only what changed since. What do you need from the store to know what changed?
7. **Hints:** one `sync.RWMutex` for each bucket: a write takes it for reading, a move for writing. Take several in order, or two writes can wait for each other forever. 64 is a multiple of 4, and that's not an accident.
