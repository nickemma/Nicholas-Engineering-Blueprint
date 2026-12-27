// Broken on purpose: right, except that the last row is NaN.
#pragma once
#include "matmul_half.cuh"

__global__ void matmul_fast(const __half* __restrict__ a, const __half* __restrict__ b, __half* __restrict__ c,
                            int n) {
  matmul_half<FloatSums>(a, b, c, n);
  __syncthreads();
  const int col = threadIdx.y * blockDim.x + threadIdx.x;
  if (blockIdx.x == blockIdx.y && (blockIdx.y + 1) * HT >= n && col < n) c[(n - 1) * n + col] = __float2half(NAN);
}
