# Design · Change a live proxy's routes without dropping a request

> The Blueprint's reference design document, written for the reference archive after the capstone was built, from lesson 00's prompt. It can't show a real before-and-after: its **What changed** section records what the build and its evidence settled that the design left open. Yours, written before lesson 01, is the one that teaches you something.

## Problem
Operators need to move traffic between origins (a new release, a failing
origin, a rollback) while the proxy keeps serving. Restarting the proxy for
each change drops or delays requests in flight, and a change that sends
traffic to a dead origin turns a routine edit into an outage.

## Constraints and non-goals
- The Rust proxy from Part 02 and the Go control plane from Part 03, on one host.
- Changes arrive only through the authenticated (mTLS) management path.
- Two origins and two routes, `/a/` and `/b/`.
- Non-goals: persisting routes inside the proxy, multiple proxy instances,
  HTTP/2, capacity planning beyond the measured rates.

## Options
1. Restart the proxy on each change, with a listener handoff and a drain.
   Familiar, but needs a handoff protocol and makes every change a restart.
2. Re-read the route when the origin responds. Simple to write, but a newer
   route could invalidate a request the proxy already accepted.
3. Publish a numbered, validated snapshot; each request picks its origin
   once and keeps it. Needs ordering, a digest and readback, but no restart.

## The choice
Option 3. Accept that the live generation lives only in the proxy's memory:
after a restart, the operator's own record of the desired snapshot is the
truth, and the operator reconciles it.

## How you'll know
- A request held at the old origin across a change completes there, and a
  request sent after the acknowledgement reaches the new one. A control that
  drops the held request must fail the same check.
- At 120 req/s with four applied changes and one rejected, no drops,
  timeouts, resets or wrong bodies. Any one means the design is wrong.
- A candidate pointing at a down origin is rejected before it is sent, and
  readback shows the previous generation still serving.
- Matched against direct and Envoy at the same offered rates, the proxy's
  p99 stays within a millisecond of Envoy's; if not, profile the hot path.
- The proxy's memory stays flat across reloads (sampled RSS).

## Risks
- A restart loses the live generation. Noticed by: status readback after
  any restart. Response: reapply from the operator's record.
- Health checks are a point in time; an origin can fail just after one.
  Noticed by: the data plane's timeouts and breaker. Response: those, not
  the controller, protect requests.
- A same-host benchmark measures the fixture as much as the proxy.
  Noticed by: the direct path's numbers. Response: compare paths, don't
  quote capacity.

## What changed
- The update window, health checks and management round trip included,
  was 5.34–7.40 ms, short enough that an overlapping request could use
  either origin. The held-request check and the readbacks, not timing,
  are what show the before and after.
- The higher comparison rate became 2,500 req/s, not 5,000: at 5,000 the
  load driver itself dropped requests in an Envoy pilot (166 driver-cap
  drops), which would have measured the driver.
- All three paths kept pace at 200 and 2,500 req/s, so these runs show
  latency at a load, not capacity. The Rust p99 was at or below Envoy's
  at both rates.
- The profile found the cost in formatting each upstream address. Caching
  the parsed authority made URI construction 1.78× faster in isolation;
  the HTTP benchmark, dominated by other work, measures the final build.
- Peak RSS was about 4 MB steady and about 4.1 MB with reloads: flat.
