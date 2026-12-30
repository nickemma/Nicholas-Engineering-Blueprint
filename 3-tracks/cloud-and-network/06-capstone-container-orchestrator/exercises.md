# Capstone: a container orchestrator · Exercises

This page has three exercises, and none has solution code. They extend the orchestrator you built, so work on a branch:

~~~bash
cd ~/switchyard-orchestrator
git switch -c extend/orchestrator
~~~

All of it is optional practice. The capstone is done when [the gate](gate/README.md) passes. Run the gate again when you finish an exercise: your changes must not break any check or let a negative control pass. The numbers come from the reference, on one laptop.

## Exercise 1: empty a node before you switch it off (about 3 hours)

1. **What you're doing:** giving people a polite way to take a node away. So far they can only pull the plug, and the requests in progress go with it. Most nodes that disappear do so because somebody wants to update them.
2. **The finished result:**
   - `orchctl drain a` moves everything away from node a, one replica at a time, and ends when the node is empty. `orchctl open a` lets it have replicas again.
   - A service never has fewer ready replicas than it asked for while that happens.
   - The decision survives a restart of `orchd`, and `status` shows it.
3. **A sample session.** 50 requests a second that take one second each, and node a goes away: first without a word, then after a drain.

   ~~~text
   just gone
   400 requests: p50 1002.6 ms, p99 1004.5 ms, slowest 1020.6 ms
       381  v1
        19  FAILED: 502 Bad Gateway

   node a is empty
   after 2.4 s
   web  5 of 5 ready  7e0d9d66
     web-2vvqfc  7e0d9d66  c  ready     127.0.1.3:20001
     web-bt64ll  7e0d9d66  b  ready     127.0.1.2:20002
     web-dlzoyz  7e0d9d66  b  ready     127.0.1.2:20000
     web-ssile4  7e0d9d66  c  ready     127.0.1.3:20000
     web-z7637r  7e0d9d66  b  ready     127.0.1.2:20001
   node a    cpu    0 of 1000  memory    0 of  448  closed
   node b    cpu  300 of 1000  memory  192 of  448  ok
   node c    cpu  200 of 1000  memory  128 of  448  ok
   drained first
   400 requests: p50 1002.6 ms, p99 1004.5 ms, slowest 1025.7 ms
       400  v1
   ~~~

4. **Done when:**
   1. A lab of yours loses requests when a node just goes, and none after a drain.
   2. A test in the made-up world closes a node and checks on every tick that enough replicas are ready.
   3. A test restarts the control plane and finds the node still closed.
   4. Your note says what happens if two people drain two of three nodes at the same time, and who should stop that.
5. **The trap to know about:** if the other nodes are full, the drain can't finish, and it shouldn't. What does your command print then? "It hangs" isn't an answer that helps anybody at night.
6. **Hints:** you don't need a new loop. `roll` already knows how to replace replicas that aren't as they should be. Being on a closed node is one more way not to be.

## Exercise 2: go back on its own (about 5 hours)

1. **What you're doing:** closing the gap that lesson 05 left open. Version 3 never answers `/healthz`, and the rollout stops. Now take a version 4 that's perfectly well for two seconds, and then crashes. Our rollout believes it at once, four times in a row, and then nothing's left of the version that worked.
2. **The finished result:**
   - A new replica gets requests as soon as it's ready, but an old one only goes for it after it has been ready for 5 seconds without a restart.
   - A version that keeps crashing while it's being rolled out is given up. The service goes back to the last version that had completely arrived, without a person.
   - `orchctl wait` ends with an error at once in that case, and `status` says why.
3. **A sample session.** Version 4 under 200 requests a second, for 25 seconds. First the lesson's code:

   ~~~text
   web  1 of 4 ready  bacf786d
     web-dzu6f3  bacf786d  a  waiting                    restarts 3: exit code 1: out of luck
     web-euhz2o  bacf786d  c  waiting                    restarts 3: exit code 1: out of luck
     web-pzoefs  bacf786d  b  ready     127.0.1.2:20006  restarts 2: exit code 1: out of luck
     web-qs5ojx  bacf786d  b  waiting                    restarts 3: exit code 1: out of luck
   5000 requests: p50 1.4 ms, p99 2.3 ms, slowest 9.6 ms
      3194  v4
      1291  FAILED: 503 Service Unavailable
       314  FAILED: 502 Bad Gateway
       201  v1
   ~~~

   And the reference:

   ~~~text
   web  4 of 4 ready  5f3af564
     went back: exit code 1: out of luck
     web-dh2uef  5f3af564  a  ready     127.0.1.1:20000
     web-tvvcwg  5f3af564  b  ready     127.0.1.2:20000
     web-xjxdr4  5f3af564  c  ready     127.0.1.3:20000
     web-xlybvh  5f3af564  a  ready     127.0.1.1:20001
   orchctl: web went back: exit code 1: out of luck
    exit 1
   5000 requests: p50 1.6 ms, p99 2.2 ms, slowest 3.3 ms
      4861  v1
       137  v4
         2  FAILED: 502 Bad Gateway
   ~~~

4. **Done when:**
   1. The bad version costs a handful of requests, and not a third of them.
   2. The four replicas of the old version are the same as before. Nobody touched them.
   3. A service that has been running well for a week and then starts to crash does **not** go back. It wasn't the rollout. How do you tell the two apart?
   4. Your note says what a rollout of 50 replicas now costs in time, and what you'd do about it.
5. **The trap to know about:** "how long has it been ready?" isn't in the reports, so `orchd` has to keep the time itself, and it forgets that when it restarts. Which way must it be wrong then? Also, one of the tests from lesson 05 counts ticks. Give it more time, but don't take a check out of it.
6. **Stretch goal:** version 5 is ready and stays ready, and answers every tenth request with an error. Who sees that? Let the door report it.
7. **Hints:** for version 4, use the linker flag for `main.sick` with another word, and `time.AfterFunc`. Save the last good version in the state, beside what was asked for.

## Exercise 3: a new agent, and the same containers (about 8 hours)

1. **What you're doing:** taking back a decision from lesson 01. Our containers die with their agent. So every update of the *agent* restarts every container of the cluster. Let the containers go on, and let the next agent take them over.
2. **The finished result:**
   - `kill -9` of an agent doesn't touch its containers, and requests in progress are answered.
   - A new agent on the same node finds them, checks that they're really its own, and goes on looking after them: health checks, restarts, stopping.
   - What isn't on the list any more after its return gets stopped, also if it was started by the agent before.
   - `cgroup.kill` on the node still ends everything, and a new agent then starts from nothing.
3. **A sample session.** Only agents are killed, and requests take a second each. The lesson's agent, then the reference:

   ~~~text
   450 requests: p50 1002.8 ms, p99 1006.7 ms, slowest 1020.6 ms
       396  v1
        54  FAILED: 502 Bad Gateway

   agent a was away for 0.5 s, and 4 of 4 replicas are the same
   agent c was away for 0.5 s, and 4 of 4 replicas are the same
   agent b was away for 4 s, and 3 of 4 replicas are the same
   450 requests: p50 1003.0 ms, p99 1006.1 ms, slowest 1035.8 ms
       450  v1
   ~~~

   After four seconds the lease had run out, so node b's replica had been replaced elsewhere. The new agent found the old one still running, learned that nobody wanted it, and stopped it.
4. **Done when:**
   1. Your lab shows the difference, and nothing is left when the service is deleted at the end.
   2. The seven tests from lesson 01 still pass.
   3. A test leaves a note behind about a process that isn't the one it was. The new agent must leave that process alone.
   4. The chaos run gets a new event, "kill the agent", and still keeps its promises.
5. **The trap to know about:** Linux uses process numbers again. A note that says "web-1 is process 4711" may be about somebody else's program by now, and your agent would kill it. The number *and* the time when it started are unique together (field 22 of `/proc/PID/stat`). And look at the order: get a handle that can't change its meaning (`pidfd_open`) first, and then ask whose it is. The reference did all of that and still killed a stranger in its own test. It had put the handle into the value that kills its process when it's dropped, and only then looked at the time. When the times didn't match, the value was dropped.
6. **Hints:** only a parent learns how a process ended. For an adopted one, the honest answer is "nobody saw how". A pidfd becomes readable when its process ends, so `poll` works for both kinds. Write the note under another name first, and then rename it. And `fence` must not take the group away from survivors.
