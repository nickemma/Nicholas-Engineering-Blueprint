# 02 Finding bugs

> Security engineering track · Time 4.5 weeks at 12–15 hours a week · Builds on [Threat modelling](../01-threat-modelling/README.md) and [Rust for systems](../../../2-core/05-rust-for-systems/README.md) · Status ready

## What you'll build

You write a fuzzer, and it breaks a decoder that had passed its review and all its tests. You get it past a checksum, let two parsers argue about the same message, and turn 24,000 crashes into three bugs. Then come the quiet ones: a C program that writes one byte too many and says nothing, and a web service that politely gives Bob what belongs to Ada.

For each bug you do four things: show it, repair the cause, look for its relatives, and put the mistake back to see if a test notices. At the end, one command checks everything in about five seconds, and you know that it does, because you've tried.

This track is about defence. You'll show what a bug does, and you won't write exploits. [The rules](../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too.

Start with [Before you start](lessons/00-before-you-start.md).

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [A fuzzer of your own](lessons/01-a-fuzzer-of-your-own.md) | A fuzzer that sees which code it has reached, and two panics in a decoder. |
| 1 | 02 | [Through the checksum](lessons/02-through-the-checksum.md) | `cargo fuzz` with a mutator that seals its frames, and a bomb of 143 bytes. |
| 2 | 03 | [Two parsers, one message](lessons/03-two-parsers-one-message.md) | Jobs instead of bytes, and a Go gateway against a Rust worker. |
| 2 | 04 | [From 24,000 crashes to three bugs](lessons/04-from-crashes-to-bugs.md) | A tool that groups and shrinks crashes, and a rating. |
| 3 | 05 | [One byte too many](lessons/05-one-byte-too-many.md) | A table of who notices which memory bug, in C and in `unsafe` Rust. |
| 3 | 06 | [Holes without a crash](lessons/06-holes-without-a-crash.md) | Five rules about what must never happen, and a client that stays outside. |
| 4 | 07 | [Close it for good](lessons/07-close-it-for-good.md) | A report, one check for everything, and a tool that puts the mistakes back. |

## The gate

- Build an upload for strangers. No lesson shows you how.
- Withstand the gate's attack on it.
- Notice fourteen mistakes, one at a time. The lessons' tests miss some of them.

[Run the gate](gate/README.md)

## The review lab

**Required.** A teammate builds the next feature on top of your repaired service, and walks around your repairs. The tests pass. [Review it](review-lab.md).

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Run a fuzzer and the sanitizers, read what they say, and turn a crash into a small input and a test. |
| Intermediate | Choose the oracle for a kind of bug, write rules for what must never happen, and rate a finding so that a team knows what to do first. |
| Senior | Say what your tools can't see, find the family of a bug, and build checks that a team can trust because they've been seen to fail. |

## Practice

- Look for bugs in something that others use. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
