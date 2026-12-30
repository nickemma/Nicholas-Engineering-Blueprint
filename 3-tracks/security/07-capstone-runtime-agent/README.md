# 07 Capstone: a runtime security agent

> Security engineering track · Time 3 weeks at 12–15 hours a week · Builds on [Detection and response](../04-detection-and-response/README.md), [Rust for systems](../../../2-core/05-rust-for-systems/README.md) and Go from the core · Status ready · One of the track's capstones: pick this or [the guard](../08-capstone-guard/README.md)

## What you'll build

A shop has a hole that nobody knows. One night, somebody gets in. And then nothing happens: no other program starts, no connection opens, no file changes, because the kernel says no.

You build what makes it say no. A small program inside the kernel knows what each service on a machine may do, and refuses the rest. An agent in Rust keeps its rules up to date. A desk in Go gives them out, tries each new policy on one machine first, and stops when something breaks. And it can't write a rule itself, because one day, somebody will take over the desk.

Then you sit down on the other side. You try 26 ways around your own policy, then you're root, then you're the desk. You take away the desk, the agent and the service, one after the other, and look at what still holds.

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

- **A guard in the kernel** that decides in one or two microseconds, before something happens.
- **A table of 26 ways around it,** each of which works without a policy. Two are left with one, and you can explain both.
- **An agent that may crash.** Its rules stay, and what was refused in the meantime is told later.
- **A desk that isn't trusted.** It can't invent a policy, change one, or bring back an old one.
- **A trial on one machine** that needs time *and* questions, and stops by itself.
- **Exceptions with an end,** which the kernel keeps to, even if nobody's there.
- **Your own design, checked against reality.** You write it before lesson 01, and record at the end what changed and why. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **LSM hook:** a place where the kernel asks its security modules "may this happen?" before it acts.
- **Control group:** the box into which a machine puts a service and all its children.
- **Capability:** one of about forty rights into which the kernel has cut up the superuser.
- **Pin:** a name in `/sys/fs/bpf` that keeps a program in the kernel when its process ends.
- **Fail open, fail closed:** if nobody's there to decide, is everything allowed, or nothing?
- **Rollback, freeze:** a bad postman brings an old letter, or none at all.

## A sample session

This is real output from the finished project. Somebody attacks the shop again and again, while we take away what protects it:

~~~text
$ ./vm.sh guest/away.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 1 is the newest
all there: uid=2000(shop) gid=2000
0
no desk: 0
told to the desk when it's back: 1
no agent: uid=2000(shop) gid=2000
0
no agent: uid=2000(shop) gid=2000
0
both again: 0
     1  refused  shop  starts /bin/id  on 1
a new start without a desk: 0
and a report: 40
a new shop: uid=2000(shop) gid=2000
0
     1  refused  shop  starts /bin/id  on 1
newest: version 1
machine-1  version 1  lost 0  here
~~~

Each 0 is an attack that the kernel has refused. After `both again`, the desk hears of three of them, and for two of those, there was no agent at all: the kernel had kept them. Your numbers may differ a little, but no line may ever say `uid=`. That would be the attacker's program, telling them who they are.

## What your machine needs

- **Operating system:** Linux on x86-64, or WSL2. With `/dev/kvm`, a virtual machine takes a few seconds. Without it, some minutes.
- **Tools:** Docker, Rust 1.100 or newer with `rust-src` and the `musl` target, Go 1.27 or newer, and Python 3.11 or newer for the gate.
- **Memory:** 4 GB free. The check runs five small VMs side by side.
- **Disk:** about 6 GB while the gate runs, for its copies.
- **Root:** no. The risky parts run in a VM without a network.

## What you hand in

- [ ] The gate passes.
- [ ] `results/README.md` with your numbers, and at least three things that they don't show.
- [ ] `DESIGN.md`, written before lesson 01, with its last section **What changed**. It says for each part whether it fails open or closed, and names what's left.
- [ ] An archive that passes its own gate in an empty directory.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [A policy in the kernel](lessons/01-a-policy-in-the-kernel.md) | Three questions of the kernel, answered from two maps. |
| 1 | 02 | [Every way around it](lessons/02-every-way-around-it.md) | 26 tries. Fifteen work, then four, then two. |
| 2 | 03 | [A desk that can't sign](lessons/03-a-desk-that-cant-sign.md) | Go and Rust agree on a signature, and a taken-over desk gets nowhere. |
| 2 | 04 | [Everything can go away](lessons/04-everything-can-go-away.md) | No desk, no agent, a new shop, and an attacker who's root. |
| 3 | 05 | [First watch, then refuse](lessons/05-first-watch-then-refuse.md) | A trial that stops by itself, and a month with three surprises. |
| 3 | 06 | [Measure it, and run the gate](lessons/06-measure-it-and-run-the-gate.md) | What a question costs, when you hear of it, and your evidence. |

## The gate

- Give your policies exceptions that end by themselves. No lesson shows you how, and there are four traps.
- Withstand the gate's own day, its ways around your policy, and its attacker with root.
- Notice fifteen mistakes, one at a time.

[Run the gate](gate/README.md) · [Reference evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Explain why the kernel's half says no even if the report gets lost, and add a try to the table that works without a policy and not with one. |
| Intermediate | Say for each part whether it fails open or closed, close a class of ways around instead of a single one, and bring a stricter policy to many machines without breaking the honest ones. |
| Senior | Decide what the desk may be trusted with, name what's left and who has to accept it, and talk with a service's team about what it costs them, with numbers. |

## Practice

- Go on with it: files that are read, a hash instead of a name, Switchyard itself. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
