# Exercises: Python and the internet from zero

This page has two parts, and neither has solution code.

- **Extend what you built.** You add features to the echo server from lesson 04 and the measurement script from lesson 09, without step-by-step help.
- **Two new projects,** `linechat` and `httptime`, which use this module's ideas on problems the lessons never showed you.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes. If you can do the extensions, though, you understood the module.

## Extend what you built

**Time:** about 3 hours for the echo server and 2 for the measurement script.

Each extension says what the finished program must do, not how to write it. Everything it needs was taught in lessons 01–09 and in Foundations 03. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea.

When you think you're done, run the checker. It builds and runs *your* server and *your* script over real connections and checks what they do. It contains no solution, and it checks `measure.py` against a small echo server of its own, which counts its connections. At the end it runs the module's gate, because an extension must not break what you already built.

~~~bash
bash gate/extend.sh ~/blueprint/internet           # both
bash gate/extend.sh ~/blueprint/internet echo      # the echo server only
bash gate/extend.sh ~/blueprint/internet measure   # measure.py only
~~~

### Extension 1: a connection limit for the echo server (after lesson 04)

1. **What you're adding:** your server starts a goroutine for every client, however many arrive. Each one costs memory and a file descriptor, and a flood of connections, by accident or on purpose, can use them all up and take the server down for everyone. You'll set a limit, and turn away the clients over it politely instead of failing in some worse way.
2. **The finished result:**
   - A new flag, `-max-conns N`, the most connections served at once. Its default is 1000: high enough that normal use never meets it (the gate itself opens 100 at once).
   - A client that arrives while N are being served gets exactly one line, `error: too many connections (N)`, and then the end of the stream. It's turned away at once, without waiting for anyone to leave, and the server logs it.
   - The clients already connected notice nothing.
   - When a client leaves, its place is free: the next client to arrive is served.
   - `-max-conns` below 1 is refused before the server listens: a message on standard error and exit status 2.
   - Everything else behaves as in lesson 04, so the gate still passes.
3. **A sample session.** The server runs in the background in one terminal, so its log lines appear there too:

   ~~~text
   $ ./echo -max-conns 2 &
   listening on 127.0.0.1:9000
   (two clients connect with nc in two other terminals, and stay connected)
   $ nc -N 127.0.0.1 9000 < /dev/null
   error: too many connections (2)
   2026/12/06 10:30:08 127.0.0.1:44798: too many connections, turned away
   (one of the two clients disconnects)
   2026/12/06 10:30:10 127.0.0.1:44792: closed after 1 lines, 6 bytes
   $ echo "back in" | nc -N 127.0.0.1 9000
   back in
   2026/12/06 10:30:11 127.0.0.1:44804: closed after 1 lines, 8 bytes
   $ ./echo -max-conns 0; echo "exit status: $?"
   echo: -max-conns must be at least 1
   exit status: 2
   ~~~
4. **Tests you write:** a Go test that starts the server on a free port with a limit of 2, connects two clients and checks both are echoed, connects a third and checks it gets the error line and then the end of the stream, checks the first two still echo, then closes one and checks that a new client is served. Lesson 04's other tests keep passing, and `go test -race` passes several times in a row (`-count=3`).
5. **Done when:** `bash gate/extend.sh ~/blueprint/internet echo` passes, and `gofmt -l`, `go vet` and `go test -race ./...` are clean.
6. **Stretch goals:**
   - Log, once a second at most, how many connections are open, so you can watch the number while the gate runs.
   - A client that's turned away is told why. Should it also be told when to try again? Find out what HTTP's `503` and `Retry-After` do, and write a sentence on whether a line protocol like this one needs the same idea.

<details>
<summary>Hint 1: where to look</summary>

Lesson 04's `serve` is the one place every connection passes through, before its goroutine starts. Lesson 04's `lingeringClose` gets an error line to a client before closing; the "line too long" case uses it. In Foundations 03, the lessons on channels and on the mutex show two ways to share a count between goroutines safely.

</details>

<details>
<summary>Hint 2: the ideas</summary>

A buffered channel with room for N values works as a set of N slots: sending into it takes a slot, receiving from it gives one back, and a `select` with a `default` case tries to take a slot without waiting. Give the slot back when the connection's goroutine ends, however it ends: `defer` does that. Don't turn a client away on the accept loop's own goroutine if that can block; the next client shouldn't wait for it.

</details>

### Extension 2: `measure.py` reads its results more closely (after lesson 09)

1. **What you're adding:** lesson 09's script sends four sizes of request and reports one p50 and one p99 for all of them together, which can hide a size that's much slower than the rest. And a number on its own doesn't say whether a change made things better. You'll add a breakdown by size, and a comparison with an earlier run.
2. **The finished result:**
   - `--by-size` adds one line per request size after the usual summary, smallest size first: `size 16: 250 requests, p50 0.775 ms, p99 1.388 ms`. The percentiles use the same nearest-rank method as lesson 09.
   - `--compare FILE` reads a results CSV from an earlier run (one that `--csv` wrote) and, after the summary, prints `compared with FILE (N requests):`, then one line each for p50 and p99: this run's value, the earlier one, and the change as a signed percentage with one decimal, such as `(+5.2%)`. If the earlier value is 0, the change is `n/a`.
   - **A bad `--compare` file stops the script before it sends a single request:** a file that doesn't exist, or isn't a results CSV, gives `measure: ` and a message naming the file on standard error, nothing on standard output, and exit status 1. A typo shouldn't cost you a whole run.
   - With neither option, the output is exactly what it was, so the gate still passes.
   - The grouping and the comparing are plain functions in `stats.py`, with tests; `main` only calls them and prints.
3. **A sample session,** with your echo server running on port 9000:

   ~~~text
   $ uv run measure.py --port 9000 --by-size
   1000 requests over 10 connections in 0.090 s
   p50 0.794 ms
   p99 1.413 ms
   max 1.776 ms
   size 16: 250 requests, p50 0.775 ms, p99 1.388 ms
   size 256: 250 requests, p50 0.791 ms, p99 1.542 ms
   size 4096: 250 requests, p50 0.793 ms, p99 1.417 ms
   size 16384: 250 requests, p50 0.807 ms, p99 1.361 ms
   wrote results.csv and latency.png
   $ uv run measure.py --port 9000 --csv after.csv --plot after.png --compare results.csv
   1000 requests over 10 connections in 0.090 s
   p50 0.835 ms
   p99 1.292 ms
   max 1.542 ms
   compared with results.csv (1000 requests):
   p50 0.835 ms, was 0.794 ms (+5.2%)
   p99 1.292 ms, was 1.413 ms (-8.6%)
   wrote after.csv and after.png
   $ uv run measure.py --port 9000 --compare resluts.csv; echo "exit status: $?"
   measure: [Errno 2] No such file or directory: 'resluts.csv'
   exit status: 1
   ~~~

   The two runs above changed nothing, and still differ by 5 to 9 percent. Keep that in mind before you believe a small change.
4. **Tests you write:** pytest tests for the two new functions in `stats.py`: grouping by size, with sizes given in any order and a group of one; and the signed percentage, for a rise, a fall, no change and an earlier value of 0. And a test in `test_measure.py` that calling `main` with a `--compare` file that doesn't exist returns 1 and names the file. Give it a `--port` where nothing is listening: if the message is about the connection instead of the file, the script connected before it checked.
5. **Done when:** `bash gate/extend.sh ~/blueprint/internet measure` passes, and `ruff format`, `ruff check` and `pytest` are clean.
6. **Stretch goal:** run the comparison five times with nothing changed, and write down the biggest p99 change you saw. Then make a real change (one connection instead of ten), and decide, from those numbers, whether the change it shows is bigger than the noise. Core 02 does this properly; this is a first look.

<details>
<summary>Hint 1: where to look</summary>

Lesson 07's `read_csv` already reads a results file and raises `ValueError` with the line number for a bad row. Lesson 09's `main` shows where the options are read, and its `try`/`except` around the run turns an error into `measure: …` and exit status 1. Lesson 06 covers dictionaries and sorting.

</details>

<details>
<summary>Hint 2: the ideas</summary>

A dictionary from size to a list of latencies groups them in one pass, and sorting its items puts the sizes in order. Read the earlier file *before* the run starts, so a problem with it is found while nothing has been sent; `read_csv` can fail in two ways, a missing file (`OSError`) and a bad row (`ValueError`). A percentage change is `(new - old) / old * 100`, and a format specification can add the sign for you.

</details>


## Exercise 1: `linechat`, a chat server over TCP, in Go

1. **What you're building:** a server where every line one client sends is delivered to every other connected client. It exercises everything lesson 04 did (a goroutine per connection, line framing, closing), plus a problem the echo server never had: one connection's data has to reach the others, and a client that stops reading mustn't freeze everyone else.
2. **The finished result:**
   - `linechat [-addr 127.0.0.1:9100]` prints `listening on ADDR`, like your echo server.
   - A new client is called `guest-N` (N counts up from 1). Every line it sends reaches every *other* client as `guest-N: the line`.
   - Two commands: `/nick NAME` renames the sender and tells the others `* OLD is now NEW` (names are 1–16 letters, digits or `-`, and unique; otherwise the sender alone gets `error: ...`), and `/who` sends the sender the list of names, one per line, sorted, then `end`.
   - When a client joins or leaves, the others get `* guest-N joined` or `* NAME left`.
   - Lines longer than 4 KiB get `error: line too long` and the connection is closed, like the echo server's limit.
   - **A slow client doesn't slow anyone down.** Each client has an outgoing queue of 100 lines. If a client's queue is full, it's disconnected (`* NAME was too slow` to the others), and nobody else waits.
3. **A sample session,** with two terminals each running `nc 127.0.0.1 9100`. `A>` and `B>` are what each one types; the other lines are what arrives:

   ~~~text
   A> /nick ada
   (B connects)                    A gets: * guest-2 joined
   B> hello                        A gets: guest-2: hello
   B> /nick bo                     A gets: * guest-2 is now bo
   A> /who                         A gets: ada
                                           bo
                                           end
   B> /nick ada                    B gets: error: the name ada is taken
   (B presses Ctrl+C)              A gets: * bo left
   ~~~
4. **Done when:**
   1. Three `nc` clients can talk to each other, with joins, leaves, renames and `/who` working as described.
   2. A test (in Go) connects 50 clients, has each send 10 lines, and checks that every client received the other 49 × 10 lines, in each sender's order.
   3. A test connects a client that never reads, sends 1,000 lines from another client, and checks that the silent one is disconnected and the third client still received all 1,000 lines in under a second.
   4. `gofmt -l`, `go vet` and `go test -race ./...` are clean.
5. **Stretch goal:** `/msg NAME text`, a private message to one client.
6. **Hints:** lesson 04 (accept loop, `ReadSlice` with a limit, closing). Lesson 09 of Go from zero (channels): give each client a buffered channel of outgoing lines, and one goroutine that writes them to its connection. Sending to a full channel blocks, but `select` with a `default` case doesn't (Go from zero, lesson 10). One goroutine (or one mutex) owns the set of clients.

## Exercise 2: `httptime`, an HTTP client from bare sockets, in Python

1. **What you're building:** a script that measures how long an HTTP server takes to answer, using `asyncio` streams and the request format from lesson 05, without an HTTP library. You'll see what `curl` does for you, and you can check your numbers against it.
2. **The finished result:**
   - `uv run httptime.py [-n N] [-c C] URL` takes an `http://` URL (no `https`), sends N requests (default 20) over C connections (default 1) using `HTTP/1.1` with `Connection: keep-alive`, so each connection carries several requests.
   - For each request it records the **time to first byte** (from sending the request to receiving the first byte of the status line) and the **total time** (until the whole body has arrived).
   - It reads the response properly: the status line, the headers up to the blank line, then exactly `Content-Length` bytes of body. A response with `Transfer-Encoding: chunked` is read chunk by chunk (each chunk is its size in hex on a line, then that many bytes; a size of 0 ends it).
   - It prints the status codes seen with their counts, then p50 and p99 (nearest rank) of both times, and writes every request to a CSV.
   - A URL that isn't `http://`, a name that doesn't resolve, a refused connection, and a malformed status line each give a one-line error and exit 1, never a traceback.
3. **A sample session:**

   ~~~text
   $ uv run httptime.py -n 20 http://example.com/
   20 requests over 1 connection
   status 200: 20
   first byte  p50 31.402 ms  p99 48.113 ms
   total       p50 31.877 ms  p99 48.502 ms
   wrote httptime.csv
   $ uv run httptime.py https://example.com/
   httptime: only http:// URLs are supported
   ~~~

   Your times will differ.
4. **Done when:**
   1. On `http://example.com/`, its median total time is within a few milliseconds of what `curl -s -o /dev/null -w "%{time_total}\n"` reports for a request on an already-open connection. (Hint: curl's first request includes the DNS lookup and the TCP handshake. How do you measure that separately?)
   2. Tests run it against a local `asyncio` server that you write, with no network: a `Content-Length` response, a chunked response, a response split into several pieces with pauses (as in lesson 08), and a malformed status line.
   3. `ruff format --check`, `ruff check` and `pytest` are clean.
5. **Stretch goal:** report the time for the DNS lookup and the TCP connection separately, for the first request on each connection, and compare them with `dig` and with `curl -w "%{time_namelookup} %{time_connect}\n"`.
6. **Hints:** lesson 05 (what a request and a response look like, byte by byte), 08 (`readline` and `readexactly`, and why `read(n)` isn't enough), and 09 (timing with `perf_counter`, percentiles, CSV). `urllib.parse.urlsplit` splits a URL into its parts.
