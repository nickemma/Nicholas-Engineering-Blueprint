// Runs the pull request's kernel on data that its own check doesn't use.
//
// usage: drive SEED N LOW HIGH   exits 42 if the error is larger than one rounding to half
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <random>

#include "cpu.h"
#include "matmul_fast.cuh"

int main(int argc, char** argv) {
  if (argc != 5) return 2;
  const int n = std::atoi(argv[2]);
  std::mt19937 gen(std::atoi(argv[1]) + n);
  std::uniform_real_distribution<float> random(std::atof(argv[3]), std::atof(argv[4]));
  std::vector<__half> a(n * n), b(n * n), c(n * n, static_cast<__half>(NAN));
  for (auto* m : {&a, &b})
    for (__half& v : *m) v = static_cast<__half>(random(gen));
  const int blocks = (n + 63) / 64;
  launch({blocks, blocks}, {16, 16}, [&] { matmul_fast(a.data(), b.data(), c.data(), n); });
  double worst = 0, largest = 0;
  for (int row = 0; row < n; ++row)
    for (int col = 0; col < n; ++col) {
      double want = 0;
      for (int i = 0; i < n; ++i) want += static_cast<double>(a[row * n + i]) * b[i * n + col];
      largest = std::max(largest, std::fabs(want));
      const double error = std::fabs(c[row * n + col] - want);
      if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
    }
  std::printf("n = %d, values from %s to %s: error %.1e of the largest result\n", n, argv[3], argv[4], worst / largest);
  return worst / largest < 5e-4 ? 0 : 42;  // half of 2^-10 is 4.9e-4
}
