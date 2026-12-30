# 03 Chaos: cancels, full memory, a killed engine

## The problem

Each check so far breaks one thing, and waits for it to be over. Real days don't. A client hangs up while memory is full, and in the same step another one's pages are taken away, and then the machine kills the process. You can't write a test for each combination. You can write down what must be true whatever happens, and then let everything happen.

## The mental model

- **Promises instead of expected results.** You don't know what a random day will do. You know what may never happen.
- **Yours are these five:**
  1. A whole answer is the plain loop's answer, to the letter.
  2. An answer that isn't whole never looks like one, and what there is of it is right.
  3. When everybody has left, all pages are free, and the server counts nobody.
  4. Whoever is refused is told why, or when to come back.
  5. After a kill, the server is back within seconds.
- **Lost work isn't a broken promise.** If the process is killed, forty answers are lost. Nothing can change that, short of writing every token to a disk. The clients know that they have half an answer, and asking again is safe, because reading a prompt changes nothing.
- **Somebody has to watch.** A process that died can't start itself. The one that does it should be so small that it has no reason to die.

## The pattern

Random actions, a fixed list of promises, and a check that the run did what you wanted. A chaos run in which nobody was refused and nothing was cut off has proved little, so print what happened, and not only that it was fine.

## Build it

### Step 1. The keeper

Create `py/keep.py`:

<!-- file: py/keep.py -->
~~~python
"""Keep a program running: if it dies, start it again. usage: keep.py PROGRAM [ARGUMENTS...]"""
import signal
import subprocess
import sys
import time

program, closing = None, False


def stop(*_):
    global closing
    closing = True
    if program:
        program.terminate()


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
wait = 0.1
while not closing:
    begin = time.monotonic()
    program = subprocess.Popen([sys.executable, *sys.argv[1:]])
    print(f"started {program.pid}", flush=True)
    code = program.wait()
    if closing or code == 0:
        break
    lived = time.monotonic() - begin
    wait = 0.1 if lived > 10 else min(wait * 2, 5)  # one that dies at once mustn't be started a thousand times
    print(f"died with {code} after {lived:.1f} s, again in {wait:.1f} s", flush=True)
    time.sleep(wait)
~~~

A program that dies as soon as it starts would be started ten times a second for ever. So the pause doubles, up to 5 seconds, until one has lived for 10 seconds. Kubernetes does the same and calls it `CrashLoopBackOff`.

If it's told to stop, it passes that on and waits. A keeper that restarted a server which someone wants to stop would be a nuisance.

### Step 2. A bad day

`py/chaos.py` starts the keeper with a server that has only 22 pages and a line of 20. Then 28 people come, and each time each of them does something else:

<!-- file: py/chaos.py -->
~~~python
"""People who hang up, talk nonsense or read slowly, too little memory, and a server that gets killed.

usage: chaos.py [SECONDS] [KILLS]
"""
import collections
import json
import os
import random
import signal
import socket
import subprocess
import sys
import threading
import time

import torch
from client import ask, get
from door import Speaker
from model import stories
from plain import plain
from tokens import Tokenizer

torch.set_grad_enabled(False)
torch.set_num_threads(2)
SECONDS, KILLS, PAGES = float(sys.argv[1]) if len(sys.argv) > 1 else 25, int(sys.argv[2]) if len(sys.argv) > 2 else 3, 22
model = stories()
words, texts = Tokenizer(model.settings), json.load(open("build/stories.json"))


def right(prompt, count):
    out = plain(model, prompt, count)
    out = out[:out.index(words.last) + 1] if words.last in out else out
    speaker = Speaker(words)
    return "".join(map(speaker.say, out)) + speaker.say()


rng = random.Random(4)
orders = [(t[:rng.choice((2, 16, 40, 130))], rng.choice((10, 60, 120))) for t in texts[:30]]
answers = [right(*o) for o in orders]

with socket.create_server(("127.0.0.1", 0)) as free:
    port = free.getsockname()[1]
keeper = subprocess.Popen([sys.executable, "py/keep.py", "py/serve.py", "--port", str(port), "--pages", str(PAGES), "--line", "20"],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
server, log = [], []


def listen():
    for line in keeper.stdout:
        log.append(line.strip())
        if line.startswith("started"):
            server.append(int(line.split()[1]))


threading.Thread(target=listen, daemon=True).start()


def up(limit=30):
    """Seconds until the server is open."""
    begin = time.perf_counter()
    while time.perf_counter() - begin < limit:
        try:
            if get(port, "/healthz")["open"]:
                return time.perf_counter() - begin
        except (OSError, ValueError):
            time.sleep(0.05)
    return limit


up()
seen, problems, end = collections.Counter(), [], time.perf_counter() + SECONDS


def person(number):
    dice = random.Random(number)
    while time.perf_counter() < end:
        i = dice.randrange(len(orders))
        prompt, count = orders[i]
        body = {"prompt": prompt, "max_tokens": count, "temperature": 0, "stream": True}
        mood = dice.choices(("read", "leave", "leave at once", "nonsense", "slow"), (10, 4, 2, 2, 1))[0]
        if mood == "nonsense":
            a = ask(port, dice.choice((b"{{{", {"prompt": prompt, "max_tokens": -1}, {"prompt": [5] * 5000})))
            if a.status not in (0, 400, 503):
                problems.append(f"nonsense got {a.status}")
            seen["nonsense, refused with a reason" if a.status == 400 else "server was away"] += 1
            continue
        a = ask(port, body, stop_after={"leave": dice.randint(1, 30), "leave at once": 0}.get(mood), pause=0.05 if mood == "slow" else 0)
        if a.status in (429, 503):
            seen["too full, asked to come back"] += 1
            if not a.after:
                problems.append(f"{a.status} without a time to come back")
            time.sleep(0.2)
        elif a.done:
            seen["whole answers"] += 1
            if a.text != answers[i]:
                problems.append(f"a whole answer is wrong: {a.text[:60]!r}")
        elif mood.startswith("leave") and not a.error:
            seen["hung up"] += 1
        elif a.status == 200:
            seen["cut off by a kill"] += 1
            if a.reason and a.text != answers[i]:
                problems.append("an answer that was cut off claims to be complete")
        else:
            seen["server was away"] += 1
            time.sleep(0.2)
        if a.text and not answers[i].startswith(a.text):
            problems.append(f"the beginning of an answer is wrong: {a.text[:60]!r}")


crowd = [threading.Thread(target=person, args=(n,)) for n in range(28)]
for t in crowd:
    t.start()
back, evictions = [], 0
for _ in range(KILLS):
    time.sleep(SECONDS / (KILLS + 1))
    evictions += get(port, "/stats")["evictions"]
    os.kill(server[-1], signal.SIGKILL)
    time.sleep(0.1)
    back.append(up())
for t in crowd:
    t.join()
for name, count in sorted(seen.items(), key=lambda x: -x[1]):
    print(f"{count:5} {name}")
print("back after a kill:", ", ".join(f"{s:.1f} s" for s in back) or "nobody was killed")
for _ in range(100):  # everybody is gone, so all pages have to come home
    now = get(port, "/stats")
    if not now["running"] and not now["waiting"] and not now["inside"]:
        break
    time.sleep(0.1)
print(f"at the end {now['free']} of {PAGES} pages are free, and {now['inside']} people are counted as inside; {evictions + now['evictions']} evictions on the way")
if now["free"] != PAGES:
    problems.append(f"{PAGES - now['free']} pages are lost")
if now["inside"]:
    problems.append(f"nobody is here, and the server counts {now['inside']}")
if any(s >= 30 for s in back):
    problems.append("the server didn't come back")
last = []
reader = threading.Thread(target=lambda: last.append(ask(port, {"prompt": orders[0][0], "max_tokens": orders[0][1], "temperature": 0, "stream": True}, pause=0.02)))
reader.start()
time.sleep(0.2)
keeper.terminate()
reader.join()
print("the last client is reading while the server is told to stop:", "it gets everything" if last[0].done else f"it's cut off, with status {last[0].status}")
if last[0].status != 200:
    problems.append(f"nobody is here, and the last client gets {last[0].status}")
elif not last[0].done or last[0].text != answers[0]:
    problems.append("closing cut off an answer")
if keeper.wait(20) or not any(line.startswith("closed") for line in log):
    problems.append("the server didn't close properly")
print(f"{len(problems)} promises broken", *collections.Counter(problems).most_common(5), sep="\n  " if problems else " ")
sys.exit(bool(problems) or not seen["whole answers"])
~~~

- All right answers are worked out before the chaos starts, by the plain loop in another process. What they're compared with never went through the server.
- 28 people for a line of 20, so some are always refused. 22 pages for 20 requests, so pages run out, too, and requests get evicted. The run counts how often, because otherwise you wouldn't know.
- The kill is `SIGKILL`, and it goes to the server, not to the keeper. No program can catch it.
- The very last client starts to read just before the server is told to stop.

<!-- run: .venv/bin/python py/chaos.py 20 3 -->

~~~bash
./tools/lab .venv/bin/python py/chaos.py 20 3
~~~

~~~text
$ ./tools/lab .venv/bin/python py/chaos.py 20 3
  980 server was away
  514 too full, asked to come back
  114 hung up
   91 nonsense, refused with a reason
   88 whole answers
   41 cut off by a kill
back after a kill: 3.0 s, 3.1 s, 3.4 s
at the end 22 of 22 pages are free, and 0 people are counted as inside; 15 evictions on the way
the last client is reading while the server is told to stop: it gets everything
0 promises broken
~~~

"Server was away" is large because people ask again every fifth of a second while a new process loads PyTorch. That's most of the time that a restart takes. With a model of 2 GB you'd add reading the weights, and it's why production runs more than one server behind a gateway like the one in [AI 03](../../../ai-infrastructure/03-rust-inference-gateway/README.md).

## Break it

**Lose count.** A cancelled ticket is taken out of the desk's list, but nobody counts it out of the line:

<!-- edit: py/desk.py -->
~~~python
                self.leave(ticket, "cancelled")
~~~
~~~python
                self.requests.pop(ticket)
~~~

Pages come back, and every answer is right. Give it 15 seconds, and nobody gets killed:

<!-- run: ! .venv/bin/python py/chaos.py 15 0 -->

~~~bash
./tools/lab .venv/bin/python py/chaos.py 15 0
~~~

~~~text
$ ./tools/lab .venv/bin/python py/chaos.py 15 0
 1373 too full, asked to come back
  209 hung up
  202 nonsense, refused with a reason
   70 whole answers
back after a kill: nobody was killed
at the end 22 of 22 pages are free, and 20 people are counted as inside; 8 evictions on the way
the last client is reading while the server is told to stop: it's cut off, with status 429
2 promises broken
  ('nobody is here, and the server counts 20', 1)
  ('nobody is here, and the last client gets 429', 1)
exit 1
~~~

Each hang-up leaves a ghost in the line, until the desk thinks that 20 are inside. From then on it refuses everybody, with nobody there and all pages free. `/healthz` says `{"open": true}`, because the thread is alive and well.

Now you know why the last client matters, and why the run asks the server for its own count. One of the two isn't enough. We had a run that ended with 19 ghosts and one free place, and the last client got in. A server can look healthy from the inside and be shut for everybody outside. The health check that you want asks for one word.

Would you have noticed in the run with three kills, from the answers alone? Hardly: each kill sets the count back to zero. Restarting is a good cure, and it hides what it cures.

<!-- edit: py/desk.py -->
~~~python
                self.requests.pop(ticket)
~~~
~~~python
                self.leave(ticket, "cancelled")
~~~

<!-- run: .venv/bin/python py/chaos.py 12 1 -->

## Check it

A run with kills breaks no promise, and it had whole answers, hang-ups, refusals, nonsense and cut-off answers in it. If one of these is missing, let it run for longer.

**Explain it:** Why are promises better than expected results here? What's lost when the process dies, and who knows about it? Why must the right answers be worked out elsewhere? Why does the keeper wait longer each time? What can a restart hide? How would you build a health check that can't be fooled like this one?

**Read.** Chapter 22 of Google's SRE book, [Addressing cascading failures](https://sre.google/sre-book/addressing-cascading-failures/). Find what it says about limiting the queue, and about clients that ask again at once. What should `client.py` do after a `429` that `chaos.py` doesn't?

Next: how good is all this, next to the engines that everybody uses?
