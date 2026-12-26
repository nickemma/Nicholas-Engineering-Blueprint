# 09 Capstone: a stream processor

> Storage engines track · Time 2.5 weeks at 12–15 hours a week · Builds on [Storage 02](../02-consensus-in-depth/README.md) and [Storage 08](../08-a-log-and-its-readers/README.md) · Status ready · One of the track's capstones: pick this, the [distributed KV store](../05-capstone-distributed-kv-store/README.md) or the [reservation engine](../07-capstone-reservation-engine/README.md)

## What you'll build

Take the log from Storage 08 and put it on three brokers. Each partition has a leader and two copies, and your own Raft group decides who leads. On top, meters turn usage reports into hourly bills. They have no disk. If one dies, any other goes on where it stopped, and each total is told exactly once.

Then you measure it against real Kafka, with the same work and the same promises, and find out what your brokers were waiting for.

The worked example is billing for GPU time, but the skill carries over to anything that must not lose or repeat an event: payments, stock levels, audit trails. [Consensus in depth](../02-consensus-in-depth/README.md) · [A log and its readers](../08-a-log-and-its-readers/README.md) · [Event streams](../../shared-units/event-streams/README.md)

Start with [Before you start](lessons/00-before-you-start.md).

## What you'll have at the end

In plain terms, you'll have a small Kafka of your own, and a program that does the billing on it. You can kill any part of it at any moment, and the bill is still right.

- **Three copies of everything.** An answer means that a record is on the disk of every copy in sync. A dead leader is replaced after 1.5 seconds, and when it comes back, it gives up what nobody else has.
- **A controller that can't die in the middle.** Who leads is decided inside your Raft group's state machine, so there's no single program to lose.
- **Clients that find their way.** Producers and workers go on through dead leaders. 400 records, none lost and none twice.
- **Processors that take over from each other,** with a claim that keeps a sleeping predecessor from writing anything.
- **A chaos run,** and an honest table of which bugs it finds and which it doesn't.
- **A comparison with Kafka 4.1,** and a fix worth up to 52% more records per second, found with a picture of who waits for whom.
- **A disaster, found and closed:** one new disk that emptied all three copies.
- **A gate that checks the checks:** eleven negative controls, each putting back one bug.
- **Your own design, checked against reality.** Before lesson 01 you write a short design document, and after the gate you record what changed and why. [Write the design before you build](../../design-docs.md)

Words you'll meet:

- **In sync:** on the list of copies that must have a record before it's promised.
- **High mark:** up to here, every copy in sync has the log on disk. Readers see nothing beyond it.
- **Epoch:** a number for each period with one leader. Every batch carries it.
- **Fence:** a number for each owner of a job. Whoever comes with an old one is refused.
- **Outbox:** output that's written down before it's sent, so that it can be sent again.

## A sample session

This is real output from the finished project. Broker 1 leads, takes a record that nobody else gets to see, and dies:

~~~text
$ python3 -B lab/streams.py leaders
partition 0: leader 1, epoch 1, in sync [1, 2, 3]
offset 0 is safe
offset 1 is safe
== broker 1 takes a record, and dies before anyone has copied it
   offset  records  epoch  sequence   bytes  first record
        0        1      1         0      68  ada = 1
        1        1      1         1      68  ben = 2
        2        1      1         0      68  cat = 3
next offset 3, 1 segments
after 1.5 s
partition 0: leader 2, epoch 2, in sync [2, 3]
offset 2 is safe
== broker 1 comes back
partition 0: leader 2, epoch 2, in sync [1, 2, 3]
broker 1: partition 0: takes back 2 to 2
   offset  records  epoch  sequence   bytes  first record
        0        1      1         0      68  ada = 1
        1        1      1         1      68  ben = 2
        2        1      2         0      68  dan = 4
next offset 3, 1 segments
~~~

Which broker takes over can differ on your machine. What must match:

- `cat` was never promised: its producer got no answer.
- A new leader takes over after about 1.5 seconds, in epoch 2, and gives offset 2 to another record.
- Broker 1 comes back, takes its own version of offset 2 back, and ends with the same records as the others.

## Tools

| Tool | Version | What it's for | Where you met it |
|---|---|---|---|
| Go | 1.26.6 or later | The metadata group, and the load for Kafka | [Core 07](../../../2-core/07-distributed-systems-fundamentals/README.md), [Storage 02](../02-consensus-in-depth/README.md) |
| Rust and Cargo | 1.89 or later | The brokers, the clients and the meters | [Storage 08](../08-a-log-and-its-readers/README.md) |
| Python 3 | 3.11 or later | The lab harness: starts it all, and breaks it | [Core 07](../../../2-core/07-distributed-systems-fundamentals/README.md) |
| strace | 5.3 or later | Shows when each broker syncs | [Storage 08](../08-a-log-and-its-readers/README.md) |
| Docker and `apache/kafka:4.1.0` | any recent | Three Kafka brokers, for lesson 06 only | [Event streams](../../shared-units/event-streams/README.md) |

## What your machine needs

- **Operating system:** Linux. No GPU, no cloud account, and no root.
- **Disk:** about 5 GB free for the builds, most of it for the gate's eleven broken copies.
- **Memory:** about 2 GB free, and 3 GB for the comparison with Kafka.
- **Downloads:** Go modules and Rust crates on the first build, and the Kafka image.
- **Quiet:** lesson 06 measures, so close anything heavy. And keep the laptop awake during the gate.

## What you hand in

- [ ] The gate passes ([lesson 07](lessons/07-package-it-and-run-the-gate.md)): the tests, six labs and eleven negative controls.
- [ ] A source archive that passes its own `labs` in an empty directory, with `BLUEPRINT_ROOT` unset.
- [ ] A README with the commands to run the gate and each lab.
- [ ] `results/README.md` with your own numbers: before and after lesson 06, Kafka with both promises, and what they don't show.
- [ ] Your `DESIGN.md`, written before lesson 01, with its **What changed** section filled in after the gate.

## Lessons

| Week | # | Lesson | What you'll build and check |
|---|---|---|---|
| 1 | 01 | [Copy a partition](lessons/01-copy-a-partition.md) | Followers that ask, sync and ask again. Freeze a copy, then lose the leader with its disk. |
| 1 | 02 | [Decide who leads](lessons/02-decide-who-leads.md) | A controller in your Raft group, epochs in every batch, and a returning leader that cuts its own past. |
| 2 | 03 | [Let clients find their way](lessons/03-let-clients-find-their-way.md) | The highest epoch wins. Groups that move with their partition, and a coordinator that must not blame others. |
| 2 | 04 | [A meter without a disk](lessons/04-a-meter-without-a-disk.md) | State in a replicated log. Claim first, then read. |
| 2 | 05 | [Break everything at once](lessons/05-break-everything-at-once.md) | Random faults from a seed, four questions at the end, and a look at what chaos doesn't find. |
| 3 | 06 | [Measure it against Kafka](lessons/06-measure-it-against-kafka.md) | The same work with both promises. Draw who waits for whom, and let two disks work at the same time. |
| 3 | 07 | [Package it and run the gate](lessons/07-package-it-and-run-the-gate.md) | Close a hole that emptied three disks, then eleven negative controls and an archive that stands alone. |

## The gate

- Run every Go test under the race detector and all 43 Rust tests, with formatting and lints.
- Run six labs on real processes: a leader that dies and comes back, clients through two dead leaders, a broker with a new disk, meters that take over from each other, twelve seconds of chaos, and a picture of the syncs.
- Put back eleven bugs, one per copy. Each must fail its named test with its named message.

Speed isn't judged, except for one thing that's true on any machine: the copies must begin to sync before the leader is done. The reference ran on one laptop with one disk. [Gate](gate/README.md) · [Evidence](evidence/README.md)

## What good looks like

What this module's skills look like at three levels of experience. The gate checks what you built. Use these rows to judge how well you understand it and what to aim for next.

| Level | Here, you can… |
|---|---|
| Junior | Start the cluster, kill a leader, and explain from `dump` what each broker has and why. |
| Intermediate | Follow a record through a change of leaders and say at each point whether it can still be lost. Explain why a claim comes before the read, and what the high mark waits for. |
| Senior | Defend in-sync lists against majorities for a given case, compare two systems without fooling yourself, and name the faults that your chaos doesn't know. |

## Practice

- Make a broker with a broken disk give way, stop one without a pause, and compact partitions that have copies. [Exercises](exercises.md)
- Explain the boundaries and the evidence from memory. [Self-check](self-check.md)
- Reproduce the checks and prepare a source package for review. [Gate and export](gate/README.md)
