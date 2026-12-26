# 00 Before you start

> Container orchestrator capstone · Week 1 · Builds on: Cloud 05

Use Linux with Go 1.26.6+, Rust 1.89+, Cargo and Python 3.12+. You start from the container runtime you built in [Containers from the kernel up](../../05-containers-from-the-kernel-up/README.md), and use what you learned in:

- [Networking in depth](../../01-networking-in-depth/README.md) and [A Rust edge proxy](../../02-rust-edge-proxy/README.md), for what a proxy may send twice.
- [Go runtime and reliable services](../../../../2-core/01-go-runtime-and-reliable-services/README.md), for the control plane.
- [Distributed systems fundamentals](../../../../2-core/07-distributed-systems-fundamentals/README.md), for leases, and for what a silent machine may still be doing.

<!-- continue: ../../05-containers-from-the-kernel-up -->

## Setup card

From the Blueprint checkout, save its absolute path. Then copy the code from your Cloud 05 workspace into a new one:

~~~bash
export BLUEPRINT_ROOT="$PWD"
mkdir -p ~/switchyard-orchestrator && cd ~/switchyard-orchestrator
cp -R ~/switchyard-runtime/lab .
mkdir runbox && cp -R ~/switchyard-runtime/runbox/{Cargo.toml,Cargo.lock,src,tests,examples} runbox/
git init; printf 'target/\nbin/\nimages/\nnodes/\n' > .gitignore
lab/scope.sh cargo test --locked --quiet --manifest-path runbox/Cargo.toml
~~~

All 81 tests should pass. If they don't, go back to that module's [lesson 00](../../05-containers-from-the-kernel-up/lessons/00-before-you-start.md): your machine probably restarted, and Ubuntu's restriction on user namespaces is on again.

The capstone changes `rb` in one small place, and Cloud 05's gate must still pass at the end.

## What you're building

Three programs. The **control plane** knows what should run. An **agent** on each node makes it so. A **door** sends requests to whoever can answer them.

~~~text
  you ── orchctl ──▶ ┌──────────────────────────┐
                     │ orchd, Go                │   what should run, and where
                     │ state.json               │
                     └──▲────────▲────────▲──▲──┘
        "this is what I  │        │        │  └──────────┐ "which replicas are ready?"
      have. What should  │        │        │             │
              I have?"   │        │        │        ┌────┴────────┐
                   ┌─────┴──┐ ┌───┴────┐ ┌─┴──────┐ │ doord, Go   │ ◀── clients
                   │ agent  │ │ agent  │ │ agent  │ └─┬────┬────┬─┘
                   │ Rust   │ │        │ │        │   │    │    │
                   ├────────┤ ├────────┤ ├────────┤   │    │    │
                   │ rb  rb │ │ rb  rb │ │ rb     │ ◀─┴────┴────┘ requests
                   └────────┘ └────────┘ └────────┘
                     node a     node b     node c
~~~

Look at the arrows. The control plane never connects to anybody. Agents and doors ask it, a few times a second, and carry on with the last answer when it's silent. Most of what this system survives, it survives because of that.

**A node here isn't a machine.** All of them are on your laptop: a node is an agent and its containers in one cgroup, with a size, an address and a disk directory of its own. You can pull its plug (`cgroup.kill`) and freeze it (`cgroup.freeze`), and the control plane can't tell the difference from a real machine that died or hung. What you can't see here is what a real network adds: slow links, lost packets, and half of your machines on each side of a cut.

| Lesson | What you add | What proves it |
|---|---|---|
| 01 | An agent that keeps containers running | It restarts what crashes, hangs or eats too much, and says why |
| 02 | A scheduler | Four strategies compared on the same made-up clusters |
| 03 | The control plane | A node dies, and its replicas are ready elsewhere seconds later |
| 04 | The door | Traffic goes on while nodes and the control plane die |
| 05 | Rollouts | A new version under load, and not one lost request |
| 06 | Chaos | Random faults, and promises checked from outside |
| 07 | Measurements and a design document | Numbers you can defend |
| 08 | The gate | Each planted bug is caught by name |

You know this design from Kubernetes, if you've used it: agent is kubelet, the control plane is the API server, the scheduler and the controllers, and a replica is a pod. This one fits into about 2,000 lines, so you can hold all of it in your head.

## Write the design first

> ~2 h, before lesson 01

Before the lessons show you a design, write your own. Create `DESIGN.md` in your workspace from the template on [Write the design before you build](../../../design-docs.md), review it against that page's checklist, and fix what fails. Don't read lesson 01 until you have. The point is to find out what you would have decided.

Your design should answer at least these questions:

- Does the control plane send orders to the nodes, or do they ask for them? What does each choice do when a message gets lost?
- A node hasn't said anything for two seconds. Is it dead? What happens if you decide that it is, and it isn't?
- The control plane itself restarts. What does it have to remember, and what can it ask for again? What must it *not* do in the first second?
- A replica asks for half a processor and 256 MB. What happens if it uses more of one, or of the other?
- One node is half empty, and another one nearly full. Which one gets the next replica? When would you regret that?
- You replace version 1 by version 2 while people are using it. In which order do you do what? How do you know that nobody still waits for an answer from the container that you're about to stop?
- Version 2 never starts. Who notices, and what still works?

Leave a section headed **What changed** empty. You'll fill it in at the end.

Then start with [Run a node](01-run-a-node.md).
