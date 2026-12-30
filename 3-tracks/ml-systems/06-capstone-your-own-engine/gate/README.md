# Gate · Your own inference engine

From your workspace, after [lesson 04](../lessons/04-against-a-reference-engine.md), run:

~~~bash
./tools/lab bash "$blueprint/3-tracks/ml-systems/06-capstone-your-own-engine/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint, which `tools/lab` mounts read-only. The gate leaves your code alone, and works with copies in a temporary directory. It needs no GPU, no network and no llama.cpp, and takes about a minute.

The first line of its output names the seed. To repeat a run, set it inside the container: `./tools/lab env GATE_SEED=7 bash ...`. Threads and kills never fall on the same moment twice, so the counts will differ, and the verdict shouldn't.

| Check | Passing result |
|---|---|
| The door | Random letters of up to four bytes arrive whole. Eleven wrong or impossible requests get a `400` with a reason, and none reaches the desk. Refusals have their status. Half an answer has no `[DONE]`. Hang-ups are noticed, with and without a stream |
| The desk | 30 random requests at once get the model's best tokens. Five who leave are cancelled, and all pages come back. When three have left a line of three, the next one gets in. Of twelve for a line of three, three get in. A broken engine tells its clients, and dies |
| The whole program | 14 seconds of people who come and leave, with 22 pages and one kill: no wrong word, no half answer that looks whole, no page lost. The run only counts if people were refused, cut off and evicted. Told to stop, it lets its last client finish |
| The weights | The small model, written in Hugging Face's order into two files, writes the same texts. Nobody can write `</s>` into a prompt |
| Planted bugs | Ten copies with one bug each are caught: half letters, `[DONE]` after an error, deaf to hang-ups, silent about what it can't do, losing pages, losing count, an endless line, closing too early, a keeper that gives up, and the wrong pairs |

It judges no timings, and it can't tell you whether your comparison was fair.

A pass looks like this:

~~~text
== your code, with random requests from seed 7
PASS  letters of up to four bytes arrive whole, in a stream and in one piece
PASS  both say how many tokens it took, and why they ended
PASS  the chat format says the same
PASS  what it can't do gets a 400 and a reason, and never reaches the desk
PASS  fields that change nothing are welcome
PASS  a refusal has its status, and a time to come back
PASS  half an answer never looks like a whole one
PASS  a client that hangs up while it waits is noticed, in a stream
PASS  a client that hangs up while it waits is noticed, without one
PASS  nobody else was cancelled
PASS  30 random requests at once: 0 answers aren't the model's best
PASS  their pages came back
PASS  five who leave are cancelled soon
PASS  40 of 40 pages are free after they left
PASS  when three have left a line of three, the next one gets in: 200
PASS  of twelve for a line of three, 3 get in
PASS  a broken engine tells its clients, and dies
PASS  the keeper starts the server
PASS  killed, it comes back
PASS  713 requests in chaos: no wrong word, and no half answer that looks whole
PASS  the chaos was real: 102 whole, 28 left, 569 refused, 14 cut off, 9 evictions
PASS  22 of 22 pages are free afterwards
PASS  told to stop, it lets its last client finish: 150 pieces
PASS  and the keeper ends, too
PASS  weights from two files in Hugging Face's order: 3 of 3 texts are the same
PASS  the same tokens for a text, and nobody can write </s> into a prompt
== planted bugs
caught: a keeper that gives up: killed, it comes back
caught: an endless line: of twelve for a line of three, 12 get in
caught: closes too early: told to stop, it lets its last client finish: 3 pieces
caught: deaf to hang ups: a client that hangs up while it waits is noticed, in a stream
caught: done after an error: half an answer never looks like a whole one
caught: half letters: letters of up to four bytes arrive whole, in a stream and in one piece
caught: loses count: five who leave are cancelled soon
caught: loses pages: 30 of 40 pages are free after they left
caught: silent about what it cannot do: n = 3 gets 200, not a 400 with a reason
caught: the wrong pairs: weights from two files in Hugging Face's order: 0 of 3 texts are the same
server gate: pass
~~~

## Export

~~~bash
bash "$blueprint/3-tracks/ml-systems/06-capstone-your-own-engine/gate/export.sh" "$PWD" results ~/own-engine.tar.gz
~~~

The archive has the source, this gate, the small model, your `README.md` and `DESIGN.md`, and your results. In an empty directory, make a `.venv` from `requirements.txt`, and `bash gate/run.sh .` checks it without the Blueprint. The export refuses the Blueprint's reference evidence, results without a README, and a `DESIGN.md` with an empty **What changed**.

Compare your outcome with the [reference evidence](../evidence/README.md).
