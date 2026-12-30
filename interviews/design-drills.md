# Trade-off drills

> After Core 07 · 15 minutes each · One decision, and then the situation changes

A design round is 45 minutes long, but it's decided in a few short moments: somebody asks "why not the other way?", or "and if that dies?". These drills practise only those moments.

**How to do one**

1. Read the situation. Take **10 minutes**, out loud: choose, name the option you didn't take, and give a number that supports your choice.
2. Open **the change**. Take **5 minutes**: what stays, what goes, and what does the user see?
3. Only then open **what a strong answer has**. Tick what you said without help. Then score yourself with the [scorecard](../system-design/scorecard.md).

Don't do them in order. Let [`draw.py`](README.md#draw-a-question) choose, so that you don't know the topic beforehand. For whole designs, use the [prompts by track](../system-design/README.md#tracks).

## Drill 1: one limit, many gateways

A customer may send 1,000 requests a second. They arrive at 20 gateways behind a load balancer, all in one region. Asking a shared Redis takes 0.5 ms. Where does the count live?

<details><summary>The change</summary>You open two more regions, and the customer's limit counts for all three together. The regions are 80 ms apart.</details>

<details><summary>What a strong answer has</summary>

- Both ends, with their price. A count in each gateway is free, but 50 a second for each is wrong as soon as the load balancer isn't fair. A central count is exact, but every request pays for it and depends on it.
- Something in between: each gateway takes a handful of tokens at a time from the shared count. Then the error is at most the tokens that are out, and you can say how many that is.
- What happens when Redis is gone. For protection against overload: let requests through, with a local limit. For something people pay for, perhaps not. And it says *who* decides that.
- After the change: 80 ms for each request is out of the question. Each region gets a share, and the shares move slowly to where the traffic is. For a while, the total can be too high, and the answer says by how much.
- What the customer sees: `429` with `Retry-After`.
</details>

**Built in:** [Tenancy and abuse control, lesson 05](../3-tracks/shared-units/tenancy-and-abuse-control/lessons/05-authorize-routes-and-budget-each-tenant.md). **Read:** [Rate limiting](../system-design/fundamentals/rate-limiting.md).

## Drill 2: the cache is why it works

Product pages get 50,000 reads a second. 98% are answered by four cache servers, and the rest by a database that can do 4,000 a second. Loading a page from it takes 40 ms. How long may a page stay in the cache, and what happens when a price changes?

<details><summary>The change</summary>One of the four cache servers dies at the busiest time of the day.</details>

<details><summary>What a strong answer has</summary>

- The normal load on the database: 2% of 50,000 is 1,000 a second. So there's room for four times that, and no more.
- The popular page: if one page gets 5,000 reads a second and expires, 200 requests ask the database for the same thing within 40 ms. Only one should load it, and the others wait or get the old one.
- For the price: delete the entry after the write, and keep a short lifetime as well, because a delete can get lost. It says how long a wrong price can be seen, and checks the price again at the checkout.
- After the change, the arithmetic: a quarter of the reads finds nothing, so about 12,500 a second go to the database, and it can do 4,000. **The cache isn't there for speed. It's holding up the site.**
- What helps: a limit on loads, old entries that are better than none, a second copy of the popular ones, and consistent hashing, so that only one quarter moves.
- How to bring the new, empty server back without the same thing happening again.
</details>

**Built in:** [Caching](../3-tracks/shared-units/caching/README.md). **Read:** [Caching](../system-design/fundamentals/caching.md).

## Drill 3: two of them think they're in charge

One of five workers has to send the invoices each night, and never two. They choose a leader with a lease of 10 seconds in a store that you can trust. How does the leader know that it still is the leader?

<details><summary>The change</summary>The leader's whole machine stood still for 15 seconds. It continues in the middle of a line, just before it writes to the storage.</details>

<details><summary>What a strong answer has</summary>

- The leader renews its lease well before it ends, and stops working *before* it runs out, by its own clock that only goes forward.
- That still isn't enough. Between looking at the lease and writing, any amount of time can pass. No check in the leader can close that gap.
- So the one who's written to has to check: every lease has a number that only grows, each write carries it, and the storage refuses a smaller one than it has seen.
- If the storage can't do that, such as an email provider: give each invoice a key, so that sending it twice has the effect of once, or say honestly that it can happen twice.
- The length of the lease is a trade: short means a quick replacement and more false alarms. It gives a number, and says what's worse for invoices.
</details>

**Built in:** [Core 07, lesson 09](../2-core/07-distributed-systems-fundamentals/lessons/09-fence-a-worker-that-outlives-its-lease.md). **Read:** [Consensus](../system-design/fundamentals/consensus.md).

## Drill 4: "I saved it, and it's gone"

A database has one primary and two replicas, which copy with a delay: usually 50 ms, on bad days 5 seconds. All reads go to the replicas. Users change their profile, the page loads again, and shows the old one. What do you change?

<details><summary>The change</summary>The primary dies. The replica that's furthest ahead is missing the last 300 ms.</details>

<details><summary>What a strong answer has</summary>

- It names the promise that's missing: *read your own writes*. Nobody asked that everybody sees everything at once.
- Two ways at least: send that user's reads to the primary for a while, or remember how far the write was and only ask a replica that has got there. And the price of each.
- Why not all reads from the primary: then the replicas are only for safety, and the primary carries everything.
- After the change: 300 ms of confirmed writes are gone. That was decided on the day you chose to copy with a delay, and not now.
- The other choice: the primary waits for one replica before it confirms. Each write then costs a round trip, and if you wait for *both*, one slow replica stops all writes.
- The old primary comes back with writes that nobody else has. It must not take any more, and somebody has to decide about those.
</details>

**Built in:** [Core 07](../2-core/07-distributed-systems-fundamentals/README.md). **Read:** [Replication](../system-design/fundamentals/replication.md), [Consistency](../system-design/fundamentals/consistency.md).

## Drill 5: half a million events a second

Devices send 500,000 events a second, about 400 bytes each. You keep them for seven days, with three copies. Nobody may lose an event after you've confirmed it. How do they get in, and how many partitions do you need if one can take 20 MB a second?

<details><summary>The change</summary>One customer sends 30% of everything, and their events must stay in order for each device.</details>

<details><summary>What a strong answer has</summary>

- The arithmetic, quickly: 200 MB a second, so 600 MB with all copies. 17 TB a day, and about 360 TB for seven days with three copies.
- At least 10 partitions for the bytes, and then more: for growth, for the loss of a machine, and for readers who have to catch up.
- When it confirms: after enough copies have it, and not when it has arrived. One flush to disk for each event is impossible, so many share one. It says what that adds in delay, such as 5 to 10 ms.
- What happens if the readers fall behind: it's written down, so they're late and nothing is lost. For seven days.
- After the change: partitions by customer put 60 MB a second on one. By device they spread out, and the order that was asked for stays. Reading one customer's events now means asking many partitions.
- One device can still be too much for a partition. Then that's the limit of the promise, and it needs its own quota.
</details>

**Built in:** [Event streams](../3-tracks/shared-units/event-streams/README.md). **Read:** [Partitioning](../system-design/fundamentals/partitioning.md), [Sharding decisions](../system-design/fundamentals/sharding.md).

## Drill 6: slow is worse than dead

Your service gets 2,000 requests a second. Each one asks a recommendations service, which usually takes 50 ms. You have 200 connections to it. Today it takes 2 seconds. What happens to *your* service, minute by minute?

<details><summary>The change</summary>The recommendations are quick again. Your service still isn't: the clients try each failed request twice more.</details>

<details><summary>What a strong answer has</summary>

- The arithmetic: at 50 ms, 100 requests are on their way at any moment. At 2 seconds it would be 4,000. 200 connections now do 100 requests a second, and 1,900 more arrive.
- So everything waits, also the requests that don't need recommendations, unless they have their own limit.
- A timeout that comes from what the user can wait for, and not the default of the library. After that, the page without recommendations. That's a decision about the product, and it's made before the bad day.
- A circuit breaker, and what it's for: it doesn't repair anything. It stops waiting for something that won't come.
- After the change: up to 6,000 requests a second arrive, where 2,000 were planned. **The cause has gone, and the outage feeds itself.** Restarting alone doesn't help.
- The way out: take in less than you can do, answer the newest first or drop what nobody waits for any more, and let more in step by step. Afterwards: a budget for retries, and waiting times that differ.
</details>

**Built in:** [Messaging and resilience](../3-tracks/shared-units/messaging-and-resilience/README.md). **Read:** [Queues and logs](../system-design/fundamentals/queues.md).

## Drill 7: paid once, delivered once

A payment provider calls your service when somebody has paid. It calls again until it gets a `200`, so sometimes twice. You mark the order as paid, tell the warehouse through a message broker, and send an email. Go through it line by line: what if the process dies *here*?

<details><summary>The change</summary>The provider sends "paid" and "refunded" for the same order, and they arrive the wrong way round.</details>

<details><summary>What a strong answer has</summary>

- The provider's event number goes into the database with a rule that it can't be there twice, in the *same* transaction as the order. The second call changes nothing, and still gets a `200`.
- The gap between the database and the broker: dying after one and before the other loses the message or sends one for nothing. So the message is written into the same transaction too, and somebody else passes it on (an outbox).
- That one can also send twice. So the warehouse has to recognise an order that it already has. "Exactly once" is at least once, plus a receiver that notices.
- The email may well be sent twice, and that's fine. Not everything is worth the same effort.
- After the change: arrival isn't order. It uses the provider's own time or number, or it asks the provider for the current state. An order knows which steps are allowed, and "refunded" stays, even if "paid" comes later.
- It checks the signature first, before anything else.
</details>

**Built in:** [Messaging and resilience](../3-tracks/shared-units/messaging-and-resilience/README.md), [Event streams, lesson 03](../3-tracks/shared-units/event-streams/lessons/03-relay-and-resend.md). **Read:** [Idempotency](../system-design/fundamentals/idempotency.md).

## Drill 8: five copies, two buildings

A configuration store uses Raft. It needs to go on when a whole region is lost. You have regions A and B, 20 ms apart. Where do you put five copies, and what does a write cost?

<details><summary>The change</summary>You may use a third region, C, which is 90 ms from both.</details>

<details><summary>What a strong answer has</summary>

- With two regions it can't be done. One of them holds three of the five, and without it there's no majority. Saying so in the first two minutes is the answer.
- What two regions *can* do: go on alone if the smaller one is lost, and need a person if it's the larger. It says what that person must be sure of before they press the button.
- After the change: two, two and one. Any region can go, and three are left.
- What a write costs with the leader in A: it needs two more, one is in the same region and one in B. So about 20 ms, and C's 90 ms don't matter until B is gone.
- Reads: the leader has to be sure that it still is the leader, with a round trip or a lease. Or the reader accepts something old, and the answer says for which readers that's all right.
- More copies make it safer against losses and never quicker. Seven would need four to agree.
</details>

**Built in:** [Core 07](../2-core/07-distributed-systems-fundamentals/README.md), [Consensus in depth](../3-tracks/storage-engines/02-consensus-in-depth/README.md). **Read:** [Consensus](../system-design/fundamentals/consensus.md).
