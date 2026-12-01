# Caching · Self-check

Answer from memory, then check yourself against the lessons.

## Per lesson

### 01 Keep job status in PostgreSQL

1. What does PostgreSQL own here, and why does each job need a revision as well as a state?
2. Why must `Save` compute the new revision inside one statement?

### 02 Add cache-aside reads and invalidation

3. What should the application do on a Redis hit, a miss, and a timeout?
4. Why delete the copy after the database commit? Draw an interleaving where a delayed fill still stores an earlier revision.
5. When does the TTL start, and which stale interval does it bound?

### 03 Collapse concurrent misses with singleflight

6. Why check the cache again inside the shared load? What happens when two *different* keys miss at once?
7. What happens to the other waiters when the first caller cancels? Which deadline bounds the load?

### 04 Measure expiry and Redis failure

8. Why did a read during a Redis pause take about three cache timeouts?
9. Why does a cache timeout leave a committed write successful, and how do you find out that invalidation failed?
10. What can happen to PostgreSQL's load when Redis stalls across many replicas at once?

## From memory

Draw the healthy and the paused Redis read paths. Predict the number of PostgreSQL reads for a cold read, a warm read, and 32 overlapping misses in one process. Run the gate and compare.

## After the extensions

If you did [Extend what you built](exercises.md#extend-what-you-built), answer these out loud or in writing, as you would to a reviewer:

1. Which decision in your extension would you defend, and what alternative did you reject?
2. What was the hardest bug, and how did you find it?
3. How do you know it works? Name the test or captured run that would fail if someone broke it tomorrow.

For more questions and a place to record your evidence, use the [extended review](extended-review.md).
