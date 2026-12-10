# 00 Before you start

> Programmable edge proxy capstone · Builds on the Cloud and network track

Use Linux with Rust and Cargo 1.94 or later, rustfmt, Clippy, Go 1.26 or later, a C compiler for the Go race detector, Bash, Python 3, and GNU tar. The portable gate uses local TCP and Unix sockets and Linux process RSS data. The matched Envoy run also needs Linux Docker with host networking. The earlier networking labs explain the measurement setup. [Networking in depth](../../01-networking-in-depth/README.md) · [Rust proxy](../../02-rust-edge-proxy/README.md) · [Control plane](../../03-proxy-control-plane/README.md)

<!-- continue: ../../03-proxy-control-plane -->

Continue in the Part 03 learner workspace. If you need a fresh one, run this from the Blueprint checkout and enter the scratch directory it prints.

~~~bash
export BLUEPRINT_ROOT="$PWD"
python3 scripts/replay_lessons.py --keep 3-tracks/cloud-and-network/03-proxy-control-plane
~~~

The capstone fixture starts the real Rust proxy and the Go mTLS sidecar with temporary keys and two instrumented origins. Keep the Blueprint checkout path available in `BLUEPRINT_ROOT` until you export the standalone project. Use fresh output paths for each capture.

## Write the design first

> ~2 h, before lesson 01

Before the lessons show you a design, write your own. Create `DESIGN.md` in your workspace from the template on [Write the design before you build](../../../design-docs.md), review it against that page's checklist (and, if you like, have an AI review it and judge each point), and fix what fails. Don't read lesson 01, the ADR or the evidence until you have: the point is to find out what you would have decided.

Your design should answer at least these questions:

- What does a route generation promise to a request already in flight, and to one sent just after the change is acknowledged?
- How does a change travel from the operator to the data plane, and what has to be true before it's accepted (who may send it, what is checked)?
- What happens when a candidate route sends traffic to an origin that is down?
- How does an operator roll back, and how do they find out which generation is live?
- What will you measure with and without reloads (throughput, latency, memory), and what difference would worry you? What makes a comparison with Envoy fair?

Leave **What changed** empty. You'll fill it in after the gate, and the export won't package your project without it.

Then continue to [Define the reload contract](01-define-the-reload-contract.md).
