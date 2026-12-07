# Exercises: Linux, networking, and profiling

This page has four parts, and none has solution code.

- **Extend what you built.** You add two features to the wire between Switchyard and the Rust data plane, without step-by-step help.
- **Exercise 1:** profile Switchyard and find what limits it.
- **Exercise 2:** a bounded frame relay, a different program built with the same care.
- **Exercise 3:** debug a Go service with Delve.

All of it is optional practice. The module is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 4 hours for Extension 1 and 3 hours for Extension 2.

Each extension says what the finished code must do, not how to write it. Everything it needs was taught in this module or earlier, and the hints name the few standard-library pieces that weren't. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker: you prove it works with your own tests, your own session and the module's gate.

Work on a branch, so your lab stays exactly as the lessons left it. In the lab directory that holds `wire/control` and `wire/klog`:

~~~bash
git switch -c extend/core-06
~~~

When you're done, commit there and `git switch main` before you start Core 07.

### Extension 1: survive a connection the data plane closed (after lesson 12)

1. **What you're adding:** the data plane closes a connection that has been idle for 10 seconds (lesson 11), and every connection when it restarts. The Go client doesn't know. It keeps the connection in its pool, hands it to the next probe, and that probe fails with `502`. Nothing was wrong except the timing, and every pooled client meets this, from database drivers to HTTP clients. You'll close idle connections before the data plane does, and retry once when a pooled connection turns out to be dead, but only when retrying is safe.
2. **The finished result:**
   - A pooled connection that has been idle for more than 5 seconds is closed instead of reused. The client's limit has to be shorter than the data plane's 10 seconds.
   - When a **pooled** connection fails because the other end had already closed it (end of file, connection reset or broken pipe), and **no byte of the acknowledgement arrived**, the client retries once, on a newly dialled connection, within the same deadline.
   - Nothing else is retried: not a failure on a new connection, not an answer that arrived in part, not a timeout, and not any other error. Those still give `502` or `504`.
   - Retrying is safe here because the probe changes nothing: sending it twice does no harm. A retried write would need an idempotency key, like Switchyard's keyed submissions.
3. **A sample session,** with the data plane on `127.0.0.1:7070` and Switchyard started with `WIRE_TARGET=tcp://127.0.0.1:7070` and `LISTEN_ADDR=127.0.0.1:8080`. First, the lessons' code:

   ~~~text
   $ curl -s -w "%{http_code}\n" -X POST --data job localhost:8080/wire
   {"bytes":3}
   200
   $ sleep 11
   $ curl -s -w "%{http_code}\n" -X POST --data job localhost:8080/wire
   data plane exchange failed
   502
   $ curl -s -w "%{http_code}\n" -X POST --data job localhost:8080/wire
   {"bytes":3}
   200
   ~~~

   Then restart the data plane, as a deploy would, and probe again:

   ~~~text
   $ curl -s -w "%{http_code}\n" -X POST --data job localhost:8080/wire
   data plane exchange failed
   502
   ~~~

   With your extension, all four probes return `{"bytes":3}` and `200`. The idle limit handles the first case, and the retry handles the restart.
4. **Tests you write:** a fake data plane inside a Go test: a listener that answers frames as the Rust one does, and that can close a connection after answering, before answering, or partway through an answer, and counts the connections it accepted. Then: a pooled connection the plane closed is retried on a second connection, over TCP and over a Unix socket; a new connection the plane closes gives an error and is not retried; an answer cut off partway gives an error and is not retried; and with a short idle limit (make it settable for tests), an expired connection is replaced and closed. Check that each test fails on a scratch copy with the matching mistake: no retry; retrying new connections too; retrying on any error from a pooled connection; no idle limit.
5. **Done when:** your tests pass, and pass 20 times with `go test -race -count=20`; the session above returns `200` four times; `gofmt -l` prints nothing and `go vet` is clean; and the module's gate passes.
6. **Stretch goals:**
   - Record the retry on the `rust.exchange` span from lesson 13, so a trace shows when it happened.
   - Read how Go's `net/http` Transport decides whether to retry a request on a reused connection, and compare its rule with yours.

<details>
<summary>Hint 1: where to look</summary>

Lesson 12's `take` and `release` are where a connection leaves and joins the pool, and `exchange` is where you find out how much of the answer came back: `io.ReadFull` returns the number of bytes it read even when it fails. Lesson 11's `IDLE` is the data plane's limit. Core 01 used `errors.Is` to tell kinds of error apart.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Keep each pooled connection together with the time it went back into the pool, and close it on the way out if it's too old. Have `take` report whether a connection came from the pool. `errors.Is` with `io.EOF`, `syscall.ECONNRESET` and `syscall.EPIPE` recognises "the other end had already closed". Dial the retry directly instead of taking from the pool again: the pool may hold several connections that died the same way.

</details>

### Extension 2: fewer system calls per frame (after lesson 12)

1. **What you're adding:** lesson 05 found `hotspot` making six system calls for one audit line, and fixed it by building the line first. The data plane has the same habit: for each frame it reads one byte, then the rest of the header, then the payload, and it writes the acknowledgement's header and payload separately. That's five system calls for one probe. You'll read whatever the kernel has into a buffer, decode every complete frame in it with the Core 05 cursor, and send all their acknowledgements in one write.
2. **The finished result:**
   - `serve` reads up to a fixed chunk (64 KiB is plenty) at a time, and decodes every complete frame the buffer holds.
   - **The acknowledgements for every frame decoded after one read go out in one write.** For the probe, which sends one frame per exchange, that's one read and one write per frame.
   - Everything else behaves as before. A header is refused as soon as its 12 bytes arrive, before its payload does. An end of file between frames is a clean close, and inside a frame it's an error. Frames that arrived before a corrupt one are acknowledged, then the connection closes. The buffer never holds more than one frame plus one chunk.
   - Lesson 11's tests, with their one-byte reads and two-byte writes, keep passing, and so does lesson 14's smoke check.
3. **A sample session.** Start the data plane under `strace -f -c -o syscalls.txt`, start Switchyard against it, send 200 probes, then stop the data plane (the `data-plane` process itself, not `strace`) so that `strace` writes its summary. First, the lessons' code:

   ~~~text
   $ for i in $(seq 200); do curl -s -X POST --data job localhost:8080/wire > /dev/null; done
   $ grep -E 'calls|recvfrom|sendto' syscalls.txt
   % time     seconds  usecs/call     calls    errors syscall
    20.03    0.041027         102       400           sendto
    17.09    0.035013          58       601           recvfrom
   ~~~

   Then with your extension:

   ~~~text
   $ grep -E 'calls|recvfrom|sendto' syscalls.txt
   % time     seconds  usecs/call     calls    errors syscall
    21.56    0.021878         109       200           sendto
    16.93    0.017178          85       201           recvfrom
   ~~~

   Rust's socket reads and writes show up as `recvfrom` and `sendto`. 601 reads is three per probe, plus the one that saw the connection close. Your times will differ, but the counts shouldn't.
4. **Tests you write:** a fake stream that hands out its input in read sizes you choose and counts the reads and writes. Then: a hundred frames in one read get exactly one write, with a hundred acknowledgements in it; one frame per read gives one read and one write per frame; two good frames before a corrupt one get two acknowledgements and then an error; a corrupt header is refused after one read, without waiting for more. Check that each test fails on a scratch copy with the matching mistake: one write per frame; returning the error before writing the acknowledgements; treating an end of file inside a frame as a clean close; forgetting to drop the bytes already decoded.
5. **Done when:** your tests pass; the session above gives one read and one write per probe on yours; `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` are clean; and the module's gate passes.
6. **Stretch goals:**
   - Use lesson 14's matched pairs to see whether saving three system calls per probe shows up in p99, next to the network and the checksum. Report the interval, even if it includes zero.
   - The Go client already sends each request in one system call. Find the line in lesson 12 that does it, and explain why it isn't two.

<details>
<summary>Hint 1: where to look</summary>

Lesson 05 is the same fix in Go: build the output first, then write it once. Core 05 lesson 02's `FrameCursor` decodes frames from a buffer, returns `Ok(None)` when the next one isn't complete, and tells you what's left. Lesson 11's tests show a fake stream that returns short reads and accepts short writes.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Keep a `Vec` of the bytes received but not yet decoded. Read into a fixed-size chunk and append what arrived. Call `next_frame` until it returns `Ok(None)` or an error, collecting the acknowledgements in a second `Vec`, then `write_all` them once. Then drop the bytes the cursor consumed from the front (`Vec::drain`). If decoding failed, write the acknowledgements you already have before returning the error.

</details>

## Exercise 1: profile Switchyard

Do this **on your own**, after the [checkpoint](README.md#checkpoint). `hotspot` was small, and its problems were planted. Switchyard's aren't: nobody knows what you'll find, including the author. That's the point.

There's no solution in this repository, because the answer depends on what you find. This page shows exactly what a finished investigation contains.

### What you're doing

Take the Switchyard API from [Core 03](../03-docker-and-postgres/README.md) and the Rust data plane from this module. Run a disposable local lab and find the first three things that limit its load.

### Requirements

**Set up.**
1. Add `net/http/pprof` to the API and the worker, on a separate port that's never exposed outside the Pod or the local machine, behind a flag that's off by default. Say in your report how you checked that it isn't reachable.
2. Load the API with `kload`, open loop, at rising rates. Find its knee: the rate at which p99 leaves your SLO.

**Investigate.** Work through the [checklist](lessons/08-the-method-end-to-end.md#the-checklist-this-box-is-slow), at a load just below the knee and just above it.

3. Apply USE to the machine, and to every container: which resources did you rule out, and how?
4. Find the bottleneck. Is it the API, a worker, PostgreSQL, the Rust data plane, or the network between them? Use a trace ([lesson 13](lessons/13-trace-and-profile-the-wire.md)) to narrow it down before you open a profiler.
5. Profile whatever you found, with at least two of: a CPU profile, a mutex or block profile, a heap profile, `perf stat`, and a `bpftrace` histogram.
6. Make **one** change, and measure again at the same rates. Repeat for three changes.

**Report.**
7. For each change: the symptom, the evidence, the tool, the change, and before-and-after numbers from at least three runs, with the spread.
8. At least one thing you **expected** to be a problem that wasn't, and the measurement that showed it.
9. Where the next limit is, and what you'd do about it.

### What finished looks like

A report in your repository, with a table like lesson 08's, and for each change a saved profile or flame graph. For example, the form of one entry (yours will differ):

~~~text
Change 2: workers polling for jobs

Symptom:   above 1,800/s, p99 jumps from 30 ms to 400 ms; API CPU 40%, database CPU 95%
Evidence:  pg_stat_statements: the workers' claim SELECT is 60% of database time
Tool:      trace shows requests waiting on the pool; block profile confirms
Change:    a partial index on queued rows
Result:    three runs at 2,500/s, p99 390/410/402 ms before, 41/38/44 ms after
~~~

That entry is an illustration of the shape. Your bottlenecks, numbers and fixes are your own result.

### How it will be checked

A reviewer (or you, honestly) reads the report and asks:
- Could I reproduce each number from your commands?
- Did each change come from evidence, not from a guess?
- Are run-to-run differences smaller than the effect you claim?
- Is the profiling port really unreachable from outside?

### Stretch goals

- If you've done Core 08, compare your SLO with what you found: would they have fired at the knee, and how early?
- Run a `bpftrace` run-queue histogram on a Kubernetes node with a CPU limit on the Pod, and show CFS throttling.
- Send one fix upstream, if you find a problem in a library.

## Exercise 2: a bounded frame relay

Write a new relay that listens on either TCP or a Unix socket and forwards complete records to one upstream reader. Choose a bounded message size and connection count. Return an explicit timeout or corrupt-frame error to the caller, and close connections whose frame position is uncertain.

- Send one fixture at every split in its header and payload. Check the same output and order.
- Make the upstream withhold a response. Measure when the relay times out and how many concurrent requests it admits.
- Run a clean and impaired link at the same offered rate. Save the p50, p99, error count, send lag, and qdisc statistics.
- Add one small CPU bottleneck, find it in a profile, fix it, and repeat the same workload. Keep the before and after profiles and explain what the timing can establish.

## Exercise 3: debug a Go service with Delve

Follow the [Delve build](deep-dives/debug-a-go-program.md) first. Then take these same steps on a disposable Switchyard copy with synthetic jobs. Make a deterministic failing test before opening the debugger so you can verify the fix without debugger intervention.

1. **Navigate and inspect.** Stop at the handler and step into the domain call. Switch goroutines and stack frames, then inspect the arguments, locals and the queued job. Change a scalar in the stopped process to test your hypothesis. Restart unchanged and reproduce the failure. Use a conditional breakpoint and a tracepoint to follow one synthetic job without stopping on every call.
2. **Investigate after exit.** Capture a core dump from the crashing lab process and reopen it with the matching executable. Identify the faulting goroutine, caller and relevant values. Compare what the dump preserves with what you learnt from function tracing and logs.
3. **Automate and replay.** Save a Delve command script that sets the breakpoint and prints the state that explains the failure. Repeat the inspection through a headless loopback session using Delve's JSON-RPC API. On a host supported by `rr`, record a failing run and replay backwards to the state change that led to the failure. Replay the original test against the fix. [Delve CLI reference](https://github.com/go-delve/delve/blob/master/Documentation/cli/README.md) · [Delve commands and replay](https://github.com/go-delve/delve/blob/master/Documentation/usage/README.md) · [Delve JSON-RPC](https://github.com/go-delve/delve/blob/master/Documentation/api/json-rpc/README.md)
4. **Debug a container and a Pod.** In Docker, compare the image, arguments and environment against the failing local run. After [Kubernetes and delivery](../../3-tracks/shared-units/kubernetes-and-delivery/README.md), start with Pod events, probe results, and current and previous container logs. Reproduce the failure in a disposable debug replica with matching source and symbols. If you attach remotely, keep the listener on a private lab connection and remove the replica after the session.
5. **Relate runtime behavior to evidence.** Use Delve to inspect a parked goroutine and its call stack. Compare that snapshot with a Go execution trace, CPU and block profiles, and a `perf` capture from an optimized build under the same load. Explain how symbol information and compiler inlining affect stepping and why a stopped goroutine alone cannot quantify a bottleneck. [Go profiling and execution traces](https://pkg.go.dev/net/http/pprof)
