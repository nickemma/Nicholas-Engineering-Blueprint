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

1. **What you're doing:** taking the Switchyard API from [Core 03](../03-docker-and-postgres/README.md) and the Rust data plane from this module, running them in a disposable local lab, and finding the first three things that limit their load. Do it **on your own**, after the [checkpoint](README.md#checkpoint). `hotspot`'s problems were planted. Switchyard's aren't: nobody knows what you'll find, including the author. That's the point, and it's why there's no solution and no real sample here, only the shape of a finished report.
2. **The finished result:** a report in your repository, with a table like lesson 08's and a saved profile or flame graph for each change. To get there:
   - **Set up.** Add `net/http/pprof` to the API and the worker, on a separate port that's never exposed outside the Pod or the local machine, behind a flag that's off by default; say in the report how you checked that it isn't reachable. Load the API with `kload`, open loop, at rising rates, and find its knee: the rate at which p99 leaves your SLO.
   - **Investigate,** with the [checklist](lessons/08-the-method-end-to-end.md#the-checklist-this-box-is-slow), at a load just below the knee and just above it. Apply USE to the machine and to every container, and say which resources you ruled out, and how. Find the bottleneck: the API, a worker, PostgreSQL, the Rust data plane, or the network between them. Use a trace ([lesson 13](lessons/13-trace-and-profile-the-wire.md)) to narrow it down before you open a profiler. Then profile it with at least two of: a CPU profile, a mutex or block profile, a heap profile, `perf stat`, and a `bpftrace` histogram.
   - **Change one thing,** and measure again at the same rates. Do that three times.
   - **Report,** for each change, the symptom, the evidence, the tool, the change, and before-and-after numbers from at least three runs, with the spread. Add at least one thing you **expected** to be a problem that wasn't, and the measurement that showed it, and where the next limit is and what you'd do about it.
3. **The shape of one entry,** an illustration, not a result (yours will differ in every number):

   ~~~text
   Change 2: workers polling for jobs

   Symptom:   above 1,800/s, p99 jumps from 30 ms to 400 ms; API CPU 40%, database CPU 95%
   Evidence:  pg_stat_statements: the workers' claim SELECT is 60% of database time
   Tool:      trace shows requests waiting on the pool; block profile confirms
   Change:    a partial index on queued rows
   Result:    three runs at 2,500/s, p99 390/410/402 ms before, 41/38/44 ms after
   ~~~
4. **Done when** a reviewer (or you, honestly) reading the report can answer yes to each of these:
   1. Could I reproduce each number from your commands?
   2. Did each change come from evidence, not from a guess?
   3. Are run-to-run differences smaller than the effect you claim?
   4. Is the profiling port really unreachable from outside?
5. **Stretch goals:**
   - If you've done Core 08, compare your SLO with what you found: would it have fired at the knee, and how early?
   - Run a `bpftrace` run-queue histogram on a Kubernetes node with a CPU limit on the Pod, and show CFS throttling.
   - Send one fix upstream, if you find a problem in a library.
6. **Hints:** lessons 01 (an open-loop load and its knee), 08 (the checklist, and a table of changes with their evidence), 13 (a trace across the Go and Rust boundary, and a profiler on a loopback listener), and 14 (matched runs, and an interval rather than one number).

## Exercise 2: a bounded frame relay

1. **What you're building:** a separate relay, in Go, that sits between clients and your Rust data plane from lesson 11. It reads frames from each client, forwards each one to the data plane, and answers with the data plane's acknowledgement, or with an explicit error. It's lessons 10 to 12 from the other side: you decide what happens when a client sends garbage, the upstream goes quiet, or too many clients arrive at once.
2. **The finished result:**
   - `framerelay serve -listen ADDR -upstream ADDR [-max-conns N] [-timeout D]` listens on TCP or a Unix socket (`tcp://host:port`, `unix:///path`), and gives each client connection its own upstream connection to the data plane, on either transport.
   - It answers every frame with a frame of text: `ok N` with the data plane's acknowledged length, or `error` and the reason: `timeout` when the upstream doesn't answer within the deadline, `corrupt frame: ...` when the client's frame fails a check, `busy` when `N` clients are already connected, `upstream unavailable` when it can't connect.
   - **After a corrupt frame or a timeout, it closes the connection,** because it can no longer be sure where the next frame starts, or which request a late reply belongs to. A frame longer than your limit (64 KiB is plenty) is corrupt.
   - It closes cleanly, so the client sees the end of the stream rather than a reset, even when the client has sent more than the relay read.
   - `framerelay send [-chunk N] [-damage] PAYLOAD...` is a client that sends each payload as a frame, in pieces of N bytes if you ask, with a damaged header on the last one if you ask, and prints each answer. `framerelay hang -listen ADDR` is a stand-in upstream that reads and never answers.
3. **A sample session,** with the data plane on `unix://$HOME/scratch/plane.sock` and the relay started with `-max-conns 2 -timeout 500ms`:

   ~~~text
   $ framerelay send cpu=41 "" mem=2048
   "cpu=41" -> ok 6 (0 ms)
   "" -> ok 0 (0 ms)
   "mem=2048" -> ok 8 (0 ms)
   $ framerelay send -chunk 5 cpu=41 mem=2048
   "cpu=41" -> ok 6 (0 ms)
   "mem=2048" -> ok 8 (0 ms)
   $ framerelay send -damage cpu=41 mem=2048
   "cpu=41" -> ok 6 (0 ms)
   "mem=2048" -> error corrupt frame: header checksum mismatch (0 ms)
   $ exec 3<>/dev/tcp/127.0.0.1/7000 4<>/dev/tcp/127.0.0.1/7000
   $ framerelay send cpu=41
   "cpu=41" -> error busy (0 ms)
   $ exec 3>&- 4>&-; sleep 0.3
   $ framerelay send cpu=41
   "cpu=41" -> ok 6 (0 ms)
   ~~~

   The two `exec` lines hold two connections open, which is all the relay admits. Then, with the relay pointed at `framerelay hang` instead, and then at a socket that doesn't exist:

   ~~~text
   $ framerelay send cpu=41 mem=2048
   "cpu=41" -> error timeout (501 ms)
   "mem=2048" -> connection closed
   $ framerelay send cpu=41
   "cpu=41" -> error upstream unavailable (0 ms)
   ~~~
4. **Done when:**
   1. The session above behaves the same on yours.
   2. Your tests send a fixture of several frames in two writes, split at **every** byte, and get the same answers each time. They check each error, including that the connection is closed afterwards with a clean end of stream: closing with unread bytes still in the socket sends a reset, and the client sees `connection reset by peer` instead, so it can't tell an orderly close from a crash. They check the timeout fires on time and that the `N`+1st client is refused. `go test -race` passes.
   3. With lesson 10's shaped link and the same offered rate, you've saved p50, p99, the error count, `kload`'s send lag and the qdisc statistics for a clean and an impaired run.
   4. You've added one small CPU bottleneck, found it in a profile, fixed it, and repeated the same workload, keeping both profiles, with a note on what the timings can and can't establish (lesson 14).
5. **Stretch goal:** let a client keep several requests in flight on one connection. What has to change so a reply can't be matched to the wrong request?
6. **Hints:** lessons 11 (reading one frame at a time, and limits checked before allocating), 12 (a deadline on each exchange, and retiring a connection after a failure), and 14 (the smoke test's corrupt-header check). A Go `net.Conn` that's a `*net.TCPConn` or `*net.UnixConn` has `CloseWrite`: shut your side, read and discard what's left for a moment, then close. Bash's `/dev/tcp/host/port` opens a TCP connection you can hold open with `exec`.

## Exercise 3: debug a Go service with Delve

1. **What you're doing:** taking the [Delve build](deep-dives/debug-a-go-program.md)'s steps to a disposable Switchyard copy with synthetic jobs, so you've used a debugger on a real service, on a crash after the fact, in a container, and next to the profiles from this module. Follow the Delve build first.
2. **The finished result:** a deterministic failing test, written **before** you open the debugger, so you can verify the fix without it; and notes, with the commands, for each of these:

   1. **Navigate and inspect.** Stop at the handler and step into the domain call. Switch goroutines and stack frames, then inspect the arguments, locals and the queued job. Change a scalar in the stopped process to test your hypothesis. Restart unchanged and reproduce the failure. Use a conditional breakpoint and a tracepoint to follow one synthetic job without stopping on every call.
   2. **Investigate after exit.** Capture a core dump from the crashing lab process and reopen it with the matching executable. Identify the faulting goroutine, caller and relevant values. Compare what the dump preserves with what you learnt from function tracing and logs.
   3. **Automate and replay.** Save a Delve command script that sets the breakpoint and prints the state that explains the failure. Repeat the inspection through a headless loopback session using Delve's JSON-RPC API. On a host supported by `rr`, record a failing run and replay backwards to the state change that led to the failure. Replay the original test against the fix. [Delve CLI reference](https://github.com/go-delve/delve/blob/master/Documentation/cli/README.md) · [Delve commands and replay](https://github.com/go-delve/delve/blob/master/Documentation/usage/README.md) · [Delve JSON-RPC](https://github.com/go-delve/delve/blob/master/Documentation/api/json-rpc/README.md)
   4. **Debug a container and a Pod.** In Docker, compare the image, arguments and environment against the failing local run. After [Kubernetes and delivery](../../3-tracks/shared-units/kubernetes-and-delivery/README.md), start with Pod events, probe results, and current and previous container logs. Reproduce the failure in a disposable debug replica with matching source and symbols. If you attach remotely, keep the listener on a private lab connection and remove the replica after the session.
   5. **Relate runtime behavior to evidence.** Use Delve to inspect a parked goroutine and its call stack. Compare that snapshot with a Go execution trace, CPU and block profiles, and a `perf` capture from an optimized build under the same load. Explain how symbol information and compiler inlining affect stepping and why a stopped goroutine alone cannot quantify a bottleneck. [Go profiling and execution traces](https://pkg.go.dev/net/http/pprof)
3. **Done when:** the failing test passes after your fix, with no debugger attached; your Delve command script reproduces the inspection unattended; and your notes say, for each step, what the debugger showed that a log or a profile couldn't, and the reverse.
4. **Stretch goal:** attach to the already-running worker with `dlv attach`, instead of starting it under Delve. What does lesson 05's `ptrace_scope` setting change, and why is that a good default on a shared machine?
5. **Hints:** the [Delve build](deep-dives/debug-a-go-program.md) walks each command on a small program first. Building with `-gcflags=all="-N -l"` turns off optimization and inlining, so stepping shows every variable; compare with a normal build when you relate the debugger to `perf`.
