# 06 High assurance

> Security engineering track · Time 2.5 weeks at 12–15 hours a week · Builds on [Identity and access](../03-identity-and-access/README.md) and [Go from zero](../../../1-foundations/03-go-from-zero/README.md) · Status ready

## What you'll build

One small piece, about a hundred lines of Go: it turns a stolen key off, on all machines, at once. And then everything that you need to be really sure of it.

You'll write down exactly what it promises, and find that the obvious code breaks this promise once in a million tries. A model checker finds the same mistake in two seconds and tells you the story in eight lines. It finds the next one before you've written it. Then you compare your code with the model at 15,560 positions, break it in eleven ways, and learn where even that is blind.

At the end, there's an argument that a stranger can attack: claims, evidence that has been seen to fail, assumptions with a date, and doubts with a name under them. You'll link it to the controls that auditors ask for (NIST SP 800-53), and learn what "FIPS certified" does and doesn't mean.

[The rules](../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too. Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Say exactly what it promises](lessons/01-say-exactly-what-it-promises.md) | A promise that runs, and code that nearly keeps it. |
| 1 | 02 | [Every order at once](lessons/02-every-order-at-once.md) | A model in TLA+, two bugs that it finds, and a way to notice when it proves nothing. |
| 2 | 03 | [The code and the model](lessons/03-the-code-and-the-model.md) | 49,703 steps, each compared with the model, and three blind spots. |
| 2 | 04 | [An argument that can be attacked](lessons/04-an-argument-that-can-be-attacked.md) | An assurance case that runs every night, and the hole that no tool has found. |

## The gate

- Machines come while a key is being turned off. Teach that to the model, the code and the comparison between them.
- Write one quick command that says whether all of it still holds. The gate makes twelve mistakes, also in the model, in the promise and in the tests.
- Bring your case up to date, with one assumption less.

[Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Turn a vague sentence into a promise that can be broken, and read what a model checker tells you. |
| Intermediate | Draw a small model, notice when it proves nothing, and show that code follows it. |
| Senior | Pick the hundred lines that deserve this, write an argument that survives an expert's questions, and say openly what you don't know. |

## Practice

- Build something of your own on top. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
- The same tool for a much harder question, who's the leader: [Consensus in depth](../../storage-engines/02-consensus-in-depth/README.md)
