# Round 01: a rate limiter

> 45 minutes · Start your clock now

## The question

Several services ask one limiter whether a customer may do one more thing. Build it.

~~~bash
./limiter -listen 127.0.0.1:9000 -rate 5 -burst 1
~~~

Clients connect over TCP and send lines. Each line is a customer's key. The answer is one line:

- `ok`: the customer may go ahead. This uses up one of their tokens.
- `wait MS`: not now. In `MS` milliseconds, a whole number, they may. This uses up nothing.

~~~text
$ nc 127.0.0.1 9000
acme
ok
acme
wait 184
~~~

- Every key has its own bucket with `-burst` tokens. It starts full and gets `-rate` tokens per second, but never holds more than `-burst`.
- Whoever waits as long as they were told gets an `ok`, if nobody else has used the token.
- Many clients can use the same key at the same time. Together, they never get more than the bucket allows.
- A silent client doesn't hold up the others.
- It runs for months, and new keys come every day. Keys that nobody uses any more must not stay in memory for ever.

You may assume that a key has at most 200 bytes and no spaces.

<details><summary>Stuck after ten minutes?</summary>

You don't need anything that adds tokens every so often. When a question comes, you know how much time has passed since the last one. What's the least you have to remember for each key?
</details>

## When the time is up

~~~bash
python3 interviews/coding/check.py limiter ./limiter
~~~

It takes about 20 seconds.

## Follow-up questions

Five minutes each, out loud. Say what changes, what it costs, and how you'd notice that it's wrong.

1. There are now 20 limiters behind a load balancer, and the limit counts for all of them together. What do you give up, and who decides?
2. One lock protects everything, and it has become the bottleneck. How do you find out? What do you do about it, and what does that do to your clean-up?
3. The clock of the machine jumps one hour ahead, and later back again. What happens to your buckets?
4. One customer has bought 100 times the rate, and it has to work without a restart.

Then the [score sheet](README.md#the-score-sheet).
