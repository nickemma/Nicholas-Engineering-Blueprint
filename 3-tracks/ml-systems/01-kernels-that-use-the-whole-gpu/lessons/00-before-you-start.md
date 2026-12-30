# 00 Before you start

A GPU can be busy and still be slow. It may be waiting for memory, or running one thread in four, or doing its sums twice. This module teaches you to say which, with a number, before you change any code. You'll write matrix multiply and softmax in CUDA, make them faster in steps, and explain each step from the hardware's limits.

You need the [C++ and CUDA deep dive](../../../ai-infrastructure/deep-dives/cpp-and-cuda/README.md). This module uses its CUDA kernels, coalescing, disassembly and Nsight Compute without explaining them again.

**You don't need a GPU to do these lessons.** Everything is built and checked on your own machine. The T4 measurements wait for one Google Colab session at the end of the module. Colab doesn't always have a free GPU for you, so nothing before that session depends on one.

## Set up the lab

This lab has its own directory. It uses the deep dive's `cxxlab` image, so copy the two files that make it:

~~~bash
export blueprint=$(pwd)
mkdir -p ~/kernel-lab/csrc ~/kernel-lab/py
cp -r ~/cxx-lab/tools ~/kernel-lab/
cd ~/kernel-lab
docker build -t cxxlab tools
~~~

If you still have the image, the build takes a second.

Create `requirements-cuda-build.txt`. It's the deep dive's compiler, at the same versions:

<!-- file: requirements-cuda-build.txt -->
~~~text
# NVIDIA's CUDA 13.4 compiler, from PyPI. None of it needs a GPU.
# The compiler doesn't pin its own parts, so pin them too: a newer nvvm
# writes PTX that this ptxas can't read.
nvidia-cuda-nvcc==13.4.92
nvidia-nvvm==13.4.92
nvidia-cuda-crt==13.4.92
nvidia-cuda-runtime==13.4.92
nvidia-cuda-cccl==13.3.4.3.1
# nvdisasm turns a compiled kernel back into the GPU's instructions.
nvidia-cuda-nvdisasm==13.4.92
~~~

<!-- file: .gitignore -->
~~~text
/build/
/.cuda-tools/
~~~

Install it, about 330 MB:

<!-- run: uv venv -q --python 3.12 .cuda-tools && uv pip install -q --python .cuda-tools -r requirements-cuda-build.txt && mkdir -p build -->

~~~bash
mkdir -p build
./tools/lab python3 -m venv .cuda-tools
./tools/lab .cuda-tools/bin/pip install -q -r requirements-cuda-build.txt
NV=.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
./tools/lab $NV/nvcc --version | tail -2
~~~

~~~text
$ ./tools/lab $NV/nvcc --version | tail -2
Cuda compilation tools, release 13.4, V13.4.92
Build cuda_13.4.r13.4/compiler.38855100_0
~~~

Make the directory a Git repository, and commit as you finish each lesson.

**How this guide works.** Type the code; don't paste it. A replay in the Blueprint's CI rebuilds every file from these pages and runs the same checks. Your timings will differ from ours, because your CPU does. Ours come from an 8-core AMD Ryzen 7 PRO 5850U laptop, under WSL. What should match is the shape, and the reasons for it.
