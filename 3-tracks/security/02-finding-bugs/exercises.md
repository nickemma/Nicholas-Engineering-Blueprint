# Exercises · Finding bugs

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) and the [review lab](review-lab.md) pass.

## Exercise 1: only what it has understood

In lesson 03, the gateway checks the bytes and passes on the same bytes. Now it passes on what it has *understood*.

### What you hand in

- **An encoder in the gateway**: it reads a job, checks it, and writes it again.
- **A comparison** of three things for random messages: what came in, what the gateway passes on, and what the worker makes of it.
- **`NOTES.md`**: what the gateway does with a field that it doesn't know, and why.

### Done when

1. The worker never refuses a message that the gateway has passed on, in a million tries.
2. A job that's written in two ways comes out in one.
3. If you take one check out of the gateway, your comparison shows what gets through.

### Hints

A new version of the worker knows a new field, and the gateway is older. If the gateway drops the field, who notices? If it refuses the job, who's angry? There's no answer that's always right.

## Exercise 2: a parser that others use

Choose a small open-source library that reads a format: subtitles, playlists, calendars, or map data.

### What you hand in

- **A fuzz target** with an oracle that's better than "it doesn't crash". A round trip? A second library?
- **A corpus** that's small and reaches a lot, and how you made it.
- **A report** for each thing that you've found, in the form of lesson 07. If you've found nothing: what your fuzzer has reached, and what it hasn't.

### Done when

1. Your fuzzer has run for eight hours on your own machine.
2. You can say which parts of the library it never reached, and why.
3. If you've found a hole, the authors know about it before anybody else does.

### Hints

Read the project's `SECURITY.md` before you begin. Many projects have a fuzz target already: then look at what its oracle can't see. A wrong answer is a bug, too, even if nothing crashes.

## Exercise 3: the desk with a database

The desk keeps its jobs and credits in memory. Real ones don't.

### What you hand in

- **The desk on PostgreSQL**, with row security as in [Tenancy](../../shared-units/tenancy-and-abuse-control/lessons/04-scope-postgresql-to-the-tenant.md).
- **All five rules**, against two copies of the desk at the same time.
- **`finds.json`** with at least five new mistakes, in SQL as well.

### Done when

1. Two desks can't spend the same credits, and you have a test that shows it.
2. If somebody forgets the check for the owner in Go, the database still says no.
3. `undo.py` notices all mistakes, and finishes in under a minute.

### Hints

A lock in one process says nothing to the other process. When there are two walls, your test only sees the outer one. How do you test the inner one?
