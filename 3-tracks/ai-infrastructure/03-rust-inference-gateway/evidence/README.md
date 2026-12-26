# Rust inference gateway · Evidence

The reference used Rust 1.94.1 and the Cargo lock from the setup lesson. The model fixture and gateway communicate over distinct loopback listeners.

- [Gate capture](gate.txt). Parser and weighted quota tests, three real socket checks, CLI smoke test, and the framing negative control.
- [Clean lesson replay](replay.txt). A scratch build from the Markdown lessons.
- [Router gate](router-gate.txt), for lesson 08. Placement and router tests, the simulation, and five planted bugs.

The capture includes a role event seen before content, an incomplete response without a success marker, closure of the model fixture's body after cancellation, and slot reuse with the tenant charge retained. The assertions exercise the local HTTP transport and fixture behavior.

## Lesson 08: routing

Measured with Rust 1.100.1 on an 8-core laptop CPU (AMD Ryzen 7 PRO 5850U) under WSL2. Two llama.cpp servers ran Qwen2.5 0.5B (Q4_K_M), each with four slots and half of the processors. Three tenants asked about two manuals each, three requests at a time, 108 requests for each policy in three rounds.

| Policy | Prompt tokens read | First token, median | One round took |
|---|---|---|---|
| Round robin | 59% | 2.8 s | 45 s |
| Least busy | 54% | 3.1 s | 38 s |
| Prefix | 41% | 0.4 s | 34 s |
| Least work | 43% | 0.3 s | 31 s |

- The runs: [real models](runs/08-routing.txt), [simulation](runs/08-sim.txt), and [simulation with free eviction](runs/08-sim-evicting-is-free.txt), [the whole chain, with a replica removed](runs/08-chain.txt)
- The tenant probe: [as built](runs/08-probe.txt), 2.26 s for the other tenant, and [with a shared fingerprint](runs/08-probe-shared-fingerprint.txt), 0.04 s

What this shows and doesn't: policies that know where a prompt was read did less work and finished sooner. The difference between the last two is too small to call here. The simulation prefers `least-work`, most clearly on eight replicas, and that wasn't measured. A CPU reads prompts slowly, so remembering pays more here than on a GPU.
