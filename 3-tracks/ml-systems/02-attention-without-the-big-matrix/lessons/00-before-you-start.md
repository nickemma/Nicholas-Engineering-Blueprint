# 00 Before you start

A language model reads your prompt by comparing every token with every token before it. Ten times the prompt means a hundred times the comparisons. For years they also meant a hundred times the memory, and that's what ended long prompts. Then somebody noticed that the big matrix in the middle never has to exist. In this module you'll write that kernel yourself.

You need [Kernels that use the whole GPU](../../01-kernels-that-use-the-whole-gpu/README.md), above all its tiles, its softmax and its T4 session. From the [C++ and CUDA deep dive](../../../ai-infrastructure/deep-dives/cpp-and-cuda/README.md) you need lesson 12, Triton. If queries, keys and values are hazy, read "A transformer, in one file" in [What a model server does](../../../ai-infrastructure/02-serving-and-scaling-models/lessons/01-what-a-model-server-does.md) again.

**You don't need a GPU to do these lessons.** Triton's interpreter runs your kernel on the CPU, and its compiler shows you the T4's version of it. As before, the timings wait for one Colab session at the end.

## Set up the lab

The lab gets its own directory, and uses the deep dive's `cxxlab` image again:

~~~bash
export blueprint=$(pwd)
mkdir -p ~/attention-lab/py
cp -r ~/cxx-lab/tools ~/attention-lab/
cd ~/attention-lab
docker build -t cxxlab tools
~~~

Create `requirements.txt`, with the deep dive's versions:

<!-- file: requirements.txt -->
~~~text
# PyTorch's CPU-only wheels, and the Triton that PyTorch 2.15.0 for CUDA requires.
--index-url https://download.pytorch.org/whl/cpu
torch==2.15.0+cpu
numpy==2.5.4
triton==3.9.0
~~~

<!-- file: .gitignore -->
~~~text
/build/
/.venv/
__pycache__/
~~~

Install it. It's about 1.5 GB on disk:

<!-- run: uv venv -q --python 3.12 .venv && uv pip install -q --python .venv -r requirements.txt && mkdir -p build -->

~~~bash
mkdir -p build
./tools/lab python3 -m venv .venv
./tools/lab .venv/bin/pip install -q -r requirements.txt
~~~

~~~bash
./tools/lab .venv/bin/python -c "import torch, triton; print(torch.__version__, triton.__version__)"
~~~

~~~text
$ ./tools/lab .venv/bin/python -c "import torch, triton; print(torch.__version__, triton.__version__)"
2.15.0+cpu 3.9.0
~~~

Make the directory a Git repository, and commit as you finish each lesson.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. Memory use and error sizes should come out close to ours. Timings depend on your machine. Ours is an 8-core AMD Ryzen 7 PRO 5850U laptop, under WSL.
