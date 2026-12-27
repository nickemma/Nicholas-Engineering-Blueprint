# 00 Before you start

A large model doesn't train on one GPU. Its examples are split over many, and after every step all of them have to agree on the same new weights. That takes one operation that you'll meet everywhere in this field: every machine has a list of numbers, and every machine needs the sum. In [data parallelism](../../../ai-infrastructure/02-serving-and-scaling-models/lessons/10-data-parallelism-with-a-reference-you-can-check.md) you called PyTorch for it. Now you'll write it yourself, over plain TCP, and build a training job around it that survives the death of any of its processes.

You need lesson 10 of [Serving and scaling models](../../../ai-infrastructure/02-serving-and-scaling-models/README.md), the sockets from the core, and what a backward pass does. The first three modules of this track help with the way of working, but no code from them is used.

**This module has no GPU part at all.** Each "machine" is a process on your computer, with its own address and, from lesson 02 on, its own slow network link. So you can test every rule about who sends what, and predict times from bandwidth and delay. What you can't learn here is how fast real GPUs talk to each other. We never measured that, and the lessons say so where it matters.

## Set up the lab

The lab gets its own directory, and uses the deep dive's `cxxlab` image again:

~~~bash
export blueprint=$(pwd)
mkdir -p ~/ring-lab/py
cp -r ~/cxx-lab/tools ~/ring-lab/
cd ~/ring-lab
docker build -t cxxlab tools
~~~

Create `requirements.txt`:

<!-- file: requirements.txt -->
~~~text
# PyTorch's CPU-only wheels.
--index-url https://download.pytorch.org/whl/cpu
torch==2.15.0+cpu
numpy==2.5.4
~~~

<!-- file: .gitignore -->
~~~text
/build/
/.venv/
/ckpt/
__pycache__/
~~~

<!-- run: uv venv -q --python 3.12 .venv && uv pip install -q --python .venv -r requirements.txt && mkdir -p build -->

~~~bash
mkdir -p build
./tools/lab python3 -m venv .venv
./tools/lab .venv/bin/pip install -q -r requirements.txt
~~~

~~~bash
./tools/lab .venv/bin/python -c "import torch; print(torch.__version__)"
~~~

~~~text
$ ./tools/lab .venv/bin/python -c "import torch; print(torch.__version__)"
2.15.0+cpu
~~~

Make the directory a Git repository, and commit as you finish each lesson.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. Byte counts should match ours exactly. Hashes of weights should agree *with each other* on your machine, but they may differ from ours, because another CPU may round differently. Ours is an 8-core AMD Ryzen 7 PRO 5850U laptop, under WSL.
