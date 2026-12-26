# Self-check: Set up your machine

## Explain it

Answer in your own words. Where you can, point at something you ran.

### 01 From a new laptop to a running program

1. Why does this course run on Linux, even if your laptop doesn't?
2. On Windows, why should your code live under `~` and not under `/mnt/c/...`?
3. What does a checksum prove about a download, and what doesn't it prove?
4. After installing Go, `go version` said `command not found`. Why, and what fixed it?
5. `uname -m` said `x86_64` but your program said `amd64`. Are they different? How do you know?

## From memory

Close the lesson. Without notes:

1. Write the three `git config` commands that set your identity and default branch.
2. Write the command that checks a file against a published SHA-256 checksum, and say what output means "safe to install".
3. Write the line that adds Go to your `PATH`, and say which file it goes in and how to apply it without opening a new terminal.
4. Create a new Go module in an empty folder and run a program in it.

## After the extension

If you did [Extend what you built](exercises.md#extend-what-you-built), answer these out loud or in writing, as you would to a reviewer:

1. Which of your predictions was wrong, and what did you learn from it?
2. `day1.exe` and `day1-arm64` came from the same `main.go`. What is different about the two files, and how did you check?
3. A colleague's program runs on their laptop and fails on a server with `Exec format error`. What would you check first, and with which command?

## When conditions change

Interviewers like to change one condition and ask what you'd do now. Decide first, and only then open the answer.

You get a new laptop with an ARM processor. Yesterday's Go archive is still in your downloads folder, and its checksum passes. Is it the right file, and how do you find out before you install it?

<details>
<summary>One good answer</summary>

The checksum only says that the file arrived just as the Go team published it. It says nothing about your machine. Two things have to match: what `uname -m` prints (`x86_64` or `aarch64`) and the name of the archive (`linux-amd64` or `linux-arm64`). A wrong one unpacks without any complaint, and fails only when you run it.

So "the file is intact" and "it's the right file" are two questions, and you check both. [lesson 01](lessons/01-from-a-new-laptop-to-a-running-program.md) has both archives with their checksums.

</details>
