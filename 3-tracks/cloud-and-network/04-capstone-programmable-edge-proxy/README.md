# 04 Capstone: a programmable edge proxy

> Cloud and network track · 2 weeks at 12–15 hours a week · Status ready

## What you'll ship

Package the Rust proxy and Go control plane as a standalone project with operator commands to start the services, publish and read back a route generation, roll back, and reproduce the measurements. Use the authenticated management path to change routes while the HTTP data plane keeps serving. Publish your project in a public repository or use a workplace deployment, with raw benchmarks, paired CPU flame graphs, and a design document or architecture decision record. [Rust proxy](../02-rust-edge-proxy/README.md) · [Control plane](../03-proxy-control-plane/README.md)

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

In plain terms, you'll have a proxy whose routing you can change while it's serving traffic, without dropping a single request.

- **A Rust HTTP proxy** in front of two backend servers (origins). Requests to `/a/` and `/b/` go to whichever origin the current route says.
- **A Go control plane** that changes those routes through an authenticated (mTLS) management path. Each change is a numbered **generation**. You can read back which generation is live, and roll back to an earlier route.
- **Safe changes.** The controller health-checks both origins before publishing, so a broken candidate is rejected and the old route keeps serving. A request already in flight finishes at the origin it started on, and requests sent after the acknowledgement go to the new one.
- **Measurements you can defend.** Throughput, latency and memory with and without reloads, a matched comparison with Envoy (a widely used production proxy), and before and after flame graphs for one change to a hot code path.
- **A release someone else can rebuild:** locked source, operator commands, raw results, and a design decision record.
- **Your own design, checked against reality.** Before lesson 01 you write a short design document with your own choices and how you'd measure them; after the gate you record what changed and why. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **Origin:** a backend server the proxy forwards to.
- **Generation:** the version number of a published route.
- **Cutover:** the moment new requests start using the new route.
- **RSS:** the memory a process is actually using.

## A sample session

This is real output from the finished project, with two small origins answering `hello from origin A` and `hello from origin B`, and the proxy and sidecar started as in [the standalone README](gate/standalone.md). `$CA_PEM` and `$CONTROLLER_PEM` are the lab's certificate files.

~~~text
$ curl -s http://127.0.0.1:8080/a/; curl -s http://127.0.0.1:8080/b/
hello from origin A
hello from origin B

$ ./edge-control status https://127.0.0.1:8443 "$CA_PEM" "$CONTROLLER_PEM"
{"result":"current","snapshot":{"generation":0,"order":[0,1],"digest":"83b97b859aa5f81b2f0f86ba2a675efaf515ad2d5e2b8652cf2de7e1c2267350"}}

$ ./edge-control apply https://127.0.0.1:8443 "$CA_PEM" "$CONTROLLER_PEM" "$ORIGIN_A" "$ORIGIN_B" 1 1,0
{"result":"applied","snapshot":{"generation":1,"order":[1,0],"digest":"b0e4f9bb7b55e4b181760ae93c958c14b451a7556206dfa952d81f0f2165a9da"}}

$ curl -s http://127.0.0.1:8080/a/; curl -s http://127.0.0.1:8080/b/
hello from origin B
hello from origin A

$ # origin A starts failing its health check; try to switch back to it
$ ./edge-control apply https://127.0.0.1:8443 "$CA_PEM" "$CONTROLLER_PEM" "$ORIGIN_A" "$ORIGIN_B" 2 0,1
origin 0 unhealthy: HTTP 503
$ ./edge-control status https://127.0.0.1:8443 "$CA_PEM" "$CONTROLLER_PEM"
{"result":"current","snapshot":{"generation":1,"order":[1,0],"digest":"b0e4f9bb7b55e4b181760ae93c958c14b451a7556206dfa952d81f0f2165a9da"}}
$ curl -s http://127.0.0.1:8080/a/; curl -s http://127.0.0.1:8080/b/
hello from origin B
hello from origin A

$ # origin A recovers; roll back
$ ./edge-control apply https://127.0.0.1:8443 "$CA_PEM" "$CONTROLLER_PEM" "$ORIGIN_A" "$ORIGIN_B" 2 0,1
{"result":"applied","snapshot":{"generation":2,"order":[0,1],"digest":"83b97b859aa5f81b2f0f86ba2a675efaf515ad2d5e2b8652cf2de7e1c2267350"}}

$ curl -s http://127.0.0.1:8080/a/; curl -s http://127.0.0.1:8080/b/
hello from origin A
hello from origin B

$ curl -sS --cacert "$CA_PEM" --resolve sidecar.edge.invalid:8443:127.0.0.1 https://sidecar.edge.invalid:8443/   # no client certificate
curl: (55) Send failure: Connection reset by peer
~~~

On the last command, curl may instead report `alert certificate required`; either way, the sidecar refuses a caller without a client certificate. The digests and the exact error wording can differ on your machine. What must match: generations only move forward, `/a/` and `/b/` swap only after an `applied` acknowledgement, and a rejected candidate leaves the previous generation serving.

## Tools

| Tool | Version | What it's for | Where you met it |
|---|---|---|---|
| Rust, Cargo, rustfmt, Clippy | 1.94 or later | Build and lint the proxy | [Core 04](../../../2-core/04-rust-foundations/README.md), [Core 05](../../../2-core/05-rust-for-systems/README.md) |
| Tokio and Hyper (crates, locked in `Cargo.lock`) | as locked | The async runtime and the HTTP/1.1 server and client | [Cloud 02](../02-rust-edge-proxy/README.md) |
| Go, with a C compiler for the race detector | 1.26 or later | The controller, the mTLS sidecar and the load driver | [Foundations 03](../../../1-foundations/03-go-from-zero/README.md), [Core 01](../../../2-core/01-go-runtime-and-reliable-services/README.md) |
| mTLS certificates (a CA and two leaves) | — | Only the controller may change routes | [Core 08](../../../2-core/08-shipping-safely/README.md), [Cloud 03](../03-proxy-control-plane/README.md) |
| `edge-bench` (the Go load driver you wrote) | — | Sends requests on a fixed schedule and records every outcome | [Cloud 02 lesson 06](../02-rust-edge-proxy/lessons/06-compare-with-envoy.md) |
| Python 3 | 3 | Runs the benchmark matrix and summarises it | [Foundations 04](../../../1-foundations/04-python-and-the-internet-from-zero/README.md) |
| Docker with host networking, and the Envoy image pinned by digest | Envoy 1.38.5 | The matched comparison with a production proxy | [Cloud 02 lesson 06](../02-rust-edge-proxy/lessons/06-compare-with-envoy.md) |
| pprof-rs and inferno (crates, behind a Cargo feature) | pprof 0.15.0 | Sample CPU stacks in the proxy and draw the flame graph | **New here**, in [lesson 04](lessons/04-profile-the-origin-uri-path.md). Reading flame graphs is from [Core 06 lesson 03](../../../2-core/06-linux-networking-and-profiling/lessons/03-computing-cpu-profiles-and-flame-graphs.md). |
| GNU tar | — | Packs the release | — |

## What your machine needs

- **Operating system:** Linux. No GPU is needed.
- **Disk:** about 1.5 GB free: roughly 1 GB for the Rust and Go builds, and 0.3 GB for the Envoy image.
- **Memory:** modest. The proxy itself stayed near 4 MiB of RSS in the reference runs.
- **Downloads:** the Rust crates and Go modules on the first build, and the Envoy image for the comparison.
- **Docker** with Linux host networking, for the Envoy comparison only. The gate runs on loopback without it.

## What you hand in

- [ ] The gate passes ([lesson 05](lessons/05-package-and-verify-the-release.md)), including the held-request handoff in both directions and the negative control.
- [ ] A release archive with locked source that rebuilds and passes its own gate in a fresh directory.
- [ ] A README with the operator commands: start, publish, read back, roll back, and reproduce every measurement.
- [ ] Your per-request outcomes, update timings and RSS samples for the steady and reload trials, with the exact settings.
- [ ] Before and after flame graphs on equivalent requests, plus unprofiled timings. A change that gave no speedup is a valid result if you explain it.
- [ ] A design decision record covering the cutover contract and what your measurements do and don't show.
- [ ] Your `DESIGN.md`, written before lesson 01, with its **What changed** section filled in after the gate ([Write the design before you build](../../design-docs.md)).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Define the reload contract](lessons/01-define-the-reload-contract.md) | Establish publication as the cutover. Verify that a held request keeps its origin and a post-acknowledgement request sees the new route. |
| 1 | 02 | [Reload and roll back under traffic](lessons/02-reload-under-traffic.md) | Keep a paced workload running through multiple route changes, rollback, and a rejected candidate. Save the request outcomes and read-back generations. |
| 2 | 03 | [Measure throughput, latency, and memory](lessons/03-measure-throughput-and-memory.md) | Repeat the matched steady-state HTTP/1.1 comparison with direct and Envoy baselines. Measure managed Rust throughput, latency, and sampled RSS with and without reloads. |
| 2 | 04 | [Profile and change one hot path](lessons/04-profile-the-origin-uri-path.md) | Compare CPU stacks and unprofiled timings for equivalent URI inputs before and after caching the parsed origin authority. Check response and reload behavior again. |
| 2 | 05 | [Run the gate and package the release](lessons/05-package-and-verify-the-release.md) | Export locked source, run and benchmark commands, profiles, and the design record. Rebuild and run the gate from the export. |

The integration and release harness are new. The benchmark builds on the [Part 02 comparison](../02-rust-edge-proxy/evidence/README.md), including its direct baseline and accounting for driver drops.

## The gate

- Hold a request at origin A, publish a route to origin B, and send a new request after the acknowledgement. Require the held request to finish at A and the new request to finish at B. Repeat in reverse on rollback. Build the disposable `continuity-control` feature, which interrupts the held request at publication, and require the continuity assertion to fail.
- Put a bounded workload through repeated reloads and at least one rejected update. Choose a load that completes cleanly in a preliminary steady run. Require every scheduled request to return the expected payload and an origin allowed by the observed cutover, with zero timeouts, resets, unexpected HTTP statuses, or driver drops in the reload trial. Verify the live generation and origin after rejection.
- Retain per-request outcomes, update timings, and RSS samples. Report steady-state and reload trials with the exact settings and run-to-run spread. Compare the before-and-after CPU profiles on equivalent requests. The gate accepts measured results with a supported interpretation, including a change that yields no speedup.
- Rebuild and run the portable checks from the standalone export. Include the benchmark and profile commands, your own captures with a summary of them, and your design decision record with the release.

[Run the gate](gate/README.md) · [Reference results](evidence/README.md) · [Standalone release archive](evidence/switchyard-edge-capstone.tar.gz)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Start the services, publish a route, read back its generation, and roll back with the operator commands. |
| Intermediate | Keep traffic flowing through reloads and a rejected update, and show from per-request outcomes that no request was lost. |
| Senior | Defend the cutover contract and the benchmark and profile results, including a change that gave no speedup, and hand over a release another operator can rebuild. |

## Practice

- Narrow the cutover window, compare reloads at several loads, and prove a stranger could operate the release from its README. [Exercises](exercises.md)
- Explain the boundary between the continuity, memory, and CPU evidence. [Self-check](self-check.md)
