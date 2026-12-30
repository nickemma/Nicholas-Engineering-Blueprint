# 00 Before you start

PyTorch runs your model one operation at a time. Each one reads its inputs from memory, does a little work, and writes its result back for the next one to read again. In [Kernels that use the whole GPU](../../01-kernels-that-use-the-whole-gpu/README.md) you saw what that costs: for cheap operations, the trips to memory *are* the work. A compiler sees several operations at once, and can put them into one kernel. In this module you'll write a small one, and then read what `torch.compile` does with the same model.

You need the first two modules of this track, above all Triton and the idea of a memory-bound kernel. From [the backpropagation deep dive](../../../ai-infrastructure/deep-dives/backpropagation.md) it helps to know that a model is a graph.

**You don't need a GPU to do these lessons.** Triton's interpreter runs your kernels, and `torch.compile` has a CPU backend that writes C++. One Colab session in lesson 05 gives you the T4's timings.

## Set up the lab

The lab gets its own directory, and uses the deep dive's `cxxlab` image again. It has the C++ compiler that `torch.compile` needs:

~~~bash
export blueprint=$(pwd)
mkdir -p ~/graph-lab/py
cp -r ~/cxx-lab/tools ~/graph-lab/
cd ~/graph-lab
docker build -t cxxlab tools
~~~

Create `requirements.txt`. The versions are the last module's:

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

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. Counts of kernels, graphs and recompiles should match ours exactly. Timings depend on your machine. Ours is an 8-core AMD Ryzen 7 PRO 5850U laptop, under WSL.
