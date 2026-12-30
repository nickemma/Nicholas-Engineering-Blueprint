# 00 Before you start

You have a model that answers one person. Now a hundred people ask at once, their questions are of every length, and the GPU's memory is full. What decides how many of them you can serve is a program around the model that hands out memory and picks who goes next. In this module you'll write that program: an inference engine.

You need [Attention without the big matrix](../../02-attention-without-the-big-matrix/README.md), because the last lesson turns its kernel into one that reads pages. From the [C++ and CUDA deep dive](../../../ai-infrastructure/deep-dives/cpp-and-cuda/README.md) you need lesson 04, where you met the small model, and lesson 12, Triton. The parts of a transformer are in [What a model server does](../../../ai-infrastructure/02-serving-and-scaling-models/lessons/01-what-a-model-server-does.md), and its lesson 03 has a toy version of continuous batching. Here it gets a real model.

**You don't need a GPU to do these lessons.** The model has 292,800 weights and runs on any CPU. Lesson 07 prepares one Colab session with a big model.

## Set up the lab

The lab gets its own directory, and uses the deep dive's `cxxlab` image again:

~~~bash
export blueprint=$(pwd)
mkdir -p ~/engine-lab/py ~/engine-lab/src
cp -r ~/cxx-lab/tools ~/engine-lab/
cd ~/engine-lab
docker build -t cxxlab tools
~~~

Create `requirements.txt`, the same as in Part 02:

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
/models/
/.venv/
__pycache__/
~~~

<!-- run: uv venv -q --python 3.12 .venv && uv pip install -q --python .venv -r requirements.txt && mkdir -p build src -->

~~~bash
mkdir -p build
./tools/lab python3 -m venv .venv
./tools/lab .venv/bin/pip install -q -r requirements.txt
~~~

The model is the deep dive's `stories260K`, which writes children's stories. If you still have the file, copy it. Otherwise download it:

<!-- run: mkdir -p models && curl -fsSL --retry 5 --retry-all-errors -o models/stories260K.gguf https://huggingface.co/ggml-org/models/resolve/main/tinyllamas/stories260K.gguf && echo "270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d  models/stories260K.gguf" | sha256sum -c -->

~~~bash
mkdir -p models
curl -fL -o models/stories260K.gguf https://huggingface.co/ggml-org/models/resolve/main/tinyllamas/stories260K.gguf
~~~

~~~bash
echo "270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d  models/stories260K.gguf" | sha256sum -c
./tools/lab .venv/bin/python -c "import torch, triton; print(torch.__version__, triton.__version__)"
~~~

~~~text
$ echo "270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d  models/stories260K.gguf" | sha256sum -c
models/stories260K.gguf: OK
$ ./tools/lab .venv/bin/python -c "import torch, triton; print(torch.__version__, triton.__version__)"
2.15.0+cpu 3.9.0
~~~

Make the directory a Git repository, and commit as you finish each lesson.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. The stories your model writes should be ours, word for word, because the model always takes its best guess unless a lesson says otherwise. Timings depend on your machine. Ours is an 8-core AMD Ryzen 7 PRO 5850U laptop, under WSL.
