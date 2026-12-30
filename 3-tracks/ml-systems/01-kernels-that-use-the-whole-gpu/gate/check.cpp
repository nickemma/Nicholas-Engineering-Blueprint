// Runs the lab's kernels on the CPU against double references, with data and sizes that
// the lessons' own checks don't use.
//
// usage: check SEED GROUP   GROUP: naive, tiled, registers, ahead, half or softmax
#include <algorithm>
#include <cstdio>
#include <functional>
#include <random>
#include <string>

#include "cpu.h"
#include "matmul_ahead.cuh"
#include "matmul_half.cuh"
#include "matmul_naive.cuh"
#include "matmul_registers.cuh"
#include "matmul_tiled.cuh"
#include "softmax.cuh"

static int failed = 0;
static void report(bool ok, const std::string& what, double error, double limit) {
  failed += !ok;
  if (!ok) std::printf("FAIL  %s: error %.1e, at most %.1e allowed\n", what.c_str(), error, limit);
}
static void group(const char* name, int cases, int before) {
  if (failed == before) std::printf("PASS  %s: %d cases\n", name, cases);
}
// NaN counts as the largest error of all.
static void keep(double& worst, double error) {
  if (!(error <= worst)) worst = std::isnan(error) ? INFINITY : error;
}
static dim3 blocks(int n, int wide, int high) { return {(n + wide - 1) / wide, (n + high - 1) / high}; }

template <class T>
struct Matrices {
  int n;
  // Exactly n * n numbers each, so that AddressSanitizer sees the first bad access.
  std::vector<T> a, b, c;
  Matrices(int n, unsigned seed, float low, float high) : n(n), a(n * n), b(n * n), c(n * n, T(NAN)) {
    std::mt19937 gen(seed);
    std::uniform_real_distribution<float> random(low, high);
    for (auto* m : {&a, &b})
      for (T& v : *m) v = static_cast<T>(random(gen));
  }
  // The largest error, as a share of the largest result.
  double error() const {
    double worst = 0, largest = 0;
    for (int row = 0; row < n; ++row)
      for (int col = 0; col < n; ++col) {
        double want = 0;
        for (int i = 0; i < n; ++i) want += static_cast<double>(a[row * n + i]) * b[i * n + col];
        largest = std::max(largest, std::fabs(want));
        keep(worst, std::fabs(c[row * n + col] - want));
      }
    return worst / largest;
  }
};

static void matmul(unsigned seed, const std::string& only) {
  using Kernel = std::function<void(const float*, const float*, float*, int)>;
  const std::pair<const char*, Kernel> kernels[] = {
      {"naive", [](auto a, auto b, auto c, int n) { launch(blocks(n, 32, 8), {32, 8}, [=] { matmul_naive(a, b, c, n); }); }},
      {"tiled<16>", [](auto a, auto b, auto c, int n) { launch(blocks(n, 16, 16), {16, 16}, [=] { matmul_tiled<16>(a, b, c, n); }); }},
      {"registers<32, 4>", [](auto a, auto b, auto c, int n) { launch(blocks(n, 32, 32), {8, 8}, [=] { matmul_registers<32, 4>(a, b, c, n); }); }},
      {"registers<64, 4>", [](auto a, auto b, auto c, int n) { launch(blocks(n, 64, 64), {16, 16}, [=] { matmul_registers<64, 4>(a, b, c, n); }); }},
      {"ahead<64, 4>", [](auto a, auto b, auto c, int n) { launch(blocks(n, 64, 64), {16, 16}, [=] { matmul_ahead<64, 4>(a, b, c, n); }); }},
  };
  int cases = 0;
  const int before = failed;
  for (const auto& [name, kernel] : kernels) {
    if (std::string(name).rfind(only, 0) != 0) continue;
    for (const int n : {3, 17, 64, 65, 97, 131}) {
      Matrices<float> m(n, seed + n, -1, 1);
      kernel(m.a.data(), m.b.data(), m.c.data(), n);
      ++cases;
      const double error = m.error();
      report(error < 1e-5, "matmul_" + std::string(name) + ", n = " + std::to_string(n), error, 1e-5);
    }
  }
  group(("matmul_" + only).c_str(), cases, before);
}

static void half(unsigned seed) {
  int cases = 0;
  const int before = failed;
  for (const int n : {5, 64, 130, 200}) {
    // All positive: the sums only grow, which is the hard case.
    Matrices<__half> m(n, seed + n, 0, 1);
    launch(blocks(n, 64, 64), {16, 16}, [&] { matmul_half<FloatSums>(m.a.data(), m.b.data(), m.c.data(), n); });
    ++cases;
    const double error = m.error();
    report(error < 6e-4, "matmul_half<FloatSums>, n = " + std::to_string(n), error, 6e-4);
  }
  group("half precision, summed in float", cases, before);
}

static void soft(unsigned seed) {
  const std::pair<const char*, std::function<float(int, float)>> rows[] = {
      {"scores to 5", [](int, float r) { return 5 * r; }},
      {"scores to 1000", [](int, float r) { return 1000 * r; }},
      {"scores near -5000", [](int, float r) { return r - 5000; }},
      {"scores near 1e30", [](int, float) { return 1e30f; }},
      {"one score left by the mask", [](int i, float r) { return i ? -INFINITY : r; }},
  };
  int cases = 0;
  const int before = failed;
  for (const auto& [name, score] : rows)
    for (const int n : {1, 33, 64, 700}) {
      constexpr int ROWS = 2;
      std::mt19937 gen(seed + n);
      std::uniform_real_distribution<float> random(-1, 1);
      std::vector<float> x(ROWS * n), y(ROWS * n, NAN);
      for (int i = 0; i < ROWS * n; ++i) x[i] = score(i % n, random(gen));
      launch({ROWS, 1}, {128, 1}, [&] { softmax(x.data(), y.data(), n); });
      double worst = 0;
      for (int row = 0; row < ROWS; ++row) {
        const float* in = &x[row * n];
        const double top = *std::max_element(in, in + n);
        double sum = 0;
        for (int i = 0; i < n; ++i) sum += std::exp(in[i] - top);
        for (int i = 0; i < n; ++i) keep(worst, std::fabs(y[row * n + i] - std::exp(in[i] - top) / sum));
      }
      ++cases;
      report(worst < 1e-6, std::string("softmax, ") + name + ", n = " + std::to_string(n), worst, 1e-6);
    }
  group("softmax", cases, before);
}

int main(int argc, char** argv) {
  if (argc != 3) return std::puts("usage: check SEED GROUP"), 2;
  const unsigned seed = std::stoul(argv[1]);
  const std::string only = argv[2];
  if (only == "half") half(seed);
  else if (only == "softmax") soft(seed);
  else matmul(seed, only);
  return failed ? 42 : 0;
}
