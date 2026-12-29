# Gate · Review lab: let people sleep

**Read this after you've written your review.** The names of the checks give the answers away.

~~~bash
bash "$blueprint/3-tracks/security/04-detection-and-response/gate/review-lab.sh" "$PWD"
~~~

It takes a few seconds, works in copies, and needs no VM and no network.

| Check | Passing result |
|---|---|
| `REVIEW.md` | At least three findings, each with a severity, a `file:line` and a reproduction |
| It still works | A stolen secret calls once, and not again an hour later. The backup is silent. At most five calls and one line at once |
| Who's one of us | A path that only has our name in it is a stranger, and so is a strange program that the backup starts |
| The same call | The same file, read by another chain of programs, is a new call |
| The day | If something goes on for three days, and `quiet.py` runs each hour, there are at least three calls |
| The five | A call of the level `high` is always among them, and whatever was only in "and more" comes later |
| A broken rule | Somebody hears about it at once |
| The store | A program that first reads `/etc/passwd` and then writes to it is still found by your rules |
| Your own tests | `test_quiet.py` and `test_rules.py` pass |
| Your `test_quiet.py` | It passes with a version that's right, and fails with each of seven that are broken |

What has to stay: `messages(db, memory, now)` in `quiet.py`, which returns a list of texts, with the event's path or address in each one, and `thin(records)`. The last check puts other versions of `quiet.py`, `rules.py` and `store.py` into a copy of your lab. So your tests may only use these two functions, `rules.RULES`, and what's in the lab since the lessons.
