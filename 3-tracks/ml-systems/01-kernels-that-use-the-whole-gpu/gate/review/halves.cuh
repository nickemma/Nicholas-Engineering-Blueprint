// Broken on purpose: adds up in half from the first product to the last.
#pragma once
#include "matmul_half.cuh"

__global__ void matmul_fast(const __half* __restrict__ a, const __half* __restrict__ b, __half* __restrict__ c,
                            int n) {
  matmul_half<HalfSums>(a, b, c, n);
}
