# 02 Scheduler and kernels in one server

## The problem

Forty clients have forty threads, and there's one engine. It's full of lists that change at every step: who's running, which pages are free, how long each table is. If two threads change them at once, a page gets two owners, and one customer reads the words of another. It would happen once in a million steps, and never in your test.

The usual cure is a lock around everything. Then every client waits for the lock while the engine is busy, which is always.

## The mental model

- **One owner.** One thread has the engine, its pages and its requests. Nobody else ever touches them. What only one thread can reach needs no lock.
- **Everybody else leaves notes.** "Add this ticket", "nobody wants that one any more". The owner reads them between two steps. A note takes a microsecond, and nobody waits.
- **The line has an end.** Each request that waits costs memory, and its client's patience. Above a certain number a quick "no" is worth more than a slow "yes". You count people at the door, before the engine knows of them.
- **Don't repair, restart.** If a step fails halfway, nobody knows what state the pages are in. The weights are on the disk and a request can be asked again, so nothing in this process is worth saving. Tell the clients, and die.
- **Closing has an order:** nobody comes in, those inside finish, the last words go out, the process ends.

## The pattern

Give shared state to one thread, and talk to it through a queue. Put the limit at the entrance. When something happens that can't happen, stop.

## Build it

### Step 1. The desk

Create `py/desk.py`:

<!-- file: py/desk.py -->
~~~python
"""The desk: takes tickets from many threads, and gives them to one engine."""
import os
import queue
import sys
import threading
import time
import traceback

from engine import Engine, Request
from tickets import Refused


class Served(Engine):
    """An engine that tells each request's ticket what happens to it."""
    evictions = 0

    def give(self, request, token):
        super().give(request, token)
        request.ticket.events.put(("token", token))
        if request not in self.running:
            request.ticket.events.put(("end", "stop" if token == self.last else "length"))

    def evict(self, plan):
        super().evict(plan)
        self.evictions += 1

    def cancel(self, request):
        for people in (self.running, self.waiting):
            if request in people:
                people.remove(request)
                request.table.cut(0)


class Desk:
    """Only this thread touches the engine, its pages and its requests. Everybody else leaves a note."""

    def __init__(self, engine, longest, line=64, die=os._exit):
        self.engine, self.longest, self.line, self.die = engine, longest, line, die
        self.notes, self.requests, self.lock = queue.SimpleQueue(), {}, threading.Lock()
        self.inside, self.closing, self.busy = 0, False, 0.0
        self.counts = dict.fromkeys(("served", "cancelled", "refused"), 0)
        self.thread = threading.Thread(target=self.work, daemon=True)
        self.thread.start()

    def open(self):
        return not self.closing and self.thread.is_alive()

    def submit(self, ticket):
        with self.lock:
            if not self.open():
                raise Refused(503, "the server is closing", after=1)
            if self.inside >= self.line:
                self.counts["refused"] += 1
                raise Refused(429, f"{self.line} requests are already here", after=1)
            self.inside += 1
        self.notes.put(("add", ticket))

    def cancel(self, ticket):
        self.notes.put(("cancel", ticket))

    def leave(self, ticket, how):
        if self.requests.pop(ticket, None):
            with self.lock:
                self.inside -= 1
                self.counts[how] += 1

    def read_notes(self):
        """All notes that are there. If the engine has nothing to do, wait for one."""
        idle = not (self.engine.waiting or self.engine.running)
        while True:
            try:
                what, ticket = self.notes.get(timeout=0.2) if idle else self.notes.get_nowait()
            except queue.Empty:
                return
            idle = False
            if what == "add":
                request = Request(ticket.prompt, ticket.count, ticket.heat, ticket.seed)
                request.ticket = ticket
                self.requests[ticket] = request
                self.engine.add(request)
            elif ticket in self.requests:
                self.engine.cancel(self.requests[ticket])
                self.leave(ticket, "cancelled")

    def work(self):
        try:
            while not (self.closing and self.inside == 0):
                self.read_notes()
                if self.engine.waiting or self.engine.running:
                    begin = time.perf_counter()
                    self.engine.step()
                    self.busy += time.perf_counter() - begin
                    alive = set(self.engine.waiting) | set(self.engine.running)
                    for ticket in [t for t, r in self.requests.items() if r not in alive]:
                        self.leave(ticket, "served")
        except Exception:
            # Nobody knows what state the pages are in now. Say so, and start again from nothing.
            traceback.print_exc()
            for ticket in list(self.requests):
                ticket.events.put(("error", "the engine failed"))
            sys.stderr.flush()
            time.sleep(0.5)  # so that the door can pass it on
            self.die(70)

    def stats(self):
        e = self.engine
        return {"open": self.open(), "inside": self.inside, "running": len(e.running), "waiting": len(e.waiting), "pages": len(e.pool.users),
                "free": len(e.pool.free), "evictions": e.evictions, "steps": e.steps, "tokens_read": e.tokens_read, "busy_s": round(self.busy, 2)} | self.counts

    def close(self, patience=10):
        """Take nobody in any more, and let those who are inside finish."""
        with self.lock:
            self.closing = True
        self.thread.join(patience)
~~~

- `Served` is your engine with more habits. It tells each request's ticket about every token, it counts evictions, and it can let go of a request. `cut(0)` gives the pages back, and shared ones stay with their other users.
- `read_notes` doesn't wait if there's work. If there's none, it sleeps until a note comes, so an idle server needs no CPU.
- A cancel can come for a ticket that's done already. Then it isn't in `requests` any more, and nothing happens.
- The lock is only for the count at the entrance, `inside`. `close` takes it too. Otherwise a ticket could slip in between "nobody is inside" and "we're closed", and its client would wait for ever.
- `os._exit(70)` ends the process at once, without tidying up. The half second before it lets the door pass on the error.

### Step 2. The program

Create `py/serve.py`:

<!-- file: py/serve.py -->
~~~python
"""usage: serve.py [--port 8080] [--host 127.0.0.1] [--pages 512] [--line 64] [--budget 64] [--most 32] [--threads 2]"""
import argparse
import signal
import threading

import torch
from desk import Desk, Served
from door import Door
from model import stories
from pages import Pool
from tokens import Tokenizer


def arguments():
    options = argparse.ArgumentParser()
    for name, default in (("port", 8080), ("pages", 512), ("line", 64), ("budget", 64), ("most", 32), ("threads", 2)):
        options.add_argument(f"--{name}", type=int, default=default)
    options.add_argument("--host", default="127.0.0.1")
    return options.parse_args()


def main():
    asked = arguments()
    torch.set_grad_enabled(False)
    torch.set_num_threads(asked.threads)
    model = stories()
    words = Tokenizer(model.settings)
    pool = Pool(model, asked.pages)
    engine = Served(model, pool, last=words.last, budget=asked.budget, most=asked.most)
    longest = min(model.longest, asked.pages * pool.size)  # one request alone must always fit
    desk = Desk(engine, longest, asked.line)
    door = Door(asked.port, desk, words, host=asked.host)
    stop = threading.Event()
    for name in (signal.SIGTERM, signal.SIGINT):
        signal.signal(name, lambda *_: stop.set())
    threading.Thread(target=door.serve_forever, daemon=True).start()
    print(f"ready on port {door.server_port}, {asked.pages} pages", flush=True)
    stop.wait()
    desk.close()
    door.finish()
    print("closed", desk.stats(), flush=True)


if __name__ == "__main__":
    main()
~~~

`SIGTERM` is what Docker, Kubernetes and systemd send when they want you to stop. They wait for a while, often 10 or 30 seconds, and then they send `SIGKILL`.

Start it, and talk to it from a second terminal:

~~~bash
./tools/serve .venv/bin/python py/serve.py --host 0.0.0.0
~~~

`0.0.0.0` means every network card *of the container*. `tools/serve` decides who gets that far.

~~~bash
curl -N localhost:8080/v1/completions -d '{"prompt": "Once upon a time", "max_tokens": 5, "temperature": 0, "stream": true}'
curl localhost:8080/v1/chat/completions -d '{"messages": [{"role": "user", "content": "Tom had a red ball"}], "max_tokens": 30, "temperature": 0}'
curl localhost:8080/v1/completions -d '{"prompt": "Once", "n": 3}'
timeout 0.3 curl -sN localhost:8080/v1/completions -d '{"prompt": "Once", "max_tokens": 400, "temperature": 0, "stream": true}' | grep -c '^data'
sleep 1; curl localhost:8080/stats
~~~

~~~text
$ curl -N localhost:8080/v1/completions -d '{"prompt": "Once upon a time", "max_tokens": 5, "temperature": 0, "stream": true}'
data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": ","}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": " there"}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": " was"}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": " a"}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": null, "text": " little"}]}

data: {"id": "cmpl-5a7c5561ad88", "object": "text_completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": "length", "text": ""}]}

data: [DONE]
$ curl localhost:8080/v1/chat/completions -d '{"messages": [{"role": "user", "content": "Tom had a red ball"}], "max_tokens": 30, "temperature": 0}'
{"id": "cmpl-10df57dc2bf3", "object": "chat.completion", "created": 1798404767, "model": "stories260K", "choices": [{"index": 0, "finish_reason": "length", "message": {"role": "assistant", "content": ". He liked to play with his toys. He liked to play with his toys. He liked to play with his"}}], "usage": {"prompt_tokens": 9, "completion_tokens": 30, "total_tokens": 39}}
$ curl localhost:8080/v1/completions -d '{"prompt": "Once", "n": 3}'
{"error": {"message": "this server can't do n", "type": "invalid_request_error", "code": 400}}
$ timeout 0.3 curl -sN localhost:8080/v1/completions -d '{"prompt": "Once", "max_tokens": 400, "temperature": 0, "stream": true}' | grep -c '^data'
55
$ sleep 1; curl localhost:8080/stats
{"open": true, "inside": 0, "running": 0, "waiting": 0, "pages": 512, "free": 512, "evictions": 0, "steps": 95, "tokens_read": 108, "busy_s": 0.48, "served": 2, "cancelled": 1, "refused": 0}
~~~

The fourth client left after 0.3 seconds, with that many pieces of its story. `cancelled` counts it, and all 512 pages are free. Stop the server with Ctrl+C, and read its last line.

If you have OpenAI's library for Python, point it at your server with `OpenAI(base_url="http://localhost:8080/v1", api_key="none")`.

### Step 3. A crowd

The small model writes the same words as the plain loop, whatever else is in the batch. You proved that for the engine. Now prove it through HTTP, with threads, and for people who leave. Create `py/check_server.py`:

<!-- file: py/check_server.py -->
~~~python
"""Forty people at once, on the real engine: are the answers right, and do the pages come back?"""
import contextlib
import io
import json
import random
import sys
import threading
import time

import torch
from client import ask, get
from desk import Desk, Served
from door import Door, Speaker
from model import stories
from pages import Pool
from plain import plain
from tokens import Tokenizer

torch.set_grad_enabled(False)
torch.set_num_threads(2)
model, texts = stories(), json.load(open("build/stories.json"))
words, rng, failed = Tokenizer(model.settings), random.Random(3), 0


def check(name, ok, about=""):
    global failed
    failed += not ok
    print("ok  " if ok else "FAIL", name, about, flush=True)


def expected(prompt, count):
    """What the plain loop says, as text."""
    out = plain(model, prompt, count)
    out = out[:out.index(words.last) + 1] if words.last in out else out
    speaker = Speaker(words)
    return "".join(map(speaker.say, out)) + speaker.say()


def quiet(port):
    """Wait until nobody is inside, and return the numbers."""
    for _ in range(100):
        now = get(port, "/stats")
        if not now["running"] and not now["waiting"]:
            break
        time.sleep(0.05)
    return now


class Failing(Served):
    """An engine that breaks down in its tenth step."""

    def step(self):
        if self.steps == 10:
            raise RuntimeError("planned: the engine breaks down")
        super().step()


pool = Pool(model, 60)
desk = Desk(Served(model, pool, last=words.last), 60 * pool.size, line=64)
door = Door(0, desk, words)
port = door.server_port
threading.Thread(target=door.serve_forever, daemon=True).start()

orders = [(t[:rng.choice((3, 20, 90))], rng.choice((5, 40, 90))) for t in texts[:40]]
answers = [None] * len(orders)


def client(i):
    prompt, count = orders[i]
    answers[i] = ask(port, {"prompt": prompt, "max_tokens": count, "temperature": 0, "stream": i % 4 > 0})


crowd = [threading.Thread(target=client, args=(i,)) for i in range(len(orders))]
begin = time.perf_counter()
for t in crowd:
    t.start()
for t in crowd:
    t.join()
seconds = time.perf_counter() - begin
lost, wrong = sum(not a.done for a in answers), sum(a.done and a.text != expected(*o) for a, o in zip(answers, orders))
now = quiet(port)
check("40 people at once:", lost == wrong == 0, f"{lost} answers incomplete, {wrong} differ from the plain loop, {seconds:.1f} s")
check("the pages:", now["free"] == 60, f"{now['free']} of 60 are free")

dice = [ask(port, {"prompt": "One day", "max_tokens": 30, "temperature": 1, "seed": s}).text for s in (1, 1, 2)]
check("the same seed gives the same story:", dice[0] == dice[1] != dice[2])

before = now
ask(port, {"prompt": "Once", "max_tokens": 900, "temperature": 0, "stream": True}, stop_after=5)
now = quiet(port)
steps = now["steps"] - before["steps"]
check("somebody hangs up after 5 pieces:", now["cancelled"] == before["cancelled"] + 1 and now["free"] == 60 and steps < 200, f"{steps} steps, not 900, and {now['free']} of 60 pages are free")

tight = Desk(Served(model, Pool(model, 60), last=words.last), 900, line=3)
side = Door(0, tight, words)
threading.Thread(target=side.serve_forever, daemon=True).start()
crowd = [threading.Thread(target=lambda: ask(side.server_port, {"prompt": "Once", "max_tokens": 300, "temperature": 0})) for _ in range(3)]
for t in crowd:
    t.start()
time.sleep(0.2)
begin = time.perf_counter()
a = ask(side.server_port, {"prompt": "Once"})
check("the fourth in a line of three:", a.status == 429 and a.after == "1", f"sent away after {(time.perf_counter() - begin) * 1e3:.0f} ms")
for t in crowd:
    t.join()

codes = []
broken = Door(0, Desk(Failing(model, Pool(model, 60), last=words.last), 900, die=codes.append), words)
threading.Thread(target=broken.serve_forever, daemon=True).start()
with contextlib.redirect_stderr(io.StringIO()) as log:
    a = ask(broken.server_port, {"prompt": "Once", "max_tokens": 50, "temperature": 0, "stream": True})
    time.sleep(0.7)
check("the engine breaks down:", a.text and a.error and not a.done and codes == [70] and "planned" in log.getvalue(), f"the client got {a.text!r}, and an error")

late = []
long = threading.Thread(target=lambda: late.append(ask(port, {"prompt": "Once", "max_tokens": 200, "temperature": 0, "stream": True})))
long.start()
time.sleep(0.1)
desk.close()
long.join()
check("closing: who is inside gets the whole answer,", late[0].done and late[0].usage is None and len(late[0].times) > 100)
check("and who comes now is sent away:", ask(port, {"prompt": "a"}).status == 503)
sys.exit(failed > 0)
~~~

`Failing` is an engine that breaks down in its tenth step, and `die` is a function that only writes down that it was called. Otherwise the test would kill itself.

<!-- run: .venv/bin/python py/check_server.py -->

~~~bash
./tools/lab .venv/bin/python py/check_server.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_server.py
ok   40 people at once: 0 answers incomplete, 0 differ from the plain loop, 4.1 s
ok   the pages: 60 of 60 are free
ok   the same seed gives the same story: 
ok   somebody hangs up after 5 pieces: 98 steps, not 900, and 60 of 60 pages are free
ok   the fourth in a line of three: sent away after 5 ms
ok   the engine breaks down: the client got ' upon a time, there was a little gir', and an error
ok   closing: who is inside gets the whole answer, 
ok   and who comes now is sent away:
~~~

The client whose engine broke down has some words and an error. It doesn't have a story that ends in the middle of a sentence and looks finished.

## Break it

**Forget the pages of somebody who leaves.**

<!-- edit: py/desk.py -->
~~~python
                people.remove(request)
                request.table.cut(0)
~~~
~~~python
                people.remove(request)
~~~

<!-- run: ! .venv/bin/python py/check_server.py -->

~~~bash
./tools/lab .venv/bin/python py/check_server.py | grep FAIL
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_server.py | grep FAIL
FAIL somebody hangs up after 5 pieces: 98 steps, not 900, and 59 of 60 pages are free
~~~

It took 98 steps and not 900, so the cancelling itself worked. Every answer is still right, too. Only a page is missing, and it would be more if the client had left later. On your machine, nobody leaves early. In production, the server would get slower for a day, because fewer and fewer requests fit, and then stand still. Somebody would restart it, and it would be fine again for a day.

<!-- edit: py/desk.py -->
~~~python
                people.remove(request)
~~~
~~~python
                people.remove(request)
                request.table.cut(0)
~~~

<!-- run: .venv/bin/python py/check_server.py -->

## Check it

Forty clients at once get the plain loop's words. You can say which thread may touch what.

**Explain it:** Why does the engine need no lock? What does the lock in `submit` protect, and what would go wrong if `close` didn't take it? Why does the desk count people before the engine knows of them? Why die after an error, and not go on with the next step? What has to happen between `SIGTERM` and the end, and in which order?

**Read.** [Crash-only software](https://www.usenix.org/conference/hotos-ix/crash-only-software), by Candea and Fox, is six pages on programs that have no other way to stop than to crash. Which of their rules does your server follow, and which one does it break with its closing?

Next: people who behave badly, all at once.
