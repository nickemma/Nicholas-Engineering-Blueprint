# The proxy's control plane · Exercises

This page has three exercises, and none has solution code. All of them are optional practice. The module is done when [the gate](gate/README.md) passes. Compare your results with the [reference captures](evidence/README.md).

Do each exercise on a branch of your workspace, and check that the gate still passes before you return to `main`. Each one ends in a Go test in your `control` package, run like the lessons' tests with `EDGE_BIN` pointing at your built proxy. The tests may talk to the proxy over its admin socket directly. The management path's TLS isn't what these exercises are about.

## Exercise 1: recover after restarting the proxy (about 3 hours)

1. **What you're doing:** making the controller, not the proxy, the place where the route you want survives a restart. The proxy keeps its generation in memory, so after a restart it's back at generation zero, and something has to put the route back.
2. **The finished result:** a desired-state file and a reconcile step:
   - the controller stores the snapshot it wants (generation, order and digest) in a file, written to a temporary file in the same directory, synced, then renamed over the old one;
   - storing a generation that isn't newer than the stored one is refused, and so is a file that's missing, unreadable or holds an invalid snapshot;
   - reconcile reads the proxy's status first, publishes the stored snapshot with the usual health checks, and records the acknowledgement in the file **only after** the proxy has returned it. If the proxy is behind a generation it once acknowledged, reconcile says the proxy restarted;
   - reconcile never publishes over a newer generation: if the proxy answers `stale`, it reports it and changes nothing.

   A test runs this against a real proxy process: publish, restart the proxy, then lose an acknowledgement and start a fresh controller from the file.
3. **A sample session,** the reference test's log (Go's file and line prefixes removed):

   ~~~text
   $ EDGE_BIN="$PWD/target/debug/switchyard-edge" go test -count=1 -v ./control -run '^TestRestart$'
   desired: generation 3, order [1 0]
   reconcile: proxy at generation 0; applied generation 3; /a/x -> origin-b
   proxy restarted: generation 0; /a/x -> origin-a
   proxy answered applied generation 3; the controller stops before reading it
   reconcile: proxy at generation 0, behind its acknowledged generation 3: it restarted: unexpected EOF
   on disk: desired 3, acknowledged 3
   retry: proxy at generation 3; unchanged generation 3; /a/x -> origin-b
   proxy moved to 5 by someone else: proxy at generation 5: proxy answered stale at generation 5; desired is 3
   --- PASS: TestRestart (0.08s)
   ~~~

   The `acknowledged 3` on disk after the lost acknowledgement is the old proxy's, from before the restart. The new one had applied generation 3 but the controller never heard it. The retry, from a fresh controller reading the file, got `unchanged` for the same generation and digest, and recorded that. Two broken controllers were run against the same test. One that took a new generation on every attempt (the proxy's plus one) got `applied generation 2` on the retry, not `unchanged`. One that jumped past a proxy that was ahead of it overwrote generation 5 with 6.
4. **Done when:**
   1. Your test restarts the proxy, shows generation zero and the default route, and then shows reconcile putting the stored route back, checked with a request that reaches the expected origin.
   2. After a lost acknowledgement, a fresh controller's retry is acknowledged as `unchanged` with the original generation and digest, and only then recorded.
   3. Reconcile refuses to publish over a newer generation and leaves the proxy's route as it was. Storing a generation that isn't newer is refused.
   4. A controller that takes a new generation on each attempt fails your test. Make that change, watch it fail, and undo it.
5. **Stretch goal:** run reconcile in a loop every few seconds, so a restarted proxy gets its route back without anyone running a command, and measure how long requests see the default route.
6. **Hints:** lesson 00 (the proxy keeps the generation in memory, and the desired configuration lives with the controller), lesson 01 (generation, digest, and why a retry after a lost acknowledgement is safe), and lesson 02 (the controller's health checks, and the lost acknowledgement in its test). Foundations 03 lesson 08 saves a file by writing a temporary one and renaming it; sync the file before the rename and the directory after it, as Core 04's exercises do. The proxy doesn't remove its old admin socket: after a crash, it won't start until you delete that file.

## Exercise 2: measure how long a health sample stays useful (about 3 hours)

1. **What you're doing:** finding the gap between the health check and the route change it justifies. Lesson 02's controller probes, then publishes; an origin can die in between, and the probe still says it's healthy.
2. **The finished result:** a controller that publishes a route change and keeps a timeline of what happened:
   - each probe's time and duration, and how old the sample was when the snapshot was sent;
   - a maximum sample age: a sample older than that when it's time to publish is taken again;
   - an optional confirming probe just before publishing;
   - after publishing, one request through the proxy on the changed route. If it fails, the controller publishes the previous order as the next generation, without a health check, because the origin that just failed serves a route in both versions.

   Two hooks in the controller let a test stop an origin at a chosen moment: after the first probe, or just before the snapshot is sent. A test swaps the routes four times from fresh proxies. Each time, origin 1 stops 50 ms after the hook fires: (a) a maximum age of 100 ms; (b) 20 ms; (c) 100 ms with the confirming probe; (d) the same, but stopping after the confirmation.
3. **A sample session,** from the reference test (cases a, b and d; case c looked like b):

   ~~~text
   max age 100 ms, origin stops 50 ms after its probe:
      +1.6 ms probe origin 1 ok (1.5 ms)
      +3.0 ms probe origin 0 ok (1.2 ms)
     +53.5 ms (hook after the probe)
     +54.5 ms published generation 1 on a sample 51.9 ms old
     +56.5 ms first request through the proxy: HTTP 502 check failed
     +57.1 ms rolled back to order [0 1] as generation 2
     result: rolled back: check failed; proxy at generation 2, order [0 1]; /a/x -> origin-a
   max age 20 ms, same stop:
      +1.1 ms probe origin 1 ok (1.0 ms)
      +1.7 ms probe origin 0 ok (0.6 ms)
     +52.5 ms (hook after the probe)
     +52.6 ms sample is 51.5 ms old, over 20.0 ms: probing again
     +53.5 ms probe origin 1 failed after 0.8 ms: ... connect: connection refused
     +53.6 ms not published
     result: ...; proxy at generation 0, order [0 1]; /a/x -> origin-a
   max age 100 ms and a confirming probe, origin stops after the confirmation:
      +0.7 ms probe origin 1 ok (0.6 ms)
      +1.4 ms probe origin 0 ok (0.7 ms)
      +1.4 ms confirming just before publishing
      +2.2 ms probe origin 1 ok (0.7 ms)
      +3.1 ms probe origin 0 ok (0.8 ms)
     +53.7 ms (hook before sending)
     +54.6 ms published generation 1 on a sample 51.4 ms old
     +57.0 ms first request through the proxy: HTTP 502 check failed
     +57.6 ms rolled back to order [0 1] as generation 2
     result: rolled back: check failed; proxy at generation 2, order [0 1]; /a/x -> origin-a
   ~~~

   A shorter maximum age and a confirming probe both caught an origin that died before the last probe, and neither caught one that died after it. Both only shrink the gap. The check after publishing caught every failure, and the 502 it got is the request a user would otherwise have had. Two broken controllers failed the test. One never checked after publishing and left the proxy on generation 1 with `/a` returning 502. One sent its rollback through the health-checked path, which refused it because origin 1 was down, so the route stayed broken.
4. **Done when:**
   1. Your four timelines show each probe, the sample's age when the snapshot was sent, and what the first request got.
   2. Your report says, for the maximum age and for the confirming probe, how long the gap between probe and use can still be, and what each one costs (extra probes, slower publishing).
   3. Every case ends with `/a` served by origin 0: never published, or rolled back as a new generation and checked with a request.
   4. It says what should trigger a rollback in production, where one failed request may be noise: how many failures, over what time, and on which route.
5. **Stretch goal:** stop the origin at random moments across 100 swaps with a 20 ms maximum age, and count how many reach a user before the rollback.
6. **Hints:** lesson 02 (bounded health checks, the held request, and rollback as a higher generation) and lesson 01 (why the rollback needs a new generation, not the old one). Record times with a monotonic clock (Go's `time.Since` uses one). Closing a Go test server makes the next connection fail with "connection refused", which is the failure the proxy turns into 502.

## Exercise 3: rotate signing credentials with a bounded overlap (about 2½ hours)

1. **What you're doing:** letting a receiver accept the previous signing-key version for a short, fixed time after a rotation, so senders that haven't loaded the new key yet keep working, and then stop accepting it.
2. **The finished result:** a key registry for lesson 05's receiver:
   - it holds the current version and, for a set overlap after a rotation, the one before it; at the end of the overlap the previous version is refused;
   - a rotation must be to the next version number with a 32-byte secret, and the overlap must be positive and capped (the reference allows up to 10 minutes);
   - rotating again during an overlap drops the older version at once: only the current and immediately previous versions are ever accepted.

   A test with a controlled clock delivers events signed with each version before, during and after an overlap, and checks the receipt count after each one.
3. **A sample session,** the reference test's log with a 30-second overlap:

   ~~~text
   +0s   v1 job-1         -> stored; receipts 1
   +1s   receiver rotates to v2; v1 accepted until +31s
   +10s  v1 job-1         -> stored; receipts 1
   +10s  v2 job-2         -> stored; receipts 2
   +30s  v1 job-3         -> stored; receipts 3
   +31s  v1 job-4         -> delivery refused: HTTP 401; receipts 3
   +31s  v2 job-4         -> stored; receipts 4
   +40s  receiver rotates to v3; v2 accepted until +1m10s
   +41s  v2 job-5         -> stored; receipts 5
   +41s  receiver rotates again, to v4, during v2's overlap: v2 dropped at once
   +42s  v2 job-6         -> delivery refused: HTTP 401; receipts 5
   rotate to v6 (32-byte secret, overlap 1s): next key must be version 5 with a 32-byte secret
   rotate to v5 (5-byte secret, overlap 1s): next key must be version 5 with a 32-byte secret
   rotate to v5 (32-byte secret, overlap 0s): overlap must be positive and at most 10 minutes
   rotate to v5 (32-byte secret, overlap 1h0m0s): overlap must be positive and at most 10 minutes
   ~~~

   The retry of `job-1` at +10 s, still signed with v1, was accepted and stored no second receipt. The overlap's end is exclusive: v1 worked at +30 s and was refused at +31 s. A registry that never retired the previous version stored `job-4` at +31 s. One that dropped it at the moment of rotation refused the `job-1` retry at +10 s. The test caught both.
4. **Done when:**
   1. Your test checks the receipt count after every delivery, and a retry during the overlap stores nothing new.
   2. The current version works throughout, and the previous one is refused from the end of the overlap on, checked on both sides of the boundary.
   3. Bad rotations are refused and leave the registry as it was.
   4. Your report says how long the overlap should be, from how long your slowest sender takes to load a new key (lesson 06) and the clock skew the receiver allows, and what a sender sees when it's too short.
5. **Stretch goal:** make the sender load its key from OpenBao (lesson 06) on a timer, and measure how long after a rotation its first v2-signed event arrives.
6. **Hints:** lesson 05 (the signed envelope, freshness, and receipts stored once), lesson 06 (key versions and loading a rotated key), and lesson 04 (the same overlap idea for certificates). The receiver's key lookup and its clock are both functions you pass in, so the test can control the time.
