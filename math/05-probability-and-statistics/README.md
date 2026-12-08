# 05. Probability and statistics for measurement

<!-- continue: ../01-queueing/README.md -->

Every number you report from a system is a sample: an error rate from the requests you sent, a p99 from one run, "B is faster" from five runs of each. This guide is about the question that comes after the number: **how sure are you?** It covers four things the rest of the Blueprint uses without teaching: intervals for rates, how sure a percentile is, when a difference is real, and why a good alert can still be wrong most of the time. Each formula is checked against a simulation where the right answer is known, and then used on runs you've already recorded.

**Real systems:** [Core 02, lesson 08](../../2-core/02-python-runtime-and-honest-measurement/lessons/08-repeat-runs-and-confidence-intervals.md) taught repeat runs, the bootstrap and the A/A test; this guide assumes them. Later you'll meet "3 of 16 attacks leaked" in [Securing the AI layer](../../3-tracks/ai-infrastructure/04-securing-the-ai-layer/README.md), a p95 from 24 requests in the [inference gateway capstone](../../3-tracks/ai-infrastructure/05-capstone-inference-gateway/README.md), a drift alert in [ML for infrastructure](../../3-tracks/ai-infrastructure/01-ml-for-infrastructure/README.md), and burn-rate alerts in [Kubernetes and delivery](../../3-tracks/shared-units/kubernetes-and-delivery/README.md). When a tool or a model tells you "this change made it faster", these are the checks that tell you whether to believe it.

## Set up

This guide continues the `math-track` repository from [guide 01](../01-queueing/README.md) and needs nothing new installed: everything is in Python's standard library. Make a folder for it:

<!-- run: mkdir -p stats -->

~~~bash
mkdir -p stats
~~~

You'll also need the runs you recorded in Core 02 lesson 08, in `~/blueprint/kload/results/builds`. If you've deleted them, run that lesson's experiment again before the last section.

## Rates and their intervals

A **rate** is *k* events in *n* trials: failed requests, leaked secrets, jobs retried. The count *k* is **binomial**: each trial independently "succeeds" with the same probability *p*, and *k* counts the successes. The rate you observe, *k*/*n*, is an estimate of *p*, and you want an interval around it.

The textbook interval, **Wald's**, is *p̂* ± 1.96·√(*p̂*(1 − *p̂*)/*n*). It assumes *k* is roughly normal, which is true only when *n* is large and *p* isn't near 0 or 1. Near the edges it fails badly: with *k* = 0 it gives an interval of zero width, claiming the rate is exactly zero after any number of trials.

**Wilson's interval** comes from asking which values of *p* the observed *k* would be plausible for, instead of putting a symmetric band around *p̂*. Its centre is pulled towards ½, and its ends never cross 0 or 1. For *k* = 0 there's a shortcut worth remembering, the **rule of three**: no events in *n* trials means the rate is at most about 3/*n*, with 95% confidence.

A 95% interval makes a promise: over many experiments, it contains the true rate 95% of the time. That's called its **coverage**, and you can check it with a simulation, because in a simulation you know the true rate.

<!-- file: stats/rates.py -->
~~~python
"""Intervals for a rate: k events in n trials (errors, leaks, failed requests)."""

import math
import random

Z95 = 1.959964  # 95% of a normal distribution lies within this many standard deviations


def wald(k: int, n: int, z: float = Z95) -> tuple[float, float]:
    """The textbook interval: p ± z·sqrt(p(1 − p)/n). Shown here to see it fail."""
    p = k / n
    half = z * math.sqrt(p * (1 - p) / n)
    return max(0.0, p - half), min(1.0, p + half)


def wilson(k: int, n: int, z: float = Z95) -> tuple[float, float]:
    """Wilson's interval: still right for small n, and for k = 0 or k = n."""
    if n < 1 or not 0 <= k <= n:
        raise ValueError("need 0 <= k <= n and n >= 1")
    p = k / n
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z / (1 + z * z / n) * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return max(0.0, centre - half), min(1.0, centre + half)


def zero_events_upper(n: int, confidence: float = 0.95) -> float:
    """No events in n trials: the largest rate still consistent with that. About 3/n."""
    return 1 - (1 - confidence) ** (1 / n)


def coverage(interval, p: float, n: int, trials: int, seed: int = 1) -> float:
    """How often the interval contains the true rate p. A 95% interval should: 95% of the time."""
    rng = random.Random(seed)
    hits = 0
    for _ in range(trials):
        k = sum(rng.random() < p for _ in range(n))
        low, high = interval(k, n)
        hits += low <= p <= high
    return hits / trials


if __name__ == "__main__":
    print("coverage of a 95% interval, 20,000 simulated experiments each")
    for n in (16, 100):
        for p in (0.02, 0.1, 0.3):
            w, s = coverage(wald, p, n, 20_000), coverage(wilson, p, n, 20_000)
            print(f"  n {n:3}, true rate {p:.2f}: Wald {w:.3f}, Wilson {s:.3f}")
    low, high = wilson(3, 16)
    print(f"3 leaks in 16 attempts: {3 / 16:.1%}, 95% interval {low:.1%} to {high:.1%}")
    print(f"0 failures in 1,000 requests: rate at most {zero_events_upper(1000):.2%} (3/n = 0.30%)")
~~~

<!-- run: uv run python -m stats.rates > /dev/null -->

~~~bash
uv run python -m stats.rates
~~~

~~~text
coverage of a 95% interval, 20,000 simulated experiments each
  n  16, true rate 0.02: Wald 0.275, Wilson 0.961
  n  16, true rate 0.10: Wald 0.811, Wilson 0.934
  n  16, true rate 0.30: Wald 0.874, Wilson 0.949
  n 100, true rate 0.02: Wald 0.868, Wilson 0.949
  n 100, true rate 0.10: Wald 0.931, Wilson 0.938
  n 100, true rate 0.30: Wald 0.952, Wilson 0.939
3 leaks in 16 attempts: 18.8%, 95% interval 6.6% to 43.0%
0 failures in 1,000 requests: rate at most 0.30% (3/n = 0.30%)
~~~

With 16 trials and a true rate of 2%, Wald's "95%" interval contained the truth in only 27.5% of the experiments. Most of the time it saw no events at all and reported an interval of zero width. Wilson's stayed between 93.4% and 96.1% everywhere. Use Wilson's for any rate, and quote the interval, not just the rate: "3 of 16 leaked" means somewhere between one in fifteen and nearly one in two.

## How sure is a percentile?

A p99 from one run is also an estimate. There's a neat way to put an interval on it without assuming anything about the shape of the latencies. Each sample is below the true p99 with probability 0.99, independently, so **the number of samples below the true p99 is binomial(*n*, 0.99)**. That tells you which ranks the true p99 sits between: for 3,000 samples, the count lands between the 2,959th and the 2,981st with 95% probability, so those two samples are a 95% interval for the p99.

This also says when there's **no** interval. For the upper end to exist, there has to be a reasonable chance that at least one sample lies above the true p99. With *n* samples, the chance that none does is 0.99^*n*, and for a two-sided 95% interval that must be at most 2.5%. That needs 368 samples for a p99, 72 for a p95, and 3,688 for a p99.9. With fewer, your largest sample may well be below the true percentile, and nothing in your data can tell you how far.

<!-- file: stats/tails.py -->
~~~python
"""How sure is a percentile? Intervals for a quantile, from the samples alone."""

import math


def nearest_rank(xs: list[float], q: float) -> float:
    """The q-th quantile by nearest rank: the value at position ceil(q·n)."""
    ys = sorted(xs)
    return ys[max(0, math.ceil(q * len(ys)) - 1)]


def binom_cdf(k: int, n: int, p: float) -> float:
    """P(at most k successes in n trials), summed in logs so large n doesn't overflow."""
    if k < 0:
        return 0.0
    if k >= n:
        return 1.0
    total = 0.0
    for i in range(k + 1):
        log_term = (
            math.lgamma(n + 1)
            - math.lgamma(i + 1)
            - math.lgamma(n - i + 1)
            + i * math.log(p)
            + (n - i) * math.log1p(-p)
        )
        total += math.exp(log_term)
    return min(1.0, total)


def quantile_ci(xs: list[float], q: float, confidence: float = 0.95):
    """A confidence interval for the true q-quantile, with no assumption about the distribution.

    Each sample falls below the true quantile with probability q, so the count
    below it is binomial(n, q). Pick the ranks that count lands between with
    the given confidence. Either end is None when n is too small to have one.
    """
    ys = sorted(xs)
    n, tail = len(ys), (1 - confidence) / 2
    # below[r] = P(count < r): the chance that fewer than r samples fall below the quantile
    below, total = [0.0], 0.0
    for i in range(n):
        total += math.exp(
            math.lgamma(n + 1)
            - math.lgamma(i + 1)
            - math.lgamma(n - i + 1)
            + i * math.log(q)
            + (n - i) * math.log1p(-q)
        )
        below.append(min(1.0, total))
    # The r-th smallest sample is above the true quantile when fewer than r samples
    # fall below it. Lower end: the largest rank l with P(count < l) <= tail.
    lows = [r for r in range(1, n + 1) if below[r] <= tail]
    # Upper end: the smallest rank u with P(count >= u) <= tail.
    highs = [r for r in range(1, n + 1) if 1 - below[r] <= tail]
    low = ys[max(lows) - 1] if lows else None
    high = ys[min(highs) - 1] if highs else None
    return low, high


def samples_for_upper_bound(q: float, confidence: float = 0.95) -> int:
    """The fewest samples for a two-sided interval on the q-quantile to have an upper end."""
    return math.ceil(math.log((1 - confidence) / 2) / math.log(q))
~~~

`binom_cdf` adds up the binomial probabilities in logarithms: for 3,000 trials, the individual terms are far too small for ordinary floating-point numbers. `quantile_ci` builds the cumulative probabilities once, then reads off the ranks. Its first version, in writing this guide, had an off-by-one in those ranks; the test later in this guide is what caught it.

## Is the difference real?

A **p-value** answers one question: *if there were no difference at all, how often would chance alone produce a difference at least this big?* A small p-value says your result would be surprising without a real difference. It isn't the probability that there's no difference, and a large p-value doesn't show the two are the same: it says the data can't tell.

The **permutation test** computes it directly. If the change did nothing, the labels "A" and "B" on your runs are arbitrary, so any relabelling was equally likely. Pool the runs, try every way of splitting them into two groups of the original sizes, and count how often the split's difference is at least as large as the real one. With 5 runs against 5 there are 252 splits, so the test is exact. That also means the smallest p-value it can ever give is 2/252, about 0.008: the observed split and its mirror image. With 3 runs against 3 the smallest is 2/20 = 0.1, so that experiment can never reach 0.05, however large the difference. Decide how many runs you need before you start.

How many? That's **power**: the probability of finding a difference that really is there. For two rates, the number per arm is about (*z*₀.₉₇₅ + *z*₀.₈)² · (*p*₁(1 − *p*₁) + *p*₂(1 − *p*₂)) / (*p*₁ − *p*₂)² for 80% power, and small changes in small rates need a lot of traffic.

Two habits quietly break the 5% promise. **Peeking**, checking the result as data arrives and stopping when it looks significant, gives chance many tries. **Many comparisons** do the same: test 20 metrics that didn't change, and at least one will be "significant" 64% of the time. Holm's method fixes the second: sort the p-values, and compare the smallest with α/*m*, the next with α/(*m* − 1), and so on, stopping at the first that fails.

<!-- file: stats/tests.py -->
~~~python
"""Is the difference real? Permutation tests, power, peeking and many comparisons."""

import itertools
import math
import random
from statistics import NormalDist, fmean


def mean_difference(a: list[float], b: list[float]) -> float:
    return fmean(b) - fmean(a)


def permutation_test(a, b, statistic=mean_difference, rounds: int = 20_000, seed: int = 1) -> float:
    """Two-sided p-value: how often a random relabelling of the pooled runs gives a
    difference at least as large as the one observed. Exact when the relabellings
    are few enough to list (5 runs against 5 has 252), sampled otherwise."""
    pooled = list(a) + list(b)
    observed = abs(statistic(a, b))
    n = len(a)

    def extreme(indices):
        chosen = set(indices)
        first = [x for i, x in enumerate(pooled) if i in chosen]
        second = [x for i, x in enumerate(pooled) if i not in chosen]
        return abs(statistic(first, second)) >= observed - 1e-12

    if math.comb(len(pooled), n) <= rounds:
        splits = list(itertools.combinations(range(len(pooled)), n))
        return sum(extreme(s) for s in splits) / len(splits)
    rng = random.Random(seed)
    hits = sum(extreme(rng.sample(range(len(pooled)), n)) for _ in range(rounds))
    return (hits + 1) / (rounds + 1)


def two_proportions(k1: int, n1: int, k2: int, n2: int) -> float:
    """Two-sided p-value for 'the two rates differ', by the normal approximation."""
    pooled = (k1 + k2) / (n1 + n2)
    se = math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2))
    if se == 0:
        return 1.0
    z = (k2 / n2 - k1 / n1) / se
    return 2 * (1 - NormalDist().cdf(abs(z)))


def sample_size(p1: float, p2: float, alpha: float = 0.05, power: float = 0.8) -> int:
    """Requests per arm to detect a rate moving from p1 to p2, with this power."""
    z = NormalDist().inv_cdf(1 - alpha / 2) + NormalDist().inv_cdf(power)
    return math.ceil(z * z * (p1 * (1 - p1) + p2 * (1 - p2)) / (p1 - p2) ** 2)


def simulated_power(p1: float, p2: float, n: int, experiments: int = 2_000, seed: int = 2) -> float:
    """How often an experiment with n per arm finds the difference that really is there."""
    rng = random.Random(seed)
    found = 0
    for _ in range(experiments):
        k1 = sum(rng.random() < p1 for _ in range(n))
        k2 = sum(rng.random() < p2 for _ in range(n))
        found += two_proportions(k1, n, k2, n) < 0.05
    return found / experiments


def peeking(looks: int, per_look: int, experiments: int = 2_000, seed: int = 3) -> float:
    """An A/A test checked after every batch, stopping at the first p < 0.05.
    Returns how often it wrongly declares a difference."""
    rng = random.Random(seed)
    false_alarms = 0
    for _ in range(experiments):
        a, b = [], []
        for _ in range(looks):
            a += [rng.gauss(0, 1) for _ in range(per_look)]
            b += [rng.gauss(0, 1) for _ in range(per_look)]
            z = (fmean(b) - fmean(a)) / math.sqrt(2 / len(a))
            if 2 * (1 - NormalDist().cdf(abs(z))) < 0.05:
                false_alarms += 1
                break
    return false_alarms / experiments


def holm(pvalues: list[float], alpha: float = 0.05) -> list[bool]:
    """Which of many results to call significant, keeping the chance of any false one at alpha."""
    order = sorted(range(len(pvalues)), key=lambda i: pvalues[i])
    keep = [False] * len(pvalues)
    for rank, i in enumerate(order):
        if pvalues[i] > alpha / (len(pvalues) - rank):
            break
        keep[i] = True
    return keep


if __name__ == "__main__":
    n = sample_size(0.01, 0.012)
    print(f"error rate 1.0% -> 1.2%: {n:,} requests per arm for 80% power")
    full = simulated_power(0.01, 0.012, n, experiments=400)
    tenth = simulated_power(0.01, 0.012, n // 10, experiments=400)
    print(f"  simulated power at that size: {full:.2f}")
    print(f"  at a tenth of it ({n // 10:,} per arm): {tenth:.2f}")
    print("A/A tests that stop at the first p < 0.05:")
    for looks in (1, 5, 20):
        print(f"  {looks:2} looks: {peeking(looks, 50):.1%} declare a difference")
    print(f"20 metrics, none changed: P(at least one p < 0.05) = {1 - 0.95**20:.0%}")
~~~

<!-- run: uv run python -m stats.tests > /dev/null -->

~~~bash
uv run python -m stats.tests
~~~

~~~text
error rate 1.0% -> 1.2%: 42,691 requests per arm for 80% power
  simulated power at that size: 0.81
  at a tenth of it (4,269 per arm): 0.13
A/A tests that stop at the first p < 0.05:
   1 looks: 6.0% declare a difference
   5 looks: 13.4% declare a difference
  20 looks: 23.8% declare a difference
20 metrics, none changed: P(at least one p < 0.05) = 64%
~~~

Detecting an error rate moving from 1.0% to 1.2% takes about 43,000 requests per arm, and the simulation agrees: 81% power at that size. At a tenth of it, the experiment finds the real difference 13% of the time, so "no difference shown" would be the expected answer, and a wrong one. The A/A test that checks once is wrong 6.0% of the time (5%, give or take the simulation's own noise of about one point). Checked five times it's wrong 13.4% of the time, and checked twenty times, 23.8%.

## Base rates, alerts and calibration

**Bayes' rule** turns "how good is the detector?" into "how likely is the thing, given the alert?":

P(real | alert) = P(alert | real) · P(real) / P(alert)

The middle term, P(real), is the **base rate**, and it decides almost everything. A drift detector that catches 95% of real drift and raises a false alarm in 2% of windows sounds excellent. If real drift happens in 0.5% of windows, though, most alerts are false.

The same arithmetic explains **burn-rate alerts**. A 99.9% objective allows 0.1% errors; a fast-burn alert fires when the last window's error rate is above 14.4 times that, 1.44%. Whether it fires on noise depends on how many requests the window holds, which is a binomial tail you can compute.

Finally, **calibration**: when a model says "70% likely", does it happen 70% of the time? Group predictions into bins and compare each bin's mean prediction with how often the event happened. The **Brier score**, the mean squared gap between prediction and outcome, rewards being both calibrated and decisive.

<!-- file: stats/bayes.py -->
~~~python
"""Base rates, alerts that fire on noise, and whether predicted probabilities mean what they say."""

import math
import random
from statistics import fmean

from stats.tails import binom_cdf


def posterior(prior: float, hit_rate: float, false_alarm_rate: float) -> float:
    """P(real problem | alert), by Bayes' rule."""
    real = hit_rate * prior
    return real / (real + false_alarm_rate * (1 - prior))


def burn_alert_chance(true_rate: float, requests: int, threshold_rate: float) -> float:
    """P(a window of `requests` shows an error rate of at least threshold_rate)."""
    errors_needed = math.ceil(threshold_rate * requests)
    return 1 - binom_cdf(errors_needed - 1, requests, true_rate)


def reliability(predicted: list[float], happened: list[bool], bins: int = 5):
    """Bin the predictions; in each bin, compare the mean prediction with how often it happened."""
    rows = []
    for b in range(bins):
        low, high = b / bins, (b + 1) / bins
        inside = [
            (p, h)
            for p, h in zip(predicted, happened, strict=True)
            if low <= p < high or (b == bins - 1 and p == 1.0)
        ]
        if inside:
            rows.append((fmean(p for p, _ in inside), fmean(h for _, h in inside), len(inside)))
    return rows


def brier(predicted: list[float], happened: list[bool]) -> float:
    """Mean squared gap between the prediction and what happened (0 or 1). Lower is better."""
    return fmean((p - h) ** 2 for p, h in zip(predicted, happened, strict=True))


def calibration_demo(seed: int = 4, n: int = 20_000):
    """A model that knows each case's true probability, and one that's overconfident about it."""
    rng = random.Random(seed)
    truth = [rng.betavariate(1.5, 4) for _ in range(n)]
    happened = [rng.random() < p for p in truth]

    def overconfident(p):  # doubles the log-odds: pushes every prediction towards 0 or 1
        z = 2 * math.log(p / (1 - p))
        return 1 / (1 + math.exp(-z))

    return truth, [overconfident(p) for p in truth], happened


if __name__ == "__main__":
    p = posterior(prior=0.005, hit_rate=0.95, false_alarm_rate=0.02)
    print("detector: catches 95%, false alarm 2% of windows; real drift in 0.5% of windows")
    print(f"  P(real | alert) = {p:.0%}")
    rng = random.Random(5)
    windows = 200_000
    real = [rng.random() < 0.005 for _ in range(windows)]
    alert = [(rng.random() < 0.95) if r else (rng.random() < 0.02) for r in real]
    hits = sum(a and r for a, r in zip(alert, real, strict=True))
    print(f"  simulated over {windows:,} windows: {hits / sum(alert):.0%} of alerts were real")
    print("burn-rate alert at 14.4x a 99.9% SLO (fires above 1.44% errors in the window):")
    for requests in (50, 200, 1_000, 10_000):
        quiet = burn_alert_chance(0.001, requests, 0.0144)
        burning = burn_alert_chance(0.0144 * 1.5, requests, 0.0144)
        print(
            f"  window of {requests:6,} requests: fires {quiet:.2%} of the time at exactly"
            f" the budget, {burning:.0%} when burning 21.6x"
        )
    truth, sharp, happened = calibration_demo()
    print("calibration (mean predicted vs observed, per bin):")
    for name, predicted in (("honest", truth), ("overconfident", sharp)):
        rows = ", ".join(f"{m:.2f}/{o:.2f}" for m, o, _ in reliability(predicted, happened))
        print(f"  {name:13} {rows}; Brier {brier(predicted, happened):.4f}")
~~~

<!-- run: uv run python -m stats.bayes > /dev/null -->

~~~bash
uv run python -m stats.bayes
~~~

~~~text
detector: catches 95%, false alarm 2% of windows; real drift in 0.5% of windows
  P(real | alert) = 19%
  simulated over 200,000 windows: 20% of alerts were real
burn-rate alert at 14.4x a 99.9% SLO (fires above 1.44% errors in the window):
  window of     50 requests: fires 4.88% of the time at exactly the budget, 66% when burning 21.6x
  window of    200 requests: fires 0.11% of the time at exactly the budget, 81% when burning 21.6x
  window of  1,000 requests: fires 0.00% of the time at exactly the budget, 95% when burning 21.6x
  window of 10,000 requests: fires 0.00% of the time at exactly the budget, 100% when burning 21.6x
calibration (mean predicted vs observed, per bin):
  honest        0.11/0.11, 0.29/0.29, 0.49/0.48, 0.67/0.66, 0.85/0.81; Brier 0.1676
  overconfident 0.06/0.17, 0.29/0.38, 0.49/0.50, 0.69/0.59, 0.87/0.71; Brier 0.1798
~~~

Only about one alert in five was real, by the formula and by simulating 200,000 windows. A better detector helps less than you'd think; a lower false-alarm rate or a higher base rate (alerting on a narrower question) helps more. The burn-rate alert on a 50-request window fires 4.9% of the time with the service exactly on budget. Checked every minute, that's dozens of pages a day for nothing, which is why such alerts also require a minimum number of requests and a second, longer window. The overconfident model ranks cases exactly as well as the honest one, but in its top bin, "87% likely" happened 71% of the time.

## Test the formulas

Each test checks a formula against something known: a value worked out by hand, or a simulation where the truth is set in advance.

<!-- file: stats/test_stats.py -->
~~~python
import random
from statistics import NormalDist

import pytest

from stats.bayes import brier, burn_alert_chance, calibration_demo, posterior, reliability
from stats.rates import coverage, wald, wilson, zero_events_upper
from stats.tails import binom_cdf, nearest_rank, quantile_ci, samples_for_upper_bound
from stats.tests import holm, peeking, permutation_test, sample_size, two_proportions


def test_wilson_keeps_its_promise_where_wald_breaks():
    assert wilson(3, 16) == pytest.approx((0.0659, 0.4301), abs=1e-4)
    assert wilson(0, 10)[0] == 0 and wilson(10, 10)[1] == pytest.approx(1)
    assert zero_events_upper(1000) == pytest.approx(0.002991, abs=1e-6)
    assert coverage(wilson, 0.1, 16, 4_000) > 0.92
    assert coverage(wald, 0.1, 16, 4_000) < 0.85
    with pytest.raises(ValueError):
        wilson(5, 4)


def test_quantile_interval_contains_the_true_p99_95_percent_of_the_time():
    rng = random.Random(7)
    true_p99 = NormalDist(0, 0.5).inv_cdf(0.99)  # of log-latency; lognormal keeps the order
    hits = 0
    for _ in range(400):
        xs = [rng.gauss(0, 0.5) for _ in range(500)]
        low, high = quantile_ci(xs, 0.99)
        assert low is not None and high is not None, "500 samples should bound a p99"
        hits += low <= true_p99 <= high
    assert hits / 400 > 0.93


def test_small_samples_have_no_upper_end():
    xs = list(range(1, 25))
    assert quantile_ci(xs, 0.95)[1] is None
    assert nearest_rank(xs, 0.95) == 23  # the second-largest of 24
    assert samples_for_upper_bound(0.99) == 368
    assert binom_cdf(2, 10, 0.5) == pytest.approx(56 / 1024)


def test_permutation_test_is_exact_for_five_runs_each():
    assert permutation_test([1, 2, 3, 4, 5], [6, 7, 8, 9, 10]) == pytest.approx(2 / 252)
    assert permutation_test([1, 2, 3], [1, 2, 3]) == 1.0
    assert two_proportions(10, 1000, 10, 1000) == 1.0


def test_sizes_peeking_and_many_comparisons():
    assert sample_size(0.01, 0.012) == 42_691
    assert peeking(20, 50, experiments=600) > 0.15  # far above the 5% it claims
    assert holm([0.001, 0.02, 0.04, 0.5]) == [True, False, False, False]
    assert holm([0.001, 0.01, 0.012]) == [True, True, True]


def test_base_rates_and_noisy_windows():
    assert posterior(0.005, 0.95, 0.02) == pytest.approx(0.1927, abs=1e-4)
    rng = random.Random(8)
    fired = sum(sum(rng.random() < 0.001 for _ in range(50)) >= 1 for _ in range(20_000))
    assert burn_alert_chance(0.001, 50, 0.0144) == pytest.approx(fired / 20_000, abs=0.006)


def test_an_honest_model_is_calibrated_and_an_overconfident_one_is_not():
    truth, sharp, happened = calibration_demo()
    # Each bin's observed rate is itself a sample: allow three standard errors.
    for mean, observed, count in reliability(truth, happened):
        assert abs(mean - observed) < 3 * (observed * (1 - observed) / count) ** 0.5
    assert any(
        abs(mean - observed) > 3 * (observed * (1 - observed) / count) ** 0.5
        for mean, observed, count in reliability(sharp, happened)
    )
    assert brier(truth, happened) < brier(sharp, happened)
~~~

<!-- run: uv run pytest -q stats && uv run ruff format --check . && uv run ruff check . -->

~~~bash
uv run pytest -q stats
~~~

~~~text
.......                                                                  [100%]
7 passed in 0.94s
~~~

The calibration test doesn't use a fixed tolerance. Each bin's observed rate is a sample too, so it allows three standard errors for that bin's count; a bin of 59 predictions is far noisier than one of 8,000.

**Break it.** In `quantile_ci`, change `below[r]` to `below[r - 1]` in both lists: the off-by-one this guide's own first version had. Run the tests:

~~~text
E           AssertionError: 500 samples should bound a p99
E           assert (0.9431904217022374 is not None and None is not None)
FAILED stats/test_stats.py::test_quantile_interval_contains_the_true_p99_95_percent_of_the_time
1 failed, 6 passed in 0.64s
~~~

The hand-worked cases all still pass. Only the coverage test notices: shifted by one rank, a 500-sample p99 lost its upper end. A test that checks a statistical method against a simulated truth catches mistakes that a few examples won't. Put it back.

## Your own runs

Now the methods on real data: the fifteen runs from Core 02 lesson 08, five each of Switchyard's plain build, the same build again (the A/A test), and its race-detector build, at 1,000 requests a second for 3 seconds.

<!-- file: stats/own.py -->
~~~python
"""Apply the guide to your own runs: kload's results/builds from Core 02 lesson 08.

Usage: uv run python -m stats.own ~/blueprint/kload/results/builds
"""

import csv
import random
import sys
from pathlib import Path
from statistics import fmean, stdev

from stats.rates import wilson
from stats.tails import nearest_rank, quantile_ci
from stats.tests import permutation_test


def load_run(path: Path) -> tuple[list[float], int]:
    """Latencies in ms of the successful requests, and how many requests failed."""
    latencies, failed = [], 0
    with path.open(newline="") as f:
        for row in csv.DictReader(f):
            if row["status"].startswith("2") and not row["error"]:
                latencies.append(float(row["latency_s"]) * 1000)
            else:
                failed += 1
    return latencies, failed


def smallest_detectable(sd: float, runs: int, power: float = 0.8, trials: int = 300) -> float:
    """The smallest true difference in a per-run statistic that `runs` against `runs`
    detects (permutation p < 0.05) at least `power` of the time, if runs vary by sd."""
    rng = random.Random(9)
    effect = sd / 4
    while True:
        found = 0
        for _ in range(trials):
            a = [rng.gauss(0, sd) for _ in range(runs)]
            b = [rng.gauss(effect, sd) for _ in range(runs)]
            found += permutation_test(a, b) < 0.05
        if found / trials >= power:
            return effect
        effect += sd / 4


def main(results: Path) -> None:
    builds = {}
    for build in ("plain", "plain-again", "race"):
        runs = sorted((results / build).glob("run*.csv"))
        if not runs:
            raise SystemExit(
                f"no runs in {results / build}: run Core 02 lesson 08's experiment first"
            )
        builds[build] = [load_run(r) for r in runs]

    for build, runs in builds.items():
        requests = sum(len(lat) + failed for lat, failed in runs)
        failed = sum(failed for _, failed in runs)
        low, high = wilson(failed, requests)
        print(
            f"{build}: {failed} failed of {requests:,} requests; failure rate 95% CI "
            f"{low:.3%} to {high:.3%}"
        )
        for i, (lat, _) in enumerate(runs, start=1):
            lo, hi = quantile_ci(lat, 0.99)
            print(
                f"  run {i}: p99 {nearest_rank(lat, 0.99):.2f} ms, 95% CI {lo:.2f} to {hi:.2f} "
                f"({len(lat):,} requests)"
            )
        pooled = [x for lat, _ in runs for x in lat]
        mean_p99 = fmean(nearest_rank(lat, 0.99) for lat, _ in runs)
        print(
            f"  pooled p99 {nearest_rank(pooled, 0.99):.3f} ms; mean of the runs' p99s "
            f"{mean_p99:.3f} ms"
        )

    def per_run(build, q):
        return [nearest_rank(lat, q) for lat, _ in builds[build]]

    for other in ("plain-again", "race"):
        for q, name in ((0.5, "p50"), (0.99, "p99")):
            a, b = per_run("plain", q), per_run(other, q)
            p = permutation_test(a, b)
            print(
                f"plain vs {other}, {name}: {fmean(b) - fmean(a):+.3f} ms, exact permutation "
                f"p = {p:.3f} (of 252 ways to split 10 runs)"
            )
    aa = per_run("plain", 0.99) + per_run("plain-again", 0.99)
    sd = stdev(aa)
    print(
        f"run-to-run sd of p99 (10 A/A runs): {sd:.3f} ms; 5 runs against 5 detect, 80% of "
        f"the time, a p99 difference of about {smallest_detectable(sd, 5):.3f} ms"
    )


if __name__ == "__main__":
    main(Path(sys.argv[1]).expanduser())
~~~

<!-- run: uv run python -m py_compile stats/own.py -->

~~~bash
uv run python -m stats.own ~/blueprint/kload/results/builds
~~~

The reference runs, recorded on one laptop:

~~~text
plain: 0 failed of 15,000 requests; failure rate 95% CI 0.000% to 0.026%
  run 1: p99 1.66 ms, 95% CI 1.59 to 1.72 (3,000 requests)
  run 2: p99 1.69 ms, 95% CI 1.62 to 1.74 (3,000 requests)
  run 3: p99 1.64 ms, 95% CI 1.62 to 1.70 (3,000 requests)
  run 4: p99 1.70 ms, 95% CI 1.65 to 1.77 (3,000 requests)
  run 5: p99 1.68 ms, 95% CI 1.64 to 1.78 (3,000 requests)
  pooled p99 1.675 ms; mean of the runs' p99s 1.673 ms
plain-again: 0 failed of 15,000 requests; failure rate 95% CI 0.000% to 0.026%
  run 1: p99 1.69 ms, 95% CI 1.64 to 1.73 (3,000 requests)
  run 2: p99 1.69 ms, 95% CI 1.64 to 1.76 (3,000 requests)
  run 3: p99 1.58 ms, 95% CI 1.54 to 1.66 (3,000 requests)
  run 4: p99 1.72 ms, 95% CI 1.68 to 1.79 (3,000 requests)
  run 5: p99 1.68 ms, 95% CI 1.64 to 1.73 (3,000 requests)
  pooled p99 1.685 ms; mean of the runs' p99s 1.672 ms
race: 0 failed of 15,000 requests; failure rate 95% CI 0.000% to 0.026%
  run 1: p99 1.83 ms, 95% CI 1.79 to 1.89 (3,000 requests)
  run 2: p99 1.83 ms, 95% CI 1.78 to 1.96 (3,000 requests)
  run 3: p99 1.94 ms, 95% CI 1.86 to 2.10 (3,000 requests)
  run 4: p99 2.11 ms, 95% CI 2.06 to 2.27 (3,000 requests)
  run 5: p99 1.84 ms, 95% CI 1.80 to 1.91 (3,000 requests)
  pooled p99 1.925 ms; mean of the runs' p99s 1.908 ms
plain vs plain-again, p50: -0.004 ms, exact permutation p = 0.595 (of 252 ways to split 10 runs)
plain vs plain-again, p99: -0.001 ms, exact permutation p = 1.000 (of 252 ways to split 10 runs)
plain vs race, p50: +0.153 ms, exact permutation p = 0.008 (of 252 ways to split 10 runs)
plain vs race, p99: +0.235 ms, exact permutation p = 0.008 (of 252 ways to split 10 runs)
run-to-run sd of p99 (10 A/A runs): 0.039 ms; 5 runs against 5 detect, 80% of the time, a p99 difference of about 0.087 ms
~~~

Read it from the top:

- **No failures in 15,000 requests** doesn't mean a failure rate of zero. It means at most 0.026% (the rule of three gives 0.020%). By the rule of three, claiming "under 0.01%" takes about 30,000 requests without a failure.
- **Each run's p99 comes with an interval 0.08 to 0.24 ms wide**, from 3,000 requests. But the race build's five p99s run from 1.83 to 2.11 ms, and run 4's interval doesn't overlap run 1's. The runs differ by more than their own sampling uncertainty, which is why lesson 08 treated the run, not the request, as the unit of evidence.
- **Pooled and averaged p99s agree here** because the runs are alike. When they aren't (a slow run, servers with different loads), the mean of the runs' p99s isn't the p99 of all the requests. Pool the raw latencies, or merge histograms; never average percentiles.
- **The permutation tests** agree with lesson 08's bootstrap intervals. The A/A test shows nothing (p = 0.60 and 1.00). The race build is slower at both the p50 and the p99, with p = 0.008: the smallest p-value 5 runs against 5 can give, because every race run was slower than every plain one.
- **The power line** tells you what this design could have missed: with runs varying by 0.039 ms, 5 against 5 reliably finds a p99 difference of about 0.09 ms. A change that moves the p99 by 0.05 ms could well come out "no difference shown" with this experiment.

## What to do with this

- **Quote intervals, not points:** a rate with Wilson's interval, a percentile with its order-statistic interval. Say "not enough data" when the interval has no end.
- **Count samples before you count on a percentile.** A p99 needs a few hundred samples, a p99.9 a few thousand, per run.
- **Fix the sample size and the analysis before you look**, and look once. If you must look early, plan for it.
- **Correct for the number of comparisons** when you test many metrics, or report them all.
- **Ask for the base rate** behind any alert or detector, and work out how often it will be wrong before it pages anyone.
- **Check a model's probabilities**, not just its ranking, before anything acts on them.

## Limits

- **Independence.** Every interval here assumes the samples are independent. Requests in one run share that run's conditions, so a single run's p99 interval is narrower than its real uncertainty; that's why comparisons use whole runs.
- **Approximations.** `two_proportions` and `sample_size` use the normal approximation, which is poor when the expected count of events is below about 10. Use a permutation test, or more traffic, then.
- **Simulation noise.** Every simulated rate here is itself an estimate: the 6.0% from a single look is 5% plus the noise of 2,000 experiments.
- **One machine.** The recorded runs are from one laptop at one rate. Yours will differ in every number; the conclusions should not.

## Practice

Solve these alone, and check with a simulation. There are no solutions here.

1. Your service failed 4 of 12,000 requests yesterday and 11 of 14,000 today. Give each day's rate with its interval. Is today worse? Test it two ways: with `two_proportions` and with a permutation test on the individual requests.
2. How many runs of 3,000 requests each do you need for a 95% interval on the p99.9 of one build? Is it better to run longer, or more often? Use lesson 08's point about the unit of evidence in your answer.
3. Add a simulated A/B test of a latency change to `tests.py`: each run's p99 is normal with the standard deviation you measured, and the change adds 0.05 ms. Find how many runs per arm give 80% power.
4. Write a sequential rule that may look five times and still declares a false difference at most 5% of the time (try splitting α across the looks). Check it with `peeking`'s simulation.
5. A canary check runs on every reply. It catches 99% of real leaks and alarms on 0.1% of ordinary replies, and real leaks are 1 in 100,000 replies. What fraction of its alarms are real? What would you change?
6. When you reach ML for infrastructure, bin its model's predictions as in `reliability`. The model predicts a duration, not a probability: what would you check instead?

## Read

- Alan Agresti and Brent Coull, *Approximate Is Better than "Exact" for Interval Estimation of Binomial Proportions*, The American Statistician, 1998: why Wilson-style intervals beat Wald's.
- Rob Hyndman and Yanan Fan, *Sample Quantiles in Statistical Packages*, The American Statistician, 1996, on the many ways to compute a percentile.
- Bradley Efron and Robert Tibshirani, *An Introduction to the Bootstrap*: resampling and permutation tests, from the people who invented the bootstrap.
- Ron Kohavi, Diane Tang and Ya Xu, *Trustworthy Online Controlled Experiments*: A/B tests in practice, including power, peeking and A/A tests.
- Glenn Brier, *Verification of Forecasts Expressed in Terms of Probability*, Monthly Weather Review, 1950: the score, from weather forecasting.
