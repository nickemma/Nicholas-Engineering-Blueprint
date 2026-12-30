# Exercises · Detection and response

Three separate projects, without solutions. They're optional: the module is done when [its gate](gate/README.md) and [the review lab's](review-lab.md) pass.

## Exercise 1: a file that arrives

Your rule `persistence` waits for somebody who *writes* to `/etc/cron`. But a file can also arrive there ready-made: written in `/tmp`, and then moved. Or it's linked. Nobody opens anything in `/etc/cron`, and your sensor says nothing.

### What you hand in

- **New ways** in `actor ways`: rename, hard link, symbolic link, and one more of your own.
- **A sensor** that reports the full new path of each, and the number for the coverage before and after.
- **A rule and its cases**, among them an honest program that moves files all day.

### Done when

1. A link to `/srv/settings` with another name doesn't fool `secret-read` any more, or you've written down why it still does.
2. The verifier accepts your program, and `cost.sh` shows that a rename got no more than a microsecond slower.
3. Your table of what the sensor doesn't see is up to date.

### Hints

The hook gets a directory and a name, and not a path. A path is a walk upwards, and the verifier wants to know when a walk ends.

## Exercise 2: a normal week, for real

Let the sensor run on a machine that's yours, for an hour in which you work as usual. A virtual machine with a desktop will do.

### What you hand in

- **The recording** in numbers: events for each hour, the ten noisiest programs, megabytes for each day.
- **Your rules' calls** in this hour, and for each one: right, wrong, or worth knowing.
- **Two versions of each rule that you've changed**, with a sentence on who could use the new exception.

### Done when

1. You've measured the changed rules on a *second* hour that you hadn't looked at.
2. All cases of the lab still pass.
3. You've found at least one program on your machine of which you didn't know that it runs.

### Hints

A recording of your own machine says a lot about you. Keep it at home, and delete it when you're done.

## Exercise 3: play the attacker, and tell nobody how

Ask a friend, or yourself in two weeks. One of you changes `night.sh`: another way in, another order, one thing that isn't in any rule. The other one gets only the recording.

### What you hand in

- **The changed night**, with a note in an envelope of what really happened.
- **A postmortem** by the other person, with `cites.py` happy.
- **A comparison** of the two: what was found, what was missed, and what was claimed but not true.

### Done when

1. Each miss has become a rule, a hook, or a line in "What we don't know".
2. The report has at least one sentence that its author would've liked to leave out.
3. You've changed roles once.

### Hints

The most interesting part isn't what the sensor missed. It's what the person missed although it was in the record.
