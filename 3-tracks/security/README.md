# Track: Defensive security engineering

> About 36.5 weeks: 26.5 of its own, plus 10 in shared units · Builds on: the end of the core · Status: ready

## Who it's for

You want to find the holes before somebody else does, and build systems in which one hole isn't the end. You'd like to understand attacks well enough to stop them, and to prove that they're stopped.

## The rules

This track is about defence. You'll show what a hole does, in your own lab and on your own machine, and then you close it. You won't learn to write exploits here: that's a trade of its own, and few of the roles below ask for it. [Read the rules](01-threat-modelling/lessons/00-before-you-start.md#the-rules) before you start.

## Roles it targets

Security Engineer; Infrastructure or Cloud Security Engineer; Application Security Engineer; Detection and Response Engineer; Product Security Engineer; AI Security Engineer. See [career.md](../../career.md), also for [what defence and government roles ask for](../../career.md#defence-and-government-roles).

## Recommended first

[C for Rust programmers](../../2-core/deep-dives/c-for-rust-programmers/README.md) (2 weeks). Part 02 compares memory bugs in C and in Rust, and Parts 04 and 07 watch a kernel that's written in C. You can do the track without it, but you'll read other people's C from the first month in a security job.

## Shared units it needs

Skip any you've already done on another track. [AWS and Terraform](../shared-units/aws-and-terraform/README.md) (2 weeks) is recommended, not needed.

- [Tenancy and abuse control](../shared-units/tenancy-and-abuse-control/README.md) (4 weeks). Part 01 attacks what you build there.
- [Kubernetes and delivery](../shared-units/kubernetes-and-delivery/README.md) (6 weeks). After Part 05, come back for [Across an air gap](../shared-units/kubernetes-and-delivery/deep-dives/across-an-air-gap.md).

## Parts

| Part | What you learn and build |
|---|---|
| [01 Threat modelling](01-threat-modelling/README.md) | What can go wrong, which of it you stop, and a check that keeps the answer true while the code changes |
| [02 Finding bugs](02-finding-bugs/README.md) | A fuzzer of your own, memory bugs and who notices them, holes in web services, and a check that has been seen to fail |
| [03 Identity and access](03-identity-and-access/README.md) | Programs without passwords, a policy engine, a cluster in which one Pod can't become another, keys that can be ended, and passkeys |
| [04 Detection and response](04-detection-and-response/README.md) | A sensor in the kernel with eBPF, a measure of what it misses, rules with tests, and an incident from the first alarm to the postmortem |
| [05 Supply chain and AI security](05-supply-chain-and-ai-security/README.md) | What's in your software, builds that can be repeated, CI as a target, and an AI agent with tests for what it must never do |
| [06 High assurance](06-high-assurance/README.md) | One small piece that must never be wrong: an exact promise, a model checker, code compared with the model, and an argument that a stranger can attack |
| [07 Capstone, pick one](07-capstone-runtime-agent/README.md) | A runtime security agent: a guard in the kernel that says no, and a desk that gives it its rules and isn't trusted |
| [08 Capstone, pick one](08-capstone-guard/README.md) | A guard between a factory and its office: readings get out, nothing gets in, and it stops when it's confused |
