// The gate's own way to run a CUDA kernel on the CPU. Yours in csrc/ isn't used, so a
// mistake there can't hide one in a kernel.
#pragma once
#include <pthread.h>

#include <cmath>
#include <cstddef>
#include <thread>
#include <vector>

struct dim3 {
  int x = 1, y = 1, z = 1;
};
#define __global__
#define __device__
#define __shared__ static

inline thread_local dim3 threadIdx, blockIdx, blockDim;
inline pthread_barrier_t gate_barrier;
inline void __syncthreads() { pthread_barrier_wait(&gate_barrier); }

inline float __shfl_down_sync(unsigned, float value, int distance) {
  static float lanes[1024];
  const int me = threadIdx.y * blockDim.x + threadIdx.x, from = me + distance;
  lanes[me] = value;
  __syncthreads();
  if (from / 32 == me / 32) value = lanes[from];
  __syncthreads();
  return value;
}

template <class Kernel>
void launch(dim3 blocks, dim3 block, Kernel kernel) {
  const int threads = block.x * block.y;
  pthread_barrier_init(&gate_barrier, nullptr, threads);
  std::vector<std::thread> pool;
  for (int t = 0; t < threads; ++t)
    pool.emplace_back([=] {
      threadIdx = {t % block.x, t / block.x, 0};
      blockDim = block;
      for (int y = 0; y < blocks.y; ++y)
        for (int x = 0; x < blocks.x; ++x) {
          blockIdx = {x, y, 0};
          kernel();
          __syncthreads();
        }
    });
  for (auto& t : pool) t.join();
  pthread_barrier_destroy(&gate_barrier);
}
