# Rust inference gateway · Exercises

This page has three exercises, and none has solution code. All of them extend your gateway crate, so work on a branch:

~~~bash
git switch -c extend/gateway
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes, and it must still pass when you finish.

## Exercise 1: a gateway route for streamed transcripts (about 5 hours)

1. **What you're doing:** carrying the module's ideas to a second streamed contract: a transcriber that streams timed text segments and bills by audio seconds, not tokens. Your SSE decoder, token bucket and lease are reused as they are; the contract, the weight and the fixture are new.
2. **The finished result:** a `POST /v1/transcripts` route in the same crate, with its own slots, budget and metrics:
   - a request is `{"audio_seconds": N, "stream": true}` with N from 1 to 600. The tenant's bucket is in audio seconds and is charged N before any work starts;
   - upstream, a `segment` event's first data line is its timing, `{"start":…,"end":…}`, and each further data line is a line of its text. A `final` event carries `{"billed_seconds":…}`;
   - every event is checked before it's forwarded. Segments must be in order, must not overlap, must end within the audio, and must carry 1 to 2048 bytes of text. `final` must follow at least one segment and bill no less than the last segment's end and no more than the audio. Nothing may follow it. Unknown events and fields are refused;
   - the client gets each segment as one JSON event with the text's lines joined by newlines, then `final`, then `data: [DONE]`. A stream that ends before `final`, goes quiet past the idle limit, or breaks the contract ends with its own `event: error` and no `[DONE]`;
   - holding a slot, dropping the client, the kept charge and the outcome metrics work as they do for chat.
3. **A sample session,** the reference's tests against a transcriber fixture. With one slot and 70 audio seconds per tenant, refilling at one a second:

   ~~~text
   $ cargo test --test transcripts -- --nocapture
   complete: two segments, multiline text intact, final billed 4 s, then [DONE]
   admission: one slot held, the next got 503 with Retry-After 1; dropping the client closed the transcriber stream
   budget: A refused with 429 (retry after 21 s) after its dropped transcript; B completed
   audio 32: transcriber deadline
   audio 33: transcript ended before its final event
   audio 34: invalid transcriber stream
   test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.51s
   ~~~

   The fixture split the first segment inside "café" and between its two text lines, and the text still arrived as `SPEAKER 1: café\nSPEAKER 2: ok`. Tenant A had spent 30 and 31 seconds, the second on a transcript it dropped, so 9 were left and the next 30-second request had to wait 21. Joining data lines with a space instead of a newline, in a disposable copy, failed both the lesson's framing test and the transcript one (`"café second"` instead of `"café\nsecond"`). A relay that took any end of stream as complete failed the endings test.
4. **Done when:**
   1. A unit test feeds the wire one byte at a time and gets each segment's text back exactly, with a character split across chunks and two text lines.
   2. A unit test refuses each broken segment and `final` above, and anything after `final`.
   3. Loopback tests show admission (503 with `Retry-After`), the transcriber's stream closing when the client leaves, the dropped transcript's charge kept (429 for that tenant while the other completes), and a distinct error for each kind of ending.
   4. You changed the multiline join in a disposable copy and watched your test fail.
5. **Stretch goal:** settle the reservation from `billed_seconds` on completion, as lesson 04's lease keeps the charge on a drop, and test both.
6. **Hints:** lesson 01 (framing across byte boundaries, and the multiline join), lesson 02 (validating each event before forwarding it, and why the stream must end on a terminal marker), lesson 03 (a weighted bucket), lesson 04 (the lease that owns admission until the response ends) and lesson 06 (a fixture that picks its behaviour from the request). The fixture can pick its case from `audio_seconds`, so the request format stays the one clients use.

## Exercise 2: time first content, not first byte (about 3 hours)

1. **What you're doing:** turning the gateway's counts of first transport data and first content into times, from when the request arrived, and checking them against what a client measures.
2. **The finished result:**
   - two fixed-bucket histograms in `/metrics`, `first_transport_ms` and `first_content_ms`, with cumulative counts for at most 50, 100, 250, 500, 1000 and 2500 ms and above. They never grow labels or buckets, whatever the traffic;
   - both clocks start when the request arrives, so they include tokenization and the model's wait;
   - a loopback test with a model fixture whose tokenizer takes 150 ms, and which sends a heartbeat comment and a role-only chunk at once, then its first content 300 ms later. The client records its own first-byte and first-content times, and the test requires each gateway histogram's single observation to fall in the bucket the client's time falls in.
3. **A sample session,** three runs of the reference test:

   ~~~text
   client: first byte 158 ms, first content 459 ms; gateway buckets: transport <= 250 ms, content <= 500 ms
   client: first byte 156 ms, first content 457 ms; gateway buckets: transport <= 250 ms, content <= 500 ms
   client: first byte 157 ms, first content 459 ms; gateway buckets: transport <= 250 ms, content <= 500 ms
   ~~~

   A report that used first transport data would have claimed about 157 ms; a user waited about 458 ms for the first word. Two broken versions failed the test. One that took the first forwarded item (the role chunk) as first content put it in the 250 ms bucket instead of 500. One that started the clock when the model answered, not when the request arrived, put first transport in the 50 ms bucket instead of 250. Its first content was 150 ms short too, but that still fell in the same bucket, so only the transport check caught it. Buckets this coarse hide errors smaller than their width.
4. **Done when:**
   1. Both histograms are in `/metrics`, cumulative, with a fixed set of buckets.
   2. Your test checks both against the client's own times, with a slow tokenizer and a delay between transport data and content.
   3. A version that counts the role chunk as content, and one that starts the clock late, both fail your test.
   4. Your notes say which of the two times a latency objective should use, what the gateway's time still leaves out (the network to the client, and time before the request reached the gateway), and how you'd measure that part.
5. **Stretch goal:** add the time between content events (inter-token latency) as a third histogram, and decide what it should record for a stream with one content event.
6. **Hints:** lesson 02 (first content versus the role chunk that comes before it) and lesson 06 (a fixture that sends a heartbeat and controls timing, and testing at the client boundary). The relay already knows when it forwards transport data and content for the first time; pass it the arrival time and record there. Keep the histograms as arrays of atomic counters: nothing about a request can create a new metric.

## Exercise 3: one answer for identical questions (about 5 hours)

1. **What you're doing:** a dashboard asks for the same summary in five browser tabs, and your gateway runs the model five times. [Caching, lesson 03](../../shared-units/caching/lessons/03-collapse-concurrent-misses.md) shares one database read among concurrent readers. Here the shared thing is a stream: it takes seconds, listeners arrive in the middle, and any of them can leave.
2. **The finished result:** two requests are identical if they come from the same tenant and ask the model for exactly the same thing. (The gateway always sends `temperature: 0`. With a higher one, each caller expects a roll of the dice of their own.) While an answer is on its way, an identical request joins it:
   - it takes no slot and isn't charged, because it causes no work;
   - it gets the answer from the beginning, however late it joined, then follows it live;
   - a listener who reads slowly doesn't slow down the others;
   - any listener can leave, including the first. When the last one leaves, the stream to the model closes and the slot is free;
   - if the shared request is refused, everybody who waits for it gets the same refusal;
   - a finished answer isn't kept. The next identical request starts a new one;
   - `/metrics` counts the requests that joined.
3. **A sample session,** the reference's tests against a model fixture that waits for permission before each word, with one slot:

   ~~~text
   $ cargo test --test shared -- --nocapture
   B asked the same: 503, the one slot is A's
   both left: the model's stream closed, 0 slots taken
   two listeners, 1 generation: "one1 two1 three1 "
   the first one left, the second got "one1 two1 three1 "
   test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.11s
   ~~~

   In the third line, the second listener joined after two words. The tenant's budget had room for one of the two reservations, and one slot was enough. Three broken versions each failed one test: one left the tenant out of the comparison (`B listens to A's answer`), one let the generation run on after the last listener (`still generating for nobody`), and one started a late listener at the current word (`the late one missed something`).
4. **Done when:**
   1. Your tests cover each point above, and you saw the three broken versions fail.
   2. The four tests passed 20 times in a row. Every test here depends on who comes first.
   3. `gate/run.sh` and `gate/router.sh` still pass.
5. **Stretch goal:** a listener that never reads keeps the whole answer in memory. How much can that be with 64 connections? Find the bound in your code, and test it.
6. **Hints:** the work can't belong to the first caller any more, so give it a task of its own (`tokio::spawn`), and let the listeners share an owner that aborts the task when it's dropped. A map of `Weak` pointers finds the answer in progress without keeping it alive. `tokio::sync::watch` can hold a list that only grows, and each listener remembers how far it got. You'll have to read the body before you take a slot, because only the body says whether you need one: say in your notes what then limits the number of bodies being read. To read a `Body` part by part, `futures-util` is already in your lockfile.

## Additional practice

[Your own Rust job-status service](exercise-rust-service.md), after the [Rust as a service](../deep-dives/rust-as-a-service.md) deep dive.
