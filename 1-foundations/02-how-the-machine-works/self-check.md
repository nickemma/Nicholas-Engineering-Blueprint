# Self-check: How the machine works

## Explain it

Answer in your own words. Where you can, point at something you ran.

### 01 The terminal and the shell

1. What's the difference between the terminal and the shell?
2. What do `>`, `>>`, `2>` and `|` each do? Give one command that uses two of them.
3. Explain each stage of `cut -d: -f7 /etc/passwd | sort | uniq -c | sort -rn`. Why does `sort` come before `uniq`?

### 02 Files and permissions

1. Read `-rw-r-----` aloud: who may do what?
2. Why did `./hello.sh` fail but `bash hello.sh` work?
3. On a folder, what do `r` and `x` each allow? What happened when `box` had one but not the other?
4. Why isn't `chmod 777` a fix?

### 03 How a computer stores data

1. Why did `$((2**63))` print a negative number?
2. How many bytes is "naïve" in UTF-8, and how many characters? Why do they differ?
3. What are the first four bytes of a Linux program, and what are they for?
4. Why was the second read of `big.bin` faster than the first?

### 04 Programs and processes

1. What's the difference between a program and a process?
2. What do exit codes 0, 1, 126, 127 and 143 each mean?
3. What are file descriptors 0, 1 and 2, and how do you see where they point for a running process?
4. Why did `catch.sh` print its message up to a second after you sent `SIGTERM`?

### 05 Shell scripts

1. What does each part of `set -euo pipefail` protect you from?
2. Why does the monitor use `MemAvailable` and not `MemFree`? What did the difference come to on your machine?
3. Why must `"$path"` be in quotes? What did `shellcheck` say without them?

### 06 Git

1. What's the staging area for?
2. What's a fast-forward merge?
3. When would you use `git restore`, and when `git revert`?
4. Why was `secret.txt` in `.gitignore` before the first commit, not after?

### 07 Rotating a log without losing a line

1. Why does copy-then-truncate lose lines? Where exactly do they go?
2. After `mv app.log app.log.1`, where does the writer's next line go, and why?
3. Why does the rotator wait for the new `app.log` to appear?
4. Why compress `app.log.1` one rotation later instead of immediately?

## From memory

Close the lessons. Without notes:

1. Write the command that lists every process with its PID, parent PID and command, and the one that shows which files process 1234 has open (on Linux and on macOS).
2. Write a script that prints `big` if its first argument is a number over 100, `small` otherwise, and exits with 2 if there's no argument. It must start with `set -euo pipefail` and pass `shellcheck`.
3. Make a file only you can read and write, using numbers with `chmod`.
4. Start `sleep 300` in the background, stop it with `SIGTERM`, and print its exit code.
5. Sketch, in shell, the five steps of a rotator that keeps three copies, compresses all but the newest, and loses no lines. Then explain each step's reason in one sentence.

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

The program that writes the log is bought software. It doesn't react to `SIGHUP`, and nobody can change it. Now it writes fifty times as much as before. How do you rotate its log?

<details>
<summary>One good answer</summary>

Renaming alone loses nothing, but it doesn't help either: the program goes on writing into the renamed file, because it still has it open. Copying and then truncating works without the program's help, and loses every line that's written between the two steps. At fifty times the speed, that's fifty times as many.

Two better ways: let the program write to a pipe, and rotate in a small program of your own at the other end. Or rename the file and restart the writer at a quiet moment. If neither is possible, copy and truncate, but say out loud that lines will be missing, and measure how many. [lesson 07](lessons/07-rotating-a-log-without-losing-a-line.md) shows the loss, and the [evidence](evidence/README.md) has a gate run in which the copying rotator fails for it.

</details>

## After the extensions

If you did [Extend what you built](exercises.md#extend-what-you-built), answer these out loud or in writing, as you would to a reviewer:

1. Which decision in your extension would you defend, and what alternative did you reject?
2. What was the hardest bug, and how did you find it?
3. How do you know it works? Name the check in your test script that would fail if someone broke it tomorrow.
