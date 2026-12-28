# 01 Threat modelling

> Security engineering track · Time 2 weeks at 12–15 hours a week · Builds on [Tenancy and abuse control](../../shared-units/tenancy-and-abuse-control/README.md) · Status ready

## What you'll build

You take the jobs API that you've built and ask what can go wrong with it. Then you try it. Five of your stories turn out to be true: guesses that nobody slows down, a counter that anybody can delete, a job that nobody made. All tests had passed the whole time.

You decide which ones to stop and which to accept, repair them, and attack again. And you write a tool that compares the threat model with the code, so that it can't get old in a drawer: a new route, a skipped test or a forgotten date stops the build.

This module begins with [the rules](lessons/00-before-you-start.md#the-rules) for the whole track. Read them first.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Draw what you have](lessons/01-draw-what-you-have.md) | A program that finds every way in and out, and a drawing that's compared with it. |
| 1 | 02 | [Think like an attacker](lessons/02-think-like-an-attacker.md) | 36 questions, 27 stories, and five attacks on your own server. |
| 2 | 03 | [Decide what to do](lessons/03-decide-what-to-do.md) | A ranking, risks that you accept with a date, and three repairs. |
| 2 | 04 | [Keep it true](lessons/04-keep-it-true.md) | A test for every promise, and a check that a skipped test can't fool. |

## The gate

- Think a webhook through before anybody builds it. No lesson shows you how.
- Notice new libraries.
- Withstand the gate's own attack on your running server.
- Notice sixteen changes, one at a time, and say what each one is.

[Run the gate](gate/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Draw a system with its borders, and tell a threat as a story: who does what, and gets what. |
| Intermediate | Lead an hour in which a team finds the threats of a new feature, and turn the result into tests. |
| Senior | Say which risks to accept and defend it, see what a repair makes possible for an attacker, and keep a model true for years. |

## Practice

- Model something that you didn't build, or one that you use every day. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
