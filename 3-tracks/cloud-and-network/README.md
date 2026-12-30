# Track: Cloud and network

> About 27–33 weeks: 13–19 of its own, depending on the capstone you pick, plus 14 in shared units · Builds on: the end of the core · Status: ready

## Who it's for

You want to build the systems traffic flows through: proxies, load balancers, edge networks, and the cloud platforms under them.

## Roles it targets

Network Software Engineer; Edge Engineer; Platform Engineer; Infrastructure Engineer; Cloud Infrastructure Engineer; Site Reliability Engineer. See [career.md](../../career.md).

## Shared units it needs

Skip any you've already done on another track.

- [Kubernetes and delivery](../shared-units/kubernetes-and-delivery/README.md) (6 weeks)
- [AWS and Terraform](../shared-units/aws-and-terraform/README.md) (2 weeks)
- [Messaging and resilience](../shared-units/messaging-and-resilience/README.md) (2 weeks)
- [Tenancy and abuse control](../shared-units/tenancy-and-abuse-control/README.md) (4 weeks)

## Parts

| Part | What you learn and build |
|---|---|
| [01 Networking in depth](01-networking-in-depth/README.md) | Congestion control, bufferbloat, HTTP/2 and HTTP/3, CDNs, anycast and BGP, partial partitions |
| [02 A Rust edge proxy](02-rust-edge-proxy/README.md) | L4/L7, connection pooling, circuit breaking; then Envoy beside it on the same benchmark |
| [03 The proxy's control plane](03-proxy-control-plane/README.md) | Config push, health checks, mTLS rotation, a sidecar, OpenBao, signed webhooks and SSRF, eBPF/XDP |
| [04 Capstone: a programmable edge proxy](04-capstone-programmable-edge-proxy/README.md) | Benchmarked for requests per second, memory and zero-downtime reloads |
| [05 Containers from the kernel up](05-containers-from-the-kernel-up/README.md) | Namespaces, cgroups, images by digest, overlayfs, a network without root, seccomp, in a runtime you write in Rust. Only if you pick the container orchestrator |
| [06 Capstone: a container orchestrator](06-capstone-container-orchestrator/README.md) | An agent, a scheduler and a door: placing by requests, leases, rollouts that lose nothing, checked through chaos |

**Pick one capstone:** the programmable edge proxy (04), or the container orchestrator (05, then 06). Both come after parts 01–03.
