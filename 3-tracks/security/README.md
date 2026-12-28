# Track: Security engineering

> About 37.5 weeks: 27.5 of its own, plus 10 in shared units · Builds on: the end of the core · Status: being built, part 01 is ready

## Who it's for

You want to find the holes before somebody else does, and build systems in which one hole isn't the end. You'd like to understand attacks well enough to stop them, and to prove that they're stopped.

## The rules

Everything in this track attacks your own lab, on your own machine. [Read the rules](01-threat-modelling/lessons/00-before-you-start.md#the-rules) before you start.

## Roles it targets

Security Engineer; Infrastructure or Cloud Security Engineer; Application Security Engineer; Detection and Response Engineer; Product Security Engineer. See [career.md](../../career.md).

## Shared units it needs

Skip any you've already done on another track. [AWS and Terraform](../shared-units/aws-and-terraform/README.md) (2 weeks) is recommended, not needed.

- [Tenancy and abuse control](../shared-units/tenancy-and-abuse-control/README.md) (4 weeks). Part 01 attacks what you build there.
- [Kubernetes and delivery](../shared-units/kubernetes-and-delivery/README.md) (6 weeks)

## Parts

| Part | What you learn and build |
|---|---|
| [01 Threat modelling](01-threat-modelling/README.md) | What can go wrong, which of it you stop, and a check that keeps the answer true while the code changes |
| 02 Finding bugs | A fuzzer of your own, from a crash to control and back, and holes in web services. *Planned* |
| 03 Identity and access | Short-lived credentials, a policy engine, and a climb from one pod to the cluster that you then block. *Planned* |
| 04 Detection and response | Sensors in the kernel with eBPF, rules that are tested, and an incident from alert to postmortem. *Planned* |
| 05 Supply chain and AI security | What's in your software, builds that can be repeated, attacks on CI, and an AI agent under attack. *Planned* |
| 06 High assurance | A component that's specified, model-checked and argued for. *Planned* |
| 07 Capstone, pick one | A runtime security agent, or a guard between two networks. *Planned* |
