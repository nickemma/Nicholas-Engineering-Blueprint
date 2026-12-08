# Inference gateway capstone · Exercises

This page has two exercises, and none has solution code. They change and measure the capstone you built, so work on a branch:

~~~bash
git switch -c extend/capstone
~~~

All of it is optional practice. The capstone is done when [its gate](gate/README.md) passes; the gate page also covers the export. Both exercises run the pinned CPU model from lesson 04 on your own machine.

## Exercise 1: find your next operating limit (about 4 hours)

1. **What you're doing:** taking lesson 04's comparison of the eager and typed builds past the load it was run at, with the decision rule written down and frozen before the first request.
2. **The finished result:**
   - a plan file that names the output budget, the load points, the block order (both builds the same number of times, interleaved), the requests per block, the allowed failure rate, and the margin the typed build must stay within. In the reference, that's a p95 time to first token no more than 10% worse and goodput no more than 5% lower. A plan that leaves a field out, gives one build more blocks, or asks for more output than the gateway allows is refused before anything starts;
   - a runner that copies the plan into a new output directory and records its digest *before* starting the model, then runs every block against the pinned image and GGUF;
   - every request kept in raw form with its block, build, load and the plan's digest. Gateway refusals (429 and 503) are counted apart from failures (stream errors, timeouts, broken usage);
   - a report with the image, the weight digest, the prompt, both binaries' digests and the host. For each load and build it gives completions, refusals, failures, p50 and p95 time to first token with the sample count, time per output token, and goodput. Then the decision at each load, by the plan's rule.
3. **A sample session,** the reference run (64-token budget, loads 1, 2 and 3 on a gateway with 2 slots, 8 blocks of 6 requests):

   ~~~text
   $ python3 bench/limit.py plan.json qwen2.5-0.5b-instruct-q4_k_m.gguf dist/gateway-eager dist/gateway-typed limit-run
   concurrency 1 eager: 24 offered {'complete': 24}; TTFT p50 240.8 p95 310.7 ms (n 24); TPOT p50 27.4 ms; goodput 29.0 tok/s
   concurrency 1 typed: 24 offered {'complete': 24}; TTFT p50 238.3 p95 260.0 ms (n 24); TPOT p50 28.3 ms; goodput 28.3 tok/s
   concurrency 1 release typed? yes: typed/eager p95 TTFT 0.84, goodput 0.98
   concurrency 2 eager: 24 offered {'complete': 24}; TTFT p50 427.9 p95 511.3 ms (n 24); TPOT p50 37.7 ms; goodput 39.9 tok/s
   concurrency 2 typed: 24 offered {'complete': 24}; TTFT p50 443.4 p95 516.1 ms (n 24); TPOT p50 38.2 ms; goodput 39.2 tok/s
   concurrency 2 release typed? yes: typed/eager p95 TTFT 1.01, goodput 0.98
   concurrency 3 eager: 24 offered {'complete': 8, 'refused 503': 16}; TTFT p50 425.4 p95 454.9 ms (n 8); TPOT p50 39.1 ms; goodput 38.4 tok/s
   concurrency 3 typed: 24 offered {'complete': 8, 'refused 503': 16}; TTFT p50 430.6 p95 445.5 ms (n 8); TPOT p50 38.3 ms; goodput 39.8 tok/s
   concurrency 3 release typed? yes: typed/eager p95 TTFT 0.98, goodput 1.04
   ~~~

   The next limit was the gateway's two slots. At three concurrent callers, two of every three requests were refused at once with 503. The ones admitted looked just like concurrency 2. Going from one caller to two raised goodput by about 38% and nearly doubled the median time to first token. No request failed and none hit the token budget. The decision says "yes" at every load, but read the sample counts beside it. A p95 of 24 values is the second-largest one; at concurrency 1 the eager build's p95 was 311 ms against 260 for typed, from one or two slow requests. And at concurrency 3 only 8 requests completed per build. The raw rows showed something the summary didn't: all 112 completed answers were exactly 32 tokens. At temperature 0 the prompt ends there, so raising the budget to 64 doubled what each request reserved and changed nothing else. To measure longer outputs, the prompt has to ask for them.
4. **Done when:**
   1. The plan's digest is in the output, and in every raw row, before the first result, and a bad plan is refused before the model starts.
   2. Every offered request is in exactly one of: completed, refused (with its status), or failed (with its reason).
   3. Your report gives sample counts beside every percentile, and says at which load the evidence is too thin to decide.
   4. It names the next limit you found, what it was (slots, budget, model, or the machine), and what you'd change to move it.
   5. It checks the outputs' real lengths against the budget and says what that does to the time-per-token figures.
5. **Stretch goal:** change the prompt so answers run to the budget, and repeat the run with the same plan otherwise: see how time per output token and the token bucket behave.
6. **Hints:** lesson 02 (time to first token, time per output token and goodput from the client's side), lesson 04 (the pinned image and weights, and interleaved blocks), and lesson 05 (what goes in the decision record). Write the plan before you look at a single result, and don't edit it afterwards: make a new one.

## Exercise 2: admission fairness under load (about 4 hours)

1. **What you're doing:** finding out what the capstone's admission does when one tenant floods it with the real model behind it, and adding a per-tenant cap on slots. The capstone's own test already shows one held stream, a 503 and a dropped client. This is the same question under sustained load.
2. **The finished result:**
   - a `GATEWAY_TENANT_SLOTS` setting: how many of the generation slots one tenant may hold at once. It defaults to all of them; a value of 0 or more than the slots is refused at startup;
   - the tenant's share is taken first, before tokenization and the token reservation, so a refusal for it costs the tenant nothing. It's a 503 with `Retry-After: 1` and a body that says the tenant is at its share. The lease holds it until the response ends, like the slot itself;
   - a loopback test with the fixture model: two slots, a share of one, and a 14-token bucket that fits exactly two requests. A holds a stream, gets three share refusals, B completes in the other slot, then A, after dropping its stream, can still afford one more request;
   - a live experiment against the pinned model: for 40 seconds, A runs three clients in a closed loop while B sends one request every 2 seconds, with no cap (share 2 of 2) and with a share of 1. Repeat it, and record every outcome by reason, and B's time to first token.
3. **A sample session,** the reference's live runs (two repeats):

   ~~~text
   $ python3 bench/fairness.py qwen2.5-0.5b-instruct-q4_k_m.gguf dist/gateway-typed fair-run
   tenant share 2 of 2 slots: A {'503 own share': 199, 'complete': 48}; B {'503 slots full': 20}; B first token p50 None p95 None max None ms
   tenant share 1 of 2 slots: A {'503 own share': 398, 'complete': 26}; B {'complete': 20}; B first token p50 290 p95 491 max 491 ms
   tenant share 2 of 2 slots: A {'502 {"error":{"message":"model unavailable",': 2, '503 own share': 199, 'complete': 48}; B {'503 slots full': 20}; B first token p50 None p95 None max None ms
   tenant share 1 of 2 slots: A {'503 own share': 398, 'complete': 26}; B {'503 own share': 1, 'complete': 19}; B first token p50 311 p95 510 max 510 ms
   ~~~

   Without a cap, A's three clients kept both slots full and B was refused all 40 times. The token budget didn't help: A was never refused for it, because its 4096-token bucket, refilling at 64 tokens a second, outlasted the 40 seconds. With a share of 1, B got 39 of its 40 requests through, with a first token in about 300 ms. Its one refusal was its own share, when two of its requests overlapped. A completed 26 requests instead of 48: fairness cost the flooding tenant about half its throughput, for B's 20 requests in 40 seconds. A's refusals read "own share" even without a cap, because its third client hits its share of 2 before the global check. One uncapped run also had two 502s from the model, which didn't recur in the other three runs. In the loopback test, two broken versions failed. One that looked up the first tenant's share for every caller refused B while A held its slot. One that checked the share after the token reservation charged A for its first refusal, so A's next attempt got 429.
4. **Done when:**
   1. The loopback test shows the share refusal, the other tenant admitted, and that refusals for the share cost no tokens, and the two broken versions fail it.
   2. The live runs, at least two of each setting, give every outcome by reason for both tenants and B's first-token times.
   3. Your report says what the token budget does and doesn't protect against on this time scale, and what the share costs the busy tenant.
   4. It proposes how to choose the share for more than two tenants, and what a share can't give: two slots are still two slots.
5. **Stretch goal:** let a tenant borrow the other's unused share while it's idle, and give it back when that tenant arrives, then measure both runs again.
6. **Hints:** lesson 04 of the Rust inference gateway module (admission owned through the response, and the lease), lesson 02 here (measuring the stream at the client), and lesson 04 here (running the pinned model). An owned semaphore permit kept in the lease releases on every path out, including a dropped client. Take the tenant's permit first; anything you check later has already cost something.
