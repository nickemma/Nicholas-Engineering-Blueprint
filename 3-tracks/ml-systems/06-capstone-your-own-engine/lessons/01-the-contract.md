# 01 The contract: streaming, cancel, limits

## The problem

There are libraries for OpenAI's API in every language. If your server speaks the same format, they all work with it, and so does every tool that was built on them. Most of the format is easy: JSON comes in, and pieces of JSON go out.

What isn't in the examples is where servers go wrong. A client asks for three answers, the server can only give one, and it gives one without a word. A letter is cut in half. The client is gone, and the model writes on for a minute. The model breaks down, and half an answer looks like a whole one. A contract is what you promise in *those* cases.

## The mental model

- **A stream is a long HTTP answer.** Each event is a line `data: {...}` and an empty line. The format is called server-sent events. At the end comes `data: [DONE]`.
- **The status goes out first.** Once you've sent `200`, you can't take it back. If something breaks later, you can only say so in the stream, and leave out `[DONE]`. So `[DONE]` is a promise: this is the whole answer.
- **Tokens aren't letters.** `ë` is two bytes, and a small model spells it with two tokens. Send text when a letter is complete, and not before.
- **Refuse early, and say why.** `400`: you'll never get this from me. `429`: not now, come back in a second. `503`: I'm closing. For a client these are three different things to do.
- **Never ignore what changes the answer.** If a client sends `"n": 3` or a stop word and you can't do it, refuse. An answer to another question is worse than none.
- **A client that hangs up says nothing.** Its socket becomes readable, and there's nothing to read. You have to look.

## The pattern

Put a narrow counter between HTTP and the engine. What crosses it is a **ticket**, with the order and a queue of events. Then you can test the door with a desk that isn't real, and make it say things that a model would say once a year.

## Build it

### Step 1. The ticket

Create `py/tickets.py`:

<!-- file: py/tickets.py -->
~~~python
"""What the door and the engine have to know about each other: a ticket, and a refusal."""
import queue
from dataclasses import dataclass, field


@dataclass(eq=False)
class Ticket:
    """One request on its way through the server. The engine puts events in, the door takes them out:
    ("token", number), and at last ("end", "stop" or "length") or ("error", what happened)."""
    prompt: list
    count: int
    heat: float = 0.0
    seed: int = 0
    events: queue.Queue = field(default_factory=queue.Queue)


class Refused(Exception):
    """The server won't do this. status is the HTTP status that says why."""

    def __init__(self, status, message, after=None):
        super().__init__(message)
        self.status, self.after = status, after
~~~

The queue is the answer to "who waits for whom". The engine puts events in and never waits. The door takes them out as fast as its client reads.

### Step 2. Read the order, or refuse it

`py/door.py` has four parts. The first turns bytes into a ticket:

<!-- file: py/door.py -->
~~~python
"""The door: HTTP comes in, tokens go out, in the format that OpenAI's clients read."""
import codecs
import json
import queue
import select
import socket
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from tickets import Refused, Ticket

MOST_BYTES = 1 << 20
# Fields that would change the answer, and the only values of them that this server can honour.
FIXED = {"n": 1, "best_of": 1, "top_p": 1, "stop": None, "logprobs": None, "echo": False, "suffix": None,
         "presence_penalty": 0, "frequency_penalty": 0, "logit_bias": None, "tools": None}


class Speaker:
    """Tokens to text, piece by piece. A letter may be spread over several tokens."""

    def __init__(self, words):
        self.words, self.bytes = words, codecs.getincrementaldecoder("utf-8")("replace")

    def say(self, token=None):
        """The text that this token completes. Without a token: what's left."""
        if token is None:
            return self.bytes.decode(b"", final=True)
        piece = self.words.pieces[token]
        if token in (self.words.first, self.words.last):
            return ""
        raw = bytes([int(piece[3:5], 16)]) if piece.startswith("<0x") else piece.replace("▁", " ").encode()
        return self.bytes.decode(raw)


def number(body, name, default, low, high, kinds=(int,)):
    value = body.get(name)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, kinds) or not low <= value <= high:
        raise Refused(400, f"{name} must be from {low} to {high}")
    return value


def read_order(body, words, longest, chat):
    """Turn the client's JSON into a ticket, or refuse it."""
    if not isinstance(body, dict):
        raise Refused(400, "the body must be a JSON object")
    for name, only in FIXED.items():
        if body.get(name) not in (None, only):
            raise Refused(400, f"this server can't do {name}")
    if chat:
        said = body.get("messages")
        if not isinstance(said, list) or not said or not all(isinstance(m, dict) and isinstance(m.get("content"), str) for m in said):
            raise Refused(400, "messages must be a list of objects with a text as content")
        prompt = "\n".join(m["content"] for m in said)
    else:
        prompt = body.get("prompt")
    if isinstance(prompt, str):
        prompt = words.encode(prompt)
    elif not (isinstance(prompt, list) and prompt and all(type(t) is int and 0 <= t < len(words.pieces) for t in prompt)):
        raise Refused(400, "prompt must be a text or a list of token numbers")
    if len(prompt) >= longest:
        raise Refused(400, f"the prompt has {len(prompt)} tokens, and prompt and answer together may have {longest}")
    room = longest - len(prompt)
    count = min(number(body, "max_tokens", 16, 1, 1 << 30), room)
    heat = number(body, "temperature", 1.0, 0, 2, (int, float))
    return Ticket(prompt, count, float(heat), number(body, "seed", uuid.uuid4().int % 2 ** 31, 0, 2 ** 63 - 1))
~~~

- `FIXED` is the honest list. A client that sends `"n": 1` gets its answer, because that's what you do anyway. With `"n": 3` it gets a `400` with the field's name.
- `isinstance(True, int)` is true in Python. Without the extra test, `"max_tokens": true` would mean 1.
- If the client allows more tokens than there's room for, it gets what fits. OpenAI's servers refuse that. Many clients send a huge number and mean "as much as you like", so this is friendlier, and `finish_reason: "length"` tells them.
- A chat model needs its messages in the pattern that it was trained with. The small model was trained with none, so its messages are only joined.

`Speaker` turns tokens into text. Python's decoder for UTF-8 keeps the first bytes of a letter to itself until the rest is there.

### Step 3. Answer requests, and send them away

The second part is the handler. Python makes one for each connection, in its own thread:

<!-- append: py/door.py -->
~~~python

class Handler(BaseHTTPRequestHandler):
    timeout = 20  # seconds that a client may take to send its request, or to accept a piece of the answer

    def log_message(self, *_):
        pass

    def reply(self, status, body, **headers):
        data = json.dumps(body).encode()
        self.send_response(status)
        for name, value in ({"Content-Type": "application/json", "Content-Length": len(data)} | headers).items():
            self.send_header(name.replace("_", "-"), str(value))
        self.end_headers()
        self.wfile.write(data)

    def refuse(self, refused):
        more = {"Retry_After": refused.after} if refused.after else {}
        kind = "invalid_request_error" if refused.status < 429 else "server_error"
        self.reply(refused.status, {"error": {"message": str(refused), "type": kind, "code": refused.status}}, **more)

    def do_GET(self):
        desk = self.server.desk
        if self.path == "/healthz":
            self.reply(200 if desk.open() else 503, {"open": desk.open()})
        elif self.path == "/stats":
            self.reply(200, desk.stats())
        else:
            self.refuse(Refused(404, "there's nothing here"))

    def do_POST(self):
        desk, chat = self.server.desk, self.path == "/v1/chat/completions"
        try:
            if not chat and self.path != "/v1/completions":
                raise Refused(404, "there's nothing here")
            length = self.headers.get("Content-Length", "")
            if not length.isdigit():
                raise Refused(411, "Content-Length is missing")
            if int(length) > MOST_BYTES:
                raise Refused(413, f"at most {MOST_BYTES} bytes")
            try:
                body = json.loads(self.rfile.read(int(length)))
            except ValueError:
                raise Refused(400, "that isn't JSON") from None
            ticket = read_order(body, self.server.words, desk.longest, chat)
            desk.submit(ticket)
        except Refused as refused:
            return self.refuse(refused)
        ended = False
        try:
            ended = self.answer(ticket, body, chat)
        except (ConnectionError, TimeoutError):
            pass  # the client is gone, and nobody is left to be told
        finally:
            if not ended:
                desk.cancel(ticket)
~~~

The `finally` is the most important line. However this ends, whether the client is gone, the network breaks or your own code has a bug, the desk gets to know that nobody wants this ticket any more.

The size is checked before a byte of the body is read. The `timeout` is for a client that connects and then says nothing, and for one that stops reading.

### Step 4. Send the answer, and notice who's gone

These are two more methods of `Handler`, so they're indented:

<!-- append: py/door.py -->
~~~python
    def events(self, ticket):
        """The ticket's events, as long as somebody listens."""
        while True:
            try:
                kind, value = ticket.events.get(timeout=0.2)
            except queue.Empty:
                readable, _, _ = select.select([self.connection], [], [], 0)
                if readable and self.connection.recv(1, socket.MSG_PEEK) == b"":
                    raise ConnectionError("the client hung up") from None
                continue
            yield kind, value
            if kind != "token":
                return

    def answer(self, ticket, body, chat):
        """Send the answer. Returns True once the engine is done with the ticket."""
        speaker, name = Speaker(self.server.words), f"cmpl-{uuid.uuid4().hex[:12]}"
        head = {"id": name, "object": "chat.completion.chunk" if chat else "text_completion",
                "created": int(time.time()), "model": self.server.model}
        stream, written, text, reason = body.get("stream") is True, 0, "", None

        def part(piece, reason=None):
            choice = {"index": 0, "finish_reason": reason}
            choice |= {"delta": {"content": piece} if piece else {}} if chat else {"text": piece}
            return head | {"choices": [choice]}

        def send(data):
            self.wfile.write(b"data: " + (data if isinstance(data, bytes) else json.dumps(data).encode()) + b"\n\n")

        if stream:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
        for kind, value in self.events(ticket):
            if kind == "token":
                written += 1
                piece = speaker.say(value)
                text += piece
                if stream and piece:
                    send(part(piece))
            elif kind == "error":
                if stream:  # it's too late for a status, so say it in the stream, and leave out [DONE]
                    send({"error": {"message": value, "type": "server_error", "code": 500}})
                else:
                    self.refuse(Refused(500, value))
                return True
            else:
                reason = value
        rest = speaker.say()
        usage = {"prompt_tokens": len(ticket.prompt), "completion_tokens": written, "total_tokens": len(ticket.prompt) + written}
        if stream:
            send(part(rest, reason))
            if (body.get("stream_options") or {}).get("include_usage"):
                send(head | {"choices": [], "usage": usage})
            send(b"[DONE]")
        else:
            whole = part(text + rest, reason)
            if chat:
                whole["object"] = "chat.completion"
                whole["choices"][0] |= {"message": {"role": "assistant", "content": text + rest}}
                del whole["choices"][0]["delta"]
            self.reply(200, whole | {"usage": usage})
        return True
~~~

- `events` waits for the next event, a fifth of a second at a time. If nothing comes, it looks at the socket. `select` asks whether there's something to read, and `MSG_PEEK` looks without taking it. Nothing to read on a readable socket means that the other side has closed it.
- While tokens come, it doesn't look. It doesn't have to: writing to a closed connection fails by itself.
- An error in a stream is an event without `[DONE]`. In an answer that hasn't begun, it's an ordinary `500`.

### Step 5. Open the door

<!-- append: py/door.py -->
~~~python

class Door(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 256

    def __init__(self, port, desk, words, model="stories260K", host="127.0.0.1"):
        super().__init__((host, port), Handler)
        self.desk, self.words, self.model = desk, words, model
        self.talking, self.lock = 0, threading.Lock()

    def process_request_thread(self, request, client_address):
        with self.lock:
            self.talking += 1
        try:
            super().process_request_thread(request, client_address)
        finally:
            with self.lock:
                self.talking -= 1

    def finish(self, patience=5):
        """Wait until everybody has the end of their answer."""
        end = time.monotonic() + patience
        while self.talking and time.monotonic() < end:
            time.sleep(0.01)

    def handle_error(self, request, client_address):
        pass  # a client that goes away while its request is being read
~~~

`finish` is for closing. The engine can be done with everybody while a slow client still reads its last words.

### Step 6. A client, and a desk that isn't real

You'll need a client in every lesson from here on. It's a file of its own, and it only uses what Python brings along:

<!-- file: py/client.py -->
~~~python
"""Talk to a server that speaks OpenAI's format. Only Python's own library, so it runs anywhere."""
import http.client
import json
import time


class Answer:
    def __init__(self):
        self.status, self.text, self.times, self.reason, self.usage = 0, "", [], None, None
        self.done, self.error, self.after = False, None, None


def ask(port, body, path="/v1/completions", stop_after=None, pause=0.0, timeout=60):
    """Send a request and read the answer. Hangs up after `stop_after` pieces of text."""
    answer, line = Answer(), http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        line.request("POST", path, json.dumps(body) if isinstance(body, dict) else body, {"Content-Type": "application/json"})
        if stop_after == 0:
            return answer
        response = line.getresponse()
        answer.status, answer.after = response.status, response.getheader("Retry-After")
        if "event-stream" not in (response.getheader("Content-Type") or ""):
            data = json.loads(response.read() or b"{}")
            answer.error, answer.usage = data.get("error"), data.get("usage")
            for choice in data.get("choices", []):
                answer.text, answer.reason = choice.get("text") or choice["message"]["content"], choice["finish_reason"]
            answer.done = answer.status == 200
            return answer
        for raw in response:
            if not raw.startswith(b"data: "):
                continue
            if raw.strip() == b"data: [DONE]":
                answer.done = True
                break
            data = json.loads(raw[6:])
            answer.error, answer.usage = data.get("error") or answer.error, data.get("usage") or answer.usage
            for choice in data.get("choices", []):
                piece = choice.get("text") or choice.get("delta", {}).get("content") or ""
                answer.reason = choice["finish_reason"] or answer.reason
                if piece:
                    answer.text += piece
                    answer.times.append(time.perf_counter())
            if stop_after and len(answer.times) >= stop_after:
                break
            time.sleep(pause)
    except (OSError, http.client.HTTPException) as error:
        answer.error = answer.error or {"message": f"{type(error).__name__}: {error}"}
    finally:
        line.close()
    return answer


def get(port, path, timeout=5):
    line = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        line.request("GET", path)
        return json.loads(line.getresponse().read())
    finally:
        line.close()
~~~

Now the check. `Script` is the desk. It answers with the tokens that the test wants, or with an error, or not at all:

<!-- file: py/check_contract.py -->
~~~python
"""The door alone, with a desk that says what the test wants. No model is running."""
import socket
import sys
import threading
import time

from client import ask, get
from door import Door
from gguf import read
from tickets import Refused
from tokens import Tokenizer

words = Tokenizer(read("models/stories260K.gguf")[0])
failed = 0


class Script:
    """Answers every ticket with the same tokens. With `silent`, it takes the ticket and says nothing."""
    longest = 100

    def __init__(self):
        self.say, self.end, self.silent, self.full, self.tickets, self.cancelled = [], ("end", "length"), False, False, [], []

    def open(self):
        return True

    def stats(self):
        return {"free": 1}

    def submit(self, ticket):
        if self.full:
            raise Refused(429, "too many", after=1)
        self.tickets.append(ticket)
        if not self.silent:
            for token in self.say:
                ticket.events.put(("token", token))
            ticket.events.put(self.end)

    def cancel(self, ticket):
        self.cancelled.append(ticket)


def check(name, ok, about=""):
    global failed
    failed += not ok
    print("ok  " if ok else "FAIL", name, about, flush=True)


desk = Script()
door = Door(0, desk, words)
port = door.server_port
threading.Thread(target=door.serve_forever, daemon=True).start()

text = "Zoë paid 5€ for a ball"
desk.say = words.encode(text)[1:]
seen = [ask(port, {"prompt": "Hi", "stream": s, "stream_options": {"include_usage": True}}) for s in (True, False)]
check("a stream and a whole answer say the same", seen[0].text == seen[1].text == " " + text, repr(seen[0].text))
check("letters made of several tokens arrive whole", "\ufffd" not in seen[0].text and len(seen[0].times) < len(desk.say),
      f"{len(desk.say)} tokens in {len(seen[0].times)} pieces")
check("the end says why, and what it cost", all(a.done and a.reason == "length" and a.usage["completion_tokens"] == len(desk.say) for a in seen), str(seen[0].usage))
chat = ask(port, {"messages": [{"role": "user", "content": "Hi"}], "stream": True}, "/v1/chat/completions")
check("the chat format works too", chat.text == " " + text and chat.done)

ask(port, {"prompt": [5, 6, 7], "max_tokens": 9, "temperature": 0, "seed": 3})
t = desk.tickets[-1]
check("a ticket has what was asked for", (t.prompt, t.count, t.heat, t.seed) == ([5, 6, 7], 9, 0.0, 3))
ask(port, {"prompt": [5] * 90, "max_tokens": 500})
check("a limit beyond the room is cut to the room", desk.tickets[-1].count == 10)

before = len(desk.tickets)
bad = {"not JSON": b"{", "a list": b"[]", "no prompt": {}, "a prompt of numbers that aren't tokens": {"prompt": [1, 99999]}, "true as a token": {"prompt": [True]},
       "too long": {"prompt": [5] * 100}, "max_tokens 0": {"prompt": "a", "max_tokens": 0}, "a text as temperature": {"prompt": "a", "temperature": "hot"},
       "n = 2": {"prompt": "a", "n": 2}, "a stop word": {"prompt": "a", "stop": "."}}
wrong = [name for name, body in bad.items() if (a := ask(port, body)).status != 400 or not a.error["message"]]
check(f"{len(bad)} wrong requests get 400 and a reason", not wrong and len(desk.tickets) == before, ", ".join(wrong))
check("another path gets 404", ask(port, {"prompt": "a"}, "/v1/other").status == 404)
check("a huge body gets 413, unread", ask(port, b"x" * (1 << 21)).status in (413, 0))
desk.full = True
a = ask(port, {"prompt": "a"})
check("a full desk is a 429, with a time to come back", a.status == 429 and a.after == "1")
desk.full = False

desk.end = ("error", "the engine failed")
a, b = ask(port, {"prompt": "a", "stream": True}), ask(port, {"prompt": "a"})
check("a failure is never a finished answer", not a.done and a.error and a.reason is None and b.status == 500)
desk.end = ("end", "stop")

for name, stream in (("while it waits for the first token", True), ("before any answer", False)):
    desk.silent, count = True, len(desk.cancelled)
    line = socket.create_connection(("127.0.0.1", port))
    body = b'{"prompt": "a", "stream": %s}' % (b"true" if stream else b"false")
    line.sendall(b"POST /v1/completions HTTP/1.1\r\nHost: x\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
    time.sleep(0.4)
    line.close()
    begin = time.perf_counter()
    while len(desk.cancelled) == count and time.perf_counter() - begin < 3:
        time.sleep(0.01)
    check(f"a client hangs up {name}, and the desk hears of it", len(desk.cancelled) == count + 1, f"after {(time.perf_counter() - begin) * 1e3:.0f} ms")
check("finished answers aren't cancelled", len(desk.cancelled) == 2)
check("health and stats", get(port, "/healthz") == {"open": True} and get(port, "/stats") == {"free": 1})
door.shutdown()
sys.exit(failed > 0)
~~~

Which of these cases would you have tested by hand?

<!-- run: .venv/bin/python py/check_contract.py -->

~~~bash
./tools/lab .venv/bin/python py/check_contract.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_contract.py
ok   a stream and a whole answer say the same ' Zoë paid 5€ for a ball'
ok   letters made of several tokens arrive whole 15 tokens in 14 pieces
ok   the end says why, and what it cost {'prompt_tokens': 3, 'completion_tokens': 15, 'total_tokens': 18}
ok   the chat format works too 
ok   a ticket has what was asked for 
ok   a limit beyond the room is cut to the room 
ok   10 wrong requests get 400 and a reason 
ok   another path gets 404 
ok   a huge body gets 413, unread 
ok   a full desk is a 429, with a time to come back 
ok   a failure is never a finished answer 
ok   a client hangs up while it waits for the first token, and the desk hears of it after 10 ms
ok   a client hangs up before any answer, and the desk hears of it after 10 ms
ok   finished answers aren't cancelled 
ok   health and stats
~~~

`Zoë paid 5€` takes more tokens than letters, because this model has no token for `ë` or `€`, and spells them in bytes. They arrive whole.

## Break it

**Turn each token into text by itself.** It's what you'd write first, and it works for `Once upon a time`:

<!-- edit: py/door.py -->
~~~python
        return self.bytes.decode(raw)
~~~
~~~python
        return raw.decode(errors="replace")
~~~

<!-- run: ! .venv/bin/python py/check_contract.py -->

~~~bash
./tools/lab .venv/bin/python py/check_contract.py | head -n 2
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_contract.py | head -n 2
FAIL a stream and a whole answer say the same ' Zo�� paid 5€ for a ball'
FAIL letters made of several tokens arrive whole 15 tokens in 15 pieces
write /dev/stdout: broken pipe
~~~

Both ways of answering agree with each other, so comparing them would never find it. If you only test in English, your users in Prague will tell you.

**Say `[DONE]` after an error.** It looks tidy, because then every stream ends in the same way:

<!-- edit: py/door.py -->
~~~python
        return raw.decode(errors="replace")
~~~
~~~python
        return self.bytes.decode(raw)
~~~

<!-- edit: py/door.py -->
~~~python
                    send({"error": {"message": value, "type": "server_error", "code": 500}})
~~~
~~~python
                    send({"error": {"message": value, "type": "server_error", "code": 500}})
                    send(b"[DONE]")
~~~

<!-- run: ! .venv/bin/python py/check_contract.py -->

~~~bash
./tools/lab .venv/bin/python py/check_contract.py | grep FAIL
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_contract.py | grep FAIL
FAIL a failure is never a finished answer
~~~

Many clients only collect the text until `[DONE]`. They'd store half an answer as a whole one, and nobody would look at the error in the middle. Take the line out:

<!-- edit: py/door.py -->
~~~python
                    send({"error": {"message": value, "type": "server_error", "code": 500}})
                    send(b"[DONE]")
~~~
~~~python
                    send({"error": {"message": value, "type": "server_error", "code": 500}})
~~~

<!-- run: .venv/bin/python py/check_contract.py -->

## Check it

`check_contract.py` passes without a model. You have a door that keeps its promises whatever's behind it.

**Explain it:** Why can't a server change its mind after the first token? What exactly does `[DONE]` promise? How does the door notice a client that's gone while it waits, and how while it writes? Why are `400` and `429` different for a program? Why is ignoring a field worse than refusing it?

**Read.** The part of the HTML standard on [server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html), section 9.2.6, "Interpreting an event stream". What would a browser do with your stream that `client.py` doesn't? Then look at the fields of [completions in OpenAI's reference](https://platform.openai.com/docs/api-reference/completions/create), and decide for three of them whether your server should honour or refuse them.

Next: a desk that's real.
