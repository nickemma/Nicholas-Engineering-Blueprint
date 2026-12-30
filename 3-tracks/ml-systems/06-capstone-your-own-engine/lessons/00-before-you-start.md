# 00 Before you start

> Your own inference engine capstone · Week 1 · Builds on: ML systems 05

You have an engine that shares its memory, changes its batch at every step and never writes a wrong token. Only one program can use it, though: the one that it's part of. In this capstone it becomes a server that anybody can talk to with an ordinary OpenAI client, that keeps its promises while people hang up and processes die, and that you've measured against the engines that companies run.

You use what you built in:

- [Inside an inference engine](../../05-inside-an-inference-engine/README.md), all of it. This is its next version.
- [What a model server does](../../../ai-infrastructure/02-serving-and-scaling-models/lessons/01-what-a-model-server-does.md), for time to first token, and time between tokens.
- [Go runtime and reliable services](../../../../2-core/01-go-runtime-and-reliable-services/README.md), for limits, cancelling and closing. The ideas are the same in Python.

<!-- continue: ../../05-inside-an-inference-engine -->

**You don't need a GPU.** The server runs on the CPU with the small model, and so does the gate. Lesson 04 prepares one Colab session with a model of 1.1 billion weights, next to vLLM.

## Set up the lab

Copy the engine into a new directory, and keep the old one as it is:

~~~bash
export blueprint=$(pwd)      # in your clone of the Blueprint
cp -r ~/engine-lab ~/engine-server
cd ~/engine-server
~~~

It still has to do what it did:

~~~bash
./tools/lab .venv/bin/python py/check_engine.py | grep -c '^ok'
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_engine.py | grep -c '^ok'
5
~~~

If `build/stories.json` is missing, let `py/write_stories.py` make it again.

The container that you've used so far has no open port. Create `tools/serve`, which opens one, for this machine only:

<!-- file: tools/serve -->
~~~sh
#!/bin/sh
# Runs a command in the cxxlab image like tools/lab, and opens port 8080 to this machine only.
set -eu
exec docker run --rm -i --init --user "$(id -u):$(id -g)" -e HOME=/tmp -p 127.0.0.1:8080:8080 \
    -v "$PWD:$PWD" -w "$PWD" cxxlab "$@"
~~~

<!-- run: chmod +x tools/serve && test -s build/stories.json -->

~~~bash
chmod +x tools/serve
~~~

`-p 127.0.0.1:8080:8080` matters. With only `8080:8080`, everybody in your network could use your server.

## What you're building

~~~text
 clients        the door                      the desk                the engine
                one thread for each client    one thread              from module 05
 ┌──────┐ HTTP ┌───────────────────────┐     ┌─────────────────┐     ┌──────────────────┐
 │ curl │─────▶│ read, check, refuse   │────▶│ add ▸ notes ▸   │────▶│ plan, step, evict│
 │ SDK  │◀─────│ write, notice hang-ups│◀─┐  │ cancel ▸        │     │ pages            │
 └──────┘ SSE  └───────────────────────┘  │  └─────────────────┘     └────────┬─────────┘
                                          └────── each ticket's own events ◀──┘
~~~

| Lesson | What you add | What proves it |
|---|---|---|
| 01 | The door: OpenAI's format, limits, hang-ups | It keeps the contract with a desk that isn't real |
| 02 | The desk: one thread that owns the engine | 40 clients at once get exactly the plain loop's texts |
| 03 | A keeper, and 20 seconds of chaos | No wrong word, no lost page, no broken answer that looks whole |
| 04 | Real weights, a load tool, and two rivals | The same words as llama.cpp, and a table that says where you lose |
| 05 | The gate | Each planted bug is caught by name |

## Write the design first

> ~2 h, before lesson 01

Before the lessons show you a design, write your own. Create `DESIGN.md` in your workspace from the template on [Write the design before you build](../../../design-docs.md), review it against that page's checklist, and fix what fails. Don't read lesson 01 until you have. The point is to find out what you would have decided.

Your design should answer at least these questions:

- The engine isn't made for threads, and every client needs one. Who may touch the engine? How does a client's thread tell it something?
- A client reads one word a second, and the engine writes a thousand. Who waits for whom?
- Somebody closes the browser after three words. How does the server find out, and how fast? What's the cost if it never does?
- A hundred requests come, and there's room for ten. Which ones do you take, which ones do you refuse, and at what point do you know?
- The engine breaks down in the middle of forty answers. Can you repair it, and would you trust the result? What does each client see?
- Is half an answer an error? How can the client tell it from a whole one?
- Your server is slower than the one that everybody uses. How do you find out why, in a way that somebody else would believe?

Leave a section headed **What changed** empty. You'll fill it in at the end.

Then start with [The contract](01-the-contract.md).
