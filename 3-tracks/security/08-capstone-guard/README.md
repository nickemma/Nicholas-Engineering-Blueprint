# 08 Capstone: a guard between two networks

> Security engineering track · Time 3 weeks at 12–15 hours a week · Builds on [Finding bugs](../02-finding-bugs/README.md) and [Rust for systems](../../../2-core/05-rust-for-systems/README.md) · Status ready · One of the track's capstones: pick this or [the runtime security agent](../07-capstone-runtime-agent/README.md)

## What you'll build

A factory wants to tell its office how the machines are doing, and it doesn't want to hear anything back. You build the program that stands in between. It lets readings out, nothing else out, and nothing at all in.

It has two halves that don't share a network. Between them, there's a wire that goes one way, and one bit that comes back. When it doesn't understand something, it stops.

Then you sit down on the other side: you fuzz it, you hide a word in good messages, you take over the low half and try to get to the high one. What's left, you calculate and write down.

People need this wherever two worlds meet that mustn't trust each other: power plants, hospitals, banks, trains, governments.

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

- **A reader that accepts one form,** without a single dependency, and a second judge in another language that has looked at 200,000 answers of it.
- **A number for what can still leak:** at most 204 bits in each frame. That's a page in two hours, with a frame every minute.
- **Two programs in two networks,** each in an image without a shell, and a program that has tried seven ways back in vain.
- **A way back that's one bit wide,** with which no frame is lost while the office is away, silent or a flood.
- **Measurements:** more than four million messages a second on a laptop, and the same delay in a quiet and in a loud factory.
- **A check that has been seen to fail,** on seventeen mistakes.
- **Your own design, checked against reality.** You write it before lesson 01, and record at the end what changed and why. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **Guard:** a program between two networks that decides for each message whether it may pass.
- **Data diode:** a wire that goes one way because physics says so.
- **Covert channel:** a way to send something with things that weren't made for it.
- **Fail closed:** whoever is confused lets nothing through.
- **Alternating bit:** a frame has the turn 0 or 1, and the answer says which one has arrived.

## A sample session

This is real output from the finished project. The first program sits in the low half's place, with the same rights:

~~~text
$ ./lab.sh rogue
open the wire for reading: works, that's its job
open it for writing: Permission denied (os error 13)
open it once more through /proc, for writing: Permission denied (os error 13)
write to the end that we have: Bad file descriptor (os error 9)
change its rights: Operation not permitted (os error 1)
take it away: Permission denied (os error 13)
put a pipe of our own next to it: Permission denied (os error 13)
read the way back: Permission denied (os error 13)
$ ./lab.sh missing
23 frames, 0 missing, 29 came twice
~~~

The second line comes after an office that was away, then silent, then a flood. Your numbers will differ. "0 missing" mustn't.

## What your machine needs

- **Operating system:** Linux, or WSL2. No GPU, no cloud account, and no root.
- **Tools:** Rust 1.100 or newer with the `musl` target, Python 3.11 or newer, and Docker.
- **Disk:** about 3 GB free while the gate runs, for its copies.
- **Downloads:** none, if you have the tools. The guard has no dependencies, and its images start from nothing.

## What you hand in

- [ ] The gate passes.
- [ ] `results/README.md` with your numbers, and at least three things that they don't show.
- [ ] `DESIGN.md`, written before lesson 01, with its last section **What changed**. It names the leftover risks, and who has to sign them.
- [ ] An archive that passes its own gate in an empty directory.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Only readings leave](lessons/01-only-readings-leave.md) | A strict reader, and a writer that copies nothing. |
| 1 | 02 | [Try to get something past it](lessons/02-try-to-get-something-past-it.md) | Your fuzzer with another job, a judge that turns out to be blind, and a word hidden in good readings. |
| 2 | 03 | [A wire that goes one way](lessons/03-a-wire-that-goes-one-way.md) | Two programs, two networks, and an attacker in one of them. |
| 2 | 04 | [One bit back](lessons/04-one-bit-back.md) | Nothing is lost, and a liar stops the guard. |
| 3 | 05 | [Measure it, and run the gate](lessons/05-measure-it-and-run-the-gate.md) | Speed, delay, a test that tested the wrong program, and your evidence. |

## The gate

- Teach the guard a second kind of message: alarms. No lesson shows you how, and there are three traps.
- Withstand the gate's judge, its factory, its office and its low side.
- Notice seventeen mistakes, one at a time.

[Run the gate](gate/README.md) · [Reference evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Explain why the guard writes each message anew, and show with a test that a bad one stays inside. |
| Intermediate | Split a program where the trust changes, make the way back as narrow as possible, and check a parser with a judge that shares nothing with it. |
| Senior | Say how much can still leak and who has to accept it, defend why it stops when it's confused, and name what a real diode has that yours hasn't. |

## Practice

- Go on with it: signatures, a disk, a model. [Exercises](exercises.md)
- Answer the questions from memory before you look. [Self-check](self-check.md)
