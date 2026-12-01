# Exercises: Go from zero

This page has two parts, and neither has solution code.

- **Extend what you built.** You add features to the task engine and log analyser you typed in lessons 08 and 11, without step-by-step help. It shows whether you understood the code, not just copied it.
- **Two new projects,** `uniqcount` and `urlcheck`, which use this module's ideas on problems the lessons never showed you.

Both parts are optional practice. The module is done when [the gate](gate/README.md) passes. If you can do the extensions, though, you understood the module.

## Extend what you built

**Time:** about 3 hours for the task engine and 3 for the analyser.

Each extension says what the finished program must do, not how to write it. Everything it needs was taught in lessons 03–11. The hints are folded away: open one only when you're stuck. The first hint says where to look, and the second names the idea.

When you think you're done, run the checker. It builds *your* code, runs it with the commands below, and compares what it prints and how it exits. It contains no solution. At the end it runs the module's gate, because an extension must not break what you already built.

~~~bash
bash gate/extend.sh ~/blueprint/gofromzero            # both
bash gate/extend.sh ~/blueprint/gofromzero tasks      # the task engine only
bash gate/extend.sh ~/blueprint/gofromzero loganalyse # the analyser only
~~~

### Extension 1: `get`, `update` and `delete` for the task engine (after lesson 08)

1. **What you're adding:** three commands, so a task can be read on its own, renamed, and removed.
2. **The finished result:**

   | Command | Prints | Exit |
   |---|---|---|
   | `tasks get ID` | the task, in the same form as one line of `list`: `2 [ ] test it both ways` | 0 |
   | `tasks update ID TITLE` | `updated ID: TITLE` | 0 |
   | `tasks delete ID` | `deleted ID: TITLE` (the title it had) | 0 |
   | any of the three with an ID that doesn't exist | nothing on standard output; `tasks: no task ID` on standard error | 1 |
   | an ID that isn't a number, a missing ID or title, an empty title, or extra words | a reason or the usage line on standard error | 2 |

   - **`update` changes only the title.** A task that was done stays done.
   - **`delete` doesn't renumber.** After deleting task 2, the others keep their IDs (1 and 3), and a later `add` still numbers from the highest ID left, as lesson 08's `Add` does.
   - **A failed command doesn't touch the file.** `tasks.json` is byte-for-byte the same after any command that exits 1 or 2.
   - Every change survives to the next run, and `-file PATH` works with all three.
   - The usage line becomes: `usage: tasks [-file PATH] add TITLE | list | done ID | get ID | update ID TITLE | delete ID`.
   - The logic lives in the `tasks` package as plain functions next to `Complete`, each returning `ErrNotFound` for an unknown ID. The command only parses, calls, prints and chooses the exit code.
3. **A sample session,** in an empty folder:

   ~~~text
   $ ./tasks add "write the gate"
   added 1: write the gate
   $ ./tasks add "test it both ways"
   added 2: test it both ways
   $ ./tasks add "read the logs"
   added 3: read the logs
   $ ./tasks done 1
   done 1: write the gate
   $ ./tasks get 2
   2 [ ] test it both ways
   $ ./tasks update 2 "test it three ways"
   updated 2: test it three ways
   $ ./tasks delete 2
   deleted 2: test it three ways
   $ ./tasks list
   1 [x] write the gate
   3 [ ] read the logs
   $ ./tasks get 2; echo "exit status: $?"
   tasks: no task 2
   exit status: 1
   $ ./tasks update 1 ""; echo "exit status: $?"
   tasks: a title can't be empty
   exit status: 2
   $ ./tasks delete; echo "exit status: $?"
   usage: tasks [-file PATH] add TITLE | list | done ID | get ID | update ID TITLE | delete ID
   exit status: 2
   ~~~
4. **Tests you write:** table tests for the three new package functions. Cover the first, middle and last task, an unknown ID, and, for delete, that the other tasks are unchanged and in order. For update, check that the done state is kept. `go test -race ./...` passes.
5. **Done when:** every command above prints exactly what's shown, `bash gate/extend.sh ~/blueprint/gofromzero tasks` passes, and `gofmt -l`, `go vet` and `go test -race ./...` are clean.
6. **Stretch goals:**
   - `tasks list -pending` and `tasks list -done` show only those tasks. Decide what to print when nothing matches.
   - `tasks stats` prints `3 tasks: 1 done, 2 pending`.
   - Never reuse an ID, even after deleting the highest one. Notice that this needs something new in the file. How do you keep old `tasks.json` files working?

<details>
<summary>Hint 1: where to look</summary>

Lesson 08's `Complete` already finds a task by ID and returns `ErrNotFound`. `get` and `update` are close relatives of it. For `delete`, reread lesson 04 on slices and `append`.

</details>

<details>
<summary>Hint 2: the ideas</summary>

`Complete` changes `list[i]`, not the loop variable, because the loop variable is a copy (lesson 05). Removing one element means building a slice that holds everything before it and everything after it. Lesson 11 shows `append(a, b...)`, which adds every element of `b`. For "a failed command doesn't touch the file", look at *when* lesson 08's command calls `Save`.

</details>

### Extension 2: filter and rank in the log analyser (after lesson 11)

1. **What you're adding:** two flags that answer incident questions. `-min-status N` counts only requests whose status is at least N (`-min-status 500` means "only the failures"). `-top N` lists the N paths with the most requests.
2. **The finished result:**
   - `loganalyse [-workers N] [-min-status STATUS] [-top N] FILE`.
   - With `-min-status`, a new line, `matched: K`, comes after `malformed:`. It counts the requests that passed the filter. The status counts, the slowest request and the top paths then cover only those requests. `lines:` and `malformed:` still cover the whole file.
   - With `-top N`, a `top paths:` block comes after the `slowest:` line, with one line per path: two spaces, the count, a space, then the path. Most requests come first, and equal counts are in alphabetical order (as text, so `/p10` comes before `/p3`). If there are fewer than N paths, all of them are listed.
   - **The answer doesn't depend on the number of workers.** `-workers 1`, `2` and `8` print exactly the same thing.
   - Without the new flags, the output is exactly what it was, so the module's gate still passes.
   - `-min-status` outside 100–599, or a negative `-top`, prints the usage line on standard error and exits 2.
3. **A sample session,** on lesson 11's million-line `big.log`:

   ~~~text
   $ ./loganalyse -min-status 500 -top 3 big.log | head -9
   lines: 1000000
   malformed: 199
   matched: 19997
   status 500: 19997
   slowest: 996 ms /p6 (line 45350)
   top paths:
     1539 /p1
     1539 /p11
     1539 /p3
   $ ./loganalyse -top 3 big.log | head -10
   lines: 1000000
   malformed: 199
   status 200: 839832
   status 404: 139972
   status 500: 19997
   slowest: 996 ms /p4 (line 485)
   top paths:
     76909 /p0
     76909 /p9
     76908 /p1
   $ ./loganalyse -min-status 42 big.log; echo "exit status: $?"
   usage: loganalyse [-workers N] [-min-status STATUS] [-top N] FILE
   exit status: 2
   ~~~

   The malformed-lines list after the top paths is unchanged and cut off here.
4. **Tests you write:** a test in the style of lesson 11's `TestMergeGivesTheSameAnswerInAnyOrder` that also checks the per-path counts and the filter, and a table test for the top-N order, including a tie and asking for more paths than exist.
5. **Done when:** every command above prints exactly what's shown, `bash gate/extend.sh ~/blueprint/gofromzero loganalyse` passes, and `go test -race ./...` is clean.
6. **Stretch goal:** `-json` prints the same summary as one JSON object instead of text, with the malformed lines as an array. Check it by piping it to `python3 -m json.tool`.

<details>
<summary>Hint 1: where to look</summary>

Lesson 11's `Stats`, `Add` and `Merge` are where counting happens. Anything new you count needs to be counted in `Add` *and* combined in `Merge`. Lesson 07's `Top` sorts word counts with ties in alphabetical order.

</details>

<details>
<summary>Hint 2: the ideas</summary>

Each worker has its own `Stats`, and they're merged at the end (lesson 11). A per-path count is another `map[string]int`, and it has to be created in `NewStats` (lesson 04: writing to a nil map panics). Every worker needs to know the filter. If the counts are right with `-workers 1` but wrong with more, look at `Merge`.

</details>


## Exercise 1: `uniqcount`, a `sort | uniq -c` in Go

1. **What you're building:** a Go version of the pipeline from Foundations 02, `sort | uniq -c | sort -rn`, that streams its input. It exercises maps, sorting, `bufio.Scanner` and exit codes, and you can check it against the shell tools you already trust.
2. **The finished result:**
   - `uniqcount [-n N] [FILE]` reads FILE, or standard input if there's no FILE, and prints each distinct line with how often it appears, most frequent first; equal counts in alphabetical order.
   - Each output line is the count, right-aligned in 7 characters, a space, then the line: the same layout as `uniq -c`.
   - `-n N` prints only the first N lines. A missing file prints an error on standard error and exits 1; a bad flag exits 2.
   - It has table-driven tests for the counting and ordering, and `go test -race` passes.
3. **A sample session:**

   ~~~text
   $ printf 'b\na\nb\nc\nb\na\n' | uniqcount
         3 b
         2 a
         1 c
   $ cut -d: -f7 /etc/passwd | uniqcount -n 1
        16 /usr/sbin/nologin
   $ uniqcount /nope; echo "exit: $?"
   uniqcount: open /nope: no such file or directory
   exit: 1
   ~~~
4. **Done when:**
   1. For any input, `uniqcount` prints exactly what `sort | uniq -c | sort -k1,1nr -k2` prints. Check it on `/etc/passwd`'s shells and on `/usr/share/dict/words` if you have it.
   2. It works on a 1 GB file without its memory growing with the file (it may grow with the number of *distinct* lines).
   3. `gofmt -l`, `go vet` and `go test -race ./...` are clean.
5. **Stretch goal:** `-i`, which ignores case when comparing lines.
6. **Hints:** lessons 04 (maps, sorting keys), 06 (`io.Reader`, so the same function reads a file or standard input), 07 (table-driven tests) and 11 (`bufio.Scanner`).

## Exercise 2: `urlcheck`, many requests at once, with a deadline

1. **What you're building:** a tool that checks a list of URLs concurrently and reports which answered in time. It exercises goroutines, channels, `select`, timeouts and the race detector, on a real network.
2. **The finished result:**
   - `urlcheck [-timeout DURATION] [-parallel N] FILE` reads one URL per line from FILE and fetches each with `net/http`, at most N at once (default 4), each with the timeout (default `2s`).
   - It prints one line per URL, **in the order of the file**: `OK 200 123ms URL`, `FAIL 404 87ms URL`, or `TIMEOUT URL`, then a summary line, `checked 5: 3 ok, 1 failed, 1 timed out`.
   - It exits 0 if every URL was OK, 1 otherwise.
3. **A sample session:**

   ~~~text
   $ cat urls.txt
   https://go.dev/
   https://go.dev/no-such-page
   https://example.com/
   $ urlcheck urls.txt
   OK 200 143ms https://go.dev/
   FAIL 404 98ms https://go.dev/no-such-page
   OK 200 211ms https://example.com/
   checked 3: 2 ok, 1 failed, 0 timed out
   ~~~

   Your times will differ.
4. **Done when:**
   1. Output order always matches the file, however the requests finish.
   2. With `-parallel 1`, it takes about the sum of the times; with `-parallel 10`, about the slowest one. Measure both with `time`.
   3. A URL that never answers (test with `http://10.255.255.1/`) is reported as `TIMEOUT` after the timeout, not after minutes.
   4. `go test -race ./...` passes, including a test that runs the checker against a local `net/http/httptest` server, with no network.
5. **Stretch goal:** stop early on Ctrl+C, printing what was checked so far.
6. **Hints:** lessons 09 (a pool of workers), 10 (`select` with `time.After`, the race detector), and 04 (a slice indexed by line number keeps the order). `http.Client` has a `Timeout` field.
