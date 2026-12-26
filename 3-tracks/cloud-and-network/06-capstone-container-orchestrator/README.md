# 06 Capstone: a container orchestrator

> Cloud and network track · Time 2.5 weeks at 12–15 hours a week · Builds on [Containers from the kernel up](../05-containers-from-the-kernel-up/README.md) · Status ready · One of the track's capstones: pick this or the [programmable edge proxy](../04-capstone-programmable-edge-proxy/README.md)

## What you'll build

Take `rb`, the runtime from [Cloud 05](../05-containers-from-the-kernel-up/README.md) that starts one container, and build what decides *which* containers should run, *where*, and what happens when a machine dies. An agent in Rust looks after the containers of one node. A control plane in Go remembers what was asked for, finds places, and repairs. A door in Go sends each request to a replica that can answer it.

It's a small Kubernetes, in about 2,000 lines that you can hold in your head: scheduling by processor time and memory, health checks, leases, rollouts without lost requests, and going on without the control plane. [Distributed systems fundamentals](../../../2-core/07-distributed-systems-fundamentals/README.md) · [Kubernetes and delivery](../../shared-units/kubernetes-and-delivery/README.md)

**The nodes aren't machines.** Everything runs on one laptop: a node is an agent and its containers in one cgroup, with a processor, an amount of memory, an address and a disk directory of its own. You can pull its plug and freeze it, and the control plane sees exactly what it would see with a real one. It never sees a slow or broken network.

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

In plain terms, you'll have a system that you tell once what should run, and that keeps it that way while nodes die, programs crash, and versions change.

- **An agent that repairs.** It restarts what crashes, hangs or needs too much memory, says why, and doesn't make things worse by hurrying.
- **A scheduler you can argue about.** Four strategies played the same 40 games. The fullest cluster and the smallest damage come from different ones.
- **A dead node replaced in 2.3 seconds,** of which two are patience. And a control plane whose own restart moves nothing.
- **Rollouts that lose nothing.** Not one `POST` in 25 rollouts back to back, with a program that dies in the middle of its work when it's asked to stop.
- **Traffic without a control plane.** Kill `orchd`, and the clients don't notice.
- **Two bugs that only chaos found.** One had been there since week 1, past every test.
- **A limit found by asking how it grows.** Finding places for 3,000 replicas took half a minute, and now takes 62 ms.
- **A gate that checks the checks:** twelve negative controls, each putting back one bug that the lessons taught you to avoid.
- **Your own design, checked against reality.** You write a short design document before lesson 01, and record what changed, and why, at the end. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **Node:** something that runs containers. **Replica:** one running copy of a service.
- **Request:** the processor time and memory a replica asks for. Places are given by requests, not by use.
- **Lease:** how long a node is believed in after its last word.
- **Reconcile:** compare what should be with what is, take a step, and do it again.
- **Drain:** send nothing new to a replica and wait until its last request is done.
- **Control plane** decides. **Data plane** carries the requests, and goes on without it.

## A sample session

This is real output from the finished project. Node a loses its power between the second and the third command.

~~~text
$ orchctl apply web.json; sleep 1; orchctl status
web runs 127.0.0.1:5001/web@sha256:7e0d9d66cb1344c76a4220729efc5c1ef7dbad9943ef0e33acd0b32e38dab4d5
web  4 of 4 ready  7e0d9d66
  web-bs7xgu  7e0d9d66  a  ready     127.0.1.1:20000  
  web-gq6vby  7e0d9d66  b  ready     127.0.1.2:20000  
  web-iunikj  7e0d9d66  c  ready     127.0.1.3:20000  
  web-qzvskx  7e0d9d66  a  ready     127.0.1.1:20001  
node a    cpu  200 of 1000  memory  128 of  448  ok
node b    cpu  100 of 1000  memory   64 of  448  ok
node c    cpu  100 of 1000  memory   64 of  448  ok
$ echo 1 > $RB_CGROUP/a/cgroup.kill; sleep 1; orchctl status
web  4 of 4 ready  7e0d9d66
  web-bs7xgu  7e0d9d66  a  ready     127.0.1.1:20000  
  web-gq6vby  7e0d9d66  b  ready     127.0.1.2:20000  
  web-iunikj  7e0d9d66  c  ready     127.0.1.3:20000  
  web-qzvskx  7e0d9d66  a  ready     127.0.1.1:20001  
node a    cpu  200 of 1000  memory  128 of  448  ok
node b    cpu  100 of 1000  memory   64 of  448  ok
node c    cpu  100 of 1000  memory   64 of  448  ok
$ sleep 2; orchctl status
web  4 of 4 ready  7e0d9d66
  web-5elvkf  7e0d9d66  b  ready     127.0.1.2:20001  
  web-gq6vby  7e0d9d66  b  ready     127.0.1.2:20000  
  web-iunikj  7e0d9d66  c  ready     127.0.1.3:20000  
  web-zdsgup  7e0d9d66  c  ready     127.0.1.3:20001  
node a    cpu  200 of 1000  memory  128 of  448  silent for 3 s
node b    cpu  200 of 1000  memory  128 of  448  ok
node c    cpu  200 of 1000  memory  128 of  448  ok
~~~

Your names and digests will differ. What must match:

- One second after the node died, nothing has changed yet. Its lease is still running.
- After three, four replicas are ready again, on the other two nodes. The two that moved have new names.

## Tools

| Tool | Version | What it's for | Where you met it |
|---|---|---|---|
| Rust and Cargo | 1.89 or later | The runtime and the agent | [Cloud 05](../05-containers-from-the-kernel-up/README.md) |
| Go | 1.26.6 or later | The control plane, the door and the tools. Standard library only | [Core 01](../../../2-core/01-go-runtime-and-reliable-services/README.md) |
| Python 3 | 3.12 or later | The lab: clusters, faults and chaos | [Core 02](../../../2-core/02-python-runtime-and-honest-measurement/README.md) |
| cgroups v2, through systemd | as in Cloud 05 | The nodes, and pulling their plugs | [Cloud 05](../05-containers-from-the-kernel-up/README.md) |
| slirp4netns | as in Cloud 05 | The containers' network, without root | [Cloud 05](../05-containers-from-the-kernel-up/README.md) |

## What your machine needs

- **Operating system:** Linux, or WSL 2, where Cloud 05 worked. No root, no Docker and no cloud account.
- **Processors:** four or more. Each of the three nodes sits on one.
- **Memory:** about 2 GB free. The nodes may use 512 MB each, and use far less.
- **Disk:** about 1 GB, nearly all of it for Cargo's builds.
- **Downloads:** Rust crates on the first build. The images are made on your machine.

## What you hand in

- [ ] The gate passes ([lesson 08](lessons/08-run-the-gate.md)): every test, the whole system under faults, and twelve negative controls. Cloud 05's gate still passes too.
- [ ] A source archive that passes its own `labs` check in an empty directory, with `BLUEPRINT_ROOT` unset.
- [ ] A README that a stranger can follow to build it, start a cluster, run a service on it and check it.
- [ ] `results/README.md`: your numbers, how you got them, and what they don't show.
- [ ] Your `DESIGN.md`, written before lesson 01, with its **What changed** section and its known limits filled in at the end.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 00 | [Before you start](lessons/00-before-you-start.md) | Set up a workspace from Cloud 05, and write your own design first. |
| 1 | 01 | [Run a node](lessons/01-run-a-node.md) | An agent that keeps a list of containers running. Crash one, starve one, hang one. |
| 1 | 02 | [Decide where it goes](lessons/02-decide-where-it-goes.md) | A scheduler as a pure function, and four strategies on the same made-up clusters. |
| 1 | 03 | [Keep what was asked for](lessons/03-keep-what-was-asked-for.md) | The control plane. Kill a node, then the control plane itself, and see what moves. |
| 2 | 04 | [Put a door in front](lessons/04-put-a-door-in-front.md) | A proxy that follows the replicas, and knows what it may send twice. |
| 2 | 05 | [Replace it while it's running](lessons/05-replace-it-while-its-running.md) | Rollouts under load without a lost request, and a version that never works. |
| 2 | 06 | [Break it at random](lessons/06-break-it-at-random.md) | Dice decide what fails. Two real bugs, found and fixed. |
| 3 | 07 | [Measure it and write it down](lessons/07-measure-it-and-write-it-down.md) | What a request is worth, 300 made-up nodes, and the design document finished. |
| 3 | 08 | [Run the gate](lessons/08-run-the-gate.md) | Twelve planted bugs, and an archive that a stranger can check. |

## The gate

One command builds and tests everything, runs three nodes through faults, rollouts and chaos under load, and puts back twelve bugs that must each be caught by name. It needs no root and no Docker, and takes about four minutes. [Gate](gate/README.md) · [Evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Start a cluster, roll out a version, kill a node, and explain from `status` what happened and what's still to come. |
| Intermediate | Draw the drain from decision to stop, say which requests a dead node costs and why, and add a fault and a promise to the chaos run. |
| Senior | Defend the lease, the surge and the strategy for a given cluster, find where a control plane mistakes silence for an answer, and name what this design would need on real machines. |

## Practice

- Empty a node before you switch it off, go back from a bad version without a person, and restart the agent without its containers noticing. [Exercises](exercises.md)
- Explain the design and its limits from memory. [Self-check](self-check.md)
- Reproduce the checks and prepare a source package for review. [Gate and export](gate/README.md)
