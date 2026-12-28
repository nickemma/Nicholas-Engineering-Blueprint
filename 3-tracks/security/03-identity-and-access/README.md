# 03 Identity and access

> Security engineering track · Time 4 weeks at 12–15 hours a week · Builds on [Finding bugs](../02-finding-bugs/README.md), [Tenancy](../../shared-units/tenancy-and-abuse-control/README.md) and [Kubernetes and delivery](../../shared-units/kubernetes-and-delivery/README.md) · Status ready

## What you'll build

A worker that has no password. It proves to an agent which program it is, and gets a database login that lives for ten seconds. A policy says who may do what, and a tool looks for the ways around it: who can *become* whom, in your own system and in a Kubernetes cluster. You cut those ways, and a table of forbidden actions shows that the cluster really says no.

Then come the two cases in which there has to be a secret. A customer's key gets out, and you find it, end it, and prove that it's dead. And people log in with passkeys, which no false page can pass on.

You'll break each of these things yourself. A Pod without any rights reads a key that isn't its own. A key that's "revoked" works for another twenty seconds. A stolen cookie deletes the invoices. [The rules](../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too: only your own lab, on your own machine.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [A program without a password](lessons/01-a-program-without-a-password.md) | An agent, a broker, and logins that die with their open sessions. |
| 1 | 02 | [Who may do what](lessons/02-who-may-do-what.md) | A policy engine, 50,000 random policies, and a list of what must never be. |
| 2 | 03 | [Who can become whom](lessons/03-who-can-become-whom.md) | A search for ways through rights, for your policy and for a cluster. |
| 3 | 04 | [A Pod that stays a Pod](lessons/04-a-pod-that-stays-a-pod.md) | Four walls, a table of forbidden actions, and a script that takes the walls away. |
| 3 | 05 | [The key is out](lessons/05-the-key-is-out.md) | Keys that a scanner recognises, and a proof that a key is dead. |
| 4 | 06 | [People](lessons/06-people.md) | Passkeys, sessions, and a signature for each dangerous action. |

## The gate

- Take a decision away from whoever starts the worker.
- Build a way into the database for the worst night of the year: one asks, another agrees, and it ends by itself.
- Notice fourteen mistakes, one at a time. The lessons' tests miss half of them.

[Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Replace a password in a setting with a login that lives for seconds, and write a policy that starts with no. |
| Intermediate | Find the ways in which one identity becomes another, cut them, and show with a test that each forbidden action is refused for the right reason. |
| Senior | Design access so that people can work, including at night and in an emergency, and prove at any time who can get at what. |

## Practice

- Search a system that you know. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
