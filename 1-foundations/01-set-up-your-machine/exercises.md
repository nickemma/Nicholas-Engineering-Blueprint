# Exercises: Set up your machine

This page has two parts, and neither has solution code.

- **Extend what you built.** You build your `day1` program for three kinds of computer you may not have, and predict which of them yours can run.
- **A new exercise:** the same setup on a second machine, from your own notes.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes.

## Extend what you built

**Time:** about 45 minutes.

The extension says what you must end up with, not which commands to type. Everything it needs is in this module's lesson. The hints are folded away: open one only when you're stuck. The first says where to look, and the second names the idea. There's no checker script: your evidence is the table you write and your own session. `day1`'s source doesn't change, so the gate still passes.

### Extension 1: one program, three other machines

1. **What you're adding:** in step 5, `day1` reported the operating system and processor type it was *running on*. Go can also *build* a program for a kind of machine you don't have, and that program then reports the machine it runs on. You'll build `day1` for three other kinds of computer, look at what you made, and predict, before running each one, whether your machine can run it.
2. **The finished result:**
   - `go env GOOS GOARCH` prints your own operating system and processor type, using Go's names for them: the same names `day1` prints.
   - Three files built from the same `main.go`, without changing it: `day1.exe` for Windows on x86-64 (`windows`, `amd64`), `day1-arm64` for Linux on ARM (`linux`, `arm64`), and `day1-mac` for macOS on Apple silicon (`darwin`, `arm64`).
   - For each one, `file` names the format and processor type. (`file` is a standard command that reads the start of a file and says what kind of file it is.) Expect a Windows `PE32+` file for x86-64, a Linux `ELF` file for ARM `aarch64`, and a macOS `Mach-O` file for `arm64`.
   - A table you fill in **before** you run any of them: for each file, "runs here" or "refused", and why. Then run each one and add what actually happened.
   - An invalid target is refused when you build: an operating system that doesn't exist, such as `plan10`, makes `go build` stop with `go: unsupported GOOS/GOARCH pair plan10/amd64` (with your processor type in place of `amd64`) and exit status 2, and no file is made.
   - `main.go` is unchanged, and the gate still passes.
3. **A sample session,** on WSL with an x86-64 processor:

   ~~~text
   $ go run .
   Blueprint ready! OS: linux | Arch: amd64 | CPUs: 16
   $ go env GOOS GOARCH
   linux
   amd64
   $ (build the three files here)
   $ file day1.exe day1-arm64 day1-mac | cut -d, -f1,2
   day1.exe:   PE32+ executable (console) x86-64, for MS Windows
   day1-arm64: ELF 64-bit LSB executable, ARM aarch64
   day1-mac:   Mach-O 64-bit arm64 executable, flags:<|DYLDLINK|PIE>
   $ ./day1.exe; echo "exit status: $?"
   Blueprint ready! OS: windows | Arch: amd64 | CPUs: 16
   exit status: 0
   $ ./day1-arm64; echo "exit status: $?"
   bash: ./day1-arm64: cannot execute binary file: Exec format error
   exit status: 126
   $ ./day1-mac; echo "exit status: $?"
   bash: ./day1-mac: cannot execute binary file: Exec format error
   exit status: 126
   ~~~

   Which files run depends on your machine: on macOS or on Linux without WSL, the results differ. That's what the table is for.
4. **Your table:** one row per file, with its target, what `file` said, your prediction and the reason for it, and what happened when you ran it (its output or its error, and its exit status). Write the prediction column first.
5. **Done when:** the three files exist and `file` confirms each target, every row has a prediction written before the run and the actual result, the invalid target was refused, and the gate still passes.
6. **Stretch goals:**
   - Copy just the matching file to another kind of machine (a Mac, a Raspberry Pi, a cloud server with an ARM processor) and run it there, where Go isn't installed. Why does that work? Run `file day1-arm64` without cutting its output, and look for one word.
   - `go tool dist list` prints every target Go can build for. How many are there, and which of them would your machine run?

<details>
<summary>Hint 1: where to look</summary>

Step 3 explained that the shell keeps settings in variables, such as `PATH`. Go reads two variables of its own when it builds, one for the operating system and one for the processor type; `go help environment` describes both, among its "General-purpose environment variables". `go help build` explains `-o`.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Writing `NAME=value` at the start of a command line sets that variable for that one command only, so your normal builds aren't affected. Don't use `go env -w` for this: it changes the default for every build after it, including the gate's. A processor runs only instructions made for its type, and an operating system starts only files in its own format: `Exec format error` means the system didn't recognise the file as something it can run. WSL has one exception: it hands Windows programs to Windows to run, so they report Windows.

</details>

## Exercise 1: a second machine, from your notes

1. **What you're building:** the same working setup on a second environment, without this lesson open. It proves you can set up a machine you'll actually use at work, where nobody hands you the steps.
2. **The finished result:** a second environment (a second computer, a fresh WSL distribution such as `wsl --install -d Debian`, or a cloud VM) with Git configured, Go 1.26 or newer, and your `day1` program in its Linux home folder.
3. **A sample session:** on the new environment, the gate's output matches the pass shown in [gate/README.md](gate/README.md), with that machine's own CPU count.
4. **Done when:**
   1. You wrote your own setup notes first, in your own words, and used only them.
   2. The gate passes on the second environment.
   3. You verified the Go download's checksum there.
   4. Your notes record anything that differed from this lesson, and why.
5. **Stretch goals:** write your notes as a shell script that does steps 1–3 by itself, then run it on a third fresh environment.
6. **Hints:** if the gate fails, read its FAIL line before anything else; `PATH` and the module folder cause most problems.
