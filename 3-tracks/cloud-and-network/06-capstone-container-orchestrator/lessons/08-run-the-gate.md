# 08 Run the gate

> Container orchestrator capstone · Week 3 · Time: ~3 h · Builds on: 07

## The problem

It works on your machine, in a folder with weeks of history in it. Would it work in an empty one? Would your tests notice if someone broke it next month? And could a stranger check both, without asking you anything?

## The mental model

~~~text
 your workspace ──▶ build    formatting, Clippy, go vet, every test       does each part work?
                ──▶ labs     3 nodes, faults, five rollouts, chaos        does it work together?
                ──▶ controls 12 copies with one bug each ──▶ must FAIL    would you notice?
                ──▶ export   one archive, checked in an empty folder      could a stranger?
~~~

| Control | The bug it puts back | Lesson |
|---|---|---|
| No longer pauses | A broken program started again as fast as it can fail | 01 |
| Forgotten before it's gone | A container that's stopping isn't reported | 01 |
| Memory doesn't count | A replica placed where only the processor has room | 02 |
| All on one node | Replicas of one service don't keep apart | 02 |
| No patience after a restart | "I haven't heard from them" taken for "they're dead" | 03 |
| A POST sent twice | The door asks again although somebody may have done it | 04 |
| Unknown taken for not ready | A restart in the middle of a rollout throws away what works | 05 |
| One too few | An old replica goes before the new one is ready | 05 |
| An old report believed | A door's word from before the decision | 05 |
| Stopped without waiting for the door | Requests in progress are lost | 05 |
| Three refusals and out | The door gives up while a good replica is there | 06 |
| Sent and forgotten | More containers on a node than fit | 06 |

## The pattern

**Hand over something that proves itself.** Not "it worked when I tried it", but a command that a reviewer runs, and that fails when it should.

## Build it

### Step 1: Write the README

Create `README.md` in your workspace for someone who has never heard of this project. One page: what it is, one diagram, how to build it, how to start a cluster and run a service on it, how to check it, and what it doesn't do. Say clearly that the nodes are processes on one machine. Follow your own instructions in a new terminal, and fix what you'd left out.

### Step 2: Run the gate

~~~bash
ORCH_EVIDENCE_DIR=results bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/06-capstone-container-orchestrator/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/06-capstone-container-orchestrator/gate/run.sh" "$PWD" -->

It takes about four minutes. Add `build`, `labs` or `controls` at the end to run one part. This is the end of a run:

~~~text
== negative controls
negative control: no longer pauses -> no pauses
negative control: forgotten before it's gone -> forgotten while it was still there
negative control: memory doesn't count -> which is full
negative control: all on one node -> put two of them on one node
negative control: no patience after a restart -> a restart moved everything
negative control: unknown taken for not ready -> replicas are ready, want at least
negative control: sent and forgotten -> and they don't fit
negative control: one too few -> replicas are ready, want at least
negative control: an old report believed -> 0 replicas are running, want 3
negative control: a POST sent twice -> perhaps it was done 2 times
negative control: three refusals and out -> one of six is well
negative control: stopped without waiting for the door -> FAILED: 502
orchestrator gate: pass
~~~

The last line must be `orchestrator gate: pass`.

### Step 3: Run the old gate too

The capstone changed `rb`. Does it still keep its earlier promises?

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/05-containers-from-the-kernel-up/gate/run.sh" "$PWD"
~~~

It must say `runtime gate: pass`.

### Step 4: Weaken a test on purpose

In `control/cluster/cluster_test.go`, find the function `roll` and change `status.Ready < n` to `status.Ready < n-1`. Somebody might do that in good faith, because "it's only one, and only for a moment". All tests still pass. Run the gate's `controls`:

~~~text
gate: the one too few control passed; it must fail
~~~

Put it back.

### Step 5: Hand it over

~~~bash
bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/06-capstone-container-orchestrator/gate/export.sh" "$PWD" results ~/switchyard-orchestrator.tar.gz
mkdir /tmp/review && tar -xzf ~/switchyard-orchestrator.tar.gz -C /tmp/review
cd /tmp/review/switchyard-orchestrator && env -u BLUEPRINT_ROOT bash gate/run.sh . labs
~~~

The export refuses to pack a project without a README, without your own results, or with an empty **What changed**.

Then remove `/tmp/review`.

### Step 6: Be your own reviewer

Answer these in writing, in `DESIGN.md` or in your notes, and point to the line of code or the output that shows it:

1. A client's `POST` got a `502`. List every way in which that can happen, and say for each one whether the request may have been carried out.
2. `status` says "4 of 4 ready". What exactly does that promise, and how old can it be?
3. Which part would you replace first if somebody wanted to run this on real machines, and what would you measure before starting?

## Check it

- `orchestrator gate: pass`, with twelve `negative control:` lines above it.
- `runtime gate: pass`, from the module before.
- The archive passes `labs` in an empty folder, without `BLUEPRINT_ROOT`.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `gate: expected the lesson's code in …` | Your code differs where a control makes its change. Make that line match the lesson's |
| `the … control passed; it must fail` | The test for that bug no longer catches it |
| `three chaos runs proved little` | The dice left out a kind of fault three times in a row, which is very rare. Run `labs` again. If it stays, look at whether your `chaos.py` still has that fault |
| `FAILED: waited 20 s for: all nodes` | Is Ubuntu's restriction on user namespaces on again? See [Cloud 05 lesson 00](../../05-containers-from-the-kernel-up/lessons/00-before-you-start.md) |
| `unset CARGO_TARGET_DIR` | The lab starts `rb` and `agent` from their own `target/` directories |

You've finished the capstone. Try the [exercises](../exercises.md), then answer the [self-check](../self-check.md) from memory.
