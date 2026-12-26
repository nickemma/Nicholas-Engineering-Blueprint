# Tenancy and abuse control · Extended review

More questions on this module, beyond the [self-check](self-check.md). Answer from memory, then check yourself against the lessons. Write each "predict" answer before running anything.

## Questions

### Lesson 01: Issue a tenant access token

1. What is a JWT made of? What can anyone holding one read, and what can they do with it?
2. Why does an asymmetric signature suit an API that many services verify? What would a shared HMAC secret allow each of them to do?

### Lesson 02: Verify the token at the API boundary

3. List the checks in `Verify`, in order, and the forged or wrong token each one stops.
4. Predict: you remove the audience check. Which row of `TestTokenBoundary` fails, with what message, and what could an attacker now do?
5. Why did removing the algorithm pin not let `alg: none` through, and why keep the pin anyway?

### Lesson 03: Rotate signing keys with overlap

6. How does a rotation proceed without refusing any valid token? Name the two waiting periods and what sets each one's length.
7. A key leaks. What do you do first, and which valid tokens are refused as a result?

### Lesson 04: Scope PostgreSQL to the tenant

8. Predict: the API connects as `postgres`. Which `TestLive` check fails first, with what message? Which would pass?
9. The runtime role has `SELECT` and `INSERT`. Which statement in lesson 04's session was refused by grants rather than by the policy?

### Lesson 05: Authorize routes and budget each tenant

10. Why is `404` the right answer for another tenant's job, and `403` the right answer for a reader's create?
11. Why does the limiter charge only requests that passed authentication and authorization?

### Lesson 06: Share a bucket across API instances

12. Explain a token bucket without a timer: how is the refill computed? Why does the Redis version run as one Lua script?
13. Predict: two instances use prefixes `v1:` and `v2:`. How many of 16 simultaneous reads are admitted with a burst of 2?

### Lessons 07 and 08: Run and verify

14. List every place this service could take a tenant from, and show that only one of them is ever used.
15. Why does the gate's negative control count as a pass when its test fails?

## Evidence worksheet

Fill this in as you go, with evidence: commands and their output, test names, captures. Keep your filled-in copy in your own repository.

### Explain it

| Lesson | Question | My answer | Evidence |
|---|---|---|---|
| 01 | Why does the token request's body never decide the tenant? | | |
| 02 | Which forged tokens were stopped by the pinned algorithm, and which by your own checks after the library's? | | |
| 03 | What happened when the verifier wasn't refreshed before activation? | | |
| 04 | Why did a query with no `WHERE` return only one tenant's rows, and none without a tenant? | | |
| 05 | Why does an unauthenticated request never spend a tenant's budget? | | |
| 06 | Why is the quota store's failure answered with `503`, and what's the trade-off? | | |
| 08 | Why did only `database_policy` catch the session-level `set_config`? | | |

### When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

**1.** The Redis that holds the quotas hangs, on your busiest day. Every protected request now gets a `503` after 300 ms. Sales says: "Then let everyone through!" What do you suggest?

<details>
<summary>One good answer</summary>

Both extremes hurt. With `503`, a helper has taken down the whole product. Without quotas, one tenant can take all the capacity, on the very day when it's short.

There's something in between, and you've built it: the local bucket of each instance. With four instances, give each one a quarter of the allowance. It's rough, because the requests of a tenant don't spread evenly. Forget the quarter, and each tenant gets four times as much. In the [evidence](evidence/README.md), two instances with separate buckets let 4 of 16 requests through where 2 were allowed. And decide it for each route: for creating expensive jobs, refusing may still be right. [lesson 05](lessons/05-authorize-routes-and-budget-each-tenant.md) for the local bucket, [lesson 06](lessons/06-share-a-bucket-across-api-instances.md) for the shared one.

</details>

**2.** A team asks for tokens that live 24 hours and not five minutes, "to take load off the issuer". What do you tell them?

<details>
<summary>One good answer</summary>

That the lifetime is the answer to three questions, and load is the smallest of them. How long can somebody use a stolen token? How long does a person who has left still get in? And how long must the old key stay published when you rotate? All three go from five minutes to a day. Your database doesn't look at each token again, that's the point of tokens, so nothing else stops them earlier.

If the issuer really is too busy, measure how much of it is needless: clients that fetch a new token for each request, and don't keep it until shortly before it expires. [lesson 03](lessons/03-rotate-signing-keys-with-overlap.md) for rotation, [lesson 02](lessons/02-verify-the-token-at-the-api.md) for what the API checks.

</details>

### Evidence checklist

| Claim | Command, test or capture | Result |
|---|---|---|
| A token for another audience refused; the test that fails without the check | | |
| A rotation: old and new tokens both accepted during the overlap, the old one refused after retirement | | |
| A reader refused a create with `403` | | |
| Another tenant's job: `404` from the API; invisible to the runtime role with no `WHERE` | | |
| A reused connection carries no tenant into the next transaction | | |
| Two instances admit one burst between them; local buckets admit double | | |

### Rebuild from memory

- What I rebuilt without help:
- What I had to look up:
- How my design differs from the lessons, and why:
- What is still unclear:
