# 05 int8 weights, and what quality costs

## The problem

To write one token for one request, the machine reads every weight of the model once. A model with 7 billion weights in float16 is 14 GB. If the memory delivers 240 GB a second, that's 58 ms, and no kernel can beat it. The only way out is fewer bytes.

So store each weight in one byte. That changes every weight a little, and with them everything the model says. How do you find out whether it still says the right things?

## The mental model

- **A whole number and a step.** With int8 there are 255 whole numbers, from -127 to 127. The largest weight in a group becomes 127, and the step is that weight divided by 127. A weight is about code × step, and is off by half a step at most.
- **One large weight makes the step large for its whole group.** So the group matters: all weights of a matrix, or one row at a time.
- **Bytes save time only if memory was the limit.** If the matrix fits into the cache, turning bytes into floats is extra work.
- **Compare what the model would say, not the weights.** After each token, the model gives every next token a share. Ask how surprised the smaller model would be, on average, by what the full one writes. That's the Kullback-Leibler distance: 0 means the same shares.

## The pattern

Judge a cheaper version against the full one, on many places, and look at the mean *and* the worst. Do it before you make it fast.

## Build it

### Step 1. What does it cost?

Create `py/int8.py`:

<!-- file: py/int8.py -->
~~~python
"""Weights in one byte each, and how far the model's scores move."""
import json

import torch
from model import Model, stories
from plain import plain, scores_of
from tokens import Tokenizer


def shrink(w, by="row", bits=8):
    """Whole numbers, and the step between two of them: one step for each row, or one for all."""
    most = 2 ** (bits - 1) - 1
    largest = w.abs().amax(1, keepdim=True) if by == "row" else w.abs().max().expand(len(w), 1)
    steps = (largest / most).clamp(min=1e-12)
    return (w / steps).round().to(torch.int8), steps


def shrunk(model, by, bits):
    """The same model, with weights that went through whole numbers and back."""
    weights = {}
    for name, w in model.w.items():
        if w.dim() == 2:
            codes, steps = shrink(w, by, bits)
            w = codes * steps
        weights[name] = w
    return Model(model.settings, weights)


def shares(model, texts):
    """After each token of each text: the share of every possible next one, as a logarithm."""
    return torch.cat([torch.log_softmax(scores_of(model, t), -1) for t in texts])


def distance(right, other):
    """How much more surprised the other model is by what the right one would write, at each place."""
    return (right.exp() * (right - other)).sum(-1)


if __name__ == "__main__":
    torch.set_grad_enabled(False)
    model = stories()
    texts = json.load(open("build/stories.json"))[:64]
    right = shares(model, texts)
    big = sum(w.numel() for w in model.w.values() if w.dim() == 2)
    print(f"{big:,} of {sum(w.numel() for w in model.w.values()):,} weights are in matrices")
    print("bits  one step for   MB    distance: mean   largest   same best token")
    for bits in (8, 6, 4):
        for by in ("all", "row"):
            other = shares(shrunk(model, by, bits), texts)
            d = distance(right, other)
            same = (right.argmax(-1) == other.argmax(-1)).float().mean()
            print(f"{bits:4}  {by:12} {big * bits / 8 / 1e6:5.2f} {d.mean():17.4f} {d.max():9.3f} {same:17.1%}")
    words = Tokenizer(model.settings)
    prompt = words.encode("Once upon a time")
    for bits, by in ((8, "row"), (6, "all"), (4, "row"), (4, "all")):
        text = words.decode(prompt + plain(shrunk(model, by, bits), prompt, 40))
        print(f"{bits} bits, {by}: {text}".replace("\n", " "))
~~~

- **`shrunk`** turns the weights into codes and back into floats. That's slow and saves nothing. But the numbers are exactly those a fast kernel would work with, so you can measure the quality before you've written one.
- **`distance`** is a sum over all 512 possible tokens, at each of 16,384 places in 64 stories.
- **`bits`** below 8 still use a whole byte here. It's only for finding out where it breaks.

Predict: which costs more, going from 8 bits to 6, or from one step per row to one step for all?

<!-- run: .venv/bin/python py/int8.py -->

~~~bash
./tools/lab .venv/bin/python py/int8.py
~~~

~~~text
$ ./tools/lab .venv/bin/python py/int8.py
292,096 of 292,800 weights are in matrices
bits  one step for   MB    distance: mean   largest   same best token
   8  all           0.29            0.0033     0.373             96.9%
   8  row           0.29            0.0006     0.024             98.6%
   6  all           0.22            0.0624     5.957             86.8%
   6  row           0.22            0.0098     0.599             94.7%
   4  all           0.15            2.3734    19.978             28.0%
   4  row           0.15            0.2077     6.585             77.3%
8 bits, row: Once upon a time, there was a little girl named Lily. She loved to play outside in the park. One day, she saw a big, red ball.
6 bits, all: Once upon a time, there was a little girl named Lily. She loved to play outside in the park. One day, she found a big box of
4 bits, row: Once upon a time, there was a boy named Timmy. Timmy loved to play outside and eat people every day. One day, Timmy's mom a
4 bits, all: Once upon a time girl herb, there was a catard. The boarde board. The bunnip, helim! The bed ha
~~~

INT8HERE

### Step 2. A kernel for bytes

Create `src/times.cpp`:

<!-- file: src/times.cpp -->
~~~cpp
// y = W x, one row after the other. Weights as floats, or as int8 with a scale for each row.
#include <cstdint>

extern "C" void times_float(const float *w, const float *x, float *y, long rows, long columns) {
#pragma omp parallel for
    for (long i = 0; i < rows; i++) {
        float sum = 0;
#pragma omp simd reduction(+ : sum)
        for (long j = 0; j < columns; j++) sum += w[i * columns + j] * x[j];
        y[i] = sum;
    }
}

extern "C" void times_int8(const int8_t *codes, const float *scales, const float *x, float *y, long rows, long columns) {
#pragma omp parallel for
    for (long i = 0; i < rows; i++) {
        float sum = 0;
#pragma omp simd reduction(+ : sum)
        for (long j = 0; j < columns; j++) sum += codes[i * columns + j] * x[j];
        y[i] = scales[i] * sum;
    }
}
~~~

The two differ in one conversion. `omp simd reduction` allows the compiler to add in any order, which it needs for using 8 floats at once. And `py/times.py`, which calls both and times them:

<!-- file: py/times.py -->
~~~python
"""y = W x in C++, with floats and with bytes."""
import ctypes
import statistics
import time

import torch
from int8 import shrink

lib = ctypes.CDLL("build/times.so")


def at(x):
    return ctypes.c_void_p(x.data_ptr())


def times(w, x):
    """w is a tensor of floats, or what shrink returned."""
    codes, steps = w if isinstance(w, tuple) else (w, None)
    rows, columns = codes.shape
    x, y = x.contiguous(), torch.empty(rows)
    size = ctypes.c_long(rows), ctypes.c_long(columns)
    if steps is None:
        lib.times_float(at(codes), at(x), at(y), *size)
    else:
        lib.times_int8(at(codes), at(steps), at(x), at(y), *size)
    return y


def ms(call):
    call()
    took = []
    while len(took) < 5 or sum(took) < 300:
        begin = time.perf_counter()
        call()
        took.append((time.perf_counter() - begin) * 1e3)
    return statistics.median(took)


if __name__ == "__main__":
    print("   n    floats     bytes   float ms   byte ms  faster  float GB/s  byte GB/s   error")
    for n in (256, 1024, 2048, 4096, 8192):
        w, x = torch.randn(n, n), torch.randn(n)
        small = shrink(w)
        a, b = ms(lambda: times(w, x)), ms(lambda: times(small, x))
        right = times(w, x)
        error = float((times(small, x) - right).norm() / right.norm())
        print(f"{n:5} {n * n * 4 / 1e6:6.1f} MB {n * n / 1e6:6.1f} MB {a:9.3f} {b:9.3f} {a / b:6.1f}x"
              f" {n * n * 4 / a / 1e6:11.1f} {n * n / b / 1e6:10.1f} {error:8.4f}")
~~~

`ctypes` hands plain pointers over. It checks nothing: not the sizes, not the types, and not whether a tensor lies in one piece. That's why `times` calls `contiguous()` first.

Before you run it, look up your L3 cache with `lscpu | grep L3`. Ours has 16 MB. At which size should bytes begin to win?

<!-- run: g++ -O3 -march=native -fopenmp -shared -fPIC src/times.cpp -o build/times.so && .venv/bin/python py/times.py -->

~~~bash
./tools/lab g++ -O3 -march=native -fopenmp -shared -fPIC src/times.cpp -o build/times.so
./tools/lab .venv/bin/python py/times.py
~~~

~~~text
$ ./tools/lab g++ -O3 -march=native -fopenmp -shared -fPIC src/times.cpp -o build/times.so
$ ./tools/lab .venv/bin/python py/times.py
   n    floats     bytes   float ms   byte ms  faster  float GB/s  byte GB/s   error
  256    0.3 MB    0.1 MB     0.013     0.010    1.2x        20.8        6.3   0.0071
 1024    4.2 MB    1.0 MB     0.023     0.035    0.7x       179.2       30.0   0.0082
 2048   16.8 MB    4.2 MB     0.164     0.124    1.3x       102.4       33.7   0.0085
 4096   67.1 MB   16.8 MB     3.303     0.462    7.1x        20.3       36.3   0.0084
 8192  268.4 MB   67.1 MB    14.577     3.278    4.4x        18.4       20.5   0.0091
~~~

TIMESHERE

### Step 3. On a T4

On a GPU, the same argument is stronger, because hardly any model fits into its cache of 4 MB. TinyLlama has 1.1 billion weights:

| One token for one request | Read | At 240 GB/s |
|---|---:|---:|
| Float32 | 4.4 GB | 18 ms |
| Float16 | 2.2 GB | 9 ms |
| int8 | 1.1 GB | 4.6 ms |

But an engine doesn't serve one request. With 32 requests in a batch, the weights are read once for all of them, and then arithmetic is the limit. int8 makes the memory smaller in any case. It makes a full batch hardly faster.

## Break it

**Test on easy texts.** Real stories are hard to come by, so somebody lets the model write the test texts itself, always with its best token:

<!-- edit: py/int8.py -->
~~~python
    texts = json.load(open("build/stories.json"))[:64]
~~~
~~~python
    texts = [t[:8] + plain(model, t[:8], 248) for t in json.load(open("build/stories.json"))[:64]]
~~~

<!-- run: .venv/bin/python py/int8.py | head -8 -->

~~~bash
./tools/lab .venv/bin/python py/int8.py | head -8
~~~

~~~text
$ ./tools/lab .venv/bin/python py/int8.py | head -8
292,096 of 292,800 weights are in matrices
bits  one step for   MB    distance: mean   largest   same best token
   8  all           0.29            0.0018     0.033             97.4%
   8  row           0.29            0.0003     0.005             98.9%
   6  all           0.22            0.0363     0.741             90.2%
   6  row           0.22            0.0058     0.121             97.4%
   4  all           0.15            2.1825    16.841             31.0%
   4  row           0.15            0.1359     1.903             82.2%
~~~

EASYHERE

<!-- edit: py/int8.py -->
~~~python
    texts = [t[:8] + plain(model, t[:8], 248) for t in json.load(open("build/stories.json"))[:64]]
~~~
~~~python
    texts = json.load(open("build/stories.json"))[:64]
~~~

<!-- run: .venv/bin/python py/int8.py | head -4 -->

## Check it

You know what int8 costs this model, with one step per row and with one for all. And you know the size from which bytes are faster on your machine.

**Explain it:** What are a code and a step? Why does one large weight hurt its whole group? Why does the kernel for bytes lose while the matrix fits into the cache? Why is int8 worth more for one request than for 32? Why do you look at the worst place, and not only at the mean?

**Read.** [*LLM.int8()*](https://arxiv.org/abs/2208.07339), sections 1 to 3. In large models, a few columns of the *activations* have huge values, and one step can't serve them. What do the authors do with those columns? Which of your two groupings has the same weakness?

Next: reading the weights for one token costs as much as for five. So let something cheap guess the next four.
