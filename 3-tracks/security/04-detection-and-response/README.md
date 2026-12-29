# 04 Detection and response

> Security engineering track · Time 6 weeks at 12–15 hours a week · Builds on [Identity and access](../03-identity-and-access/README.md) and [Rust for systems](../../../2-core/05-rust-for-systems/README.md) · Status ready

## What you'll build

A sensor that runs inside the Linux kernel, written in Rust with eBPF. It sees each program that starts, each file that's opened and each connection. You'll measure what it misses, and find that the obvious place to look sees 5 of 14 ways.

Behind it comes a record that nobody can change without somebody noticing, rules in SQL that are tested like code, and a number for how often they're wrong. Then there's a real night: somebody is in the shop. You put their process into quarantine, keep the evidence, and write a report in which a program checks each claim against the record.

Everything runs in a small virtual machine that lives for three seconds and has no network. [The rules](../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [A program inside the kernel](lessons/01-a-program-inside-the-kernel.md) | Your first eBPF program, and two mistakes that the verifier refuses. |
| 1 | 02 | [What programs do](lessons/02-what-programs-do.md) | Starts, files and connections, who was born from whom, and a count of what's lost. |
| 2 | 03 | [What your sensor misses](lessons/03-what-your-sensor-misses.md) | Fourteen ways to do three things, and a better place to look. |
| 2 | 04 | [A record you can trust](lessons/04-a-record-you-can-trust.md) | A chain of hashes, somebody who forges it, and what stops them. |
| 3 | 05 | [Rules with tests](lessons/05-rules-with-tests.md) | Nine rules, recorded attacks, and a program that breaks your rules. |
| 4 | 06 | [The alarm that cries wolf](lessons/06-the-alarm-that-cries-wolf.md) | From 70 alarms to a handful of calls, without going blind. |
| 4 | 07 | [What it costs](lessons/07-what-it-costs.md) | The price of a sensor, a smoke screen, and a shortcut that hides an attacker. |
| 5 | 08 | [From alarm to postmortem](lessons/08-from-alarm-to-postmortem.md) | Quarantine, evidence, and a report that can be checked. |

## The review lab

**Required.** Somebody wants the people on call to sleep better, and makes your alarms quieter. The tests pass. [Review it](review-lab.md).

## The gate

- See the tries that the kernel has refused, and that your sensor has lost.
- Write one command that says whether your watch is in order. The gate makes twelve mistakes, and the lessons' tests notice two.
- Survive a night with six attacks that no lesson has shown, without a single false call.

[Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Read a chain of processes, write a rule for one attack, and add a case in which it speaks and one in which it's silent. |
| Intermediate | Say how much a sensor misses and what it costs, tune a rule without opening a door, and tell what happened from the record alone. |
| Senior | Decide what's worth watching and what it may cost, keep a team's trust in its alarms, and lead an incident so that the evidence and the people come through it. |

## Practice

- Build something of your own on top. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
