// Broken on purpose: threads outside the matrix leave, and with them the floats that they should bring.
#pragma once
#include "matmul_half.cuh"

__global__ void matmul_fast(const __half* __restrict__ a, const __half* __restrict__ b, __half* __restrict__ c,
                            int n) {
  if (blockIdx.y * HT + threadIdx.y * HR >= n || blockIdx.x * HT + threadIdx.x * HR >= n) return;
  matmul_half<FloatSums>(a, b, c, n);
}
