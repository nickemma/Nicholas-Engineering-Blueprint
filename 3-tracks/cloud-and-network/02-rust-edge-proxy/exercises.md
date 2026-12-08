# Rust edge proxy · Exercises

This page has three exercises, and none has solution code. All of them are optional practice. The module is done when [the gate](gate/README.md) passes. Compare your results with the [gate transcript and benchmark report](evidence/README.md).

Do each exercise on a branch of your edge proxy, and check that the gate still passes before you return to `main`.

## Exercise 1: choose a pool budget for a small origin (about 3 hours)

1. **What you're doing:** finding out what the idle pool from lesson 03 actually saves, and choosing its size from measured socket counts, not a guess.
2. **The finished result:** the proxy reads its pool budget at startup from two settings, `EDGE_POOL_IDLE` (idle sockets kept per origin, default 32) and `EDGE_POOL_TTL_MS` (how long one may sit idle, default 30000). A value that isn't a whole number stops the proxy with a message naming the setting, **before** it starts listening. A script then runs, through the proxy to one origin that counts accepted sockets and requests:
   - four phases in order: 8 serial requests, a burst of 16 parallel requests, a pause, 8 serial requests, and a second burst of 16;
   - for idle limits of 0 (no reuse), 1 and 8, with a 500 ms TTL, and with the pause once shorter (100 ms) and once longer (800 ms) than the TTL;
   - each condition at least twice, from a fresh proxy, checking every reply's status and full body.
3. **A sample session,** from the reference. A bad setting first:

   ~~~text
   $ EDGE_POOL_IDLE=eight switchyard-edge http 127.0.0.1:0 127.0.0.1:8081 127.0.0.1:8082
   Error: Custom { kind: InvalidInput, error: "EDGE_POOL_IDLE must be a whole number" }
   ~~~

   Then the reference run's counts, gathered into one table. Each cell is the new upstream sockets in that phase, for the two repeats. Every phase got all its replies, each a full 4096 bytes:

   ~~~text
   idle  pause   serial 8   burst 16   serial 8 after pause   second burst 16
   0     0.1 s   8, 8       16, 16     8, 8                   16, 16
   0     0.8 s   8, 8       16, 16     8, 8                   16, 16
   1     0.1 s   1, 1       5, 9       0, 0                   8, 8
   1     0.8 s   1, 1       7, 6       1, 1                   6, 11
   8     0.1 s   1, 1       2, 6       0, 0                   0, 0
   8     0.8 s   1, 1       2, 8       1, 1                   2, 3
   ~~~

   Without reuse, every request opened a socket. With any pool, a serial train needed one. The first burst opened 2 to 9 sockets whatever the limit, because the pool only held the one socket the serial train had left. The limit showed in the second burst: with an idle limit of 1, the burst's extra sockets were closed afterwards, so the next burst opened 6 to 11 again; with 8 kept, it opened 0. A pause longer than the TTL cost one new socket for the serial train and a few for the burst. The bursts were never really 16 at once: `xargs` starts each `curl` as a separate process, and no burst needed more than 12 sockets.
4. **Done when:**
   1. Your table has every condition, both repeats, the requests and new sockets per phase, and a check that every reply was complete.
   2. A bad value for either setting stops the proxy before it listens, and the gate still passes with the defaults.
   3. Your report says which phase a larger idle pool helps and which it can't, and why the TTL changes the count after the pause.
   4. It picks a budget for this origin from the largest burst you measured, and says what the measurement can't tell you: how many sockets the origin can afford, and what happens to a burst bigger than any you sent.
5. **Stretch goal:** make the burst really parallel (16 requests from one program, released together) and see whether the socket counts change.
6. **Hints:** lesson 03 (the pool settings, and counting accepted sockets to prove reuse), lesson 02 (an origin that counts sockets and requests), and lesson 06 (the benchmark origin and its counters). Read the counters before and after each phase, and subtract.

## Exercise 2: route with an explicit precedence rule (about 3 hours)

1. **What you're doing:** replacing the lesson's fixed `/a` and `/b` routes with a route table, where the most specific prefix wins whatever order the table was written in.
2. **The finished result:** a route table of path prefixes, each naming an origin, with these rules:
   - the longest matching prefix wins, in either order of the table;
   - a prefix matches only whole path segments: `/assets/private` matches `/assets/private` and `/assets/private/a`, never `/assets/privateer`;
   - the full path and query go to the selected origin unchanged;
   - a path no prefix matches gets 404, and no origin sees it;
   - a table with a prefix that doesn't start with `/`, ends with `/`, or appears twice is refused when it's built.

   The lesson's two routes become a table of two entries, so the gate still passes. A test runs `/assets/private` → origin 0 and `/assets` → origin 1 in both orders against two origins that count requests and echo the target they received.
3. **A sample session,** the reference test's output for one order (the other is identical):

   ~~~text
   $ cargo test --test routes -- --nocapture
   test a_bad_table_is_refused ... ok
   table ["/assets", "/assets/private"]
     /assets/private -> 200 private /assets/private
     /assets/private/a?x=1&x=2 -> 200 private /assets/private/a?x=1&x=2
     /assets/privateer -> 200 public /assets/privateer
     /assets -> 200 public /assets
     /other -> 404 no route
     origin requests: private +2, public +2
   test the_longest_whole_segment_prefix_wins_in_either_order ... ok
   ~~~

   Two broken routers were run against the same test. One took the first match in table order: with `/assets` listed first, everything went to the public origin (`private +0, public +4`). One compared characters, not segments, and sent `/assets/privateer` to the private origin (`private +3, public +1`). Both failed.
4. **Done when:**
   1. Your test checks the five targets above in both table orders, with the status, the origin, and the target that origin received.
   2. It checks the origins' counts, so an unmatched request is proven to reach no origin, not just to return 404.
   3. A router that takes the first match, and one that matches characters instead of segments, both fail your test. Make each change, watch it fail, and undo it.
   4. The three bad tables are refused, and the gate still passes.
5. **Stretch goal:** add a `/` route as a catch-all, and decide whether `/other` should still get 404.
6. **Hints:** lesson 02 (how the proxy picks an origin from the path, the 404 path, and an origin that records what it received). Sorting the table once, when it's built, keeps the per-request work small. Decide what a trailing `/` means before you write the comparison.

## Exercise 3: find the limit of your load generator (about 4 hours)

1. **What you're doing:** finding the rates at which a comparison of direct and proxied paths still means something, and where the load generator or the shared machine becomes the thing you're measuring.
2. **The finished result:** with lesson 06's open-loop driver and its benchmark origin, the same 4096-byte object, and a fixed run length, a report covering at least five offered rates, direct and through the proxy. For each run it accounts for every arrival: success, HTTP failure (with its status), timeout, I/O error, mismatch, or dropped by the driver because all its slots were busy. It shows the achieved rate, the service time measured from when each request actually started, and the launch lag (actual start minus scheduled start). Then it repeats the rates on either side of the first sustained rise in tail latency or failures at least three times.
3. **A sample session,** from the reference's first sweep, 3 seconds per run, on one 16-CPU machine shared by the driver, the origin and the proxy:

   ~~~text
   direct   5000/s: 15000 arrivals = ok 15000; achieved 4999/s; service p50 0.41 p99 1.38 ms; launch lag p99 0.57 ms
   proxied  5000/s: 15000 arrivals = ok 15000; achieved 4999/s; service p50 0.71 p99 1.58 ms; launch lag p99 0.71 ms
   direct  10000/s: 30000 arrivals = driver_full 132, ok 29868; achieved 9953/s; service p50 0.68 p99 7.24 ms; launch lag p99 1.45 ms
   proxied 10000/s: 30000 arrivals = driver_full 331, http_error 303, ok 29366; achieved 9786/s; service p50 1.97 p99 8.98 ms; launch lag p99 1.80 ms
   direct  20000/s: 60000 arrivals = driver_full 3729, ok 56271; achieved 18734/s; service p50 1.03 p99 6.76 ms; launch lag p99 1.98 ms
   proxied 20000/s: 60000 arrivals = driver_full 20198, http_error 7197, ok 32605; achieved 10853/s; service p50 4.60 p99 8.70 ms; launch lag p99 2.04 ms
   direct  40000/s: 120000 arrivals = driver_full 36972, ok 83028; achieved 27649/s; service p50 1.18 p99 7.21 ms; launch lag p99 2.08 ms
   proxied 40000/s: 120000 arrivals = driver_full 78234, http_error 9690, ok 32076; achieved 10677/s; service p50 4.51 p99 8.82 ms; launch lag p99 2.32 ms
   ~~~

   The sweep also had 1000 and 2500 a second, both clean. Repeated three times, 7500 a second was clean on both paths but once (11 proxied 503s), with a proxied p99 of 3.3 to 3.9 ms. At 10000 a second the proxy refused 86 to 590 requests with 503 in every repeat and its p99 was 6.5 to 10.2 ms. Every 503 was the proxy's own "origin at capacity" from lesson 04's limit of 32 in flight. The origin never failed, so the breaker never opened. Above that, the proxy levelled off (about 10,700 a second in this sweep, 13,000 in a second one) while direct kept rising, and every proxied failure was still a 503. From 20,000 a second, the direct path lost arrivals too: the driver's 64 slots were full, though its launch lag stayed near 2 ms. So the driver could keep the schedule but couldn't hold more work in flight. A proxy comparison here is fair up to about 7500 a second; above 10000 it measures the proxy's limit and the driver's.
4. **Done when:**
   1. Every arrival in every run is in exactly one outcome, and the outcomes add up to the arrivals.
   2. The direct baseline appears beside every proxied rate, with the configuration: run length, object size, the driver's slots and timeout, and the proxy's limits.
   3. The repeats near the change show its spread, and your report says whether the change is bigger than that spread.
   4. Your report names, for each rate, what limited it (nothing, the proxy, the driver, or the shared machine) and the evidence: driver drops, launch lag, HTTP status, or the direct path slowing too.
5. **Stretch goal:** run the driver on a different machine, or pin the proxy and the driver to separate CPUs, and see which limits move.
6. **Hints:** lesson 06 (the open-loop driver, scheduled start, launch lag and `driver_full`), lesson 04 (the per-origin in-flight limit and what the proxy returns when it's full), and lesson 07 (writing the benchmark report from the raw rows). Keep the raw JSON for every run; the summary is computed from it, never typed in.
