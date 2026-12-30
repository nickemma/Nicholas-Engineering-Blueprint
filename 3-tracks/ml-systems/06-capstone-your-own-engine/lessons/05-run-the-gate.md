# 05 Run the gate

> Your own inference engine capstone · Week 3 · Builds on: lesson 04

## Run it

From your workspace, with `$blueprint` set to your clone:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/06-capstone-your-own-engine/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/06-capstone-your-own-engine/gate/run.sh" "$PWD" -->

It runs your checks and its own, lets chaos loose for 20 seconds, and then plants ten bugs, one per copy of your code. Each has to be noticed by the check that's named after it. [What the gate looks for](../gate/README.md)

Module 05's gate still has to pass on this directory. You've changed nothing in the engine itself, and that's the point of `Served`:

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/ml-systems/05-inside-an-inference-engine/gate/run.sh" "$PWD" -->

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/05-inside-an-inference-engine/gate/run.sh" "$PWD"
~~~

## Read your design again

Open `DESIGN.md`, and fill in **What changed**. For each question from lesson 00:

- What did you decide, and what did the lessons build?
- Where they differ: which one would you choose now, and why? The lessons aren't always right. They're written for one engine on one machine.
- What did you not think of at all? For most people it's the hang-up, or closing.

Then write down the known limits: one engine, one machine, no login, a prompt pattern for no chat model, and half an answer after a crash.

## Pack it

~~~bash
bash "$blueprint/3-tracks/ml-systems/06-capstone-your-own-engine/gate/export.sh" "$PWD" results ~/own-engine.tar.gz
~~~

The archive has your code, your documents, your results and the gate. In an empty directory, with a new `.venv` and the small model, `bash gate/run.sh .` has to pass without the Blueprint.

That's the end of the track. You started with a kernel that added numbers, and you now have a server whose every layer you've written: the kernel, the pages, the scheduler, the desk and the door.
