# Networking in depth · Exercises

This page has three exercises, and none has solution code. All of them are optional practice. The module is done when [the gate](gate/README.md) passes. Compare with the [gate and evidence](gate/README.md).

Use the same report format for each: the topology, the offered work, the configuration, what you observed, and the evidence for your conclusion.

## Exercise 1: fix the queue (about 4 hours)

1. **What you're doing:** lesson 04's comparison, done properly: more runs, in a random order, with the calibration checked first, and a second question: when two flows share the link, does the queue decide who gets it?
2. **The finished result:** a script that runs in the lab container, like the gate's experiments, and a short report from a summary script. With the same 20 Mbit/s shaping and 40 ms nominal RTT throughout:
   - calibrate first: idle RTT, receiver goodput, and the shaped queue's counters, before any comparison;
   - five runs each of a deep FIFO (`pfifo limit 700`) and FQ-CoDel, in a **shuffled** order you record, keeping each run's idle and loaded RTT, the shaped queue's drops, and goodput;
   - three runs per queue of two competing flows started together, one CUBIC and one BBR if the kernel offers it, Reno if not.
3. **A sample session,** the reference run's summary:

   ~~~text
   controllers: reno cubic
   calibration: idle RTT 40.2 ms, goodput 18.94 Mbit/s
   run order: deep deep deep managed deep managed managed managed deep managed
   deep (pfifo): loaded RTT per run 136.0, 135.0, 135.0, 127.0, 134.0 ms; median 135.0, range 127.0-136.0
     drops per run [0, 0, 0, 0, 0]; goodput 18.94, 18.95, 18.95, 19.06, 18.94 Mbit/s
   managed (fq_codel): loaded RTT per run 40.4, 40.5, 40.4, 40.4, 40.4 ms; median 40.4, range 40.4-40.5
     drops per run [5, 5, 5, 5, 5]; goodput 18.27, 18.62, 18.62, 18.62, 18.61 Mbit/s
   competing flows, deep: cubic 1.73, reno 11.69; cubic 0.54, reno 12.67; cubic 1.73, reno 11.70 Mbit/s
   competing flows, managed: cubic 9.56, reno 8.73; cubic 9.57, reno 8.73; cubic 9.98, reno 8.32 Mbit/s
   ~~~

   FQ-CoDel kept the loaded RTT at the idle RTT by dropping five packets a run, and paid about 2% of goodput for it. The deep FIFO dropped nothing and added about 95 ms of queueing. With two flows, the FIFO let Reno take most of the link every time; FQ-CoDel split it nearly evenly.
4. **Done when:**
   1. Your report gives each run's values, then the median and the spread, for both queues, and says the calibration matched the configured link before the comparison started.
   2. It says whether the two queues' ranges overlap, and so whether five runs were enough for this difference.
   3. It explains the shares: why per-flow queueing evens them out, and what your sample covers and doesn't (one kernel, two controllers, flows started together, five seconds).
5. **Stretch goal:** start the second competing flow two seconds after the first, and see whether the FIFO's winner changes.
6. **Hints:** lesson 01 (the topology, `shape`, and calibration), lesson 03 (controllers, and what the kernel offers in `tcp_available_congestion_control`), and lesson 04 (paired probes, and reading the queue's own counters). `shuf` puts a list in random order; write the order down before the runs start.

## Exercise 2: measure a real path you control (about 4 hours, over two days)

1. **What you're doing:** taking the lab's methods to a path that isn't simulated, between two hosts you control (two cloud VMs, or a home machine and a VM), so you meet what the namespace fixture leaves out.
2. **The finished result:** a report with, at two times of day and at least five runs each time:
   - idle RTT, loaded RTT, and throughput, with the commands that produced them;
   - an estimate of the bandwidth-delay product, beside the window and `rtt` fields `ss -ti` showed during a transfer;
   - if both hosts offer them, CUBIC and BBR runs with the same settings, with the retransmission and window evidence you looked at **before** you chose a diagnosis;
   - one way the real path behaved that the namespace fixture didn't reproduce.
3. **The shape of one entry,** an illustration, not a result (yours will differ in every number):

   ~~~text
   Evening, 5 runs, CUBIC, 10 s each
   Idle RTT:     median 31.8 ms (31.2-33.0)
   Loaded RTT:   median 74.0 ms (52.1-118.3)
   Throughput:   median 182 Mbit/s (141-197)
   BDP estimate: 182 Mbit/s x 31.8 ms = 723 KB; ss -ti showed cwnd 410 x 1448 B = 594 KB
   Diagnosis:    window-limited, not loss-limited: 0-2 retransmits per run
   Not in the fixture: loaded RTT varied 2x between runs; the fixture's never did
   ~~~
4. **Done when** a reviewer can answer yes to each:
   1. Could I repeat every number from your commands?
   2. Is the spread reported, and is any difference you claim bigger than it?
   3. Did the diagnosis come from the window and retransmission evidence, not from the throughput alone?
5. **Stretch goal:** repeat the controller comparison while a third flow you control runs in the background.
6. **Hints:** lesson 02 (separating window limits from loss, and the bandwidth-delay product) and lesson 03 (comparing controllers fairly). Keep the test traffic on hosts and links you own or are allowed to load.

## Exercise 3: impair a Switchyard dependency (about 4 hours)

1. **What you're doing:** putting this module's impairment on a real service's internal link: between your Switchyard worker and the API it calls, in the Core 03 Docker Compose stack, and finding out what the user sees.
2. **The finished result:** a report comparing a healthy link with 40 ms of delay and 1% loss on the worker's side, at the same offered load. Then the same two conditions again with one input changed, and the recovery after you remove the impairment. For each run keep: the end-to-end time in the system from submission to completion (p50, p99), completed and failed jobs, and the API's `jobs_handed_back_total`. Extend Core 03's `loadjobs` to print the percentiles.
3. **A sample session,** from the reference run, at 5 jobs a second for 10 seconds, each job running 200 ms. `impair` runs `tc` in a helper container that shares the worker's network namespace (`docker run --rm --net container:WORKER --cap-add NET_ADMIN ... tc ...`), so nothing on the host changes:

   ~~~text
   $ loadjobs -addr http://127.0.0.1:18080 -rate 5 -for 10s -job 200ms
   sent 50 jobs in 10.0 s (5.0/s): 50 accepted, 0 refused with 503
   all done after 10.9 s: 50 jobs finished, 4.57 per second
   time in the system: p50 0.59 s, p99 0.90 s, max 0.91 s; 50 completed, 0 failed
   $ impair qdisc add dev eth0 root netem delay 40ms loss 1%
   $ loadjobs -addr http://127.0.0.1:18080 -rate 5 -for 10s -job 200ms
   sent 50 jobs in 10.0 s (5.0/s): 50 accepted, 0 refused with 503
   all done after 15.1 s: 50 jobs finished, 3.31 per second
   time in the system: p50 2.64 s, p99 4.96 s, max 5.06 s; 50 completed, 0 failed
   ~~~

   Every job still completed, and none was handed back, but p99 went from 0.90 s to 4.96 s. The one worker makes several calls to the API for each job, each now 40 ms longer, so it finished fewer than 5 jobs a second, and the queue grew. With the lease TTL changed from 3 s to 500 ms, the same pair of runs gave p99 1.09 s and 6.06 s, with one job handed back, in the healthy run. After the impairment was removed, the next run's p99 was 0.95 s.
4. **Done when:**
   1. Your report has both conditions at matched load, before and after your one change, with the numbers above for each.
   2. It compares the API's own request latency, from its metrics, with the time in the system, and explains the difference.
   3. It says what a caller can and can't conclude from a timeout here: whether the job ran, whether it ran twice, and what to do next.
   4. It shows the recovery: the first run after the impairment is gone, and how long it took to drain what had queued.
5. **Stretch goal:** run three workers, impair only one of them, and see whether the healthy two hide the slow one from the user.
6. **Hints:** lesson 01 (`netem` delay and loss) and lesson 08 (what an impaired internal link looks like from each side). Core 03's lesson 04 has `loadjobs`, and its lesson 07 the worker's lease and handing jobs back. A Docker container with no `tc` of its own can still be impaired from another container that joins its network namespace.
