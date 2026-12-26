# Stream processor capstone · Exercises

This page has three exercises, and none has solution code. They extend the project you built, so work on a branch:

~~~bash
cd ~/switchyard-stream-engine
git switch -c extend/streams
~~~

All of it is optional practice. The capstone is done when [the gate](gate/README.md) passes. Run the gate again when you finish an exercise, and a few chaos seeds as well: all three touch replication. The numbers come from the reference, on one laptop.

## Exercise 1: a broker whose disk is broken (about 2 hours)

1. **What you're doing:** since Storage 08, a log refuses everything after a failed write. That's right for a log. But the broker around it is still alive. It sends its beats and stays the leader, for a partition that can't take anything any more. Make it give way.
2. **The finished result:** if one of its logs has failed, a broker ends, with a message that says why. The others take over within a session.
3. **A sample session.** Broker 1 runs under `strace`, which lets its syncs fail from the 40th on. A producer sends 300 records:

   ~~~text
   # before
   39 of 300 records sent
   partition 0: leader 1, epoch 1, in sync [1, 2, 3]
   # after
   300 of 300 records sent, longest pause 1.6 s
   partition 0: leader 3, epoch 2, in sync [2, 3]
   broker 1 says: a disk has failed, so this broker ends
   ~~~

4. **Done when:**
   1. A lab mode does what the sample shows, and fails without your change.
   2. The chaos has a new fault for it. The broker gets a good disk with its next start.
   3. Your note says why the broker ends as a whole, and doesn't only give up the one partition. When would you decide differently?
5. **The trap to know about:** look at the "before" again. All copies are in sync, the leader is alive, and nothing works. Whether a process is *alive* and whether it does its *work* are two questions, and a beat from a separate thread only answers the first one.
6. **Stretch goal:** a disk that's not broken but suddenly takes two seconds for each sync. Who should notice that, and what should happen?
7. **Hints:** `strace -e inject=fdatasync:error=EIO:when=40+`, as in Storage 08 lesson 02. Several threads sync, and `strace` counts for each one.

## Exercise 2: stop a broker without a pause (about 3 hours)

1. **What you're doing:** brokers get updates. Until now, stopping one means killing it, and everybody waits until its session is over or it's back. A planned stop needn't cost that: the broker can say goodbye.
2. **The finished result:** on `SIGTERM`, a broker asks the controller to give its partitions to others, tells its clients to look elsewhere, and ends a moment later.
3. **A sample session.** All three brokers are restarted while 500 records come in:

   ~~~text
   SIGKILL, waiting for each copy       500 of 500 sent, longest pause 0.6 s
   SIGTERM, one right after the other   500 of 500 sent, longest pause 0.9 s
   SIGTERM, waiting for each copy       500 of 500 sent, longest pause 0.2 s
   ~~~

4. **Done when:**
   1. A lab mode restarts all brokers under load, in the three ways of the sample. No record is lost in any of them.
   2. A Go test covers the new request, also for a broker that's the only one in sync. Decide what should happen then, and defend it in your note.
   3. The longest pause of a planned stop is less than half a second.
5. **The trap to know about:** the second line. Saying goodbye politely and then restarting all brokers in a row is *worse* than killing them one by one with patience. If the next broker stops before the last one is back on the list, only one copy is left, and nobody may write. The pause isn't in the stop, but in how long you wait between two.
6. **Stretch goal:** let the broker itself refuse to stop, as long as one of its partitions would be left with fewer copies than needed.
7. **Hints:** `greet` and `expire` in the controller do nearly all of it. A signal handler may only set a flag. The time between flag and goodbye is part of the pause.

## Exercise 3: compact a partition that has copies (about 6 hours)

1. **What you're doing:** the state and the positions grow forever. In Storage 08 you compacted such logs, and in lesson 01 you switched that off, because the copies must stay the same. Bring it back.
2. **The finished result:**
   - The leader compacts what's below its high mark. Followers don't do it by themselves.
   - A follower that's behind can still catch up with a leader that has compacted.
   - A new leader answers the question "where did this epoch end?" as the old one would have.
3. **A sample session.** 160 batches about 11 keys, in four epochs, with a copy that has only a part of them:

   ~~~text
   copy at   0: leader 12865 -> 2245 bytes
   copy at  17: leader 12865 -> 2245 bytes
   copy at 143: leader 12865 -> 2245 bytes
   ~~~

4. **Done when:**
   1. A test compacts a leader, lets copies catch up from seven different places, also from the middle of what has become one batch, and compares their tables with the one from before.
   2. The same test checks that every epoch still ends where it did.
   3. `lab/streams.py` can't use "equal files" for these partitions any more. Say in your note what you check instead, and why it's enough.
   4. The state partition stays small in a long chaos run, and a new meter starts quickly.
5. **The traps to know about:** there are three.
   - An emptied batch gives its offsets to its neighbour. If the neighbour is from another epoch, the border between them moves: the reference's careless version said that epoch 1 ended at 57 instead of 40. The next follower that compares its past cuts at the wrong place.
   - A follower at offset 17 asks for 17, and gets a batch that begins at 14, because the leader's batches have grown. It can't append that, and asks again, forever.
   - A record above the high mark may be cut one day. If you've already dropped an older one because of it, both are gone.
6. **Stretch goal:** let followers compact as well. What would the leader have to tell them?
7. **Hints:** `compact` in `cleaner.rs` for the first trap, `follow` in `partition.rs` for the second, `Cleaner::pass` for the third. A follower may cut its own log at any batch border, and take that part again.

Compare your work with the [reference evidence](evidence/README.md) for the capstone itself.
