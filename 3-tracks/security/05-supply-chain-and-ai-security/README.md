# 05 Supply chain and AI security

> Security engineering track · Time 4.5 weeks at 12–15 hours a week · Builds on [Detection and response](../04-detection-and-response/README.md) and [Rust for systems](../../../2-core/05-rust-for-systems/README.md) · Status ready

## What you'll build

Most of what you ship was written by somebody else. In this part, you follow one small program on its way to a customer, and look at every hand it goes through: the libraries, the build, the machine that builds, the papers that go with it, and the one who says "this may go out".

At each of these places, somebody tries something. A library gets a new version that wants your keys. A builder has been taken over. Strangers propose changes to your CI. Each time, you play it in your own lab, repair it, and keep the attack as a test.

The last two weeks are about the newest strangers in the house: models that you've downloaded, tools that you haven't written, and an agent that does what it reads. You'll test it with twelve honest tasks and twenty attacks, against a model that falls for everything.

Everything runs on your machine, with libraries that we've written for this. No package from the internet is attacked, and nothing bad can come from there. The only key in this lab is called `not-a-real-key`. [The rules](../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [What's in it](lessons/01-whats-in-it.md) | A list of ingredients inside the program, and which known holes concern you. |
| 1 | 02 | [A guest who stays](lessons/02-a-guest-who-stays.md) | A library that turns bad, a cage for builds, and a list of who has read what. |
| 2 | 03 | [The same bytes twice](lessons/03-the-same-bytes-twice.md) | Two builders, two places, one program, down to the last byte. |
| 2 | 04 | [Where it comes from](lessons/04-where-it-comes-from.md) | Signed papers, and a gatekeeper that refuses fourteen bad releases. |
| 3 | 05 | [The machine that builds](lessons/05-the-machine-that-builds.md) | A small CI, five strangers who want its keys, and a check for your own workflows. |
| 4 | 06 | [Models and tools from strangers](lessons/06-models-and-tools-from-strangers.md) | A model file that runs code, one that lies, and a lock for tools. |
| 4 | 07 | [An agent that may be fooled](lessons/07-an-agent-that-may-be-fooled.md) | A guard outside the model: from twenty of twenty attacks to none, with all the work still done. |

## The gate

- Take back a release that has gone out with perfectly good papers.
- Stop tricks that your agent hasn't seen. They don't ask for anything new, only for more of what's allowed.
- Write one command that says whether all of this still holds. The gate makes thirteen mistakes, and the lessons' programs notice one.

[Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Say what's in a program, find out whether a known hole concerns you, and read a change to a library before you take it. |
| Intermediate | Build a program twice with the same bytes, write a policy that refuses, and find the job in a CI where a stranger meets a secret. |
| Senior | Decide which of these a team needs first and what it costs them, answer for a release whose author you've never met, and give an agent real work without trusting its model. |

## Practice

- Build something of your own on top. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
- Bring all of this to a place without a network. [Across an air gap](../../shared-units/kubernetes-and-delivery/deep-dives/across-an-air-gap.md)
- The longer way into the last two lessons, with a real model: [Securing the AI layer](../../ai-infrastructure/04-securing-the-ai-layer/README.md)
