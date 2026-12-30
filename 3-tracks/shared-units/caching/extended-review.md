# Caching · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 01: Keep job status in PostgreSQL

1. Draw the race that can still cache a stale value. What bounds how stale it gets?
2. Why can a finished job be cached for an hour, but a running job only for seconds?
3. Why does the cache key contain `v1`?

### Lesson 02: Add cache-aside reads and invalidation

4. Describe cache-aside reads and writes. Why delete on write instead of updating?

### Lesson 03: Collapse concurrent misses with singleflight

5. What is a stampede? Predict: 100 concurrent misses on one key, with and without singleflight. How many database reads?

### Lesson 04: Measure expiry and Redis failure

6. What does "fail open" mean for a cache? Why does each Redis call need its own short timeout?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 01 | Why does a write delete the cached copy instead of updating it? | | |
| 01 | Draw the race that still lets a stale value in, and say what bounds it | | |
| 01 | Why must a cache fail open, and what makes it fail fast? | | |
| 03 | What is a stampede, and how does singleflight stop it? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** Redis doesn't crash. It *hangs*, for an hour, on your busiest day. Normally 95% of reads come from it. What do your users and your database notice?

<details>
<summary>One good answer</summary>

Every read waits for the cache to time out before it asks PostgreSQL. In the [evidence](evidence/README.md), that was three timeouts of 125 ms, about 0.4 seconds for each read. And the database now gets all the reads and not one in twenty: twenty times as many.

So two things. Stop asking a cache that doesn't answer: after a few timeouts, skip it for some seconds, then try once. And find out *before* that day whether the database can carry the full load. If it can't, the cache isn't a convenience any more but a part that must not fail, and then it needs a copy of its own, or you have to refuse some requests. Singleflight helps for keys that many ask for, and not for the rest. [lesson 04](lessons/04-measure-expiry-and-redis-failure.md) and [lesson 03](lessons/03-collapse-concurrent-misses.md)

</details>

**2.** The TTL is five seconds. Now the product team says that a change must be visible everywhere within one second. You delete the cached copy after each write, so isn't that done already?

<details>
<summary>One good answer</summary>

Nearly always, and that's not what they asked for. If the delete fails, the old copy lives until its TTL ends. In the [evidence](evidence/README.md), a write during a pause of Redis was followed by the old revision for the rest of five seconds. So the TTL is your worst case, and the promise needs a TTL of one second.

That's cheaper than it sounds. A popular key is loaded once a second for each server, because singleflight joins the others. It's the rarely used keys that hardly profit from the cache any more. Or ask back: must *everyone* see it within a second, or only the one who made the change? They can read from the database. [lesson 02](lessons/02-add-cache-aside.md) and [lesson 04](lessons/04-measure-expiry-and-redis-failure.md)

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| The cache serves hits, survives Redis being stopped, and recovers | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
