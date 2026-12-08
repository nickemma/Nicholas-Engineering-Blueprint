# ML for infrastructure · Exercises

This page has two exercises, and none has solution code. Both extend your lab, so work on a branch:

~~~bash
git switch -c extend/ml-lab
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes, and it must still pass when you finish. Each exercise ends in a new command and a test file the gate's test run picks up.

## Exercise 1: check the drift alert against real outcomes (about 4 hours)

1. **What you're doing:** finding out what lesson 07's input-drift alert actually tells you, by scoring the active model on fresh labeled windows where you know what changed.
2. **The finished result:** two new commands.
   - `window KIND FILE --seed N` writes 128 labeled job events, all **after** the dataset's last day, in the event format of lesson 01, with the fixture's costs and one change:
     - `same`: no change;
     - `busy`: queue depth 10 to 40 instead of 0 to 14;
     - `subtle`: work units 300 to 800 instead of 10 to 760;
     - `slow-pool`: the slow pool takes 150 ms longer, with the inputs unchanged.
   - `audit REGISTRY FILE` decodes the window with the event contract, counting rows it rejects, then reports for the active artifact the drift result, its error on the window's labels (overall and per pool), and that error divided by the artifact's holdout error.
   - `audit` refuses a window with fewer than 32 valid rows, and a window with any row from the dataset's days. Labels the model trained or was scored on say nothing new. An unknown kind is refused.
3. **A sample session,** from the reference, against the trained candidate (holdout error 8.3 ms):

   ~~~text
   $ uv run --locked python -m ml_lab window slow-pool w/slow-pool-1.jsonl --seed 1
   {"kind": "slow-pool", "rows": 128, "seed": 1, "window": "w/slow-pool-1.jsonl"}
   $ uv run --locked python -m ml_lab audit registry w/slow-pool-1.jsonl
   {"alert": false, "artifact": "f974356deddf", "error_ratio": 9.8, "holdout_mae_ms": 8.3, "mae_ms": 81.2, "max_shift_sd": 0.05, "outside_range_rate": 0.0, "pool_mae_ms": {"fast": 7.7, "slow": 150.3}, "rejected": 0, "rows": 128}
   $ uv run --locked python -m ml_lab audit registry jobs.jsonl
   the window overlaps the dataset's days; use labels from after them
   ~~~

   Over five seeds of each kind:

   | Window | Alerts | Error ÷ holdout error |
   |---|---|---|
   | same (20 more seeds) | 0 of 5 (0 of 20) | 0.9 to 1.0 (0.9 to 1.1) |
   | busy | 5 of 5 | 2.7 to 3.1 |
   | subtle | 3 of 5 | 1.0 to 1.1 |
   | slow-pool | 0 of 5 | 9.4 to 10.1 |

   The alert fired every time the inputs moved far, and the error did triple then. It also fired on three `subtle` windows where the error didn't change. It never fired when the slow pool got slower, the worst case: the error was ten times the holdout's, all of it in the slow pool. An input check can't see a change that leaves the inputs alone. Two broken audits were run against the reference test. One without the date check accepted the lab's own export and reported an error ratio of 1.1 and no alert, on data the model had trained on. One that dropped bad rows without counting them reported `rejected: 0` for a window with two bad rows.
4. **Done when:**
   1. Your table has at least five seeds of each kind, plus at least 20 unchanged windows for the false-alarm rate.
   2. Your test checks, over several seeds, that `same` doesn't alert, `busy` alerts with a higher error, and `slow-pool` doesn't alert while the slow pool's error is many times the fast pool's.
   3. The refusals and the rejected-row count are tested, and an audit without the date check fails your test. Make that change, watch it fail, and undo it.
   4. Your report says what the alert is good for, what it misses, and what you'd monitor instead or as well. For that, say how long labels take to arrive here, since a job's label exists only once it finishes.
5. **Stretch goal:** add a check on the labels themselves (each pool's error over a sliding window of finished jobs), and measure how many `slow-pool` jobs finish before it fires.
6. **Hints:** lesson 07 (the drift check: mean shift in training standard deviations, and the out-of-range rate), lesson 03 (the dataset's day boundaries, and why scoring on training days is a leak), lesson 04 (error overall and per pool), and lesson 05 (reading the active artifact and its recorded holdout). Reuse the event contract's decoder; don't write a second parser.

## Exercise 2: test the scheduling assumption (about 4 hours)

1. **What you're doing:** taking lesson 07's scheduling result out of its ready cohort. There, every job of a day and pool is waiting at once, on one worker. Here jobs arrive over time, two slots serve each pool, and a long job can be overtaken again and again.
2. **The finished result:** a `queue REGISTRY --load L --seed N` command:
   - for each pool, 2000 jobs with the fixture's features and costs, arriving at random (exponential gaps between arrivals). The arrival rate is set so the two slots are busy a fraction `L` of the time. `L` must be between 0 and 1;
   - the same jobs, with the same arrivals and runtimes, run three ways on two slots, never interrupting a running job: FIFO; predicted-first, which starts the waiting job with the smallest prediction from the active artifact; and an oracle that uses the true runtime, to show what a perfect model would get;
   - for each pool and policy: mean, p95, p99 and maximum wait, and the runtime of the job that waited longest.

   A test checks the simulator on a case small enough to work out by hand. It also checks that a job is never started before it arrives, that every policy runs every job once, and that the same seed gives the same arrivals.
3. **A sample session,** from the reference, five seeds at each load (wait in seconds, the range over seeds):

   ~~~text
   load 0.5 fast: mean fifo 0.07-0.09 / predicted 0.06-0.08 / oracle 0.06-0.08; p99 0.67-0.81 / 0.63-0.92; max 0.93-1.33 / 1.83-2.53
   load 0.8 fast: mean fifo 0.30-0.50 / predicted 0.22-0.32 / oracle 0.22-0.32; p99 1.38-3.32 / 2.19-4.11; max 1.70-4.04 / 8.77-16.85
   load 0.8 slow: mean fifo 0.43-0.54 / predicted 0.33-0.40 / oracle 0.33-0.40; p99 2.20-3.09 / 3.57-5.83; max 2.83-4.01 / 15.53-18.79
   load 0.95 fast: mean fifo 0.77-1.73 / predicted 0.49-0.95 / oracle 0.49-0.95; p99 2.69-6.21 / 6.06-17.34; max 3.60-6.76 / 23.46-80.02
   load 0.95 slow: mean fifo 1.47-2.17 / predicted 0.96-1.32 / oracle 0.96-1.32; p99 5.29-8.10 / 15.65-25.74; max 5.81-8.63 / 48.01-89.93
   ~~~

   The mean carried over from the ready cohort, where predicted-first had cut it from 6751 to 4852 ms. Here it fell by 10 to 17% at half load, 23 to 35% at 80%, and 35 to 45% at 95%. The model's estimates were good enough that predicted-first matched the oracle to the hundredth of a second. The tail didn't carry over: the p99 got worse in every run from 80% load (and in 7 of 10 at half load), and the longest wait grew from at most 8.6 s under FIFO to as much as 90 s. Every longest waiter was a long job, 655 to 934 ms of work where the longest in a pool ran 833 or 934 ms, overtaken by shorter ones until the queue emptied. A broken simulator that treated every job as ready at once, the cohort's assumption, gave negative waits: it started jobs before they arrived. The test caught it.
4. **Done when:**
   1. Your hand-worked case gives exactly the waits you computed for both FIFO and shortest-first, including a short job that arrives too late to jump ahead.
   2. Your report covers at least three loads with five seeds each, for both pools, with the oracle beside predicted-first.
   3. It says which part of lesson 07's result carried over and which didn't, and why the cohort model couldn't show starvation.
   4. It proposes one fix for the tail (for example, aging: a job's priority improves the longer it waits), and says how you'd measure it without giving up the mean.
5. **Stretch goal:** implement aging, and find a setting that keeps most of the mean's gain while bringing the maximum wait back near FIFO's at 95% load.
6. **Hints:** lesson 07 (the ready cohort, and what its comparison left out: real arrival times, starvation and concurrent capacity) and the maths track's [queueing module](../../../math/01-queueing/README.md) (exponential gaps, utilization, and why waits grow so fast near full load). A heap of slot free times and a heap of waiting jobs keyed by priority are enough. Process events in time order and never let a slot pick a job that hasn't arrived.

## Additional practice

[buildcast, build times for a shared build farm](exercise-buildcast.md)
