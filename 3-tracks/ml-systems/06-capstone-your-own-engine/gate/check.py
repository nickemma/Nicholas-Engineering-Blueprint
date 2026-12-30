"""Run one group of checks. usage: check.py GROUP SEED

door, desk, process or weights. Exits with 42 if a check fails.
"""
import contextlib
import http.client
import io
import json
import os
import random
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

import torch

sys.path.insert(0, "py")
torch.set_grad_enabled(False)
torch.set_num_threads(2)
GROUP, SEED = sys.argv[1], int(sys.argv[2])
rng = random.Random(SEED)
failed = False

from door import Door  # noqa: E402
from gguf import read  # noqa: E402
from model import stories  # noqa: E402
from plain import plain  # noqa: E402
from tickets import Refused  # noqa: E402
from tokens import Tokenizer  # noqa: E402

words = Tokenizer(read("models/stories260K.gguf")[0])


def report(ok, what):
    global failed
    failed |= not ok
    print("PASS " if ok else "FAIL ", what, flush=True)


class Got:
    """An answer as the gate's own client reads it."""

    def __init__(self):
        self.status, self.headers, self.text, self.reason, self.usage, self.whole, self.error, self.pieces = 0, {}, "", None, None, False, None, 0


def ask(port, body, path="/v1/completions", leave=None, slow=0.0):
    got, line = Got(), http.client.HTTPConnection("127.0.0.1", port, timeout=90)
    try:
        line.request("POST", path, body if isinstance(body, bytes) else json.dumps(body))
        response = line.getresponse()
        got.status, got.headers = response.status, response.headers
        if response.headers.get_content_type() != "text/event-stream":
            data = json.loads(response.read())
            got.error, got.usage, got.whole = data.get("error"), data.get("usage"), response.status == 200
            for choice in data.get("choices", []):
                got.text, got.reason = choice["message"]["content"] if "message" in choice else choice["text"], choice["finish_reason"]
            return got
        for raw in response:
            if raw.strip() == b"data: [DONE]":
                got.whole = True
            elif raw.startswith(b"data: "):
                data = json.loads(raw[6:])
                got.error, got.usage = data.get("error") or got.error, data.get("usage") or got.usage
                for choice in data.get("choices", []):
                    piece = choice["delta"].get("content", "") if "delta" in choice else choice["text"]
                    got.text, got.reason, got.pieces = got.text + piece, choice["finish_reason"] or got.reason, got.pieces + bool(piece)
            if leave and got.pieces >= leave:
                break
            time.sleep(slow)
    except (OSError, http.client.HTTPException, ValueError) as problem:
        got.error = got.error or repr(problem)
    finally:
        line.close()
    return got


def numbers(port, path="/stats"):
    line = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        line.request("GET", path)
        return json.loads(line.getresponse().read())
    finally:
        line.close()


def until(true, seconds=10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        with contextlib.suppress(OSError, ValueError, KeyError, http.client.HTTPException):
            if true():
                return True
        time.sleep(0.02)
    return False


def all_at_once(calls):
    results = [None] * len(calls)

    def one(i):
        results[i] = calls[i]()
    crowd = [threading.Thread(target=one, args=(i,)) for i in range(len(calls))]
    for thread in crowd:
        thread.start()
    for thread in crowd:
        thread.join()
    return results


def opened(desk):
    door = Door(0, desk, words)
    threading.Thread(target=door.serve_forever, daemon=True).start()
    return door.server_port


class Script:
    longest = 200

    def __init__(self):
        self.events, self.tickets, self.gone, self.refuse = [], [], [], None

    def open(self):
        return True

    def stats(self):
        return {}

    def submit(self, ticket):
        if self.refuse:
            raise self.refuse
        self.tickets.append(ticket)
        for event in self.events:
            ticket.events.put(event)

    def cancel(self, ticket):
        self.gone.append(ticket)


def door():
    desk = Script()
    port = opened(desk)
    text = "".join(rng.choice("abc é ß 東 京 🙂 ñ xyz ") for _ in range(60)).strip()
    tokens = words.encode(text)[1:]
    desk.events = [("token", t) for t in tokens] + [("end", "length")]
    body = {"prompt": "Hi", "max_tokens": 9, "stream_options": {"include_usage": True}}
    a, b = ask(port, body | {"stream": True}), ask(port, body)
    report(a.whole and b.whole and a.text.strip() == b.text.strip() == text, "letters of up to four bytes arrive whole, in a stream and in one piece")
    report(all(x.usage and x.usage["completion_tokens"] == len(tokens) and x.reason == "length" for x in (a, b)), "both say how many tokens it took, and why they ended")
    c = ask(port, {"messages": [{"role": "user", "content": "Hi"}], "stream": True}, "/v1/chat/completions")
    report(c.whole and c.text.strip() == text, "the chat format says the same")
    before = len(desk.tickets)
    for name, value in (("n", 3), ("stop", ["."]), ("logprobs", 5), ("top_p", 0.5), ("presence_penalty", 1), ("max_tokens", -1), ("max_tokens", True),
                        ("temperature", "warm"), ("prompt", [10**9]), ("prompt", {"a": 1}), ("prompt", [5] * 500)):
        got = ask(port, {"prompt": "Hi"} | {name: value})
        if got.status != 400 or not got.error or got.whole:
            report(False, f"{name} = {str(value)[:20]} gets {got.status}, not a 400 with a reason")
            break
    else:
        report(len(desk.tickets) == before and ask(port, b"\xff{").status == 400, "what it can't do gets a 400 and a reason, and never reaches the desk")
    report(ask(port, {"prompt": "Hi", "n": 1, "stop": None, "top_p": 1}).whole, "fields that change nothing are welcome")
    desk.refuse = Refused(429, "full", after=2)
    got = ask(port, {"prompt": "Hi", "stream": True})
    report(got.status == 429 and got.headers.get("Retry-After") == "2", "a refusal has its status, and a time to come back")
    desk.refuse, desk.events = None, [("token", tokens[0]), ("error", "broken")]
    a, b = ask(port, {"prompt": "Hi", "stream": True}), ask(port, {"prompt": "Hi"})
    report(a.error and not a.whole and not a.reason and b.status == 500, "half an answer never looks like a whole one")
    desk.events = []
    for stream in (True, False):
        gone = len(desk.gone)
        data = json.dumps({"prompt": "Hi", "stream": stream}).encode()
        line = socket.create_connection(("127.0.0.1", port))
        line.sendall(b"POST /v1/completions HTTP/1.1\r\nHost: gate\r\nContent-Length: %d\r\n\r\n%s" % (len(data), data))
        time.sleep(0.3)
        line.close()
        report(until(lambda: len(desk.gone) > gone, 5), f"a client that hangs up while it waits is noticed, {'in a stream' if stream else 'without one'}")
    report(len(desk.gone) == 2, "nobody else was cancelled")


def text_of(tokens):
    if words.last in tokens:
        tokens = tokens[:tokens.index(words.last)]
    raw = b"".join(bytes([int(p[3:5], 16)]) if (p := words.pieces[t]).startswith("<0x") else p.replace("▁", " ").encode() for t in tokens)
    return raw.decode(errors="replace")


def orders(model, count, lengths=(1, 8, 40, 90)):
    made = []
    for _ in range(count):
        prompt = [1] + [rng.randrange(260, 512) for _ in range(rng.choice((2, 15, 16, 40)))]
        length = rng.choice(lengths)
        made.append((prompt, length, text_of(plain(model, prompt, length))))
    return made


def desk():
    from desk import Desk, Served
    from pages import Pool
    model = stories()
    pool = Pool(model, 40)
    port = opened(Desk(Served(model, pool, last=words.last), 40 * pool.size, line=64))
    asked = orders(model, 30)
    got = all_at_once([lambda p=p, n=n, i=i: ask(port, {"prompt": p, "max_tokens": n, "temperature": 0, "stream": i % 3 > 0}) for i, (p, n, _) in enumerate(asked)])
    wrong = sum(not g.whole or g.text != want for g, (_, _, want) in zip(got, asked))
    report(wrong == 0, f"30 random requests at once: {wrong} answers aren't the model's best")
    report(until(lambda: numbers(port)["free"] == 40), "their pages came back")
    before = numbers(port)
    all_at_once([lambda: ask(port, {"prompt": [1], "max_tokens": 500, "temperature": 0, "stream": True}, leave=20) for _ in range(5)])
    until(lambda: not numbers(port)["running"])
    now = numbers(port)
    report(now["cancelled"] - before["cancelled"] == 5 and now["steps"] - before["steps"] < 1500, "five who leave are cancelled soon")
    report(now["free"] == 40, f"{now['free']} of 40 pages are free after they left")

    side = opened(Desk(Served(model, Pool(model, 40), last=words.last), 640, line=3))
    all_at_once([lambda: ask(side, {"prompt": [1], "max_tokens": 500, "temperature": 0, "stream": True}, leave=3) for _ in range(3)])
    until(lambda: not numbers(side)["running"])
    time.sleep(0.3)
    got = ask(side, {"prompt": [1], "max_tokens": 3, "temperature": 0})
    report(got.whole, f"when three have left a line of three, the next one gets in: {got.status}")
    got = all_at_once([lambda: ask(side, {"prompt": [1], "max_tokens": 300, "temperature": 0}) for _ in range(12)])
    report({g.status for g in got} == {200, 429} and sum(g.whole for g in got) == 3, f"of twelve for a line of three, {sum(g.whole for g in got)} get in")

    class Failing(Served):
        def step(self):
            if self.steps == 6:
                raise RuntimeError("planned")
            super().step()
    codes = []
    broken = opened(Desk(Failing(model, Pool(model, 40), last=words.last), 640, die=codes.append))
    with contextlib.redirect_stderr(io.StringIO()):
        got = ask(broken, {"prompt": [1], "max_tokens": 50, "temperature": 0, "stream": True})
        until(lambda: codes, 5)
    report(got.text and got.error and not got.whole and codes and codes[0] != 0, "a broken engine tells its clients, and dies")


def process():
    model = stories()
    asked = orders(model, 8) + orders(model, 4, (90,))  # without long ones, nobody ever runs out of pages
    prompt = [1]
    long = text_of(plain(model, prompt, 150))
    with socket.create_server(("127.0.0.1", 0)) as free:
        port = free.getsockname()[1]
    keeper = subprocess.Popen([sys.executable, "py/keep.py", "py/serve.py", "--port", str(port), "--pages", "22", "--line", "14"],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    started = []
    threading.Thread(target=lambda: started.extend(int(x.split()[1]) for x in keeper.stdout if x.startswith("started")), daemon=True).start()
    try:
        report(until(lambda: numbers(port, "/healthz")["open"], 60), "the keeper starts the server")
        end, seen, broken = time.monotonic() + 14, dict.fromkeys(("whole", "left", "refused", "cut off"), 0), []

        def person(number):
            dice = random.Random(SEED * 100 + number)
            while time.monotonic() < end:
                p, n, want = dice.choice(asked)
                leave = dice.choice((None, None, dice.randint(1, 20)))
                got = ask(port, {"prompt": p, "max_tokens": n, "temperature": 0, "stream": True}, leave=leave)
                early = not leave or got.pieces < leave  # after a kill, a stream just ends
                kind = "whole" if got.whole else "refused" if got.status in (429, 503) else "cut off" if early else "left"
                if got.status:
                    seen[kind] += 1
                if got.whole and got.text != want or not want.startswith(got.text):
                    broken.append("a wrong word")
                if not got.whole and got.reason and got.text != want:
                    broken.append("half an answer that looks whole")
                if kind == "refused" or not got.status:
                    time.sleep(0.1)
        crowd = [threading.Thread(target=person, args=(i,)) for i in range(20)]
        for thread in crowd:
            thread.start()
        time.sleep(6)
        evictions = numbers(port)["evictions"]
        os.kill(started[-1], signal.SIGKILL)
        time.sleep(0.2)
        report(until(lambda: numbers(port, "/healthz")["open"], 40), "killed, it comes back")
        for thread in crowd:
            thread.join()
        until(lambda: not numbers(port)["running"] and not numbers(port)["waiting"])
        now = numbers(port)
        report(not broken, f"{sum(seen.values())} requests in chaos: {', '.join(broken[:2]) or 'no wrong word, and no half answer that looks whole'}")
        report(all(seen.values()) and evictions + now["evictions"] > 0, f"the chaos was real: {', '.join(f'{n} {k}' for k, n in seen.items())}, {evictions + now['evictions']} evictions")
        report(now["free"] == 22, f"{now['free']} of 22 pages are free afterwards")
        last = []
        reader = threading.Thread(target=lambda: last.append(ask(port, {"prompt": prompt, "max_tokens": 150, "temperature": 0, "stream": True}, slow=0.01)))
        reader.start()
        until(lambda: numbers(port)["running"])
        keeper.terminate()
        reader.join()
        report(last[0].whole and last[0].text == long, f"told to stop, it lets its last client finish: {last[0].pieces} pieces")
        report(keeper.wait(30) == 0, "and the keeper ends, too")
    finally:
        if keeper.poll() is None:
            keeper.kill()
        for pid in started[-1:]:
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)


def weights():
    from hf import load
    model = stories()
    s = model.settings
    names = {"attn_q": "self_attn.q_proj", "attn_k": "self_attn.k_proj", "attn_v": "self_attn.v_proj", "attn_output": "self_attn.o_proj", "ffn_gate": "mlp.gate_proj",
             "ffn_up": "mlp.up_proj", "ffn_down": "mlp.down_proj", "attn_norm": "input_layernorm", "ffn_norm": "post_attention_layernorm"}
    parts = [{}, {}]
    for name, w in model.w.items():
        kind = name.split(".")[-2]
        if kind in ("attn_q", "attn_k"):
            d, new = model.d, torch.empty_like(w)
            for row in range(len(w)):  # row 2i goes to i, and row 2i + 1 to i + d/2, in each head
                head, inside = divmod(row, d)
                new[head * d + inside // 2 + inside % 2 * (d // 2)] = w[row]
            w = new
        full = {"token_embd.weight": "model.embed_tokens.weight", "output_norm.weight": "model.norm.weight", "output.weight": "lm_head.weight"}.get(name)
        full = full or f"model.layers.{name.split('.')[1]}.{names[kind]}.weight"
        parts[rng.random() < 0.5][full] = w
    joined = sorted((p for p in words.pieces[259:] if len(p) > 1), key=lambda p: -words.scores[words.number[p]])
    with tempfile.TemporaryDirectory() as folder:
        folder = Path(folder)
        for i, part in enumerate(parts):
            header, data = {}, b""
            for name, w in part.items():
                raw = w.contiguous().numpy().tobytes()
                header[name] = {"dtype": "F32", "shape": list(w.shape), "data_offsets": [len(data), len(data) + len(raw)]}
                data += raw
            text = json.dumps(header).encode()
            (folder / f"model-{i}.safetensors").write_bytes(struct.pack("<Q", len(text)) + text + data)
        (folder / "config.json").write_text(json.dumps({
            "model_type": "llama", "hidden_size": model.dim, "num_hidden_layers": model.layers, "num_attention_heads": model.heads, "num_key_value_heads": model.kv_heads,
            "max_position_embeddings": model.longest, "rms_norm_eps": model.eps, "rope_theta": 10000.0, "bos_token_id": 1, "eos_token_id": 2}))
        (folder / "tokenizer.json").write_text(json.dumps({"model": {"vocab": words.number, "merges": [[p[0], p[1:]] for p in joined]},
                                                           "added_tokens": [{"content": words.pieces[i], "special": True} for i in range(3)]}))
        back, last = load(folder)
    prompts = [[1] + [rng.randrange(260, 512) for _ in range(20)] for _ in range(3)]
    same = sum(plain(model, p, 60) == plain(back, p, 60) for p in prompts)
    report(same == 3 and last == 2, f"weights from two files in Hugging Face's order: {same} of 3 texts are the same")
    again = Tokenizer(back.settings)
    texts = [words.decode(plain(model, p, 80)) for p in prompts]
    report(all(again.encode(t) == words.encode(t) for t in texts) and last not in again.encode("a</s>b"), "the same tokens for a text, and nobody can write </s> into a prompt")


try:
    {"door": door, "desk": desk, "process": process, "weights": weights}[GROUP]()
except Exception as problem:
    traceback.print_exc()
    report(False, f"{type(problem).__name__}: {str(problem)[:100]}")
sys.stdout.flush()
os._exit(42 if failed else 0)
