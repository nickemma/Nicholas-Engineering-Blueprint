# 01 The plain loop, and the memory it wastes

## The problem

An engine is clever in many places, and each of them can make it write something slightly different. So you first need the slow, obvious version, which you trust. Everything later has to write the same tokens.

You'll load a real model in about 130 lines and let it tell a story. Then you'll look at what a server does with this loop when many people ask: it reserves memory that nobody ever uses.

## The mental model

- **A language model does one thing:** it reads tokens and gives a score to every token that could come next. The loop around it picks one, adds it and asks again.
- **Old tokens don't change.** A token's keys and values depend only on what came before it. So keep them, and each step only has to read the newest token. That store is called the KV cache.
- **It grows by the same amount for every token:** 2 × layers × key heads × head size × bytes per number. Here that's 2 × 5 × 4 × 8 × 4 = 1,280 bytes. For Llama 3 8B in float16 it's 2 × 32 × 8 × 128 × 2 = 128 KiB, so 8,192 tokens need a gigabyte.
- **Nobody knows how long an answer will be.** If memory has to be in one piece, you must reserve for the longest one possible.

## The pattern

Write the version that's easy to trust. Check it against a program that somebody else wrote. Then work out how much of the reserved memory is used at any moment, before you try to save any.

## Build it

### Step 1. Open the file

~~~bash
xxd -l 96 models/stories260K.gguf
~~~

~~~text
$ xxd -l 96 models/stories260K.gguf
00000000: 4747 5546 0300 0000 3000 0000 0000 0000  GGUF....0.......
00000010: 1300 0000 0000 0000 1500 0000 0000 0000  ................
00000020: 746f 6b65 6e69 7a65 722e 6767 6d6c 2e74  tokenizer.ggml.t
00000030: 6f6b 656e 7309 0000 0008 0000 0000 0200  okens...........
00000040: 0000 0000 0005 0000 0000 0000 003c 756e  .............<un
00000050: 6b3e 0300 0000 0000 0000 3c73 3e04 0000  k>........<s>...
~~~

It starts with `GGUF`, then the version, 3, in four bytes. After it come the number of tensors, 0x30 = 48, and the number of settings, 0x13 = 19, in eight bytes each. Then the first setting: the length of its name, 0x15 = 21, and the name, `tokenizer.ggml.tokens`. Its type is 9, a list, of type 8, which is text, with 0x200 = 512 items. The first two are `<unk>` and `<s>`, again with their lengths in front.

Create `py/gguf.py`, which reads all of it:

<!-- file: py/gguf.py -->
~~~python
"""Read a GGUF file: its settings, and its weights as tensors."""
import struct

import numpy as np
import torch

NUMBERS = {0: "B", 1: "b", 2: "H", 3: "h", 4: "I", 5: "i", 6: "f", 7: "?", 10: "Q", 11: "q", 12: "d"}
STRING, LIST = 8, 9
TYPES = {0: np.float32, 1: np.float16}


def read(path):
    with open(path, "rb") as file:
        data = file.read()
    at = 0

    def take(kind):
        nonlocal at
        (value,) = struct.unpack_from("<" + kind, data, at)
        at += struct.calcsize("<" + kind)
        return value

    def text():
        nonlocal at
        length = take("Q")
        at += length
        return data[at - length:at].decode()

    def value(kind):
        if kind == STRING:
            return text()
        if kind == LIST:
            inner, length = take("I"), take("Q")
            return [value(inner) for _ in range(length)]
        return take(NUMBERS[kind])

    if data[:4] != b"GGUF":
        raise ValueError(f"{path} isn't a GGUF file")
    at = 4
    version, tensors, pairs = take("I"), take("Q"), take("Q")
    settings = {text(): value(take("I")) for _ in range(pairs)}
    places = []
    for _ in range(tensors):
        name = text()
        shape = [take("Q") for _ in range(take("I"))][::-1]  # GGUF writes the fastest one first
        places.append((name, shape, take("I"), take("Q")))
    align = settings.get("general.alignment", 32)
    start = -(-at // align) * align
    weights = {}
    for name, shape, kind, offset in places:
        numbers = np.frombuffer(data, TYPES[kind], int(np.prod(shape)), start + offset)
        weights[name] = torch.from_numpy(numbers.reshape(shape).copy())
    return settings, weights
~~~

- **`at`** is the place in the file. Every little function reads something there and moves it on.
- **The weights** begin at the next multiple of 32 after the list of names, and each one has its distance from there.

### Step 2. Tokens

Create `py/tokens.py`:

<!-- file: py/tokens.py -->
~~~python
"""From text to token numbers and back, as SentencePiece does it."""


class Tokenizer:
    def __init__(self, settings):
        self.pieces = settings["tokenizer.ggml.tokens"]
        self.scores = settings["tokenizer.ggml.scores"]
        self.first = settings["tokenizer.ggml.bos_token_id"]
        self.last = self.first  # these stories end where the next one would begin
        self.number = {piece: i for i, piece in enumerate(self.pieces)}

    def encode(self, text):
        parts = []
        for letter in "▁" + text.replace(" ", "▁"):
            # A letter that isn't in the list is spelled in bytes.
            parts += [letter] if letter in self.number else [f"<0x{b:02X}>" for b in letter.encode()]
        while True:  # join the best pair of neighbours, until none is in the list
            pairs = [(self.scores[self.number[a + b]], -i) for i, (a, b) in enumerate(zip(parts, parts[1:]))
                     if a + b in self.number]
            if not pairs:
                return [self.first] + [self.number[p] for p in parts]
            i = -max(pairs)[1]
            parts[i:i + 2] = [parts[i] + parts[i + 1]]

    def decode(self, tokens):
        out = b""
        for t in tokens:
            piece = self.pieces[t]
            if t in (self.first, self.last):
                continue
            out += bytes([int(piece[3:5], 16)]) if piece.startswith("<0x") else piece.replace("▁", " ").encode()
        return out.decode(errors="replace").removeprefix(" ")
~~~

- **`encode`** starts with single letters. It joins the pair of neighbours with the best score, again and again. A `▁` stands for a space.
- **`last`** is worth a remark. The file says that token 2 ends a text. But this model never writes a 2: it was trained on stories with a token 1 in front of each. When it's done, it writes a 1, to begin the next one. If you believed the file, no story would ever end.

### Step 3. The model

Create `py/model.py`:

<!-- file: py/model.py -->
~~~python
"""A Llama-style model. It doesn't know where earlier keys and values are kept."""
import torch
import torch.nn.functional as F
from gguf import read


def stories(device="cpu"):
    settings, weights = read("models/stories260K.gguf")
    return Model(settings, {name: w.to(device) for name, w in weights.items()})


class Model:
    def __init__(self, settings, weights):
        self.settings, self.w = settings, dict(weights)
        s = {name.removeprefix("llama."): v for name, v in self.settings.items()}
        self.dim, self.layers, self.longest = s["embedding_length"], s["block_count"], s["context_length"]
        self.heads, self.kv_heads = s["attention.head_count"], s["attention.head_count_kv"]
        self.d = self.dim // self.heads
        self.eps = s["attention.layer_norm_rms_epsilon"]
        self.w.setdefault("output.weight", self.w["token_embd.weight"])
        self.device, self.dtype = self.w["output.weight"].device, self.w["output.weight"].dtype
        speed = 10000.0 ** (-torch.arange(0, self.d, 2) / self.d)
        angle = torch.arange(self.longest)[:, None] * speed
        self.turns = torch.stack([angle.cos(), angle.sin()]).to(self.device, self.dtype)

    def norm(self, x, name):
        return x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + self.eps) * self.w[name + ".weight"]

    def times(self, x, name):
        return x @ self.w[name + ".weight"].T

    def turn(self, x, positions):
        """Turn each pair of numbers by an angle that depends on the token's position."""
        cos, sin = self.turns[:, positions, None]
        a, b = x[..., 0::2], x[..., 1::2]
        return torch.stack([a * cos - b * sin, a * sin + b * cos], -1).flatten(-2)

    def __call__(self, tokens, positions, attend):
        """Scores for the token after each of these tokens.

        The tokens are one flat list. attend(layer, q, k, v) gets their queries, keys and
        values, each (tokens, heads, d), and knows which older ones belong to them.
        """
        x = self.w["token_embd.weight"][tokens]
        for layer in range(self.layers):
            at = f"blk.{layer}."
            y = self.norm(x, at + "attn_norm")
            q = self.times(y, at + "attn_q").view(-1, self.heads, self.d)
            k = self.times(y, at + "attn_k").view(-1, self.kv_heads, self.d)
            v = self.times(y, at + "attn_v").view(-1, self.kv_heads, self.d)
            y = attend(layer, self.turn(q, positions), self.turn(k, positions), v)
            x = x + self.times(y.flatten(1), at + "attn_output")
            y = self.norm(x, at + "ffn_norm")
            gate = F.silu(self.times(y, at + "ffn_gate"))
            x = x + self.times(gate * self.times(y, at + "ffn_up"), at + "ffn_down")
        return self.times(self.norm(x, "output_norm"), "output")


def look(q, k, v, allowed):
    """Attention of n queries (..., n, heads, d) on m keys and values (..., m, kv_heads, d).

    allowed (..., 1, n, m) says which query may look at which key, for all heads.
    """
    share = q.shape[-2] // k.shape[-2]  # so many query heads use one head of keys
    q, k, v = (x.transpose(-3, -2) for x in (q, k.repeat_interleave(share, -2), v.repeat_interleave(share, -2)))
    return F.scaled_dot_product_attention(q, k, v, attn_mask=allowed).transpose(-3, -2)
~~~

You know the parts from the deep dive: `norm` is the RMSNorm that you wrote as an operator, and `look` is Part 02's attention with a mask. Two things are new:

- **The model doesn't know where older keys and values are.** It gives each layer's to `attend`, which returns the result. In this module you'll write four different ones, and never touch the model again.
- **The tokens are one flat list**, and `positions` says where each one belongs. Most of the model works on each token alone. Only `attend` has to know which ones belong together. That will let you mix requests in lesson 03.
- **`share`:** 8 query heads, but only 4 heads of keys and values. Two query heads use one. That halves the cache.

### Step 4. Two loops

Create `py/plain.py`:

<!-- file: py/plain.py -->
~~~python
"""One request at a time: the loop that everything later has to agree with."""
import torch
from model import look


class Kept:
    """Keys and values of one request, in tensors that grow."""

    def __init__(self, model):
        empty = torch.zeros(0, model.kv_heads, model.d)
        self.k, self.v = [empty] * model.layers, [empty] * model.layers

    def __call__(self, layer, q, k, v):
        self.k[layer] = torch.cat([self.k[layer], k])
        self.v[layer] = torch.cat([self.v[layer], v])
        new, all_ = len(q), len(self.k[layer])
        allowed = torch.ones(new, all_, dtype=torch.bool).tril(all_ - new)
        return look(q, self.k[layer], self.v[layer], allowed)


def scores_of(model, tokens, kept=None, start=0):
    positions = torch.arange(start, start + len(tokens))
    return model(torch.tensor(tokens), positions, kept or Kept(model))


def forgetful(model, prompt, count):
    """Every step reads everything again."""
    tokens = list(prompt)
    for _ in range(count):
        tokens.append(int(scores_of(model, tokens)[-1].argmax()))
    return tokens[len(prompt):]


def plain(model, prompt, count):
    """Every step reads only the newest token."""
    kept, new, out = Kept(model), list(prompt), []
    for i in range(count):
        scores = scores_of(model, new, kept, start=len(kept.k[0]))
        new = [int(scores[-1].argmax())]
        out += new
    return out
~~~

And something to run and check them, `py/check_plain.py`:

<!-- file: py/check_plain.py -->
~~~python
"""Do both loops write the same, and how sure is each choice? Every request alone."""
import time

import torch
from model import stories
from plain import Kept, forgetful, plain, scores_of
from tokens import Tokenizer

torch.set_grad_enabled(False)
model = stories()
words = Tokenizer(model.settings)
prompt = words.encode("Once upon a time")
print(prompt, "->", words.decode(prompt + plain(model, prompt, 16)))
wrong, apart, sure = 0, [], []
for start in ("Once upon a time", "Tom had a red ball", "The dog", "One day, Lily went to the big"):
    prompt = words.encode(start)
    a, b = forgetful(model, prompt, 100), plain(model, prompt, 100)
    wrong += a != b
    whole, kept = scores_of(model, prompt + a), Kept(model)
    pieces = torch.cat([scores_of(model, [t], kept, i) for i, t in enumerate(prompt + a)])
    apart.append((whole - pieces).abs().max())
    best = whole[len(prompt) - 1:].topk(2).values
    sure += (best[:, 0] - best[:, 1]).tolist()
print(f"{wrong} of 4 stories differ, scores differ by up to {torch.stack(apart).max():.1e}, closest choice {min(sure):.1e}")
prompt = words.encode("Once upon a time")
for loop in (forgetful, plain):
    for count in (100, 400):
        begin = time.perf_counter()
        loop(model, prompt, count)
        print(f"{loop.__name__:10} {count} tokens {time.perf_counter() - begin:6.2f} s")
~~~

<!-- run: .venv/bin/python py/check_plain.py | tee build/plain.txt && grep -q "named Lily. She loved to play" build/plain.txt && grep -q "^0 of 4" build/plain.txt -->

~~~bash
./tools/lab .venv/bin/python py/check_plain.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_plain.py
[1, 403, 407, 261, 378] -> Once upon a time, there was a little girl named Lily. She loved to play
0 of 4 stories differ, scores differ by up to 1.9e-05, closest choice 1.6e-03
forgetful  100 tokens   0.94 s
forgetful  400 tokens   4.22 s
plain      100 tokens   0.31 s
plain      400 tokens   1.43 s
~~~

The first line is the deep dive's: llama.cpp wrote exactly this story from the same file. That's your check from outside, and it covers the reader, the tokens, the angles and the shared heads, all at once.

The third number deserves a moment. The two loops add the same numbers in a different order, so their scores differ a little. They still pick the same tokens, because the best score was always further ahead of the second. "The same tokens" is a good test as long as the closest choice is much larger than the difference.

And the times: for four times the tokens, the loop that forgets needs over seven times as long. It reads about 100 × 100 / 2 tokens in one case, and 400 × 400 / 2 in the other. That would be 16 times as many, but reading them in one go is cheaper than one by one.

### Step 5. What a server would reserve

A server with this loop has to put each request's cache somewhere. Create `py/waste.py`:

<!-- file: py/waste.py -->
~~~python
"""How many requests fit into memory for 16,384 tokens? Depends on what each of them holds."""
import random

ROOM, LONGEST, LIMIT, PAGE = 16384, 2048, 512, 16
rng = random.Random(7)
prompts = [min(LONGEST - LIMIT, 1 + int(rng.lognormvariate(5, 1))) for _ in range(10000)]
answers = [min(LIMIT, 1 + int(rng.lognormvariate(4.5, 0.8))) for _ in prompts]
now = [p + int(rng.random() * a) for p, a in zip(prompts, answers)]  # caught at a random moment
print(f"prompts: half under {sorted(prompts)[5000]}, longest {max(prompts)}")
print(f"answers: half under {sorted(answers)[5000]}, longest {max(answers)}")
print("each request holds             tokens  in use  requests that fit")
for name, held in (
    ("the longest text of the model", [LONGEST for _ in now]),
    ("its prompt and the limit", [p + LIMIT for p in prompts]),
    ("pages of 16 tokens", [-(-n // PAGE) * PAGE for n in now]),
    ("exactly what it has", now),
):
    mean = sum(held) / len(held)
    print(f"{name:30} {mean:6.0f} {sum(now) / sum(held):7.0%} {ROOM / mean:18.0f}")
~~~

<!-- run: python3 py/waste.py -->

~~~bash
python3 py/waste.py
~~~

~~~text
$ python3 py/waste.py
prompts: half under 149, longest 1536
answers: half under 91, longest 512
each request holds             tokens  in use  requests that fit
the longest text of the model    2048     14%                  8
its prompt and the limit          747     40%                 22
pages of 16 tokens                303     98%                 54
exactly what it has               296    100%                 55
~~~

The lengths are made up, but their shape is typical: many short ones, and a few very long. A server that reserves the longest text uses about a seventh of its memory. Reserving each request's own limit is better, and still more than half stays empty, because most answers end long before their limit.

Pages of 16 tokens waste 8 tokens per request on average, half a page. That's the third line, and it's the next lesson.

## Break it

**Lose the position.** After the prompt, count from the start again, which is easy to do when the loop's counter is right there:

<!-- edit: py/plain.py -->
~~~python
        scores = scores_of(model, new, kept, start=len(kept.k[0]))
~~~
~~~python
        scores = scores_of(model, new, kept, start=i)
~~~

<!-- run: .venv/bin/python py/check_plain.py | grep -q "^4 of 4" -->

~~~bash
./tools/lab .venv/bin/python py/check_plain.py | head -2
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_plain.py | head -2
[1, 403, 407, 261, 378] -> Once upon a time, there was a little girl named Lily. She loved to play
4 of 4 stories differ, scores differ by up to 1.9e-05, closest choice 1.6e-03
~~~

It's still English, and nothing complains. Someone who tries it by hand would call this a weak model, and not a bug in the loop. Only the comparison with the loop that forgets everything shows that this isn't what the model wanted to say. Put it back:

<!-- edit: py/plain.py -->
~~~python
        scores = scores_of(model, new, kept, start=i)
~~~
~~~python
        scores = scores_of(model, new, kept, start=len(kept.k[0]))
~~~

<!-- run: .venv/bin/python py/check_plain.py | grep -q "^0 of 4" -->

## Check it

Your model tells the same story as llama.cpp, and both loops agree on four stories.

**Explain it:** Why can old keys and values be kept, but not the scores? How many bytes does one token need in this model, and how many in one that you'd like to run? Why do the two loops' scores differ at all, and when would that change a token? Why does a server that reserves the longest text waste so much?

**Read.** The [GGUF format's description](https://github.com/ggml-org/ggml/blob/master/docs/gguf.md), the part "File Structure". Compare it with your reader: what does the reader ignore, and which types of weights couldn't it read?

Next: give each request its memory in small pieces, and only when it needs them.
