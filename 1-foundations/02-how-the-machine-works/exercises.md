# Exercises: How the machine works

This page has two parts, and neither has solution code.

- **Extend what you built.** You add features to the monitor from lesson 05 and the log rotator from lesson 07, without step-by-step help.
- **Two new projects,** `diskwatch` and `whoisusing`, which use this module's ideas on problems the lessons never showed you.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 2 hours for each extension.

Each extension says what the finished script must do, not how to write it. Everything it needs was taught in lessons 01–07. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker script: you prove it works with a test script of your own. Your scripts keep working the way the lessons left them, so the gate still passes.

### Extension 1: watch mode for `monitor.sh` (after lesson 05)

1. **What you're adding:** one line tells you how the machine is doing *now*. During an incident you want to watch it for a while and know the worst it got. You'll make `monitor.sh` take several samples, a few seconds apart, and finish with the highest value of each.
2. **The finished result:**
   - `./monitor.sh [--count N] [--every SECONDS] [PATH]`. With no options it prints exactly the one line it printed before, so the gate still passes.
   - With `--count N`, it takes N samples. Each line starts with the time, `HH:MM:SS`, followed by the same three values as before. `--every` sets the wait between samples (default 1 second), and there's no wait after the last one.
   - When it has taken more than one sample, it ends with a line starting `peak`, holding the highest load, memory and disk values it saw, in the same format. Load is a decimal, so "highest" has to compare decimals correctly.
   - **Ctrl+C** in the middle of a run still prints the `peak` line for the samples taken so far, then exits with status 130, the usual status for a program stopped by Ctrl+C.
   - **Invalid input** is refused before any sample, with a message on standard error saying what's wrong, then the usage line, nothing on standard output, and exit status 2: `--count` that isn't a whole number of at least 1, `--every` that isn't a whole number from 1 to 60, an option with no value, or an option it doesn't know. A path that doesn't exist is still refused as before.
   - `--help` shows the new options, and the script passes `shellcheck`.
3. **A sample session,** on Linux. The `^C` is where Ctrl+C was pressed, which the terminal shows. Your values will differ:

   ~~~text
   $ ./monitor.sh
   load1=7.80 mem_used_pct=46 disk_used_pct=23
   $ ./monitor.sh --count 4 --every 2
   06:49:19 load1=7.80 mem_used_pct=46 disk_used_pct=23
   06:49:21 load1=7.80 mem_used_pct=46 disk_used_pct=23
   06:49:23 load1=7.80 mem_used_pct=46 disk_used_pct=23
   06:49:25 load1=7.18 mem_used_pct=46 disk_used_pct=23
   peak load1=7.80 mem_used_pct=46 disk_used_pct=23
   $ ./monitor.sh --count 100
   06:49:25 load1=7.18 mem_used_pct=46 disk_used_pct=23
   06:49:26 load1=7.18 mem_used_pct=46 disk_used_pct=23
   06:49:27 load1=7.18 mem_used_pct=46 disk_used_pct=23
   06:49:29 load1=6.92 mem_used_pct=46 disk_used_pct=23
   ^C
   peak load1=7.18 mem_used_pct=46 disk_used_pct=23
   $ echo "exit status: $?"
   exit status: 130
   $ ./monitor.sh --count 0; echo "exit status: $?"
   monitor.sh: --count must be a whole number from 1
   usage: monitor.sh [--count N] [--every SECONDS] [PATH]   print load, memory use, and disk use under PATH (default /)
   exit status: 2
   $ ./monitor.sh --every 90 --count 3; echo "exit status: $?"
   monitor.sh: --every must be a whole number of seconds from 1 to 60
   usage: monitor.sh [--count N] [--every SECONDS] [PATH]   print load, memory use, and disk use under PATH (default /)
   exit status: 2
   $ ./monitor.sh --count 3 /nope; echo "exit status: $?"
   monitor.sh: no such path: /nope
   exit status: 2
   ~~~
4. **Tests you write:** a script, `test_monitor.sh`, that runs your `monitor.sh` and prints `ok` or `FAIL` for each check, and exits 1 if any failed. It checks that no options gives the original single line; that `--count 3 --every 1` prints three timed samples and a `peak` line, takes about 2 seconds (not 3), and that the peak load is the highest of the three; that `--count 1` prints no `peak` line; and each invalid input above (exit status 2, nothing on standard output, a message on standard error).
5. **Done when:** your test script passes, Ctrl+C during a run prints the `peak` line and exit status 130 (check it by hand), the gate still passes, and `shellcheck` is clean.
6. **Stretch goals:**
   - `--quiet` prints only the `peak` line.
   - Make your test check Ctrl+C too. You'll find that a background job in a script ignores Ctrl+C's signal; find out why, and how to send the signal the way a terminal does.

<details>
<summary>Hint 1: where to look</summary>

Lesson 05's step 6 has the loop and `shellcheck`; step 4 reads an argument, and step 5 refuses a bad one with exit status 2. Lesson 04, step 5, catches a signal with `trap`. Lesson 05, step 3, shows `awk` doing arithmetic. `date` prints the time in any format you ask for: `man date`.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Read options in a loop that looks at the first argument and then drops what it used: `shift` removes arguments from the front, and `case` tells the options apart. The shell's own arithmetic only knows whole numbers, so compare two load values with `awk` instead. A `trap` on `INT` runs when Ctrl+C is pressed; it can print the peak and `exit 130`. And a peak check proves something only if the samples differ: the load average changes only every few seconds, so look at the numbers yourself once while the machine is busy.

</details>

### Extension 2: a rotator that refuses before it changes anything (after lesson 07)

1. **What you're adding:** run lesson 07's `rotate.sh` against a log whose writer has died, and it renames the live log, then fails when it tries to signal the writer. Half a rotation is worse than none: nobody will ever reopen that log. You'll make the rotator check everything it needs **first**, and refuse with nothing changed. You'll also let it skip logs that are still small.
2. **The finished result:**
   - `./rotate.sh [--min-size BYTES] LOGFILE KEEP`. Without `--min-size` it behaves exactly as lesson 07's, so the experiment still shows nothing lost or repeated and the gate still passes.
   - Before it changes anything, it refuses, with a message on standard error:

     | Problem | Exit status |
     |---|---|
     | Wrong number of arguments | 2, with the usage line |
     | KEEP isn't a whole number from 1 to 99 | 2 |
     | `--min-size` isn't a whole number | 2 |
     | LOGFILE doesn't exist | 2 |
     | LOGFILE`.pid` doesn't exist | 1 |
     | The process in LOGFILE`.pid` isn't running | 1 |

   - **In every refusal, every file in the folder is byte-for-byte the same afterwards.** No rename, no compression, no deleted copy.
   - With `--min-size BYTES`, a log smaller than BYTES isn't rotated: it prints one line on standard output saying the log's size and the limit, and exits with 0, with every file unchanged. A log at least that size is rotated as before.
   - The script passes `shellcheck`.
3. **A sample session,** in a `logs` folder next to the scripts:

   ~~~text
   $ ../writer.sh app.log &
   $ ls
   app.log
   app.log.pid
   $ ../rotate.sh app.log 0; echo "exit status: $?"
   rotate.sh: KEEP must be a whole number from 1 to 99, not '0'
   exit status: 2
   $ ../rotate.sh apps.log 3; echo "exit status: $?"
   rotate.sh: no such log: apps.log; nothing rotated
   exit status: 2
   $ ../rotate.sh --min-size 1000000000 app.log 3; echo "exit status: $?"
   rotate.sh: app.log is 386632 bytes, under 1000000000; not rotated
   exit status: 0
   $ ../rotate.sh --min-size 1000 app.log 3; echo "exit status: $?"
   exit status: 0
   $ ls
   app.log
   app.log.1
   app.log.pid
   $ kill %1; wait
   $ ls
   app.log
   app.log.1
   app.log.last
   app.log.pid
   $ ../rotate.sh app.log 3; echo "exit status: $?"
   rotate.sh: the writer (pid 278331) isn't running; nothing rotated
   exit status: 1
   $ ls
   app.log
   app.log.1
   app.log.last
   app.log.pid
   ~~~
4. **Tests you write:** a script, `test_rotate.sh`, that makes a scratch folder (`mktemp -d` creates an empty one with a unique name and prints its path), and for each refusal in the table checks the exit status and that the folder's files are unchanged (record a checksum of every file before and after, and compare). It also checks the `--min-size` case both ways, with a real writer running for the case that rotates. It cleans up the folder and any writer it started, however it ends.
5. **Done when:** your test script passes, lesson 07's experiment still reports `lost: 0, repeated: 0`, the gate still passes, and `shellcheck` is clean.
6. **Stretch goal:** two copies of `rotate.sh` started at the same moment can trip over each other. Make the second one refuse while the first is running, and show that your test can start them both at once.

<details>
<summary>Hint 1: where to look</summary>

Lesson 07's final `rotate.sh`, from step 7, is the script you're changing; read it in order and list every command that changes a file. Lesson 05, step 5, refuses bad input with an exit status. Lesson 04 sends signals with `kill`. Foundations 01 checked a download with `sha256sum`; `cksum` is a quicker checksum that's fine for a test.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Move every check above the first command that changes a file, so the script either refuses or goes all the way. `kill -0 PID` sends no signal at all: it only asks whether the process exists and you're allowed to signal it, and its exit status says which. `wc -c < FILE` prints a file's size in bytes. A test checking "nothing changed" can list a checksum for every file, sorted, before and after, and compare the two lists. `trap '…' EXIT` cleans up however a script ends.

</details>


## Exercise 1: `diskwatch`, a disk-space alarm

1. **What you're building:** a script that checks every mounted file system and warns about any that are filling up. Running out of disk is one of the commonest causes of outages, and this is the check that would have caught it.
2. **The finished result:**
   - `./diskwatch.sh THRESHOLD` checks every file system `df -P` lists, skipping those whose name starts with `tmpfs`, `devtmpfs` or `overlay`.
   - For each one at or above THRESHOLD percent, it prints `WARN <mount point> <percent>%` on standard output.
   - It exits with 0 if nothing is over the threshold, 1 if anything is, and 2 if THRESHOLD is missing or isn't a whole number from 1 to 100 (with a usage message on standard error).
   - It starts with `set -euo pipefail` and passes `shellcheck`.
3. **A sample session:**

   ~~~text
   $ ./diskwatch.sh 90; echo "exit: $?"
   exit: 0
   $ ./diskwatch.sh 20; echo "exit: $?"
   WARN / 21%
   exit: 1
   $ ./diskwatch.sh lots; echo "exit: $?"
   usage: diskwatch.sh THRESHOLD   (a whole number from 1 to 100)
   exit: 2
   ~~~

   Your mount points and percentages will differ.
4. **Done when:**
   1. The three cases above behave as shown on your machine, with thresholds you choose to trigger each one.
   2. A threshold of `0`, `101`, `-5` or `9x` exits with 2.
   3. Its output can be piped: `./diskwatch.sh 20 | wc -l` counts the warnings.
   4. `shellcheck diskwatch.sh` prints nothing.
5. **Stretch goals:** add `--json`, printing one JSON object per warning; run it every minute with `cron` and send warnings to a log that your `rotate.sh` rotates.
6. **Hints:** lesson 05's `df -P` and `awk` (`NR > 1` skips the header line); lesson 04's exit codes; `[[ $1 =~ ^[0-9]+$ ]]` tests for digits only.

## Exercise 2: `whoisusing`, what's holding a file

1. **What you're building:** a script that answers a question you'll ask during incidents: "which processes have this file open?" (A full disk often comes down to a deleted log that a process still holds open; its space only comes back when that process closes it.)
2. **The finished result:**
   - `./whoisusing.sh PATH` prints one line per process that has PATH open: `PID COMMAND FD`, sorted by PID.
   - On Linux it reads `/proc/*/fd/` (skipping processes you aren't allowed to read, without error messages); on macOS it uses `lsof`.
   - It prints nothing and exits 1 if no process has the file open; it exits 2 if PATH doesn't exist.
3. **A sample session:**

   ~~~text
   $ cd logs && ../writer.sh app.log &
   $ ./whoisusing.sh logs/app.log
   245 writer.sh 3
   $ mv logs/app.log logs/app.log.1 && ./whoisusing.sh logs/app.log.1
   245 writer.sh 3
   ~~~
4. **Done when:**
   1. It finds the lesson's writer through its descriptor 3, before and after a rename, as above.
   2. It exits 1 for a file nobody has open, and 2 for a path that doesn't exist.
   3. It produces no "Permission denied" noise when run as a normal user.
   4. `shellcheck whoisusing.sh` prints nothing.
5. **Stretch goal:** `--deleted`, listing files that are deleted but still held open (Linux shows them in `/proc/PID/fd` with ` (deleted)` after the name), with their sizes.
6. **Hints:** lesson 04's `/proc/PID/fd` and `ls -l`; `readlink` prints where a link points; `2>/dev/null` hides errors; compare against `realpath PATH`.
