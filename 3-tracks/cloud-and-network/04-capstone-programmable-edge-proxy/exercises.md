# Programmable edge proxy capstone · Exercises

This page has three exercises, and none has solution code. They change and measure the capstone you built, so work on a branch:

~~~bash
git switch -c extend/capstone
~~~

All of it is optional practice. The capstone is done when [its gate](gate/README.md) passes; the gate page also covers the export.

## Exercise 1: tighten the cutover observation (about 4 hours)

1. **What you're doing:** making every response say which route generation chose its origin, so a request that overlaps a publication no longer has to be allowed either origin.
2. **The finished result:**
   - the proxy adds `x-edge-generation` to every response it forwards, with the generation that chose the origin. It reads that generation in the same lock as the origin, never in a second read later;
   - the proxy **replaces** any `x-edge-generation` the origin sent; it never passes one on. The test origins send their own (`99`) to prove it;
   - the client in the tests requires exactly one tag on every response;
   - the handoff test checks that the held request carries the previous generation, and the request after the acknowledgement carries the new one;
   - the reload test checks each request against its tag: the tagged generation must exist, must have been possibly active while the request was in flight, and must route `/a` to the origin that answered. It also counts how many requests overlapped a publication window, and so could have been either origin by timing alone.
3. **A sample session,** from the reference, with the race detector on as the lessons run the tests:

   ~~~text
   generation 1: held request finished at 0 tagged 0, post-ack request reached 1 tagged 1
   generation 2: held request finished at 1 tagged 1, post-ack request reached 0 tagged 2
   --- PASS: TestCapstoneHandoff (0.09s)
   ~~~

   Then three reload runs at each of two rates (set with an `EDGE_RELOAD_RATE` setting, from exercise 2), summarized from the saved reports:

   ~~~text
     120/s: 240 requests, 13 in flight during a publication: 12 old generation, 1 new; windows 25.8, 21.2, 21.8, 17.4 ms
     120/s: 240 requests, 13 in flight during a publication: 12 old generation, 1 new; windows 26.0, 20.2, 20.3, 19.0 ms
     120/s: 240 requests, 13 in flight during a publication: 13 old generation, 0 new; windows 26.6, 22.6, 17.9, 20.4 ms
    1000/s: 2000 requests, 89 in flight during a publication: 83 old generation, 6 new; windows 22.5, 21.4, 18.0, 19.5 ms
    1000/s: 2000 requests, 90 in flight during a publication: 85 old generation, 5 new; windows 22.8, 21.5, 19.3, 19.9 ms
    1000/s: 2000 requests, 89 in flight during a publication: 84 old generation, 5 new; windows 23.5, 20.0, 20.8, 19.6 ms
   ~~~

   Without the tag, those 13 and about 89 requests could only be checked against either origin. With it, every request was pinned to one generation and checked against that generation's origin. Most of them were still served by the old generation. The window runs from when the controller starts (health checks, TLS, the sidecar) to when the acknowledgement comes back, and the switch itself happens near the end. Two broken proxies were run against the tests. One that read the generation when the response left, not when the origin was chosen, tagged the held request `1` instead of `0`. Only the handoff test caught it; the paced reload run passed. One that appended its tag instead of replacing it gave the client `["99" "1"]` and failed both tests.
4. **Done when:**
   1. The handoff and reload tests check the tags as above, and pass with the race detector on.
   2. Your report gives, for the same arrival schedule before and after the change, how many requests could be pinned to one origin, at two rates with three runs each.
   3. A proxy that reads the generation late, and one that appends the tag, both fail your tests. Make each change, watch it fail, and undo it.
   4. Your report says what the tag costs (bytes per response, and telling every client your route generation) and how an operator would use it: finding the first request on a new route in the access logs, for example.
   5. The gate still passes. Its continuity control finds the lesson's origin-selection code by its exact text and patches it, so after this change it can't find that code. Run a copy of the gate with that patch's text updated to your new selection code. Check that the patched proxy still fails the way the gate expects: the held request gets HTTP 503.
5. **Stretch goal:** log each request's generation in the proxy, and measure how long after an acknowledgement the last request tagged with the old generation finished.
6. **Hints:** lesson 01 (the held request, and why the acknowledgement proves publication), lesson 02 (publication windows, and checking a request against the routes that could have served it), and the control-plane module's lesson 01 (the generation in the snapshot). In the Rust code, the generation and the order live in the same snapshot, behind the same lock.

## Exercise 2: increase load without losing accountability (about 4 hours)

1. **What you're doing:** taking the reload test from its one fixed rate to several, and finding out at which rates a "no request failed during reloads" claim still holds, without mixing up the driver's limits and the proxy's.
2. **The finished result:**
   - the reload test reads its rate from an `EDGE_RELOAD_RATE` setting (default 120; refused unless it's a whole number from 1 to 20000);
   - the report is saved **before** the test checks its rows, so a failing run still leaves its evidence;
   - a run plan with a release build of the proxy and no race detector, alternating the steady and reload tests, three times each, at four rates;
   - a summary script that, for each report, accounts for every arrival as success, dropped by the driver (all 64 slots busy), or a proxy failure with its status. It also gives service time from each request's actual start, the driver's launch lag, and the proxy's RSS range.
3. **A sample session,** lines from the reference's summary:

   ~~~text
     120/s reload: 240 = ok 240; service p50 1.05 p99 1.72 ms; lag p99 1.36 ms; RSS 4004-4144 KiB
    1000/s reload: 2000 = ok 1976, proxy HTTP/1.1 status 503 24; service p50 0.87 p99 43.60 ms; lag p99 6.52 ms; RSS 4064-5864 KiB
    1000/s reload: 2000 = ok 2000; service p50 0.86 p99 1.77 ms; lag p99 1.27 ms; RSS 3948-4260 KiB
    3000/s reload: 6000 = ok 6000; service p50 0.83 p99 2.16 ms; lag p99 0.69 ms; RSS 3884-4600 KiB
    3000/s steady: 6000 = ok 6000; service p50 0.83 p99 2.00 ms; lag p99 0.69 ms; RSS 4040-4536 KiB
    6000/s reload: 12000 = driver_full 147, ok 11853; service p50 1.25 p99 5.95 ms; lag p99 1.31 ms; RSS 4020-6468 KiB
    6000/s steady: 12000 = driver_full 232, ok 11745, proxy HTTP/1.1 status 503 23; service p50 1.23 p99 8.14 ms; lag p99 1.14 ms; RSS 3896-6168 KiB
   ~~~

   At 120 and 3000 a second, all six runs (three of each mode) were clean. At 6000, every run of both modes lost 127 to 232 arrivals to the driver's slot limit, and four of the six had the proxy's 503s (1 to 23). That rate can't support a claim about reloads either way. One 1000-a-second reload run had 24 503s, scheduled between 1600 and 1656 ms. The proxy's limit of 32 in flight refused them while service times rose to a p99 of 44 ms. That started 83 ms after the last acknowledgement, not during a publication, and none of the other eight reload runs or the nine steady ones at that rate repeated it. Reloads raised the sampled RSS peak a little: 4600 to 4940 KiB against 4312 to 4536 KiB at 3000 a second.
4. **Done when:**
   1. Every arrival in every run is in exactly one outcome, and the outcomes add up to the arrivals.
   2. Steady and reload runs are paired at each rate, with the same sampling interval and build, and the run order is recorded.
   3. Your report names the first rate where delay, refusal or driver drops appear repeatably, and says whose they are: the driver's or the proxy's.
   4. It says which runs support a zero-error reload claim, which runs limit it, and what more runs would be needed to call a one-off a one-off.
5. **Stretch goal:** run the origins in a separate process from the driver, and see whether the one-off stalls go away.
6. **Hints:** lesson 02 (the paced workload, publication windows, and RSS sampling), lesson 03 (release builds, and reading driver drops beside the direct path), and Part 02's lesson 04 (the 503 from the per-origin in-flight limit). The Go test binary can be built once with `go test -c` and run many times.

## Exercise 3: hand the release to a stranger (about 4 hours)

1. **What you're doing:** finding out whether someone with only your README and the toolchain it names could operate your release: build it, start it, swap the routes and roll back. Not just run its tests.
2. **The finished result:**
   - a small named origin in the release that answers `GET /health` (and can be made to fail it) and greets every other `GET` with its name;
   - a certificate script that issues the lab CA and both management leaves with the identities the README names, as the combined certificate-and-key files the sidecar and controller read;
   - a drill script that builds both binaries, issues certificates, starts two origins, the proxy and the sidecar, then swaps the routes, has an unhealthy candidate refused, and rolls back. It checks the served origin after each step, stops everything when it ends, and exits non-zero on any surprise;
   - a README section that runs the drill, and your copy of the export script that packages the new files;
   - a run in a fresh container from the extracted archive, as a new non-root user with no mounted caches: the toolchain installed from scratch, then the portable gate, then the drill.
3. **A sample session,** the reference's container run (a `golang:1.26` image, Rust installed with rustup), with the two status readbacks left out:

   ~~~text
   toolchain: rustc 1.100.1 (20ddd0171 2026-11-25), go version go1.26.8 linux/amd64
   edge proxy capstone gate passed
   issued ca.pem, sidecar.pem and controller.pem in /tmp/tmp.URU2aWVUmA/certs
   /a/ -> hello from origin A
   /b/ -> hello from origin B
   $ control apply 127.0.0.1:18081 127.0.0.1:18082 1 1,0
   {"result":"applied","snapshot":{"generation":1,"order":[1,0],"digest":"b0e4f9bb7b55e4b181760ae93c958c14b451a7556206dfa952d81f0f2165a9da"}}
   /a/ -> hello from origin B
   /b/ -> hello from origin A
   # origin A now fails its health check
   $ control apply 127.0.0.1:18081 127.0.0.1:18082 2 0,1
   2026/12/08 17:08:01 origin 0 unhealthy: HTTP 503
   /a/ -> hello from origin B
   /b/ -> hello from origin A
   # origin A recovers
   $ control apply 127.0.0.1:18081 127.0.0.1:18082 2 0,1
   {"result":"applied","snapshot":{"generation":2,"order":[0,1],"digest":"83b97b859aa5f81b2f0f86ba2a675efaf515ad2d5e2b8652cf2de7e1c2267350"}}
   /a/ -> hello from origin A
   /b/ -> hello from origin B
   drill passed
   ~~~

   The gate rebuilt cleanly; it never needed anything cached on the reference machine. What a stranger lacked was everything outside the tests. The release had no origin that answers `/health`, and the benchmark origin's replies are the same from both slots, so you can't tell which one answered. For certificates, the README pointed at a Go test fixture rather than giving commands. And it didn't say the operator also needs `openssl` and `curl`. The reference's first drill also raced its own startup: it asked the proxy for `/a/` before origin A was listening, got "upstream response failed", and still passed, because the check after it ran later. It now waits for both origins' `/health` first.
4. **Done when:**
   1. The container run passes from a fresh extraction of your archive, as a user that has never built the project, and you keep its full output.
   2. The drill fails if any step does: a wrong origin, an accepted unhealthy candidate, or a rollback that doesn't return `/a` to origin A.
   3. Your README's commands are the ones the drill runs, and your notes list every gap you found and how you closed it.
5. **Stretch goal:** give the archive and README to a real person, say nothing, and write down every question they ask.
6. **Hints:** lesson 05 (the export, and rebuilding it in an empty directory), Core 08 lesson 03 (issuing certificates with `openssl`, URI SANs and extended key usages), and the control-plane module's lesson 03 (the role each leaf must carry). Wait for each service to answer before using it, not for a fixed time. The proxy won't start if its old admin socket is still there.
