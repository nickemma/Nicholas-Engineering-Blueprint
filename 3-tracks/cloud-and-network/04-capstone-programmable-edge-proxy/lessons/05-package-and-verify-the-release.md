# 05 Run the gate and package the release

> Programmable edge proxy capstone · Week 2 · Builds on lesson 04

## The problem

A reviewer should be able to reproduce the behavior and measurements without manually assembling the lessons.

## The mental model

The portable gate exercises the real management path, the held-request invariant, and a paced reload. The negative control is a disposable binary, built with the `continuity-control` feature, that fails a request if its route changes before the response leaves the proxy.

## The pattern

Run the gate, archive the standalone inputs with your own captured results, and rebuild the extracted project in an empty directory. Include the design record with the measured limits and the restart procedure.

## Build it

### Step 1 — Prove the gate sees the failure

Add a disposable build that breaks continuity on purpose: behind a `continuity-control` feature, the proxy fails a request with HTTP 503 if its route changed while it was in flight. The gate builds it and requires the handoff test to catch the interrupted held request. Normal builds never include it.

<details>
<summary>Hint</summary>

Record the route and its origin slot just after selection, and compare them again before the response is returned. The gate's Clippy run uses `--all-features`, so this block is compiled on every gate run, and the compiler points you here if something it calls, such as `origin_for`, is renamed or removed. It works the route out from the path by itself, so a change to selection that still compiles is yours to check against it.

</details>

<details>
<summary>Implementation</summary>

Find these regions in `Cargo.toml` in order.

<!-- edit: Cargo.toml -->
~~~toml
[features]
cpu-profile = ["dep:pprof"]
~~~

Replace the selected lines with this block.

~~~toml
[features]
cpu-profile = ["dep:pprof"]
continuity-control = []
~~~

Find these regions in `src/http.rs` in order.

<!-- edit: src/http.rs -->
~~~rust
            _ => return reply(StatusCode::NOT_FOUND, "no route"),
        };
~~~

Replace the selected lines with this block.

~~~rust
            _ => return reply(StatusCode::NOT_FOUND, "no route"),
        };
        // Negative control only: remember the route and slot this request chose.
        #[cfg(feature = "continuity-control")]
        let continuity = {
            let route = usize::from(parts.uri.path().split('/').nth(1) == Some("b"));
            (route, self.routes.origin_for(route))
        };
~~~

<!-- edit: src/http.rs -->
~~~rust
        attempt.finish(healthy, Instant::now());
        match outcome {
~~~

Replace the selected lines with this block.

~~~rust
        attempt.finish(healthy, Instant::now());
        // Negative control only: a correct proxy never does this.
        #[cfg(feature = "continuity-control")]
        if self.routes.origin_for(continuity.0) != continuity.1 {
            return reply(StatusCode::SERVICE_UNAVAILABLE, "route changed in flight");
        }
        match outcome {
~~~

</details>

### Step 2 — Record the design decisions

Write the decision record a reviewer reads first: how a route change is published, the alternatives you rejected, and the operating limits you measured.

<details>
<summary>Implementation</summary>

Create `ADR.md`.

<!-- file: ADR.md -->
~~~~markdown
# ADR 001 · Publish route generations without disrupting requests

## Decision

The Go controller publishes a validated route snapshot through the authenticated sidecar. The Rust process checks ordering and the digest, then publishes the slot mapping while holding its short routes lock. Each request selects its origin once and holds that reference through the exchange. Pool and breaker state remain attached to the physical origin slots. An identical retry returns the current generation, and rollback reapplies a previous route order at a newer generation.

Cache the parsed HTTP authority at origin setup. The per-request URI still gets its original path and query. The old authority construction remains available in the instrumented profile command for comparison.

## Alternatives considered

Restarting the worker on each config change would require a separate listener handoff and drain protocol. Making the route decision again when the upstream responds would let a newer configuration invalidate work already accepted. A snapshot with a request-local origin selection directly covers the live route change used in this release.

## Operational boundaries

- The proxy keeps two origin addresses and its active generation in memory. Keep the desired snapshot in the operator's deployment record and reconcile it after restart. Query status before applying a change or deciding how to retry.
- Health probes observe the configured origins at a point in time. They can reject a candidate before it is sent, and each request still uses the data plane's timeout, capacity limit, and breaker.
- The gate holds a request on each side of the swap and exercises ongoing HTTP/1.1 traffic at 120 offered requests per second. This establishes continuity for the reference update schedule. The deployment model starts the control plane and proxy on one host.
- Steady throughput and latency include the driver and same-host origin. The sampled RSS is for the Rust process. The CPU profiles isolate origin URI construction. Each metric answers a different question about the tested workload.

## Evidence

The capture directory includes request timestamps, outcomes and origin identities, update windows, memory samples, direct and Envoy baseline results, and paired CPU profiles and timings.
~~~~

</details>

### Step 3 — Collect your results

Move the captures from lessons 03 and 04 into one `results/` directory. Add `results/README.md` with your own numbers: the managed steady and reload rates and latencies, the direct, Rust, and Envoy comparison, and the before and after profile timings, each linked to its raw file.

<details>
<summary>Hint</summary>

The archive's `evidence/` is your `results/`, so a reviewer sees what your machine measured. The export helper refuses the Blueprint's reference evidence and a results directory without a README. Compare your numbers with the [reference results](../evidence/README.md) and explain any large difference by host, not by guesswork.

</details>

### Step 4 — Compare your design with what you built

Open the `DESIGN.md` you wrote before lesson 01 and fill in its **What changed** section, as [Write the design before you build](../../../design-docs.md#after-the-gate-what-changed) describes: each prediction in **How you'll know** next to what you measured and the file in `results/` that shows it; each place where the lessons' design differs from yours, and which you'd choose now; each risk, and whether it happened. The export refuses to package your project without that section.

### Step 5 — Verify the archive

Export the locked source, runnable gate, benchmark and profile commands, your results, the decision record, and your design document. Extract into a fresh directory and run its portable gate.

## Check it

~~~bash
module="$BLUEPRINT_ROOT/3-tracks/cloud-and-network/04-capstone-programmable-edge-proxy"
bash "$module/gate/run.sh" "$PWD"
mkdir results
mv pilot steady managed-steady.json reload.json edge-profile results/
# write results/README.md and DESIGN.md's "What changed" before exporting
release=$(mktemp -d)
bash "$module/gate/export.sh" "$PWD" "$PWD/results" "$release/switchyard-edge-capstone.tar.gz"
tar -xzf "$release/switchyard-edge-capstone.tar.gz" -C "$release"
cd "$release/switchyard-edge-capstone"
bash gate/run.sh "$PWD"
~~~

<!-- run: test -s ADR.md && bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/04-capstone-programmable-edge-proxy/gate/run.sh" "$PWD" -->

The reference gate caught an interrupted held request. The clean export passed its own gate. [Gate and export instructions](../gate/README.md) · [Exercises](../exercises.md) · [Self-check](../self-check.md)

## If it goes wrong

If the archive build needs anything from the checkout, check which dependency or script the export omitted. Confirm that the negative test returned HTTP 503 for the held request.
