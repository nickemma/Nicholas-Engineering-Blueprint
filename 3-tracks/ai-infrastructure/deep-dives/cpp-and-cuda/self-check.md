# Self-check · C++ and CUDA for reading AI infrastructure

| Lesson | Explain from memory |
|---|---|
| 01 | When does a destructor run, and in what order? What did the compiler-generated copy do that caused a double free, and what does `= delete` change? |
| 02 | What does `std::move` actually do? Why did a vector free your bytes when it grew, and what does `noexcept` on a move change? |
| 03 | When does one template become many functions? Name three things that call `std::terminate`. Why did an abort show up as a segfault when the program was PID 1? |
| 04 | What does a ggml graph node hold? Why did the breakpoint land in a fused function? How do you tell rounding noise from a bug? |
| 05 | Which of the three objects behind an `at::Tensor` owns the bytes? What are strides, and what goes wrong when a kernel ignores them? |
| 06 | What are dispatch keys, and where does a call get its set? How does a DispatchStub pick a kernel copy? How would you notice that another library had replaced an op's kernel? |
| 07 | On which thread is a Python-owned tensor freed after a Gloo all-reduce, and why does that thread need the GIL? Why did a thread exit become `std::terminate`, and what fixed it? |
| 08 | What do `TORCH_LIBRARY` and `TORCH_LIBRARY_IMPL` register? What is an ulp, and why does the check allow a few? Why does a gate need a negative control? |
| 09 | What are a grid, a block, a warp and an SM? What makes a warp's load coalesced? Why does `block_sum` need two barriers? |
| 10 | Why does an illegal memory access get blamed on a later, innocent line? What does sticky mean? How does `racecheck` find a bug that passes every value check? |
| 11 | What does Nsight Systems show that Nsight Compute doesn't, and the other way round? Why is the thread-per-row kernel's sectors per request 21.67, not 32? Why can one kernel take 0.75 ms in one tool and 1.47 in another? |
| 12 | Who decides which thread holds which value in a Triton kernel, and where can you see it? Why did a 4100-wide row lose the 16-byte loads? What can't the interpreter check? |
| 13 | Why does everything go to the borrowed GPU in one upload, and come back in one download? Why is a planted bug a patch, and what does the dry run catch? |

## Rebuild it from memory

Write `block_sum` from lesson 09 on paper: the warp shuffle loop, the slot per warp in shared memory, and both barriers, with a comment on what each barrier waits for. Then write the `TORCH_LIBRARY` and `TORCH_LIBRARY_IMPL` blocks that register `lab::rms_norm` for the CPU and for CUDA.

Last, trace one call, `torch.ops.lab.rms_norm(x, w, 1e-5)` with `x` on the GPU, from Python to the kernel. Name each layer it passes through, the dispatch key that picks the kernel, the stream the launch goes on, and the first line of Python that would see an error in the kernel.

Check your answers against [lesson 09](lessons/09-cuda-memory.md), [lesson 08](lessons/08-rmsnorm-as-a-pytorch-operator.md), [lesson 06](lessons/06-the-dispatcher.md) and [lesson 10](lessons/10-streams-late-errors-and-the-sanitizer.md).
