# Gate · Finding bugs

Two jobs are left, and no lesson has shown them to you.

**First, build something that strangers will use, and don't leave a hole in it.** Customers want to put files next to their results: `PUT /results?file=note.txt`, with the file as the body. You know who'll try it out first.

| What Bob does | What he gets |
|---|---|
| A good name and a file of at most 64 KiB | 201. The file replaces an older one of the same name. `GET /results` shows it |
| A name that's empty, longer than 100 bytes, begins with a dot, or has `/`, `\` or a zero byte in it | 400 |
| A larger file | 413, and the desk doesn't read it to the end |
| A new file when he has 20 already | 507. He can still replace one of the 20 |
| An upload that stops halfway | 4xx, and everything is as it was before |

Nobody ever sees half of a file: until the new one is complete, `GET` gives the old one. And a slow upload makes nobody else wait.

Then add the mistakes that you *could've* made to `finds.json`: at least three, with names that begin with `store-`. Your `undo.py` has to notice them all.

**Second, find the gaps in your tests.** The gate makes fourteen mistakes in copies of your lab, one at a time, and runs your `check.sh`. The tests from the lessons don't notice all of them. The gate tells you which mistake it was, and you write the test. It's the same work as in lesson 07, except that somebody else has thought of the mistakes.

Then, from your lab directory, run:

~~~bash
bash "$blueprint/3-tracks/security/02-finding-bugs/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate works in copies, attacks only servers that it has started itself on `127.0.0.1`, and takes about a minute.

| Check | Passing result |
|---|---|
| Your lab | `check.sh` is happy |
| `PUT /results` | It withstands thirteen names, two links, a file without an end, 60 uploads at once, one that's cut off, and readers while a file is replaced |
| Your list | `undo.py` notices each mistake in `finds.json`, and three or more are about the upload |
| Fourteen mistakes | Your check notices each one, and all of them compile |

You may change how things work inside. What has to stay: the parts and exit codes of `check.sh` (0, 1 for a failed test, 2 for no build), `undo.py` and the fields of `finds.json`, the helpers `lab` and `ask`, `newDesk`, `newClient`, and the lines that the gate changes. If it can't find one of them, it says which.

Then do the [review lab](../review-lab.md). The module isn't done without it.
