# 05 Containers from the kernel up

> Cloud and network track · Time 5 weeks at 12–15 hours a week · Builds on [Networking in depth](../01-networking-in-depth/README.md), [Core 05](../../../2-core/05-rust-for-systems/README.md), [Core 06](../../../2-core/06-linux-networking-and-profiling/README.md) and [Core 08](../../../2-core/08-shipping-safely/README.md) · Status ready · Needed only if you pick the [container orchestrator capstone](../06-capstone-container-orchestrator/README.md)

## What you'll build

Build the part of Docker that starts containers. It's called `rb`, it's about 3,300 lines of Rust, and it needs neither root nor Docker. It pulls real images from a real registry, checks every byte against its digest, stacks the layers, and runs the program in a world of its own, with limits, a network and as few powers as possible.

Nothing in it is magic. A container is a process that you started with a few unusual flags. By the end you'll have written each of those system calls yourself, and seen what goes wrong when one of them is missing.

This module is the preparation for the [container orchestrator capstone](../06-capstone-container-orchestrator/README.md), which runs many of these containers on several nodes and keeps them running. If you pick the [programmable edge proxy](../04-capstone-programmable-edge-proxy/README.md) instead, you can skip it.

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

- **A runtime that runs other people's software.** Redis starts from its official image and answers from outside the container. Twenty copies share 40 MB of layers, and need 404 KB of their own.
- **An unpacker for archives from strangers.** Links, `..` and hard links that aim outside are refused. On 30 of 32 real layers its first version did exactly what GNU tar does. The other two showed a mistake, which is fixed.
- **Downloads you can trust.** Everything is checked by digest, an interrupted layer goes on where it stopped, and an image you've pulled by digest runs without a network.
- **Limits that explain themselves.** `rb` says whether a container ended because of its memory limit, and how often it had to wait for the processor.
- **A small filter for system calls,** written by hand. It costs about 60 ns per call.
- **A gate that attacks your runtime** and checks that your tests notice ten planted bugs.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Start a process in its own world](lessons/01-start-a-process-in-its-own-world.md) | `clone3`, ID maps and a handshake. Learn why the new process may not allocate memory. |
| 1 | 02 | [Give it its own root](lessons/02-give-it-its-own-root.md) | `pivot_root`, `/proc`, `/sys` and a small `/dev`. Forget one step, and see your whole machine from inside. |
| 2 | 03 | [Limit what it uses](lessons/03-limit-what-it-uses.md) | Memory, processor time and processes. Find out why a service at half its limit is slow. |
| 2 | 04 | [Unpack a layer you don't trust](lessons/04-unpack-a-layer-you-dont-trust.md) | A tar reader and a safe unpacker. Write the attack first, then stop it. |
| 3 | 05 | [Pull an image by digest](lessons/05-pull-an-image-by-digest.md) | A registry client and a store named by contents, tested with a registry that lies. |
| 3 | 06 | [Stack the layers](lessons/06-stack-the-layers.md) | overlayfs, whiteouts and volumes. Run Redis, and fix the bug that it finds. |
| 4 | 07 | [Connect it](lessons/07-connect-it.md) | A bridge by hand, then a network without root and published ports. |
| 4 | 08 | [Take its powers away](lessons/08-take-its-powers-away.md) | Capabilities, `no_new_privs`, a seccomp filter and covered files. |
| 5 | 09 | [Break out of weakened copies](lessons/09-break-out-of-weakened-copies.md) | Get out of your own runtime through a file that somebody left open, then close that door. |
| 5 | 10 | [Run the runtime gate](lessons/10-run-the-runtime-gate.md) | Use it all from outside, find a gap that no test saw, and check the tests themselves. |

## The gate

- Run formatting, lints and all 81 Rust tests.
- Pull a made-up image from a made-up registry that interrupts downloads. Refuse six hostile images.
- Run it alone and eight times at once, and check its files, its limits, its network and its powers from outside.
- Kill the runtime with `kill -9`, and find nothing left after the next start.
- Put back ten bugs, one per copy. Each must fail its named test with its named message.

Times are printed for your notes, not judged. The gate needs no root, no Docker and no real registry. It shows that these attacks fail, and not that no attack can work. [Run the gate](gate/README.md) · [Evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Name the namespaces a container has and what each one hides, read its limits from its cgroup, and say what a tag promises and a digest doesn't leave open. |
| Intermediate | Tell an out-of-memory kill from any other 137, explain throttling at half the limit with numbers, and follow one packet from a published port to the server and back. |
| Senior | Say which lock stops a given attack and which would be next, defend what you left out of the filter, and name what your gate can't show. |

## Practice

- Run one more program in a running container, throw away layers that nobody needs, and download several at once. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)

Continue to [Capstone: a container orchestrator](../06-capstone-container-orchestrator/README.md).
