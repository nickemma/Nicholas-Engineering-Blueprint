# Gate · Detection and response

Three jobs are left, and no lesson has shown them to you.

**First, the tries.** Since lesson 03, your sensor doesn't see any more when somebody is *refused* by the simple rights. Give it back. For each open that ends with "permission denied" or "operation not permitted", there's exactly one event of the kind `refused`. Its `what` is the path as the program has said it, `../secret` included. It has to work for `open`, `openat` and `openat2`. A file that doesn't exist, or that may be opened, makes no such event.

All ways to open a file come together in one function of the kernel, and there's a kind of program that runs when a function *ends* and sees its answer. Look for it in `/proc/kallsyms` in the VM. Functions like this one change their name now and then, so what you find on the internet may be out of date.

**Second, one command that says whether your watch is in order.** Write `check.sh`. It builds everything, plays everything, and ends with 0 only if all of it holds. The gate makes twelve mistakes in copies of your lab, one at a time, and starts your `check.sh`. The programs that you already have (`coverage.py`, `test_rules.py`, `mutate.py`) notice two of them. For each of the others, write the test. Think of the store, of the calls, and of what a process in quarantine must not be able to do. (And how do you know that it could have done it *without* the lock?)

**Third, a night that you haven't seen.** The gate plays six attacks that no lesson has shown, and one quiet day. Each attack has to lead to a call, and the quiet day to none. If your rules miss one, the gate says in a sentence what happened, and you write the rule. With a case, of course.

From your lab directory:

~~~bash
bash "$blueprint/3-tracks/security/04-detection-and-response/gate/run.sh" "$PWD"
~~~

`$blueprint` is your clone of the Blueprint. The gate works in a copy. All attacks run in the VM, which has no network. It takes about a minute, and most of it is your own `check.sh`.

| Check | Passing result |
|---|---|
| Your own check | `./check.sh` ends with 0, in less than three minutes |
| Refused tries | Four of them, one event each, and none for two harmless ones |
| The night | A call for each of six attacks, and none on the quiet day |
| Twelve mistakes | Your `check.sh` notices each one, and all of them compile |

You may change how things work inside. What has to stay are the lines that the gate changes. If it can't find one, it says which.
