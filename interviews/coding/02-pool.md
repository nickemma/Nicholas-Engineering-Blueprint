# Round 02: a worker pool

> 60 minutes · Start your clock now

## The question

Build a program that works through a list of commands, a few at a time. It reads the list from standard input, one JSON object per line:

~~~bash
./pool -workers 4 -timeout 5s < jobs.txt
~~~

~~~json
{"id": "a", "run": ["sleep", "0.2"]}
{"id": "b", "run": ["sh", "-c", "exit 3"]}
~~~

For every job it prints one JSON object on standard output, as soon as that job has ended:

~~~json
{"id":"b","result":"failed","code":3}
{"id":"a","result":"ok","code":0}
~~~

| `result` | When |
|---|---|
| `ok` | The command ended with 0 |
| `failed` | It ended with something else, which goes into `code`, or it couldn't be started |
| `timeout` | It ran for longer than `-timeout`, and you ended it |
| `cancelled` | It was running when somebody pressed Ctrl-C, and you ended it |
| `bad` | The line isn't a JSON object with an `id` and a `run` that isn't empty. Print `{"result":"bad","line":N}` with the number of the line, from 1, and go on |

You may add other fields. What the commands themselves print doesn't matter, but it must not get into your output.

- At most `-workers` commands run at the same time. If there's enough to do, it's exactly that many.
- Ending a job means that **everything it started** ends too. A shell that's gone while its child still runs isn't enough.
- The list can be endless. If all workers are busy, stop reading.
- After Ctrl-C (SIGINT), it starts nothing new, ends what's running, reports those jobs, and exits with 130 within a second, even if its input is still open.
- Otherwise it exits with 0 if every job was `ok`, and with 1 if not.

In Rust you may use `serde_json`, and `libc`, `nix` or `signal-hook`. In Go, the standard library has it all.

<details><summary>Stuck on "everything it started"?</summary>

Linux and macOS can signal a whole group of processes at once. Which group does a new command belong to, and can you give it one of its own?
</details>

## When the time is up

~~~bash
python3 interviews/coding/check.py pool ./pool
~~~

It takes about 5 seconds.

## Follow-up questions

Five minutes each, out loud.

1. Your pool dies in the middle of the list. How do you go on without doing anything twice? Can you promise that?
2. Jobs now have priorities. A stream of urgent ones never ends. What happens to the others, and what do you want to happen?
3. Before it's killed, a job should get two seconds to clean up. Where in your code does that go? What does Ctrl-C do during those two seconds, and a second Ctrl-C?
4. Some jobs need 8 GB of memory, most need 50 MB. Is "4 workers" still the right limit?

Then the [score sheet](README.md#the-score-sheet).
