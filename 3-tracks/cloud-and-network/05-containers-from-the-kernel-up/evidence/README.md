# Containers from the kernel up · Evidence

The reference ran on Ubuntu 24.04 under WSL2 (kernel 6.18) with Rust 1.100.1, Python 3.15.2 and slirp4netns 1.2.1, on an 8-core laptop CPU (AMD Ryzen 7 PRO 5850U). The replay started from an empty directory on the same machine. What's allowed and what's refused should be the same for you. Your timings will differ.

| Check | Observation |
|---|---|
| Starting | 2,000 containers in a row from a program with four busy threads. With one allocation put into the child, the same program hung within the first few. |
| Memory limit | Two containers ended with 137, and `rb` named the one that ran out of memory. Without the swap limit, a program that needed 90 MB got through a limit of 32. |
| Processor limit | A service that needs 0.48 processors, with a limit of 1: the median went from 11 to 12 ms, and p99 from 16 to 209 ms. |
| Unpacking | 32 layers of three real images. The first version did what GNU tar does on 30 of them. The other two needed the set-group-ID bit on directories, and are the same now. 100,000 damaged archives caused no panic. |
| Pulling | An image that's asked for by digest starts without a network, and one that's asked for by tag doesn't. A spoiled download was refused, and the next one worked. |
| Layers | Twenty Redis containers used 404 KB for their own layers and shared 40 MB. Memory was 67 MB, where adding up each one's pages gives 183. The first byte written to a file of 1 GB took 1.6 s, and the next one 2 ms. |
| Network | Through a published port: 0.17 ms for a round trip instead of 0.09, and about 1,000 MB/s instead of 1,200. A start takes 70 ms with a network and 4 ms without. |
| Locks | 8 of 41 capabilities are left. The filter costs 60 ns per call, and 100 ns where it looks at an argument. Redis 7 and 8, Node.js 22, Go, Haskell, Perl, `apt` and `tar` all ran with it. |
| Breaking out | Through a directory that the caller had left open, a container read and wrote files of the host. With `close_range`, it can't. |
| Gate | All 81 tests and the twelve checks from outside passed, and all ten negative controls failed with their named messages. |

What this shows and doesn't: one kernel on one machine, and a list of attacks that somebody thought of. Nobody else has reviewed these locks, so don't use `rb` to run programs that you don't trust. It has one user ID, so images that insist on another user don't start. The ARM64 lines have never run.

- [Gate transcript](gate.txt) · [Lesson replay](replay.txt)
- Limits: [memory](runs/l03-memory.txt), [without the swap limit](runs/l03-swap.txt), [processor time](runs/l03-burst.txt)
- Images: [a hostile layer](runs/l04-refused.txt), [a pull](runs/l05-pull.txt), [without a network](runs/l05-offline.txt), [writing to a big file](runs/l06-big.txt)
- Redis: [starting and stopping](runs/l06-redis.txt), [answering from a container](runs/l07-redis.txt)
- Locks: [before](runs/l08-before.txt) and [after](runs/l08-after.txt), [an open directory before](runs/l09-before.txt) and [after](runs/l09-after.txt)
- A killed runtime: [its group stays](runs/l10-old.txt), [its group goes](runs/l10-new.txt)
