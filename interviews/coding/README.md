# Practical coding rounds

> For anyone with a coding round ahead that isn't an algorithm puzzle · 45 to 60 minutes each · Go or Rust, or any other language

Many infrastructure teams don't ask for a tree problem. They ask you to build something small that works: a rate limiter, a cache, a worker pool. You write it from an empty file, it has to run, and then they change the question.

Here are four such rounds, and one that's worked through for you.

| Round | You build | Time | It's really about | Needs |
|---|---|---|---|---|
| [00 Counter](00-counter.md) | A server that counts, worked in Go and in Rust | 20 min | The frame that most rounds share | Core 01 for Go, Core 05 for Rust |
| [01 Limiter](01-limiter.md) | A rate limiter that many clients share | 45 min | Time, shared state, and memory that must not grow | Core 01 |
| [02 Pool](02-pool.md) | A runner that works through a list of commands | 60 min | Cancelling, timeouts, and not taking more than you can do | Core 01, lesson 13 |
| [03 Cache](03-cache.md) | A cache with a size limit and expiry | 45 min | Two orders over the same data | DSA guides 06 and 08 |
| [04 Alerts](04-alerts.md) | A log reader that says when errors were too many | 45 min | Merging, windows, and files larger than memory | DSA guides 03 and 08 |

## How a round works

1. **Do the counter first**, once, so that you don't lose ten minutes on a socket in every other round.
2. **Open a round and start the clock at the same time.** Don't read it the evening before. In an interview you see it for the first time, too.
3. **Talk.** Say what you're about to do and why. If you're alone, record yourself.
4. **Use the documentation** of your language and its standard library. Don't use a ready-made limiter, cache or pool, and no AI. If the company lets you use one, practise that separately, once you can do it without.
5. **Stop when the time is up,** even in the middle of a line. Then run the checker:

   ~~~bash
   python3 interviews/coding/check.py limiter ./limiter
   ~~~

   It starts your program and tests it from the outside, so it doesn't matter what it's written in. It needs Python 3.12 or later, and Linux or macOS.
6. **Take the follow-up questions** at the end of the page, five minutes each, out loud.
7. **Fill in the score sheet.** Only then finish the program without a clock, until every check passes.

There are no solutions here, and that's on purpose. The checker tells you what's wrong, and finding out why is the practice.

## The score sheet

Interviewers don't only look at whether it runs. Score yourself from 1 to 4 on each line, straight after the round. A 3 means you'd be happy for an interviewer to have watched.

| | 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| **It works** | It doesn't build, or the main case fails | The main case works, several checks fail | At most one check fails when the time is up | Every check passes, with time left |
| **The plan** | Started typing straight away | A plan, but only in your head | Said the data, the threads and the hard part before the first line of code | Also said what you'd leave out, and in which order you'd cut |
| **What can go wrong** | Never came up | You found it when the checker did | You named the races, leaks and limits before you wrote that part | You also showed with a test that they can't happen |
| **The code** | You can't explain some of it | It works, but it's one long function | Small parts with clear names. Locks and channels have one clear owner | Somebody else could change it tomorrow |
| **The follow-ups** | No answer | An answer without a cost | What changes, and what it costs | You also say when it isn't worth it |

**Ready** means a 3 on every line, in two different rounds, on two different days. Write each round into [your log](../../system-design/interview-rehearsal.md#sort-each-miss) with the earliest miss and its type.

## When you've done them all

Do them again after two weeks, in your other language, or with one of the follow-ups built in from the start. It's a new round, as long as you don't open the old code.
