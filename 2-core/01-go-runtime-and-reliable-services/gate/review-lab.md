# Gate: the review lab

**Write your review before you read this page.** Each check below is named after the problem it looks for.

`gate/review-lab.sh` checks the [review lab](../review-lab.md): the completion-notification pull request, reviewed and fixed in your own module.

~~~bash
bash gate/review-lab.sh ~/blueprint/switchyard
~~~

It needs Go, `curl`, and nothing else listening on ports 18280, 18290 and 19290. It takes about a minute, then runs the [module's gate](README.md) on the same code, about another minute.

## What it checks

1. `REVIEW.md` at the top of your module has at least three findings. Each one is a `##` heading with `[blocking]` or `[nit]` and a `file:line` that exists in your module, followed by a `Reproduce` line and a code block. It checks the shape, not whether you're right; the lab's worked review is for that.
2. `gofmt`, `go vet` and `go test -race` are clean.
3. It builds your control plane and worker with `-race` and starts them with `NOTIFY_URL` pointing at its own receiver, `NOTIFY_TIMEOUT=500ms` and `NOTIFY_QUEUE_CAPACITY=50`. Then the receiver:
   - **answers.** 100 jobs; each must be notified exactly once.
   - **hangs.** It accepts every request and never answers. 1,000 jobs arrive over 5 seconds. Every job must still finish; `notify_queue_depth`, sampled every 100 ms, must never exceed 50; and once the receiver recovers, every request it held must have been given up by Switchyard within `NOTIFY_TIMEOUT` plus a second.
   - **recovers.** Every finished job must be accounted for as `notify_sent_total + notify_failed_total + notify_dropped_total`. A new job must be notified within 5 seconds, and `go_goroutines` must come back to within 3 of what it was before the hang.
4. SIGTERM stops the control plane within its 5-second grace period, and the race detector reported nothing.
5. The [module's gate](README.md) passes on the same code.

## A fail looks like

The pull request as written, before any fix, with no `REVIEW.md` yet (only the review lab's lines are shown; the module's gate passes):

~~~text
FAIL  REVIEW.md: write your review in REVIEW.md at the top of your module, before you fix anything
FAIL  the notification queue stays within NOTIFY_QUEUE_CAPACITY
      notify_queue_depth reached 989 with NOTIFY_QUEUE_CAPACITY=50. Memory grows with every job while the receiver is down.
FAIL  each request to a hung receiver is given up within NOTIFY_TIMEOUT (500ms)
      14 of 14 requests were held longer than 1.5s, 14 still open; the longest for 8.5 s
FAIL  goroutines come back to the baseline
      32 before the receiver hung; 48 ten seconds after it recovered. Something starts goroutines that never end.
~~~

Fixing one thing at a time shows that each check stands on its own:

| Fixed | Still fails |
|---|---|
| Only the request's deadline | The queue bound, and goroutines (31 before, 46 after): each send that times out still leaves its goroutine waiting to report |
| Only the goroutine (a buffered channel) | The queue bound, and the hung requests: all 14 still open 8.5 s later |
| Only the queue bound | The hung requests, and goroutines (32 before, 48 after) |
| Everything, but a full queue makes `Enqueue` wait | `jobs keep finishing while the receiver hangs`: 81 of 1,000 completed in 15.5 s, because `Finish` runs under the coordinator's lock. The pull request's own `TestEnqueueNeverWaits` fails too |

A pass is shown in the [review lab](../review-lab.md#step-4-fix-it).
