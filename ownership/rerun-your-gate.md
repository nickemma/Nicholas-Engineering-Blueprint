# Let CI rerun your gate

> Practice: Production ownership · Time: ~1 h · Builds on: [Core 01](../2-core/01-go-runtime-and-reliable-services/README.md), with the CI from its [lesson 04](../2-core/01-go-runtime-and-reliable-services/lessons/04-tests-at-three-levels-and-ci.md) · **Optional:** no module needs it

<!-- continue: ../2-core/01-go-runtime-and-reliable-services -->

## The problem

Your README says "the gate passes". A recruiter or an engineer who reads it has only your word, and won't install Go to find out.

So let GitHub run the gate, on a machine you've never touched, and link to that run. The reader clicks, and sees which code ran, which gate ran, and what it said.

It takes one file. The harder part is saying honestly what the run shows.

## What it proves, and what it doesn't

| A green run shows | It doesn't show |
|---|---|
| This commit passed this gate on a clean machine | Your speed numbers. They come from your own machine (see [step 4](#step-4-say-it-honestly-in-your-readme)) |
| Your repository is complete: nothing depends on a file only you have | That you wrote the code. In an interview, you explain it |
| You didn't change the gate: it comes from the Blueprint, at a commit anyone can look up | That the system is free of bugs. A gate checks what its page lists |

## The mental model

~~~text
 GitHub starts an empty machine for each run
 ┌──────────────────────────────────────────────┐
 │  mine/        your repository, this commit   │
 │  blueprint/   the Blueprint, one fixed commit│
 │                                              │
 │  bash blueprint/…/gate/run.sh mine ──► gate.txt
 └──────────────────────────────────────────────┘
        │ exit code 0: green     anything else: red
        ▼
   the run's page, with the gate's own words on it
~~~

Two folders side by side. The code under test comes from you, and the test doesn't. If you copied the gate into your repository, a reader would have to check that you hadn't edited it.

## Step 1: Run the gate on a fresh clone

Your own folder is the wrong place to test. It holds files that Git doesn't: built programs, tools, things you forgot to add. GitHub gets only what you committed, so try exactly that first.

If your module isn't in a Git repository yet, do [lesson 04's step 5](../2-core/01-go-runtime-and-reliable-services/lessons/04-tests-at-three-levels-and-ci.md#step-5-your-own-repository-and-ci). Commit your work, and then:

~~~bash
cd ~/blueprint/switchyard
MODULE=2-core/01-go-runtime-and-reliable-services
clean=$(mktemp -d)
git clone -q . "$clean/mine"
ln -s ~/Nicholas-Engineering-Blueprint "$clean/blueprint"
cd "$clean"
bash "blueprint/$MODULE/gate/run.sh" mine
~~~

`git clone .` copies the last commit, and nothing that isn't in it. The link puts the Blueprint beside it, as on GitHub's machine.

~~~text
PASS  gofmt -l . lists nothing
PASS  go vet ./...
PASS  go test -race ./...
sending 10,000 state changes from 32 clients while workers are killed; this takes a minute or two
sent 10000 state changes in 2.8 s: 7046 creates, 1704 repeated with the same key, 1250 cancels (981 accepted)
settled after 24.7 s: 7046 jobs: 6065 completed, 981 cancelled, 0 failed
PASS  every request got an expected answer
PASS  a repeated request with the same key returned the same job
PASS  every job reached a final state (none lost, none stuck)
PASS  every job cancelled with 200 ended cancelled, never completed
PASS  every completed job has exactly one effect; every other job, none
      workers killed with SIGKILL: 18; one paused past its lease
      jobs handed back by the reconcile loop: 11
PASS  goroutines came back to the baseline (30 before, 28 after)
PASS  SIGTERM stopped the control plane and every worker within the grace period (1 s)
PASS  the race detector reported nothing

gate passed
~~~

If it passes in your folder and fails here, the commit is missing something. The first [Break it](#break-it) shows how that happens without a warning.

## Step 2: Write the workflow

In your repository, create `.github/workflows/gate.yml`:

<!-- file: .github/workflows/gate.yml -->
~~~yaml
name: Gate

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

env:
  MODULE: 2-core/01-go-runtime-and-reliable-services
  BLUEPRINT_COMMIT: PUT-THE-COMMIT-HERE

jobs:
  gate:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - name: Get this repository
        uses: actions/checkout@v6
        with:
          path: mine
      - name: Get the Blueprint, at one fixed commit
        uses: actions/checkout@v6
        with:
          repository: nickemma/Nicholas-Engineering-Blueprint
          ref: ${{ env.BLUEPRINT_COMMIT }}
          path: blueprint
      - uses: actions/setup-go@v7
        with:
          go-version-file: mine/go.mod
          cache: false
      - name: Run the gate
        run: |
          set -o pipefail
          export BLUEPRINT_ROOT="$PWD/blueprint"
          bash "blueprint/$MODULE/gate/run.sh" mine 2>&1 | tee gate.txt
      - name: Put the gate's words on the run's page
        if: always()
        run: |
          {
            echo "**$MODULE**, with the gate from Blueprint commit \`$BLUEPRINT_COMMIT\`"
            echo '~~~text'
            cat gate.txt
            echo '~~~'
          } >> "$GITHUB_STEP_SUMMARY"
~~~

- `workflow_dispatch` adds a **Run workflow** button, so you can start a fresh run without a push. You'll need it: see [Before you send the link](#before-you-send-the-link).
- `permissions` lets the job read your repository and nothing else. It runs code from another repository, so give it no more than it needs.
- `BLUEPRINT_COMMIT` names one commit of the Blueprint. With `main`, the gate could change next month, and your code would turn red without a change of yours. A reader couldn't tell which gate you passed, either.
- `cache: false` downloads everything again. It's slower, and nothing from an earlier run can help.
- `set -o pipefail` is the most important line. Without it, this workflow can't fail: see the second [Break it](#break-it).
- `BLUEPRINT_ROOT` isn't used by Core 01's gate. Some later gates read it, so the file stays the same.
- `if: always()` runs the last step after a failure too. `GITHUB_STEP_SUMMARY` is a file. Whatever you write to it as Markdown appears on the run's page.

Now put in the commit you just passed with. It must be one that's on GitHub, so ask for `origin/main`:

~~~bash
cd ~/blueprint/switchyard
commit=$(git -C ~/Nicholas-Engineering-Blueprint rev-parse origin/main)
sed -i "s/PUT-THE-COMMIT-HERE/$commit/" .github/workflows/gate.yml
grep BLUEPRINT_COMMIT: .github/workflows/gate.yml
~~~

(On macOS, it's `sed -i ''`.) The line now ends in 40 letters and digits. If `git -C ~/Nicholas-Engineering-Blueprint rev-parse HEAD` prints another commit, you tested with a different version of the gate: run `git pull` there, and then step 1 again.

## Step 3: Push, and look at it as a stranger

~~~bash
git add .github/workflows/gate.yml
git commit -m "Rerun the Blueprint's gate on every push"
git push
~~~

> **Run this yourself.** It needs your GitHub account, so the lesson can't show a captured run. **Expected:** the **Actions** tab shows a run named "Gate". After a few minutes it's green, and its **Summary** page shows the gate's output under the commit.

Open the run and check three things a careful reader would check:

1. The commit at the top is the one you mean to show.
2. In the step "Get the Blueprint", the log names the commit from your file.
3. The summary ends with `gate passed`, and the counts of jobs and kills differ from yours at home. It really ran.

## Step 4: Say it honestly in your README

Two kinds of evidence, and a reader must be able to tell them apart. Something like this:

~~~markdown
## Evidence

**The gate passed on a clean machine.**
[This run](https://github.com/YOU/switchyard/actions/runs/RUN_ID) checks out this
repository and the Blueprint's gate, kills workers under load, and checks that no
job is lost or done twice. The same output, saved: [evidence/gate.txt](evidence/gate.txt).

**The speed numbers are mine, from my laptop.** GitHub didn't check them.
Ryzen 7 PRO 5850U, 16 threads, 7.4 GiB of memory, Linux 6.18 under WSL2, ext4.

| Measured | Result | How to repeat it |
|---|---|---|
| … | …, five runs, median and range | `the exact command` |
~~~

Get the machine from the machine, and not from memory:

~~~bash
lscpu | grep 'Model name'; nproc; free -h | awk '/^Mem/ {print $2}'; uname -r; df -T . | tail -1 | awk '{print $2}'
~~~

~~~text
Model name:                              AMD Ryzen 7 PRO 5850U with Radeon Graphics
16
7.4Gi
6.18.58.1-microsoft-standard-WSL2
ext4
~~~

**Don't move your benchmark to GitHub to make it look checked.** Its machines are shared and small, and two runs may land on different hardware. You'd have a number that's worse, that changes from run to run, and that still says nothing about your laptop. Never call a speed number "verified" because a gate next to it is green.

## Break it

### The folder that Git never saw

Building the worker by hand leaves a program called `worker` in your folder. So you add its name to `.gitignore`, before the first commit:

~~~bash
echo worker >> .gitignore
~~~

In your folder, all is well:

~~~bash
git status --short
go vet ./...
~~~

Neither prints anything. Now step 1's fresh clone:

~~~text
PASS  gofmt -l . lists nothing
PASS  go vet ./...
PASS  go test -race ./...
FAIL  cmd/worker builds with -race
      stat /tmp/tmp.DX5WhQYoYd/mine/cmd/worker: directory not found
~~~

<!-- run: set -e; t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; cp -R . "$t/src"; cd "$t/src"; echo worker >> .gitignore; git init -q -b main .; git add .; git -c user.name=Ada -c user.email=ada@example.com commit -q -m broken; test -z "$(git status --short)"; go vet ./...; git clone -q . "$t/mine"; ln -s "$BLUEPRINT_ROOT" "$t/blueprint"; cd "$t"; export MODULE=2-core/01-go-runtime-and-reliable-services; bash -e -c 'bash "blueprint/$MODULE/gate/run.sh" mine 2>&1 | tee gate.txt'; grep -q '^FAIL  cmd/worker builds' gate.txt; grep -q '^PASS  go test' gate.txt; status=0; bash -e -c 'set -o pipefail; bash "blueprint/$MODULE/gate/run.sh" mine 2>&1 | tee gate.txt' || status=$?; test $status = 1 -->

A name without a slash matches at any depth, so it hides the source folder `cmd/worker/` as well as the program. Look at who said nothing. `git status` was clean. `go vet` and `go test` passed even in the clone, because a package that isn't there has no tests to fail. The CI from lesson 04 would be green, too. Only the gate needed the worker.

To see what Git hides, and which line does it:

~~~bash
git status --short --ignored
git check-ignore -v cmd/worker/main.go
~~~

~~~text
!! bin/
!! cmd/worker/
.gitignore:4:worker	cmd/worker/main.go
~~~

Write `/worker`, which matches only at the top, and add the folder.

### The green run that failed

Keep the broken commit, and take `set -o pipefail` out of the workflow. GitHub runs each step with `bash -e`, so this is what it does:

~~~bash
bash -e -c 'bash "blueprint/$MODULE/gate/run.sh" mine 2>&1 | tee gate.txt'; echo "exit code: $?"
~~~

~~~text
PASS  gofmt -l . lists nothing
PASS  go vet ./...
PASS  go test -race ./...
FAIL  cmd/worker builds with -race
      stat /tmp/tmp.DX5WhQYoYd/mine/cmd/worker: directory not found
exit code: 0
~~~

The gate failed, and the step passed. The exit code of `a | b` is the one of `b`, and `tee` had no trouble copying. With `pipefail`, a pipe fails if any part of it does, and the same command ends with `exit code: 1`.

That green run would be worse than none: anyone who opens it reads `FAIL` under your green tick. So before you trust a new check, **make it go red once**. Push the broken commit on purpose, see red, and fix it. The two runs stay in your history, and they show that your green means something.

## Before you send the link

- **The reader needs a GitHub account.** GitHub shows runs of public repositories only to people who are [signed in](https://docs.github.com/en/actions/how-tos/monitor-workflows/use-workflow-run-logs). That's why the README also links a saved `evidence/gate.txt`. Copy it from the run's page and commit it.
- **Runs disappear.** GitHub deletes them [after 90 days](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository) at most in a public repository. Before you apply somewhere, press **Run workflow**, and put the new link in your README.
- **The repository must be public.** In a private one, nobody else sees the run. Look through your history for passwords and keys before you make it public.
- **Link the run, not only a badge.** A badge says "passing". The run says what passed.

## For other modules

Change `MODULE`, and run step 1 with that module first. GitHub's Ubuntu machine already has Rust, Python, Docker, a C compiler and `psql`. The rest goes in a step before "Run the gate":

| Module | What to change |
|---|---|
| Core 02 | Add `- uses: astral-sh/setup-uv@v6`. The gate checks timing, so read the last row of [If it goes wrong](#if-it-goes-wrong) first |
| Core 04, Core 05 | Take out `setup-go`: they need only Rust |
| Core 06 | `sudo apt-get update && sudo apt-get install -y gdb`, and `sudo sysctl -w kernel.core_pattern=core` |
| Core 03, 07, 08 | Nothing |
| Storage 05 | On the gate's line, `mine recovery` in place of `mine` |
| Storage 07 | On the gate's line, `mine replay` in place of `mine` |
| Storage 09 | `sudo apt-get update && sudo apt-get install -y strace` |
| AI 05 | Take out `setup-go` |
| AI 07 | `go-version-file: mine/coordinator/go.mod` |
| Cloud 04 | Nothing |
| Cloud 06 | `go-version-file: mine/control/go.mod`; `sudo apt-get update && sudo apt-get install -y slirp4netns`; and `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` |

For Storage 05 and 07, the extra word leaves out the long benchmarks. Those belong on your own machine.

For any other module, the [gate's own page](../2-core/01-go-runtime-and-reliable-services/gate/README.md) says what it needs. Some can't run there at all, such as the ones that want a GPU or a cloud account.

## If it goes wrong

| What you see | Why, and what to do |
|---|---|
| `Unable to find reference` or `not our ref` in "Get the Blueprint" | The commit isn't on GitHub. Take it from `origin/main`, as in step 2 |
| Green at home, red on GitHub, and the fresh clone passes | GitHub's machine is smaller and slower, and a timing in your code is too tight. That's a finding: read which check failed, and don't loosen the gate |
| Red once in ten runs | A real race, most likely. Keep the output, run step 1 in a loop, and find it. Pressing **Re-run** until it's green is the same as not having a check |
| The summary has a heading and no output | The gate never started. An earlier step failed: open its log |

## Check yourself

1. Your run is green. A reader asks: "So it does 40,000 requests a second?" What do you answer?
2. Why does the workflow take the gate from the Blueprint, and not from a copy in your repository? Why at a fixed commit?
3. `git status` is clean and `go test ./...` passes. Name a way in which the repository is still broken for everybody else.

<details>
<summary>Answers</summary>

1. No. The run shows that the gate's checks passed, on GitHub's machine. The number is yours: say on which machine, with which command, how many runs, and how far apart they were.
2. A copy could have been edited, and the reader would have to compare it. A fixed commit says exactly which checks you passed, and it can't change under you.
3. A file that's ignored, or needed at run time but never committed. A missing package has no tests that could fail. Only a fresh clone, used for real, shows it.

</details>
