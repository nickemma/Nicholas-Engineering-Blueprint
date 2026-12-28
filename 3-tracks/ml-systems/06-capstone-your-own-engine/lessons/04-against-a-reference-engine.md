# 04 Against a reference engine, and the report

## The problem

"It runs well on my machine" is what everybody says of their own engine. There are engines that thousands of people have made faster for years, and they speak the same format as yours. So the same clients can ask both, and there's nowhere to hide.

You'll lose. The question is by how much, and whether you can say why. A number without a reason is a complaint, and a reason without a number is a guess.

## The mental model

- **First the same words, then the speed.** Two servers that write different things have done different work. Comparing their speed means nothing.
- **The same rules for both.** The same prompts, the same limits, the same number of threads. If one remembers prompts and the other doesn't, switch it off, or say so.
- **Three things can hold up a step:** the arithmetic, reading the weights from memory, and *calling*: Python and PyTorch need a few millionths of a second for each operation, before it does anything. The first two grow with the model. The third doesn't care whether an operation adds four numbers or four million.
- **A crowd that waits is a kind crowd.** Here each person asks again only after the last answer has come. A slow server gets fewer requests that way, and looks better than it is. It's fine for comparing two servers, and too friendly for finding out how many customers one can take. [Core 02](../../../../2-core/02-python-runtime-and-honest-measurement/README.md) has the other kind.

## The pattern

Predict, measure, and explain the largest gap with a second measurement that could have proved you wrong.

## Build it

### Step 1. A crowd with a stopwatch

Both servers get their prompts as text, because on the T4 they'll have other tokens. Create `py/texts.py`, which turns module 05's stories into texts:

<!-- file: py/texts.py -->
~~~python
"""The stories as text: prompts for servers with other tokens."""
import json

from gguf import read
from tokens import Tokenizer

words = Tokenizer(read("models/stories260K.gguf")[0])
texts = [words.decode(story) for story in json.load(open("build/stories.json"))]
texts = [text for text in texts if len(text) > 400]
json.dump(texts, open("build/texts.json", "w"))
print(len(texts), "texts, the first:", texts[0][:70])
~~~

Then `py/fire.py`. It needs nothing but Python's own library:

<!-- file: py/fire.py -->
~~~python
"""Some people ask again and again. How long do they wait? Works with any server of OpenAI's format.

usage: fire.py PORT PEOPLE REQUESTS [--save FILE] [--model NAME]
"""
import argparse
import json
import random
import statistics
import threading
import time

from client import ask

options = argparse.ArgumentParser()
options.add_argument("port", type=int)
options.add_argument("people", type=int)
options.add_argument("requests", type=int)
options.add_argument("--save")
options.add_argument("--model", default="engine")
asked = options.parse_args()

rng, texts = random.Random(11), json.load(open("build/texts.json"))
orders = [{"model": asked.model, "prompt": texts[i % len(texts)][:rng.choice((20, 100, 250, 400))].rstrip(), "max_tokens": rng.choice((16, 50, 120)),
           "temperature": 0, "stream": True, "stream_options": {"include_usage": True}} for i in range(asked.requests)]
results, next_one, lock = [None] * len(orders), iter(range(len(orders))), threading.Lock()


def person():
    while True:
        with lock:
            i = next(next_one, None)
        if i is None:
            return
        begin = time.perf_counter()
        answer = ask(asked.port, orders[i])
        results[i] = begin, time.perf_counter(), answer


begin = time.perf_counter()
crowd = [threading.Thread(target=person) for _ in range(asked.people)]
for t in crowd:
    t.start()
for t in crowd:
    t.join()
seconds = time.perf_counter() - begin
good = [(b, a) for b, _, a in results if a.done and a.times]
first = sorted((a.times[0] - b) * 1e3 for b, a in good)
gaps = sorted((y - x) * 1e3 for _, a in good for x, y in zip(a.times, a.times[1:]))
written = sum(a.usage["completion_tokens"] for _, a in good)


def at(numbers, share):
    return numbers[min(len(numbers) - 1, int(share * len(numbers)))]


print(f"{asked.people:4} people: {len(good)} of {len(orders)} answered, {written / seconds:6.0f} tokens/s,"
      f" first token {statistics.median(first):5.0f} ms (p95 {at(first, 0.95):5.0f}),"
      f" between two {statistics.median(gaps):5.1f} ms (p99 {at(gaps, 0.99):5.0f})")
if asked.save:
    with open(asked.save, "w") as file:
        json.dump([a.text for _, _, a in results], file)
~~~

And `py/compare.py`:

<!-- file: py/compare.py -->
~~~python
"""Do two servers write the same? usage: compare.py OURS.json THEIRS.json"""
import json
import sys

ours, theirs = (json.load(open(name)) for name in sys.argv[1:3])
same = 0
for i, (a, b) in enumerate(zip(ours, theirs)):
    if a == b:
        same += 1
    else:
        at = next((n for n, (x, y) in enumerate(zip(a, b)) if x != y), min(len(a), len(b)))
        print(f"  request {i}, after {at} letters: {a[at:at + 40]!r} and {b[at:at + 40]!r}")
print(f"{same} of {len(ours)} answers are the same")
~~~

<!-- run: .venv/bin/python py/texts.py -->

~~~bash
./tools/lab .venv/bin/python py/texts.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/texts.py
256 texts, the first: One day, a very small stuck in a rock. The sun was shining and sky. Th
~~~

### Step 2. Against llama.cpp

llama.cpp has a server, and it reads the same file with the same 292,800 weights. Your server runs in one terminal, and the other one in a second. Both get two threads, and may have 32 requests at once:

~~~bash
./tools/serve .venv/bin/python py/serve.py --host 0.0.0.0 --line 200
~~~

~~~bash
docker run --rm -p 127.0.0.1:8081:8080 -v "$PWD/models:/models:ro" ghcr.io/ggml-org/llama.cpp:server \
    -m /models/stories260K.gguf -c 16384 -np 32 -t 2 --no-cache-prompt
~~~

`--no-cache-prompt` is part of the rules. Without it, llama.cpp remembers prompts, and your server doesn't.

First the words:

~~~bash
python3 py/fire.py 8080 1 200 --save build/ours-1.json > build/ours.txt
python3 py/fire.py 8080 16 200 --save build/ours-16.json >> build/ours.txt
python3 py/fire.py 8081 1 200 --save build/theirs-1.json > build/theirs.txt
python3 py/compare.py build/ours-1.json build/ours-16.json
python3 py/compare.py build/ours-1.json build/theirs-1.json
~~~

~~~text
$ python3 py/compare.py build/ours-1.json build/ours-16.json
200 of 200 answers are the same
$ python3 py/compare.py build/ours-1.json build/theirs-1.json
  request 0, after 201 letters: '' and ' Once upon a time, there was a little gi'
  request 23, after 43 letters: 'said, "Mommy, can I play with your toys?' and 'took a bite of her favorite toys. Her mo'
  request 37, after 14 letters: 'so happy and said, "Thank you, Lucy!"\nLu' and 'very happy and said, "Thank you, Lucy!"\n'
  request 45, after 21 letters: 'went to the park to play with her friend' and 'saw a big, shiny car. She wanted to show'
  request 54, after 168 letters: '' and ' Once upon a time, there was a little gi'
  request 66, after 61 letters: '' and ' Once upon a time, there was a little gi'
  request 80, after 158 letters: '' and ' Once upon a time, there was a little gi'
  request 110, after 40 letters: '' and ' Once'
  request 112, after 130 letters: '' and ' Once upon a time, there was a little gi'
  request 122, after 236 letters: '' and ' Once upon a time, there was a little gi'
  request 148, after 109 letters: '' and ' Once upon'
  request 150, after 202 letters: '' and ' Once upon a time, there was a little gi'
  request 168, after 157 letters: 'I want to play with you, Sammy." Sammy s' and 'Yes, I can help you." Sammy was happy to'
  request 172, after 208 letters: '' and ' Once upon a time, there was a little gi'
  request 175, after 152 letters: '' and ' Once upon a time, there was a little gi'
  request 195, after 109 letters: 'it on his head and started to cry. He pu' and 'the tree in the tree and started to cry.'
184 of 200 answers are the same
~~~

Yours writes the same alone and in a crowd. Against llama.cpp there are two kinds of differences:

- **Yours has ended, and llama.cpp goes on** with "Once upon a time". The file says that token 2 ends a text, and llama.cpp believes it. The model never learned that, and starts the next story with token 1. That's why module 05 stops there.
- **Another word in the middle.** That needs a reason. The weights are the same, and both take the best token.

llama.cpp keeps keys and values in float16 unless you say otherwise, to save memory. Yours keeps them in float32. If that's the reason, the second kind has to disappear with `-ctk f32 -ctv f32 -fa off` at the end of its command:

~~~bash
python3 py/fire.py 8081 1 200 --save build/theirs-f32.json > build/theirs.txt
python3 py/compare.py build/ours-1.json build/theirs-f32.json
~~~

~~~text
$ python3 py/compare.py build/ours-1.json build/theirs-f32.json
  request 0, after 201 letters: '' and ' Once upon a time, there was a little gi'
  request 54, after 168 letters: '' and ' Once upon a time, there was a little gi'
  request 66, after 61 letters: '' and ' Once upon a time, there was a little gi'
  request 80, after 158 letters: '' and ' Once upon a time, there was a little gi'
  request 110, after 40 letters: '' and ' Once'
  request 112, after 130 letters: '' and ' Once upon a time, there was a little gi'
  request 122, after 236 letters: '' and ' Once upon a time, there was a little gi'
  request 148, after 109 letters: '' and ' Once upon'
  request 150, after 202 letters: '' and ' Once upon a time, there was a little gi'
  request 172, after 208 letters: '' and ' Once upon a time, there was a little gi'
  request 175, after 152 letters: '' and ' Once upon a time, there was a little gi'
189 of 200 answers are the same
~~~

Only the endings are left. Two engines without a line of code in common write the same 200 texts, letter by letter, up to where yours stops. Now you may talk about speed.

Your guess, before you look: how many times faster is llama.cpp with one person, and how many times with 16?

~~~bash
for n in 1 4 16; do python3 py/fire.py 8080 $n 200; done
for n in 1 4 16; do python3 py/fire.py 8081 $n 200; done
~~~

~~~text
$ for n in 1 4 16; do python3 py/fire.py 8080 $n 200; done
   1 people: 200 of 200 answered,    349 tokens/s, first token     8 ms (p95    30), between two   2.6 ms (p99     4)
   4 people: 200 of 200 answered,    682 tokens/s, first token    18 ms (p95    61), between two   4.9 ms (p99    17)
  16 people: 200 of 200 answered,    527 tokens/s, first token   127 ms (p95   305), between two  25.0 ms (p99    62)
$ for n in 1 4 16; do python3 py/fire.py 8081 $n 200; done
   1 people: 200 of 200 answered,   1650 tokens/s, first token     5 ms (p95     9), between two   0.5 ms (p99     1)
   4 people: 200 of 200 answered,   1691 tokens/s, first token     9 ms (p95    17), between two   2.1 ms (p99     8)
  16 people: 200 of 200 answered,   1779 tokens/s, first token    24 ms (p95    44), between two   7.8 ms (p99    21)
~~~

> We took every timing in this lesson twice, on a laptop that runs the clients, too. Most rows came within 15% of each other, and a few moved by about a quarter. This is the second run. Trust the big gaps, and not the last digits.

llama.cpp writes 4.7 times as fast for one person, and 3.4 times for 16. Something else is odd: with 16 people, your server writes *less* in total than with 4. That's what batches are supposed to prevent.

### Step 3. Real weights

Before you look for the reason, get a second model. With only one, you can't tell what grows with the size and what doesn't. Create `py/hf.py`, which reads a model as Hugging Face keeps it:

<!-- file: py/hf.py -->
~~~python
"""Read a model as Hugging Face keeps it: config.json, tokenizer.json and *.safetensors."""
import json
import struct
from pathlib import Path

import torch
from model import Model

KINDS = {"F32": torch.float32, "F16": torch.float16, "BF16": torch.bfloat16}
NAMES = {"self_attn.q_proj": "attn_q", "self_attn.k_proj": "attn_k", "self_attn.v_proj": "attn_v", "self_attn.o_proj": "attn_output",
         "mlp.gate_proj": "ffn_gate", "mlp.up_proj": "ffn_up", "mlp.down_proj": "ffn_down",
         "input_layernorm": "attn_norm", "post_attention_layernorm": "ffn_norm"}


def tensors(path):
    """The file is a length, a JSON header with that length, and the numbers of all tensors."""
    with open(path, "rb") as file:
        size, = struct.unpack("<Q", file.read(8))
        header = json.loads(file.read(size))
    numbers = torch.from_file(str(path), size=path.stat().st_size, dtype=torch.uint8)[8 + size:]
    for name, about in header.items():
        if name != "__metadata__":
            begin, end = about["data_offsets"]
            # A copy, because a tensor may begin at an odd address.
            yield name, numbers[begin:end].clone().view(KINDS[about["dtype"]]).view(about["shape"])


def in_pairs(w, heads):
    """Our model turns neighbours: 0 with 1, 2 with 3. Hugging Face's turns 0 with d/2, so its rows are in another order."""
    rows, columns = w.shape
    return w.view(heads, 2, rows // heads // 2, columns).transpose(1, 2).reshape(rows, columns)


def rename(name):
    if not name.startswith("model.layers."):
        return {"model.embed_tokens.weight": "token_embd.weight", "model.norm.weight": "output_norm.weight", "lm_head.weight": "output.weight"}[name]
    _, _, layer, *part, _ = name.split(".")
    return f"blk.{layer}.{NAMES['.'.join(part)]}.weight"


def load(folder, device="cpu", dtype=torch.float32):
    folder, w = Path(folder), {}
    config, words = (json.loads((folder / f"{name}.json").read_text()) for name in ("config", "tokenizer"))
    rope = config.get("rope_theta") or config["rope_parameters"]["rope_theta"]
    if config["model_type"] != "llama" or rope != 10000 or config.get("rope_scaling") or config.get("attention_bias"):
        raise ValueError(f"{folder}: this loader only knows the first Llama models")
    heads, kv_heads = config["num_attention_heads"], config["num_key_value_heads"]
    for path in sorted(folder.glob("*.safetensors")):
        for name, tensor in tensors(path):
            name = rename(name)
            if name.endswith(("attn_q.weight", "attn_k.weight")):
                tensor = in_pairs(tensor, heads if "attn_q" in name else kv_heads)
            w[name] = tensor.to(device, dtype)
    vocabulary = words["model"]["vocab"]
    pieces, scores = [""] * len(vocabulary), [float("-inf")] * len(vocabulary)
    special = {token["content"] for token in words["added_tokens"] if token["special"]}
    for piece, i in vocabulary.items():
        pieces[i] = "" if piece in special else piece  # so that nobody can write </s> into a prompt
    for rank, pair in enumerate(words["model"]["merges"]):  # the pairs to join, the most important first
        i = vocabulary[pair.replace(" ", "") if isinstance(pair, str) else "".join(pair)]
        scores[i] = max(scores[i], -rank)
    return Model({"llama.embedding_length": config["hidden_size"], "llama.block_count": config["num_hidden_layers"],
                  "llama.context_length": config["max_position_embeddings"], "llama.attention.head_count": heads,
                  "llama.attention.head_count_kv": kv_heads, "llama.attention.layer_norm_rms_epsilon": config["rms_norm_eps"],
                  "tokenizer.ggml.tokens": pieces, "tokenizer.ggml.bos_token_id": config["bos_token_id"],
                  "tokenizer.ggml.scores": scores}, w), config["eos_token_id"]
~~~

- A `.safetensors` file is as simple as a file can be: a length, a JSON text of that length, and then all numbers in a row. The JSON says where each tensor begins and ends.
- `in_pairs` is the trap. Position is put into queries and keys by turning pairs of numbers, and there are two traditions of which numbers make a pair. The weights fit one of them. Nothing in the file says which.
- The tokenizer's list has special pieces, such as `</s>`. If someone wrote these four letters into a prompt and you turned them into token 2, your customers could end each other's texts. So they get an empty name here, and nobody can write them.

You need to know that `hf.py` is right before you give it 1.1 billion weights. So write the small model in that format, and read it back:

<!-- file: py/check_hf.py -->
~~~python
"""Write the small model in Hugging Face's format, read it back, and compare."""
import json
import struct
import sys
import tempfile
from pathlib import Path

import torch
from hf import NAMES, load
from model import stories
from plain import plain, scores_of
from tokens import Tokenizer

torch.set_grad_enabled(False)
model = stories()
words, s = Tokenizer(model.settings), model.settings
theirs = {ours: name for name, ours in NAMES.items()} | {"token_embd": "model.embed_tokens", "output_norm": "model.norm", "output": "lm_head"}


def halves(w, heads):
    """The other way round than in hf.py: first the even rows of each head, then the odd ones."""
    return torch.cat([torch.cat([head[0::2], head[1::2]]) for head in w.chunk(heads)])


def write(folder):
    header, data = {"__metadata__": {"format": "pt"}}, b""
    for name, w in model.w.items():
        part = name.removesuffix(".weight").split(".")
        if part[-1] in ("attn_q", "attn_k"):
            w = halves(w, model.heads if part[-1] == "attn_q" else model.kv_heads)
        full = f"model.layers.{part[1]}.{theirs[part[2]]}.weight" if part[0] == "blk" else theirs[part[0]] + ".weight"
        raw = w.contiguous().numpy().tobytes()
        header[full] = {"dtype": "F32", "shape": list(w.shape), "data_offsets": [len(data), len(data) + len(raw)]}
        data += raw
    text = json.dumps(header).encode()
    (folder / "model.safetensors").write_bytes(struct.pack("<Q", len(text)) + text + data)
    (folder / "config.json").write_text(json.dumps({
        "model_type": "llama", "hidden_size": model.dim, "num_hidden_layers": model.layers, "num_attention_heads": model.heads,
        "num_key_value_heads": model.kv_heads, "max_position_embeddings": model.longest, "rms_norm_eps": model.eps,
        "rope_theta": 10000.0, "bos_token_id": 1, "eos_token_id": 2}))
    joined = sorted((p for p in words.pieces[259:] if len(p) > 1), key=lambda p: -words.scores[words.number[p]])
    (folder / "tokenizer.json").write_text(json.dumps({
        "model": {"vocab": words.number, "merges": [f"{p[0]} {p[1:]}" for p in joined]},
        "added_tokens": [{"content": words.pieces[i], "special": True} for i in range(3)]}))


with tempfile.TemporaryDirectory() as folder:
    write(Path(folder))
    back, last = load(folder)
prompt = words.encode("Once upon a time")
apart = (scores_of(model, prompt) - scores_of(back, prompt)).abs().max()
same = plain(model, prompt, 100) == plain(back, prompt, 100)
texts = [words.decode(t[:200]) for t in json.load(open("build/stories.json"))[:20]] + ["  two  spaces\n", "Zoë"]
again = Tokenizer(back.settings)
wrong = sum(words.encode(t) != again.encode(t) for t in texts)
sneaky = again.last in again.encode("</s><s>")[1:] or last in again.encode("</s>")
print(f"{len(back.w)} tensors, scores differ by {apart:.1e}, {'the same' if same else 'another'} story, {wrong} of {len(texts)} texts get other tokens")
sys.exit(not (apart < 1e-5 and same and last == 2 and not wrong and not sneaky))
~~~

`halves` is written in another way than `in_pairs`, on purpose. If both used the same function, a mistake in it would cancel itself out.

<!-- run: .venv/bin/python py/check_hf.py -->

~~~bash
./tools/lab .venv/bin/python py/check_hf.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_hf.py
48 tensors, scores differ by 0.0e+00, the same story, 0 of 22 texts get other tokens
~~~

That still isn't proof. You wrote both sides, so both could follow the wrong tradition. The proof is a file from somebody else. This model has 15 million weights, 30 MB, an MIT licence, and Llama's own list of 32,000 tokens:

<!-- run: mkdir -p models/stories15M && for f in config.json tokenizer.json model.safetensors; do curl -fsSL --retry 5 --retry-all-errors -o models/stories15M/$f https://huggingface.co/nickypro/tinyllama-15M/resolve/a97e01fa7d54c088df9dc1b53d581a863ce08cd6/$f || exit 1; done; echo "b9e8d4614e24c89e99502000294af0aab73e9266029357377578e0a504b7f8d9  models/stories15M/model.safetensors" | sha256sum -c -->

~~~bash
mkdir -p models/stories15M
for f in config.json tokenizer.json model.safetensors; do
    curl -fL -o models/stories15M/$f https://huggingface.co/nickypro/tinyllama-15M/resolve/a97e01fa7d54c088df9dc1b53d581a863ce08cd6/$f
done
echo "b9e8d4614e24c89e99502000294af0aab73e9266029357377578e0a504b7f8d9  models/stories15M/model.safetensors" | sha256sum -c
~~~

Let the server take a folder. These are the changes to `py/serve.py`:

<!-- edit: py/serve.py -->
~~~python
[--threads 2]"""
~~~
~~~python
[--threads 2] [--model FOLDER]"""
~~~

<!-- edit: py/serve.py -->
~~~python
import torch
from desk import Desk, Served
from door import Door
from model import stories
from pages import Pool
~~~
~~~python
import torch
from batch import Many
from desk import Desk, Served
from door import Door
from hf import load
from model import stories
from paged import InPlace
from pages import Pool
~~~

<!-- edit: py/serve.py -->
~~~python
    options.add_argument("--host", default="127.0.0.1")
~~~
~~~python
    options.add_argument("--host", default="127.0.0.1")
    options.add_argument("--model", help="a folder in Hugging Face's format, instead of the small model")
~~~

<!-- edit: py/serve.py -->
~~~python
def main():
~~~
~~~python
def choose(asked):
    """The model, its tokens, and the way it looks at keys: on the GPU if there is one."""
    if not asked.model:
        model = stories()
        return model, Tokenizer(model.settings), Many
    gpu = torch.cuda.is_available()
    model, last = load(asked.model, "cuda" if gpu else "cpu", torch.float16 if gpu else torch.float32)
    words = Tokenizer(model.settings)
    words.last = last
    return model, words, InPlace if gpu else Many


def main():
~~~

<!-- edit: py/serve.py -->
~~~python
    model = stories()
    words = Tokenizer(model.settings)
    pool = Pool(model, asked.pages)
    engine = Served(model, pool, last=words.last, budget=asked.budget, most=asked.most)
~~~
~~~python
    model, words, attention = choose(asked)
    pool = Pool(model, asked.pages)
    engine = Served(model, pool, last=words.last, budget=asked.budget, most=asked.most, attention=attention)
~~~

On the GPU, `InPlace` is your kernel from module 05, which reads the pages where they are.

Create `py/say.py`, to see what a model has to say without a server:

<!-- file: py/say.py -->
~~~python
"""What does a model say? usage: say.py MODEL-FOLDER PROMPT"""
import sys

import torch
from hf import load
from plain import plain
from tokens import Tokenizer

torch.set_grad_enabled(False)
model, last = load(sys.argv[1])
words = Tokenizer(model.settings)
words.last = last
prompt = words.encode(sys.argv[2])
print(words.decode(prompt + plain(model, prompt, 60)))
~~~

<!-- run: .venv/bin/python py/say.py models/stories15M "Lily had a red ball." | grep "She liked to play with it in the park" -->

~~~bash
./tools/lab .venv/bin/python py/say.py models/stories15M "Lily had a red ball."
~~~

~~~text
$ ./tools/lab .venv/bin/python py/say.py models/stories15M "Lily had a red ball."
Lily had a red ball. She liked to play with it in the park. She threw it and caught it and rolled it. She was happy.
One day, a big boy came to the park. He saw Lily's red ball and wanted it. He said, "Give me your ball. It is
~~~

### Step 4. Where a step goes

A step can be held up by arithmetic, by memory, or by calling. Create `py/where.py`, which measures all three:

<!-- file: py/where.py -->
~~~python
"""Where does a step of the engine go? usage: where.py [MODEL-FOLDER]"""
import statistics
import sys
import time

import torch
from batch import Many
from hf import load
from model import stories
from paged import InPlace
from pages import Pool, Table
from torch.utils._python_dispatch import TorchDispatchMode

torch.set_grad_enabled(False)
torch.set_num_threads(2)
gpu = torch.cuda.is_available() and len(sys.argv) > 1
place = {"device": "cuda", "dtype": torch.float16} if gpu else {"device": "cpu", "dtype": torch.float32}
model = load(sys.argv[1], **place)[0] if len(sys.argv) > 1 else stories()
attention = InPlace if gpu else Many
sums = 2 * sum(w.numel() for name, w in model.w.items() if w.dim() == 2 and name != "token_embd.weight")


class Count(TorchDispatchMode):
    """Every operation of PyTorch comes by here."""
    seen = 0

    def __torch_dispatch__(self, func, types, args=(), kwargs=None):
        self.seen += 1
        return func(*args, **(kwargs or {}))


def fastest(call, runs=20):
    took = []
    for _ in range(runs):
        begin = time.perf_counter()
        call()
        if gpu:
            torch.cuda.synchronize()  # PyTorch doesn't wait for a GPU
        took.append(time.perf_counter() - begin)
    return min(took)


side = 4000 if gpu else 1000
square, long = torch.randn(side, side, **place), torch.ones(50_000_000, **place)
speed, reading = 2 * side ** 3 / fastest(lambda: square @ square), long.nbytes / fastest(long.sum)
size = sum(w.numel() * w.element_size() for name, w in model.w.items() if name != "token_embd.weight")
print(f"this {'GPU' if gpu else 'CPU'} does {speed / 1e9:.0f} GFLOP/s and reads {reading / 1e9:.0f} GB/s: {size / reading * 1e3:.2f} ms for {size / 1e6:.0f} MB of weights")
print("requests   operations   one step   per token   its sums alone")
for requests in (1, 4, 16, 32):
    pool = Pool(model, requests * 8)
    tables = [Table(pool) for _ in range(requests)]
    for table in tables:
        table.grow(100)
    tokens, positions = (torch.full((requests,), n, device=model.device) for n in (0, 99))

    def step():
        model(tokens, positions, attention(tables, [1] * requests)).cpu()

    with Count() as count:
        step()
    took = []
    for _ in range(200):
        begin = time.perf_counter()
        step()
        took.append((time.perf_counter() - begin) * 1e3)
    ms = statistics.median(took)
    print(f"{requests:8} {count.seen:12} {ms:7.2f} ms {ms / requests:8.2f} ms {sums * requests / speed * 1e3:10.3f} ms")
~~~

`TorchDispatchMode` is PyTorch's own hook: each operation passes through it on its way to the CPU or GPU. Here it only counts.

~~~bash
./tools/lab .venv/bin/python py/where.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/where.py
this CPU does 141 GFLOP/s and reads 18 GB/s: 0.06 ms for 1 MB of weights
requests   operations   one step   per token   its sums alone
       1          480    1.91 ms     1.91 ms      0.004 ms
       4          526    2.73 ms     0.68 ms      0.015 ms
      16          778    4.27 ms     0.27 ms      0.059 ms
      32         1114    6.71 ms     0.21 ms      0.118 ms
~~~

<!-- run: .venv/bin/python py/where.py | grep -E "^ +1 +4[0-9][0-9] " -->

Look at the first row. The sums of a step need 0.004 ms and reading the weights 0.06 ms. The step takes 1.91 ms. The rest, 97 parts of 100, is 480 calls at about 4 millionths of a second each. llama.cpp doesn't have that cost: it's C++, works out once which operations a step has, and uses that list again. Nothing in your kernels would help here.

It's also why batches pay so well. 32 requests need only 2.3 times as many calls as one, so a token costs a ninth.


~~~bash
./tools/lab .venv/bin/python py/where.py models/stories15M
~~~

~~~text
$ ./tools/lab .venv/bin/python py/where.py models/stories15M
this CPU does 138 GFLOP/s and reads 17 GB/s: 3.64 ms for 61 MB of weights
requests   operations   one step   per token   its sums alone
       1          568    9.79 ms     9.79 ms      0.220 ms
       4          611   19.01 ms     4.75 ms      0.879 ms
      16          863   31.53 ms     1.97 ms      3.514 ms
      32         1199   52.55 ms     1.64 ms      7.028 ms
~~~

This model is over 50 times as large, and a step takes only five times as long. Reading the weights needs at least 3.6 of the 9.8 ms, and calls are a good part of the rest. With every step up in size, the calls matter less. So on a model of 1.1 billion weights, will they matter at all? Keep the question for Step 6.

### Step 5. Take back what you can

One thing in your table doesn't fit. According to `where.py`, a step for 16 people takes about 4 ms. In the server, 16 people wait over 20 ms for each token. Start your server again, and look at one crowd only:

~~~bash
python3 py/fire.py 8080 16 200
curl -s localhost:8080/stats | python3 -c 'import json, sys; s = json.load(sys.stdin); print(round(s["busy_s"] / s["steps"] * 1e3), "ms and", round(s["tokens_read"] / s["steps"]), "tokens a step")'
~~~

~~~text
$ python3 py/fire.py 8080 16 200
  16 people: 200 of 200 answered,    584 tokens/s, first token   115 ms (p95   309), between two  21.5 ms (p99    51)
$ curl -s localhost:8080/stats | python3 -c 'import json, sys; s = json.load(sys.stdin); print(round(s["busy_s"] / s["steps"] * 1e3), "ms and", round(s["tokens_read"] / s["steps"]), "tokens a step")'
23 ms and 32 tokens a step
~~~

The engine is busy for 23 ms in each step. So the time goes into the steps themselves, and not between them.

An obvious suspect is Python. It lets only one thread run at a time, and here are 16 for the clients and one for the engine. If that's it, the same requests have to be fast without a server. That's an experiment that can prove you wrong, so do it before you change anything.

The numbers have a second clue. A step reads 32 tokens on average, and not 16, because while most requests write, somebody is reading a prompt. How does module 05's `Many` lay them out? Each request gets a row, and all rows are as wide as the widest. If one request reads 49 tokens and 15 write one each, that's 16 × 49 = 784 places for 64 tokens.

Create `py/apart.py`. It makes groups: all who bring the same number of tokens go together. So those who write share one pass, and nobody is filled up:

<!-- file: py/apart.py -->
~~~python
"""Attention that doesn't fill up: those who write share one pass, and each one who reads gets its own."""
import torch
from model import look


class Apart:
    """Does what Many does. Requests with the same number of new tokens go together."""

    def __init__(self, tables, news):
        self.pool, self.groups = tables[0].pool, []
        slots, starts, at = [t.slots() for t in tables], [], 0
        for new in news:
            starts.append(at)
            at += new
        self.written = torch.cat([s[-n:] for s, n in zip(slots, news)])
        for new in sorted(set(news)):
            members = [i for i, n in enumerate(news) if n == new]
            longest = max(tables[i].length for i in members)
            keys = torch.zeros(len(members), longest, dtype=torch.long)
            allowed = torch.zeros(len(members), 1, new, longest, dtype=torch.bool)
            for row, i in enumerate(members):
                length = tables[i].length
                keys[row, :length] = slots[i]
                allowed[row, 0, :, :length] = torch.ones(new, length, dtype=torch.bool).tril(length - new)
            places = torch.cat([torch.arange(starts[i], starts[i] + new) for i in members])
            self.groups.append((places, keys, allowed))

    def __call__(self, layer, q, k, v):
        all_k, all_v = self.pool.k[layer], self.pool.v[layer]
        all_k[self.written], all_v[self.written] = k, v
        out = torch.empty_like(q)
        for places, keys, allowed in self.groups:
            mine = q[places].view(len(keys), -1, *q.shape[1:])
            out[places] = look(mine, all_k[keys], all_v[keys], allowed).flatten(0, 1)
        return out
~~~

And the experiment, `py/crowd.py`. It also counts **page faults**: each is a moment when the program touches memory that the kernel hasn't given it yet.

<!-- file: py/crowd.py -->
~~~python
"""The requests of fire.py's 16 people, without a server and without threads. usage: crowd.py Many|Apart"""
import json
import random
import resource
import sys
import time

import torch
from apart import Apart
from batch import Many
from engine import Engine, Request
from model import stories
from pages import Pool
from tokens import Tokenizer

torch.set_grad_enabled(False)
torch.set_num_threads(2)
way = {"Many": Many, "Apart": Apart}[sys.argv[1]]
model, rng, real, places = stories(), random.Random(11), 0, 0
words, texts = Tokenizer(model.settings), json.load(open("build/texts.json"))


class Watched(way):
    def __init__(self, tables, news):
        global real, places
        real += sum(news)
        places += len(news) * max(news) if way is Many else sum(news)
        super().__init__(tables, news)


engine = Engine(model, Pool(model, 512), last=words.last, most=16, attention=Watched)
load = [Request(words.encode(texts[i % len(texts)][:rng.choice((20, 100, 250, 400))].rstrip()), rng.choice((16, 50, 120))) for i in range(200)]
for request in load:
    engine.add(request)
faults, begin = resource.getrusage(resource.RUSAGE_SELF).ru_minflt, time.perf_counter()
engine.run()
seconds, faults = time.perf_counter() - begin, resource.getrusage(resource.RUSAGE_SELF).ru_minflt - faults
print(f"{way.__name__:5} {seconds / engine.steps * 1e3:5.1f} ms a step, {sum(len(r.out) for r in load) / seconds:5.0f} tokens/s,"
      f" {places / real:.1f} places for each token, {faults // engine.steps:5} page faults a step")
with open(f"build/crowd-{way.__name__}.json", "w") as file:
    json.dump([r.out for r in load], file)
~~~

Run each way in a process of its own. Then do it again with two settings for `malloc`, which you'll understand in a moment:

<!-- run: .venv/bin/python py/crowd.py Many && .venv/bin/python py/crowd.py Apart && python3 py/compare.py build/crowd-Many.json build/crowd-Apart.json | grep -q "200 of 200" -->

~~~bash
for way in Many Apart; do ./tools/lab .venv/bin/python py/crowd.py $way; done
keep="env MALLOC_MMAP_THRESHOLD_=33554432 MALLOC_TRIM_THRESHOLD_=1000000000"
for way in Many Apart; do ./tools/lab $keep .venv/bin/python py/crowd.py $way; done
python3 py/compare.py build/crowd-Many.json build/crowd-Apart.json
~~~

~~~text
$ for way in Many Apart; do ./tools/lab .venv/bin/python py/crowd.py $way; done
Many   16.9 ms a step,   818 tokens/s, 8.3 places for each token,  2898 page faults a step
Apart  11.2 ms a step,  1230 tokens/s, 1.0 places for each token,  2484 page faults a step
$ keep="env MALLOC_MMAP_THRESHOLD_=33554432 MALLOC_TRIM_THRESHOLD_=1000000000"
$ for way in Many Apart; do ./tools/lab $keep .venv/bin/python py/crowd.py $way; done
Many   11.4 ms a step,  1209 tokens/s, 8.3 places for each token,     1 page faults a step
Apart   6.6 ms a step,  2081 tokens/s, 1.0 places for each token,     1 page faults a step
$ python3 py/compare.py build/crowd-Many.json build/crowd-Apart.json
200 of 200 answers are the same
~~~

Read the first row first. Without a server and without threads, a step still takes 17 of the 23 ms. So the threads cost something, but they're not the big thing. The suspect was innocent, mostly.

- **Filling up** made 8.3 places for each real token. Without it, a step takes 6 ms less.
- **Page faults** were the other big thing, and nobody had suspected them. Each step makes a few big tensors and lets them go. `malloc` gives large blocks straight back to the kernel, and in the next step asks for them again. The kernel hands them out in pages of 4 KiB, each filled with zeros first, and each a trip into the kernel. The two settings say: keep what you have. That's another 5 ms.

The answers are the same with both batches. Nothing about the arithmetic has changed.

When we wrote this lesson, we first ran both ways in one process, `Many` and then `Apart`, and got 2.6 times the speed. It was wrong. The first run paid for the page faults, and the second one had a warm `malloc`. A measurement that says what you hoped for deserves the same doubt as one that doesn't.

Use both in the server. In `py/serve.py`:

<!-- edit: py/serve.py -->
~~~python
from batch import Many
from desk
~~~
~~~python
from apart import Apart
from desk
~~~

<!-- edit: py/serve.py -->
~~~python
        return model, Tokenizer(model.settings), Many
~~~
~~~python
        return model, Tokenizer(model.settings), Apart
~~~

<!-- edit: py/serve.py -->
~~~python
    return model, words, InPlace if gpu else Many
~~~
~~~python
    return model, words, InPlace if gpu else Apart
~~~

And in `tools/serve`, because `malloc` reads its settings when a process starts:

<!-- edit: tools/serve -->
~~~sh
-e HOME=/tmp -p 127.0.0.1:8080:8080 \
~~~
~~~sh
-e HOME=/tmp -p 127.0.0.1:8080:8080 \
    -e MALLOC_MMAP_THRESHOLD_=33554432 -e MALLOC_TRIM_THRESHOLD_=1000000000 \
~~~

Whatever you change in an engine, the words come first. Chaos uses the real server, so it's the right check:

<!-- run: .venv/bin/python py/chaos.py 12 1 -->

~~~bash
./tools/lab .venv/bin/python py/chaos.py 12 1 | tail -n 3
~~~

~~~text
$ ./tools/lab .venv/bin/python py/chaos.py 12 1 | tail -n 3
at the end 22 of 22 pages are free, and 0 people are counted as inside; 25 evictions on the way
the last client is reading while the server is told to stop: it gets everything
0 promises broken
~~~

And then the speed:

~~~bash
for n in 1 4 16; do python3 py/fire.py 8080 $n 200; done
~~~

~~~text
$ for n in 1 4 16; do python3 py/fire.py 8080 $n 200; done
   1 people: 200 of 200 answered,    360 tokens/s, first token     7 ms (p95    28), between two   2.5 ms (p99     4)
   4 people: 200 of 200 answered,    702 tokens/s, first token    15 ms (p95    52), between two   4.9 ms (p99    17)
  16 people: 200 of 200 answered,    975 tokens/s, first token    64 ms (p95   189), between two  13.7 ms (p99    33)
~~~

With 16 people, that's 975 tokens a second where it was 527, and llama.cpp is ahead by 1.8 times and not by 3.4. With one person, nothing has changed, because nothing was filled up. There it's the 480 calls, and they're still there.

A step now takes 7 ms alone, and in the server 16 people wait about 14 ms for each token. *Now* the threads are the largest thing left, and it would be worth doing something about them. Before this step it would have been wasted work. The first exercise is about that.

### Step 6. The duel on a T4

vLLM is what most companies run. It needs a GPU, so this is the track's last Colab session: your server and vLLM, with TinyLlama's 1.1 billion weights, one after the other.

First the table for your predictions, `gpu/DUEL.md`:

<!-- file: gpu/DUEL.md -->
~~~markdown
# Our server and vLLM on a T4

TinyLlama, 1.1 billion weights in float16. 96 requests for each row, with 5 to 100 tokens of prompt and 16 to 120 tokens of answer. Fill in your predictions before the session, and a reason for each.

| | Predicted: tokens/s, first token, between two | Why | Measured | What was wrong with the reason? |
|---|---|---|---|---|
| Our server, 1 person | | | | |
| Our server, 8 people | | | | |
| Our server, 32 people | | | | |
| vLLM, 1 person | | | | |
| vLLM, 8 people | | | | |
| vLLM, 32 people | | | | |

| | Predicted | Measured |
|---|---|---|
| Answers that are the same, of 96 | | |
| Memory of the GPU in use, ours and vLLM's | | |

## Where we lose

The largest gap between the two servers, what causes it, and the measurement that shows it.

## What this doesn't show
~~~

Fill it in now. You have what you need: the T4 reads about 240 GB/s of its 320, and the weights are 2.2 GB. `where.py` tells you how many operations a step has, and what one costs in Python. TinyLlama has 22 layers. On a GPU the calls and the work can overlap, because PyTorch hands over an operation and doesn't wait for its result. So which of the two would hold up a step for one person, and which for 32?

Then the script. Create `tools/duel.sh`:

<!-- file: tools/duel.sh -->
~~~bash
#!/bin/bash
# One T4 session: our server and vLLM with the same model and the same requests, one after the other.
# Everything is written to results/.
#
#   tools/duel.sh --rehearse   without a GPU: our server only, with models/stories15M, into rehearsal/
#   tools/duel.sh              on the GPU, after tools/gpu-setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${1:-}" = --rehearse ]; then
    out=rehearsal py=.venv/bin/python model=models/stories15M crowds="1 4" requests=8 pages=200
    grep -q "| Our server, 32 people |" gpu/DUEL.md || { echo "write your predictions into gpu/DUEL.md first" >&2; exit 1; }
else
    out=results py=.venv-gpu/bin/python model=models/tinyllama crowds="1 8 32" requests=96 pages=3000
fi
mkdir -p $out
server="" failed=""
trap '[ -z "$server" ] || kill $server 2> /dev/null || true' EXIT

fetch() { # TinyLlama 1.1B Chat, Apache-2.0, 2.2 GB
    local from=https://huggingface.co/TinyLlama/TinyLlama-1.1B-Chat-v1.0/resolve/fe8a4ea1ffedaf415f4da2f062534de366a451e6
    mkdir -p $model
    for file in config.json tokenizer.json model.safetensors; do
        [ -s $model/$file ] || curl -fsSL --retry 5 -C - -o $model/$file $from/$file
    done
    echo "6e6001da2106d4757498752a021df6c2bdc332c650aae4bae6b0c004dcf14933  $model/model.safetensors" | sha256sum -c
}

duel() { # NAME PORT HEALTH COMMAND...: start a server, let crowds ask, stop it
    local name=$1 port=$2 health=$3 begin=$SECONDS
    shift 3
    echo "== $name"
    "$@" > "$out/$name.log" 2>&1 &
    server=$!
    until python3 -c "import urllib.request as web; web.urlopen('http://127.0.0.1:$port/$health', timeout=2)" 2> /dev/null; do
        kill -0 $server 2> /dev/null || { tail -n 20 "$out/$name.log" >&2; return 1; }
        sleep 1
    done
    echo "ready after $((SECONDS - begin)) s"
    python3 py/fire.py "$port" 4 8 > /dev/null  # nobody measures a cold server
    for people in $crowds; do
        python3 py/fire.py "$port" "$people" $requests --save "$out/$name-$people.json"
    done | tee "$out/$name.txt"
    [ $out = rehearsal ] || nvidia-smi --query-gpu=memory.used --format=csv,noheader | tee -a "$out/$name.txt"
    kill $server
    wait $server || true
    server=""
}

if [ $out = results ]; then
    nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader | tee $out/env.txt
    fetch
fi
# Other ports than before: Colab uses 8080 itself.
duel ours 18080 healthz $py py/serve.py --port 18080 --model $model --pages $pages --line 200 --budget 512 || failed+=" ours"
$py py/where.py $model | tee $out/where.txt || failed+=" where"
if [ $out = results ]; then
    [ -d .venv-vllm ] || uv venv -q --python 3.12 .venv-vllm
    uv pip install -q --python .venv-vllm vllm==0.36.0
    # The same rules for both: float16, 32 requests at once, and no prompt is remembered.
    duel vllm 18081 health .venv-vllm/bin/vllm serve $model --served-model-name engine --port 18081 --host 127.0.0.1 --dtype half \
        --max-model-len 2048 --max-num-seqs 32 --gpu-memory-utilization 0.85 --no-enable-prefix-caching --generation-config vllm || failed+=" vllm"
    for people in $crowds; do python3 py/compare.py $out/ours-$people.json $out/vllm-$people.json; done | tee $out/compare.txt || failed+=" compare"
fi
[ -f $out/DUEL.md ] || cp gpu/DUEL.md $out/
[ -z "$failed" ] || { echo "failed:$failed" >&2; exit 1; }
echo "done in $SECONDS s"
~~~

Rehearse it with the 15M model:

<!-- run: chmod +x tools/duel.sh && ./tools/duel.sh --rehearse && grep -q "8 of 8 answered" rehearsal/ours.txt -->

~~~bash
chmod +x tools/duel.sh
./tools/lab ./tools/duel.sh --rehearse
~~~

Then pack what Colab needs. The model of 2.2 GB isn't in the archive, because the script fetches it:

<!-- run: printf 'x\n' > requirements-gpu.txt && tar -czf build/engine-server.tar.gz --exclude=__pycache__ py tools gpu requirements-gpu.txt build/texts.json && rm requirements-gpu.txt -->

~~~bash
tar -czf build/engine-server.tar.gz --exclude=__pycache__ py tools gpu requirements-gpu.txt build/texts.json
~~~

On Colab it's the same two cells as in [Part 02's session](../../02-attention-without-the-big-matrix/lessons/07-one-session-on-the-t4.md), with `engine-server` in place of `attention-lab` and `tools/duel.sh` in place of `tools/gpu-session.sh`.

**Measured on Colab's T4, 2026-12-27.** Both servers answered every request:

| | Tokens/s | First token, median | Between two, median |
|---|---:|---:|---:|
| Our server, 1 person | 38 | 37 ms | 24.2 ms |
| Our server, 8 people | 229 | 70 ms | 28.4 ms |
| Our server, 32 people | 514 | 152 ms | 40.4 ms |
| vLLM, 1 person | 90 | 29 ms | 10.1 ms |
| vLLM, 8 people | 562 | 49 ms | 11.8 ms |
| vLLM, 32 people | 1,204 | 146 ms | 16.7 ms |

vLLM writes 2.3 to 2.5 times as many tokens. With 32 people, the first one comes about as soon from either. And of 96 answers, 92 to 94 are the same, so your engine and `hf.py` read a real model the way vLLM does.

**Why is it faster?** `where.py` ran on the same GPU:

~~~text
this GPU does 20494 GFLOP/s and reads 230 GB/s: 8.99 ms for 2069 MB of weights
requests   operations   one step   per token   its sums alone
       1         1506   20.39 ms    20.39 ms      0.101 ms
       4         1487   23.54 ms     5.88 ms      0.404 ms
      16         1595   25.19 ms     1.57 ms      1.615 ms
      32         1739   25.13 ms     0.79 ms      3.230 ms
~~~

Reading the weights takes 9 ms. vLLM needs 10.1 ms for a token, so it's almost at that limit. Your engine needs 20 ms, for one person and nearly the same for 32. The GPU isn't what holds it up. It's the 1,500 calls, at about 14 millionths of a second each on Colab's slow CPU. The GPU finishes, and waits for Python.

So the calls that were 97% of the step on your laptop are still the limit with 1.1 billion weights, for one person and for 32. In the server, the threads come on top: 40 ms between two tokens, where a step alone takes 25.

Float16 has only three digits. Two engines add up the same numbers in another order, so two tokens that are nearly equally good can come out the other way round, and from there on the texts differ. That's why most answers are the same, and not all. If almost none are, something is wrong with yours.

### Step 7. The report

Write `results/README.md` for your server, on one page:

- What it is, what it promises, and how that was checked.
- Your tables, each with the command that made it, and the machine.
- **Where it loses, and why.** One gap, and the measurement that explains it.
- **What this doesn't show.** One machine, short prompts, a kind crowd, a small model: what would you have to measure before a company could rely on it?

## Break it

**Trust the names.** The names of the tensors fit, and so do all the shapes. So take the weights as they come:

<!-- edit: py/hf.py -->
~~~python
                tensor = in_pairs(tensor, heads if "attn_q" in name else kv_heads)
~~~
~~~python
                pass
~~~

<!-- run: ! .venv/bin/python py/check_hf.py -->

~~~bash
./tools/lab .venv/bin/python py/check_hf.py
./tools/lab .venv/bin/python py/say.py models/stories15M "Lily had a red ball."
~~~

~~~text
$ ./tools/lab .venv/bin/python py/check_hf.py
48 tensors, scores differ by 1.0e+01, another story, 0 of 22 texts get other tokens
exit 1
$ ./tools/lab .venv/bin/python py/say.py models/stories15M "Lily had a red ball."
Lily had a red ball. She liked to play with it. It was a small and a lot of toy car. She liked toy car. It was her dolls. She liked to play with it was her. It was red and red and red. She had a red and red and red. She liked to
~~~

`check_hf.py` sees it at once. The text is the dangerous part. It begins with "She liked to play with it", and only then goes wrong. The model still knows its words, and it's confused about their order. On a big model, with a short answer, you'd say that the model isn't very good.

<!-- edit: py/hf.py -->
~~~python
                pass
~~~
~~~python
                tensor = in_pairs(tensor, heads if "attn_q" in name else kv_heads)
~~~

<!-- run: .venv/bin/python py/check_hf.py -->

## Check it

Your server and llama.cpp write the same words. You know what a step costs, which part of that is arithmetic, and you have a prediction for the T4 with a reason.

**Explain it:** Why does the comparison of words come before the one of speed? What does `--no-cache-prompt` have to do with fairness? What are the three things that can hold up a step, and which one is it for the small model? Why does the gap to llama.cpp get smaller with more people? Why can't `check_hf.py` prove that `hf.py` is right?

**Read.** vLLM's own post on [version 0.6.0](https://blog.vllm.ai/2024/09/05/perf-update.html). Its authors looked at where the time goes, and found that the GPU was waiting for Python. Which of their three changes would help your server the most?

Next: the gate, and what your design got wrong.
