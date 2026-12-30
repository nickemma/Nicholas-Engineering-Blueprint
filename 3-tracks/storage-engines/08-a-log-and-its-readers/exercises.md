# A log and its readers · Exercises

This page has three exercises, and none has solution code. They extend the `stream` crate you built, so work on a branch:

~~~bash
cd ~/switchyard-streams
git switch -c extend/stream
~~~

All of it is optional practice. The module is done when [the gate](gate/README.md) passes. Run the gate again when you finish an exercise. If you change a line in which it plants a bug, it will say `expected the lesson's code in …`, and then you decide which of the two is right. The numbers come from the reference, on one laptop.

## Exercise 1: send without waiting (about 4 hours)

1. **What you're doing:** your producer sends a batch, waits for the answer, and sends the next. So one producer gets one batch per sync, however fast the network is. Let it have up to five batches on their way.
2. **The finished result:**
   - The producer returns the offsets in the order in which the batches were sent.
   - The server takes several requests from one connection before it has answered the first, and answers in order.
   - Everything from lesson 05 still holds: no doubles, no gaps, also after a restart.
3. **A sample session.** One producer, batches of one record:

   ~~~text
   1 on the way:    298 batches in a second
   5 on the way:    786 batches in a second
   ~~~

4. **Done when:**
   1. A test measures both, and five on the way are at least twice as fast as one.
   2. A test runs through the proxy that cuts connections, with a short wait before each cut, so that several batches get through. All offsets come back in order, and there are no doubles.
   3. The model test with restarts passes with producers that repeat any of their last five batches.
   4. Your note says why five on the way aren't five times as fast. Think about when each of them reaches the writer.
5. **The trap to know about:** batches 0 to 4 are safe, and all five answers are lost. The producer sends all five again, beginning with 0. A log that remembers only the *last* number says `producer 7 sent batch 0 after 4`, and refuses a batch that it has.
6. **Stretch goal:** two producers for one partition, each with five on the way. Does each one's order still hold? And what happens to batch 8 if batch 7 is refused?
7. **Hints:** lesson 05 for what's remembered, and its small file has to hold more now. In the server, one thread per connection can't both wait for a sync and read the next request. `std::thread::scope` and a channel of answers, in order, are enough.

## Exercise 2: merge small segments (about 4 hours)

1. **What you're doing:** after compaction, twelve segments of 16 MB are twelve files with hardly anything in them. After a year they're thousands. Join neighbours until they're full again.
2. **The finished result:**
   - The cleaner joins neighbours whose sizes add up to no more than the segment size.
   - Offsets, tables and producers are the same as before.
   - A crash at any moment leaves a log that opens, and has everything.
3. **A sample session,** from the test:

   ~~~text
   12 files became 3
   ~~~

4. **Done when:**
   1. A test compares the table before and after.
   2. A test puts back the files that would be left over if the process had died before it could delete them, one more each time. The log opens every time, and the leftovers are gone.
   3. A log with a file that's *really* missing is still refused. Lesson 01's test for that must pass unchanged.
   4. Your note lists the system calls of one merge in order, and says for each gap what the next start finds.
5. **The trap to know about:** you can put a new file in the place of *one* old file in a single step, but not in the place of three. After the `rename`, the new first file has everything, and the old second one is still there. The reference without a clean-up said `records are missing at its end`, for a log in which nothing was missing.
6. **Stretch goal:** which segments are worth merging? If you join a big one with a tiny one every time, you write the big one again and again. Compare the tiers in your engine from Storage 03.
7. **Hints:** lesson 04's `successor` and `take_place` do most of it. `open` learns where a segment ends from the next file's name. Now that can be wrong, so ask the segment's own index first.

## Exercise 3: where were we at nine o'clock? (about 3 hours)

1. **What you're doing:** a processor had a bug from nine o'clock on, and everything since then has to be read again. Nobody knows the offset of nine o'clock. Find the first batch that came at a given time or later.
2. **The finished result:**
   - `logc ADDRESS get @MILLISECONDS` begins there.
   - It doesn't read the log to find it.
3. **A sample session.** Two million records in 20,000 batches, and the place is three quarters in:

   ~~~text
   reading from the start    708.1ms  offset 1500000
   two binary searches       616.4µs  offset 1500000
   ~~~

4. **Done when:**
   1. A test compares it with a plain search through all batches, for *every* time from the first to past the last.
   2. In that test, the log is closed and opened in the middle, and the clock is set back once.
   3. A time after the last batch gives the end of the log, and one before the first gives the start.
   4. Your note says which time this is: the one when something happened, or the one when it arrived? What does that mean for the processor with the bug?
5. **The trap to know about:** a binary search needs times that never go down, and a computer's clock does go down when somebody corrects it. The reference without a remedy gave offset 170 instead of 110: it skipped sixty records, without a word. Decide where to fix that, in the search or in what's written.
6. **Stretch goal:** the index has an offset and a place. Add the time to it. How much faster does it get, and is it worth 8 bytes more per entry?
7. **Hints:** `newest` from lesson 04 gives you the time of a segment's last batch. The index gives you places to look at within one. If you change the time that `append` writes, remember that the log must know its last time after a restart, too.

Compare your work with the [reference evidence](evidence/README.md) for the module itself.
