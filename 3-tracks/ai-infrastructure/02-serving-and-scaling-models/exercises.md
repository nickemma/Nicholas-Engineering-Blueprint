# Serving and scaling models · Exercises

This page has three exercises, and none has solution code. They extend your lab's gateway and its batching model, so work on a branch:

~~~bash
git switch -c extend/serving
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes, and it must still pass when you finish. All three run on a CPU.

## Exercise 1: settle the token reservation (about 4 hours)

1. **What you're doing:** making the gateway charge a tenant for what a request used, not always the maximum. Lesson 04's gateway reserves prompt plus `max_tokens` and keeps it all, whatever happens. That's safe, but a tenant asking for 512 tokens and getting 20 pays for 512.
2. **The finished result:** the gateway settles every reservation once the request's outcome is known:
   - a stream that completes with authoritative usage is charged prompt plus the reported completion tokens (never more than `max_tokens`), and the rest is refunded;
   - a stream that completes without usage keeps the full reservation;
   - a backend that refused or was unreachable, before any byte reached the client and without the client leaving or the deadline passing, gets a full refund: no generation happened for this tenant;
   - a client that leaves, a deadline, a cut-off stream or a protocol error after the stream started keeps the full reservation. The tenant pays for the attempt, so walking away can't be used to dodge the budget;
   - a refund goes back only to the budget window the reservation was taken in. If a new minute has started, the refund is dropped;
   - a settlement that fails is counted in a metric, and the reservation is kept.

   The settlement is a second function beside the reservation hook, so a shared budget store can do both.
3. **A sample session,** the reference's tests (each request has a 4-token prompt and `max_tokens` 8, so it reserves 12):

   ~~~text
   $ go test -race -count=1 -v ./... -run 'Settlement|Disconnect|Refund|Concurrent'
   budget 20, each request reserves 12 and uses 4+3: codes [200 200 429], used 14
   no usage: 12 kept; unreachable or refusing backend: 0 kept
   client left while the stream was open: used 12
   A reserved at 10:00:50, B at 10:01:10, A settled after B: used 7 in the new minute
   40 concurrent, budget 100: 10 completed, 30 limited, used 70
   ~~~

   Without settlement, the second request would have got 429: 24 tokens reserved against a budget of 20. Writing the reference turned up a case that's easy to get wrong. A client that leaves while the gateway is still waiting for the backend's response headers makes the backend call fail the same way an unreachable backend does. Refunding it in full would let a tenant start work and leave for free, so the refund also requires that the request itself wasn't cancelled. Two broken versions failed the tests. One that refunded the unused part on every outcome charged the abandoned stream 4 instead of 12. One that refunded into whatever window was current left the new minute at 2 tokens used instead of 7.
4. **Done when:**
   1. Your tests cover each outcome above and check the tenant's usage afterwards, not only the status code.
   2. The window test makes a request reserve in one minute, makes another request open the next minute, and only then lets the first one finish.
   3. Concurrent requests never leave usage above the budget, and usage equals what the completed requests used.
   4. Your notes say what a shared budget store must do so that two gateway replicas settle correctly, and what happens to a refund when that store is down.
5. **Stretch goal:** implement the reservation and settlement against Redis with one script each, and run the concurrent test against two gateways sharing it.
6. **Hints:** lesson 04 (reserving prompt plus maximum output, and why a failure keeps the reservation) and lesson 02 (authoritative usage, and why a stream without `[DONE]` is a failure). Settle in one deferred function that reads the final outcome, and give it its own short context: the request's context may already be cancelled.

## Exercise 2: stop a noisy tenant starving a quiet one (about 4 hours)

1. **What you're doing:** finding out what lesson 04's bounded admission does when one tenant floods it, and adding a per-tenant share so the other tenant still gets in.
2. **The finished result:**
   - a setting that caps how many admission places (waiting plus active) one tenant may hold. Past it, that tenant gets 503 with `Retry-After` and a body that says it's at its share, distinct from the gateway being full;
   - every place is given back on every path out of the handler, including the gateway-full refusal;
   - an experiment through the gateway's real HTTP server, with a model stub that sends its first content after 40 ms and finishes at 60 ms. There are 2 slots and 6 waiting places. `acme` runs 16 clients in a closed loop; `hooli` sends a request every 50 ms for 3 seconds, open loop, whether or not the last one has finished. It runs with no share and with shares of 6, 4 and 2. For `hooli` it records each outcome by reason and its time to first content. For `acme` it records requests served;
   - after each run, a check that no tenant still holds a place and that both tenants can get in again.
3. **A sample session,** one run of the reference experiment:

   ~~~text
   share 0: hooli 60 requests map[503 overloaded:60], none served; acme served 104
   share 6: hooli 61 requests map[200:26 503 overloaded:35], first content p50 203ms p95 223ms max 227ms; acme served 79
   share 4: hooli 60 requests map[200:49 503 own share:11], first content p50 201ms p95 223ms max 227ms; acme served 55
   share 2: hooli 61 requests map[200:50 503 own share:11], first content p50 77ms p95 102ms max 103ms; acme served 51
   ~~~

   Three runs gave the same picture. With no share, the flood held all 8 places and `hooli` got in at most 3 times in 60. A share of 6 left `hooli` only 2 of the 8 places, so it was still refused as "gateway full" about 35 times. From a share of 4, every refusal `hooli` got was its own share, not the flood. Sending 20 requests a second that each take about 200 ms, it needs about 4 places at once (Little's law), so a share of 4 is just too small for it. At a share of 2 its requests waited behind fewer of `acme`'s, so first content came in 77 ms instead of 200. Total work served stayed near 35 requests a second throughout; the share only moved it between tenants. Two broken versions were run against the experiment. One that gave the place back only after global admission leaked a place on every gateway-full refusal: 4 of `hooli`'s were still held after the run. One that counted only requests holding a model slot let `acme` fill the waiting places: `hooli` was refused 59 times in 60 even with a share of 4.
4. **Done when:**
   1. Your experiment gives each tenant's outcomes by reason, and `hooli`'s time to first content, for at least three share settings, repeated three times.
   2. With a share of at most half the places, no `hooli` refusal comes from the gateway being full.
   3. After every run, no tenant holds a place, and a version that leaks one fails your test.
   4. Your report says how to choose a share from a tenant's arrival rate and latency, and what a share can't give: `hooli` still waits behind `acme` for a model slot.
5. **Stretch goal:** give each tenant its own waiting line and hand free slots to the lines in turn, and measure `hooli`'s first content against the share alone.
6. **Hints:** lesson 04 (slots, waiting places, and its note that admission isn't fair between tenants) and lesson 05 (first content versus first byte, and counting every arrival). The [tenancy unit](../../shared-units/tenancy-and-abuse-control/README.md) covers per-tenant limits, and the maths track's [queueing module](../../../math/01-queueing/README.md) covers Little's law. Release the place in a `defer` registered right after you take it.

## Exercise 3: admit by KV memory, not slot count (about 3 hours)

1. **What you're doing:** extending lesson 03's token-tick model with the memory lesson 01 measured. Every active request keeps KV entries for its prompt and every token it has generated, so a slot count can't say whether the next request fits.
2. **The finished result:** a scheduler in the batching module where every request arrives at tick zero, with a prompt length, a `max_tokens` and an actual output length:
   - an active request holds prompt plus generated tokens of KV, and generates one token per tick;
   - admission is in order and continuous, by one of two rules: a fixed slot count, or reserve, which admits while every active request's prompt plus `max_tokens`, plus the next one's, fits the budget;
   - it reports each request's finish tick, the peak KV in use, and how many ticks went over the budget;
   - a request whose reservation is larger than the whole budget, or whose output exceeds its `max_tokens`, is refused before anything runs;
   - a report over five seeds of 200 requests (80% with 50–200-token prompts, 20% with 1500–3000, `max_tokens` 256, outputs 10–256) with a budget of 8192. It compares slots sized for the largest request, slots sized for the average one, and reserve.
3. **A sample session,** from the reference:

   ~~~text
   $ uv run python -m serve.batching kv
   seed 1 slots, worst case (2)    mean_finish 6867.3, p95_finish 12981, last_finish 13764, peak_kv 5807, ticks_over_budget 0
   seed 1 slots, average (9)       mean_finish 1566.4, p95_finish 2940, last_finish 3152, peak_kv 12202, ticks_over_budget 908
   seed 1 reserve prompt+max       mean_finish 1682.0, p95_finish 3149, last_finish 3435, peak_kv 7543, ticks_over_budget 0
   seed 4 slots, worst case (2)    mean_finish 6524.4, p95_finish 12682, last_finish 13387, peak_kv 5995, ticks_over_budget 0
   seed 4 slots, average (10)      mean_finish 1343.9, p95_finish 2559, last_finish 2770, peak_kv 16260, ticks_over_budget 906
   seed 4 reserve prompt+max       mean_finish 1525.8, p95_finish 3087, last_finish 3237, peak_kv 7531, ticks_over_budget 0
   ~~~

   Over the five seeds, slots sized for the largest request never went over the budget, but requests finished four to six times later on average. Slots sized for the average request were fastest or close to it, but went over the budget for 278 to 908 ticks, peaking at up to twice it. A real server would have run out of KV memory. Reserve never went over, and its mean finish ran from about 5% faster to 14% slower than the average slots. Its peak stayed 8–15% under the budget, because outputs were shorter than the `max_tokens` it reserved. Two broken versions failed the tests. One that reserved only the prompt went over the budget in the hand-worked case. One that never gave a finished request's reservation back got stuck with nothing running.
4. **Done when:**
   1. A case small enough to work by hand gives exactly the finish ticks, peak and over-budget count you computed, for both rules.
   2. Over at least ten seeds, reserve never goes over the budget and finishes every request.
   3. The refusals are tested, and a version that reserves only the prompt fails your tests.
   4. Your report says what reserving `max_tokens` costs (the unused slack) and what a server would need to admit more optimistically without running out.
5. **Stretch goal:** let a smaller request pass a large one at the head of the line when it fits, and measure what that does to the large request's finish tick.
6. **Hints:** lesson 01 (the KV cache grows by one token per step, and what each entry costs), lesson 03 (the token-tick model and continuous admission), and lesson 04 (reserving the maximum before work starts). Check that admission can always make progress: when nothing is running, the next request must fit.

## Additional practice

[modelgate, an inference service for a shared documentation assistant](exercise-modelgate.md)
