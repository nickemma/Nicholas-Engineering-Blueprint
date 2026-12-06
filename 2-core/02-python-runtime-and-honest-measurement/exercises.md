# Exercises: Python runtime and honest measurement

This page has two parts, and neither has solution code.

- **Extend what you built.** You add two features to `kload`, the load generator you built in lessons 04–08, without step-by-step help.
- **A new project,** `logstat`, which uses this module's ideas on a problem the lessons never showed you.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 3 hours for each extension. Both build on lesson 08, so start them after it.

Each extension says what the finished tool must do, not how to write it. Everything it needs was taught in this module. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea.

Work on a branch, so the code later modules use stays as the lessons left it:

~~~bash
cd ~/blueprint/kload
git switch -c extend/core-02
~~~

When you're done, commit there and `git switch main` before you start the next module.

When you think you're done, run the checker. It runs *your* `kload` against the gate's own server, which logs when each request really arrived, and against folders of runs with latencies it chose itself. It contains no solution. At the end it runs the module's gate, because an extension must not break what you already built. It takes about two minutes.

~~~bash
bash gate/extend.sh ~/blueprint/kload             # both
bash gate/extend.sh ~/blueprint/kload arrivals    # Extension 1 only
bash gate/extend.sh ~/blueprint/kload budget      # Extension 2 only
~~~

### Extension 1: random arrivals

1. **What you're adding:** `kload`'s open loop sends requests exactly `1/rate` apart. Real users don't coordinate: they arrive independently, so sometimes three come at once and sometimes nobody comes for a while, and it's the bunches that build queues. You'll add arrivals like that, random but repeatable, so a surprising run can be run again exactly.
2. **The finished result:**
   - `kload load --arrivals poisson` spaces requests at random. The gaps between them follow an exponential distribution with mean `1/rate`, the pattern independent arrivals produce. Over the run they average `rate` a second, so the number of requests varies a little from run to run, around `rate × duration`. Every scheduled time falls inside the run's duration.
   - `--seed N` (a whole number, 0 or more) fixes the random choices: the same seed gives the same schedule, request for request. Without `--seed`, `kload` picks one.
   - Either way, the seed is printed in the run's report and saved in its settings file, so `kload load --settings run.json` repeats the run with the same schedule.
   - The open loop and the closed loop both use the schedule. The CSV's `scheduled_s` column holds it, and the requests really go out when it says: the server must see the bunches too.
   - Without `--arrivals`, or with `--arrivals uniform`, everything is exactly as before.
   - An unknown `--arrivals`, or a `--seed` that isn't a whole number of 0 or more, exits with status 2 before anything is sent.
3. **A sample session,** against a server that answers in 2 ms:

   ~~~text
   $ uv run kload load --rate 200 --duration 5 --arrivals poisson --seed 42 --out results/seed42.csv
   open loop: 951 requests at 200/s over 5 s (poisson arrivals, seed 42)
   answers: 200 x951
   latency (2xx): p50 3.73 ms, p99 5.13 ms, max 6.27 ms
   kload itself: send lag p99 1.84 ms, max 2.39 ms; CPU 0.38 s in 5.00 s (8%)
   wrote results/seed42.csv and results/seed42.json
   $ head -4 results/seed42.csv
   request,scheduled_s,sent_s,latency_s,status,error
   0,0.005100,0.006462,0.006270,200,
   1,0.005227,0.007151,0.006090,200,
   2,0.006835,0.007796,0.004516,200,
   $ uv run kload load --rate 200 --duration 5 --arrivals poisson --out results/run.csv
   open loop: 969 requests at 200/s over 5 s (poisson arrivals, seed 624326113)
   answers: 200 x969
   latency (2xx): p50 3.67 ms, p99 5.08 ms, max 6.56 ms
   kload itself: send lag p99 2.06 ms, max 2.33 ms; CPU 0.36 s in 5.00 s (7%)
   wrote results/run.csv and results/run.json
   $ grep -E "arrivals|seed" results/run.json
     "arrivals": "poisson",
     "seed": 624326113,
   $ uv run kload load --settings results/run.json --out results/again.csv > /dev/null
   $ cmp <(cut -d, -f2 results/run.csv) <(cut -d, -f2 results/again.csv) && echo "the same schedule"
   the same schedule
   $ uv run kload load --rate 200 --duration 5 --arrivals bursty; echo "exit status: $?"
   usage: kload load [-h] [--settings SETTINGS] [--url URL] [--method {GET,POST}]
                     [--path PATH] [--body BODY] [--mode {open,closed}]
                     [--rate RATE] [--duration DURATION]
                     [--max-in-flight MAX_IN_FLIGHT] [--max-lag-ms MAX_LAG_MS]
                     [--timeout TIMEOUT] [--arrivals {uniform,poisson}]
                     [--seed SEED] [--out OUT]
   kload load: error: argument --arrivals: invalid choice: 'bursty' (choose from 'uniform', 'poisson')
   exit status: 2
   ~~~
4. **Tests you write:** a test that the uniform schedule is exactly `i / rate`; one that a Poisson schedule is sorted, inside the duration, about `rate × duration` long, the same for the same seed and different for another, and that its gaps vary about as much as their mean (for exponential gaps, the standard deviation equals the mean); and a CLI test that a run without `--seed` saves the seed it used. Lessons 04–08's tests keep passing.
5. **Done when:** `bash gate/extend.sh ~/blueprint/kload arrivals` passes, and `ruff format --check`, `ruff check` and `pytest` are clean.
6. **Stretch goals:**
   - Put a server that handles one request at a time (Core 01's Switchyard with a single worker is one) behind both schedules at the same average rate, and compare their p99s with `kload compare`. Explain the difference with what you know about queues.
   - Add `--arrivals burst`: requests in groups of N, sent together, the groups `N / rate` apart.

<details>
<summary>Hint 1: where to look</summary>

Lesson 06's `run_open_loop` and `run_closed_loop` both work out when request `i` is due, in one line each; that's the only place the schedule lives. Lesson 06, step 3, saves a run's settings, and `--settings` reads them back as defaults. Lesson 08's `bootstrap` takes a `random.Random`, seeded so its answer is repeatable.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Work the schedule out before the run, as a list of due times, and give it to the loops: one function to test, and both loops agree. A `random.Random(seed)` of your own repeats exactly; the module-level `random` functions share state with everything else. `rng.expovariate(rate)` returns one exponential gap with mean `1/rate`; add gaps until you pass the duration. To save the seed `kload` picked, put it where the settings are read from before they're written.

</details>

### Extension 2: a regression budget for `kload compare`

1. **What you're adding:** `kload compare` says whether B is slower than A. In a build pipeline you need a yes or no, and "slower by 0.1 ms" usually shouldn't stop a release. You'll give `compare` a budget: it fails the build only when the data **shows** that B's p99 is slower by more than the budget. Not when the best guess is over it, but when the whole confidence interval is.
2. **The finished result:**
   - `kload compare A B --max-slowdown-ms X` prints everything it printed before, then one more line:
     - if the lower end of the 95% interval for p99's B − A is above X: a line starting `regression:`, giving that lower end and X, and exit status 4;
     - otherwise: a line starting `within budget:`, and exit status 0.
   - It's the interval that decides, never the point estimate: a B whose estimate is 5 ms slower, with an interval from 3.7 to 6.3 ms, is within a 4 ms budget, because the runs don't show it's over.
   - Without `--max-slowdown-ms`, `compare` prints and exits exactly as before.
   - `--max-slowdown-ms` below 0, or not a number, exits with status 2.
3. **A sample session,** with folders of five runs each: before a change, after it, and after a change whose runs vary more:

   ~~~text
   $ ls runs/before
   run0.csv
   run1.csv
   run2.csv
   run3.csv
   run4.csv
   $ uv run kload compare runs/before runs/after --max-slowdown-ms 2; echo "exit status: $?"
   p50 A (runs/before, 5 runs): 5.25 5.17 5.25 5.27 5.31 ms
   p50 B (runs/after, 5 runs): 10.25 10.17 10.26 10.27 10.31 ms
   p50 B - A: +5.00 ms, 95% CI [+4.94, +5.06] ms: B is slower
   p99 A (runs/before, 5 runs): 6.37 6.23 6.60 6.43 6.50 ms
   p99 B (runs/after, 5 runs): 11.37 11.23 11.60 11.43 11.50 ms
   p99 B - A: +5.00 ms, 95% CI [+4.85, +5.15] ms: B is slower
   regression: B's p99 is slower by at least 4.85 ms, over the 2 ms allowed
   exit status: 4
   $ uv run kload compare runs/before runs/after --max-slowdown-ms 8 | tail -2; echo "exit status: ${PIPESTATUS[0]}"
   p99 B - A: +5.00 ms, 95% CI [+4.85, +5.15] ms: B is slower
   within budget: p99 slowdown not shown to be over 8 ms
   exit status: 0
   $ uv run kload compare runs/before runs/noisy --max-slowdown-ms 4 | tail -2; echo "exit status: ${PIPESTATUS[0]}"
   p99 B - A: +4.96 ms, 95% CI [+3.69, +6.25] ms: B is slower
   within budget: p99 slowdown not shown to be over 4 ms
   exit status: 0
   ~~~
4. **Tests you write:** a CLI test that writes folders of runs with latencies you choose (lesson 08's tests show how), then checks the exit status for a slowdown over budget (4), under budget (0), B faster (0), and a noisy B whose estimate is over budget but whose interval isn't (0).
5. **Done when:** `bash gate/extend.sh ~/blueprint/kload budget` passes, and `ruff format --check`, `ruff check` and `pytest` are clean.
6. **Stretch goal:** a budget in percent as well, `--max-slowdown-pct`. Is "the interval's lower end over 5% of A's p99" the same test as comparing B/A, and does the bootstrap answer it? Write down what you decide and why.

<details>
<summary>Hint 1: where to look</summary>

Lesson 08, step 3, writes `kload compare`: it already has p99's interval in hand when it prints the last line. Lesson 06's `EXIT_FELL_BEHIND` is the pattern for an exit status with a meaning, and lesson 08's tests write runs to a temporary folder.

</details>

<details>
<summary>Hint 2: the ideas</summary>

The interval is the range of slowdowns these runs are consistent with. If even its lower end is over budget, every plausible slowdown is; if not, a slowdown within budget is still consistent with the data, and failing the build would be a guess. Give the new exit status a name next to the other one. A noisy test case needs runs that really differ from each other, not just requests that do.

</details>


## Exercise 1: `logstat`, a log analyser and health prober

Build this **on your own**, as a new uv project, after [lesson 07](README.md#lessons). It uses the module's ideas on a new problem:

- a package with a command and subcommands;
- dataclasses and exceptions;
- pytest with fixtures and fakes;
- nearest-rank percentiles;
- `asyncio` on an open-loop schedule;
- pandas and a plot.

### What you're building

`logstat` reads the JSON request logs Switchyard writes (core 01 lesson 11), and answers the questions you'd ask during an incident: which routes are slow, which are failing, and when did it start? It can also **probe** several services' health endpoints on a fixed schedule, and report how available and how fast each one was.

### The finished result

**Commands:**

| Command | What it does |
|---|---|
| `logstat routes FILE` | One row per route: requests, 4xx count, 5xx count, and the p50, p95 and p99 of `duration_ms` over all requests to that route. Sorted by request count, highest first, then by route name |
| `logstat timeline FILE --bucket 10s [--plot out.png]` | One row per time bucket that holds at least one request, in order: requests, 5xx count, p95 `duration_ms`. `--plot` saves a chart of p95 and 5xx over time |
| `logstat probe URL... --interval 1s --duration 30s --out probes.csv` | Probes every URL once per interval, concurrently and on schedule (open loop), with a 2-second timeout per probe. Writes one CSV row per probe, then prints each URL's availability and p95 latency |

**Rules:**

- Input lines are JSON objects. Only lines with `"msg":"request"` are request records.
- Lines that aren't valid JSON are **skipped and counted**, never fatal. So are request records missing a field (`time`, `route`, `status` or `duration_ms`). Other valid JSON lines (`"msg":"listening"`, for example) are ignored, and counted separately.
- After the output, print one line to **standard error**: `skipped N malformed line(s); ignored M non-request line(s)`.
- Percentiles use the nearest-rank method, as in this module. Write your own; don't use pandas' `quantile`, which interpolates.
- `--bucket` accepts values like `10s`, `1m` and `5m`. Anything else is a usage error with exit status 2. Buckets start on whole multiples of their size since the Unix epoch (12:00:00, 12:00:10, ...), in UTC.
- A probe "succeeds" if it gets a status from 200 to 399 within the timeout. Availability is successes ÷ probes. The p95 is over successful probes only, and `-` when there were none.
- Probe latency is measured from each probe's **scheduled** time, so a stalled target can't hide behind a stalled prober.
- The prober's HTTP client is injected, so its tests use `httpx.MockTransport` and never touch the network. (At one probe a second, httpx's cost per request doesn't matter; at `kload`'s rates it did.)

**Structure:**

~~~text
pyproject.toml          a [project.scripts] entry: logstat = "logstat.cli:main"
src/logstat/
  records.py            parse lines into Request records; count the skipped and ignored lines
  stats.py              percentiles, and per-route and per-bucket summaries
  probe.py              the async open-loop prober
  cli.py                argparse subcommands; main(argv) returns an exit status
tests/                  one test file per module
~~~

### A sample session

Save this as `sample.log`. It's the shape Switchyard writes, with one line that isn't a request, one broken line, and one request record missing its `duration_ms`:

~~~text
{"time":"2026-11-20T12:00:00Z","level":"INFO","msg":"listening","addr":"127.0.0.1:8080","grpc_addr":"127.0.0.1:9090","lease_ttl":"3s"}
{"time":"2026-11-20T12:00:01Z","level":"INFO","msg":"request","method":"GET","route":"GET /health","status":200,"duration_ms":1}
{"time":"2026-11-20T12:00:02Z","level":"INFO","msg":"request","method":"POST","route":"POST /jobs","status":201,"duration_ms":2}
{"time":"2026-11-20T12:00:03Z","level":"INFO","msg":"request","method":"POST","route":"POST /jobs","status":201,"duration_ms":3}
{"time":"2026-11-20T12:00:04Z","level":"INFO","msg":"request","method":"POST","route":"POST /jobs","status":400,"duration_ms":0}
this line was cut off by a crash
{"time":"2026-11-20T12:00:11Z","level":"INFO","msg":"request","method":"GET","route":"GET /jobs/{id}","status":200,"duration_ms":1}
{"time":"2026-11-20T12:00:12Z","level":"INFO","msg":"request","method":"POST","route":"POST /jobs","status":503,"duration_ms":0}
{"time":"2026-11-20T12:00:13Z","level":"INFO","msg":"request","method":"POST","route":"POST /jobs/{id}/cancel","status":409,"duration_ms":0}
{"time":"2026-11-20T12:00:14Z","level":"INFO","msg":"request","method":"POST","route":"POST /jobs","status":201}
{"time":"2026-11-20T12:00:21Z","level":"INFO","msg":"request","method":"POST","route":"POST /jobs/{id}/cancel","status":200,"duration_ms":1}
{"time":"2026-11-20T12:00:22Z","level":"INFO","msg":"request","method":"GET","route":"GET /jobs/{id}","status":404,"duration_ms":0}
{"time":"2026-11-20T12:00:24Z","level":"ERROR","msg":"request","method":"GET","route":"GET /metrics","status":500,"duration_ms":120}
{"time":"2026-11-20T12:00:25Z","level":"INFO","msg":"request","method":"GET","route":"GET /metrics","status":200,"duration_ms":2}
~~~

~~~text
$ logstat routes sample.log
route                      requests  4xx  5xx  p50_ms  p95_ms  p99_ms
POST /jobs                        4    1    1       0       3       3
GET /jobs/{id}                    2    1    0       0       1       1
GET /metrics                      2    0    1       2     120     120
POST /jobs/{id}/cancel            2    1    0       0       1       1
GET /health                       1    0    0       1       1       1
skipped 2 malformed line(s); ignored 1 non-request line(s)

$ logstat timeline sample.log --bucket 10s
bucket                 requests  5xx  p95_ms
2026-11-20T12:00:00Z          4    0       3
2026-11-20T12:00:10Z          3    1       1
2026-11-20T12:00:20Z          4    1     120
skipped 2 malformed line(s); ignored 1 non-request line(s)

$ logstat timeline sample.log --bucket 7x
usage: logstat timeline [-h] [--bucket BUCKET] [--plot PLOT] file
logstat timeline: error: argument --bucket: invalid duration '7x'
~~~

Column spacing may differ, but every number must match. The last line of each successful run goes to standard error.

With Switchyard running and nothing on port 9999:

~~~text
$ logstat probe http://127.0.0.1:8080/health http://127.0.0.1:9999/health --interval 1s --duration 5s --out probes.csv
url                              probes  ok  availability  p95_ms
http://127.0.0.1:8080/health          5   5        100.0%     0.9
http://127.0.0.1:9999/health          5   0          0.0%       -
~~~

Probe latencies vary from machine to machine. The counts and availability must match.

### Done when

1. `routes` and `timeline` print exactly the numbers above for `sample.log`, and a test asserts them.
2. Malformed lines, records with missing fields, and non-request lines each have a test, and none of them crashes the tool.
3. Your percentile function has parametrised tests, including a single value, an empty input (which raises), and p100.
4. The prober's tests use `MockTransport` with one healthy target, one that always errors, and one that **stalls**, and show the stall is recorded in every probe scheduled during it.
5. `probe` writes a CSV with the columns `scheduled_s,url,status,latency_ms,error`, and a `.json` settings file beside it.
6. `timeline --plot` writes a PNG, and a test checks the PNG signature.
7. `ruff format --check`, `ruff check` and `pytest` pass.
8. You've run `logstat routes` on a real Switchyard log taken while `kload` loaded it (lesson 07's saturation experiment is a good one), and written down one thing it showed that `kload`'s own numbers didn't.

### Stretch goals

- `logstat routes --since 12:00:10 --until 12:00:20` filters by time.
- `logstat compare before.log after.log` prints each route's p95 change, using lesson 08's bootstrap over buckets to say whether it's real.
- Read the log from standard input when `FILE` is `-`, so `./bin/switchyard | logstat routes -` works live.

### Hints

- `json.loads` raises `json.JSONDecodeError` (a `ValueError`) on bad input. Catch it, count it, and move on.
- `datetime.fromisoformat` parses the timestamps. Round a time down to a bucket with integer arithmetic on seconds since the epoch.
- An argparse `type=` can be any function that raises `argparse.ArgumentTypeError` for a bad value.
- For the prober, reuse the structure of `run_open_loop`: a dispatcher that starts each probe when it's due, and latency measured from the schedule.
