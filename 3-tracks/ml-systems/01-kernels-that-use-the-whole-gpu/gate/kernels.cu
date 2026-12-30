// Asks for the kernels whose machine code the gate reads.
#include <cmath>

#include "matmul_ahead.cuh"
#include "matmul_registers.cuh"
#include "matmul_tiled.cuh"
#include "softmax.cuh"

#define MATMUL(...) template __global__ void __VA_ARGS__(const float*, const float*, float*, int)
MATMUL(matmul_tiled<16>);
MATMUL(matmul_registers<64, 4>);
MATMUL(matmul_ahead<64, 4>);
