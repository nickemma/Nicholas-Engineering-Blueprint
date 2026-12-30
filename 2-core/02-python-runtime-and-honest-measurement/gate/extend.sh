#!/usr/bin/env bash
# Checker for "Extend what you built" in core 02 (optional practice).
#
#   bash gate/extend.sh ~/blueprint/kload             # both extensions
#   bash gate/extend.sh ~/blueprint/kload arrivals    # Extension 1 only
#   bash gate/extend.sh ~/blueprint/kload budget      # Extension 2 only
#
# It runs YOUR kload against the gate's own server, which logs when each
# request really arrived, and against runs of known latency that it writes
# itself, and checks the features from exercises.md. It contains no
# solution. At the end it runs the module's gate, because an extension must
# not break what you built. Exits 0 when every check passes, 1 otherwise.
# Works on Linux and macOS (bash 3.2). Needs go and uv; takes about two minutes.

set -u

dir=${1:-}
only=${2:-all}
gate=$(cd "$(dirname "$0")" && pwd -P)
failed=0
pass() { echo "PASS  $1"; }
fail() {
  echo "FAIL  $1"
  while IFS= read -r l; do echo "      $l"; done <<< "$2"
  failed=1
}

if [ -z "$dir" ] || [ ! -f "$dir/pyproject.toml" ]; then
  echo "usage: bash gate/extend.sh FOLDER [arrivals|budget]   (FOLDER is your kload uv project)"
  exit 1
fi
dir=$(cd "$dir" && pwd -P)
work=$(mktemp -d)
target_pid=""
# shellcheck disable=SC2317  # called by the trap
cleanup() {
  [ -n "$target_pid" ] && kill -KILL "$target_pid" 2>/dev/null
  rm -rf "$work"
}
trap cleanup EXIT

cat > "$work/check.py" <<'PY'
import csv, json, os, random, re, signal, statistics, subprocess, sys

HEADER = ["request", "scheduled_s", "sent_s", "latency_s", "status", "error"]


def run(seconds, out, err, *cmd):
    with open(out, "w") as o, open(err, "w") as e:
        proc = subprocess.Popen(cmd, stdout=o, stderr=e, start_new_session=True)
        try:
            return proc.wait(timeout=float(seconds))
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
    with open(err, "a") as e:
        e.write(f"timed out after {seconds} s\n")
    return 124


def scheduled(path):
    with open(path, newline="") as f:
        rows = list(csv.reader(f))
    if rows[0] != HEADER:
        sys.exit(f"{path}: the header isn't {','.join(HEADER)}")
    return [r[1] for r in rows[1:]]


def cv(times):
    gaps = [b - a for a, b in zip(times, times[1:])]
    return statistics.stdev(gaps) / statistics.mean(gaps)


def poisson(csv_path, log_path, rate, duration):
    """The schedule in the CSV, and the arrivals the server logged, look like Poisson traffic."""
    rate, duration = float(rate), float(duration)
    due = [float(s) for s in scheduled(csv_path)]
    problems = []
    expected = rate * duration
    if not 0.85 * expected <= len(due) <= 1.15 * expected:
        problems.append(f"{len(due)} requests; about {expected:g} expected at {rate:g}/s for {duration:g} s")
    if due != sorted(due) or (due and (due[0] < 0 or due[-1] >= duration)):
        problems.append("scheduled_s must rise, and stay between 0 and the duration")
    c = cv(due) if len(due) > 2 else 0
    if not 0.85 <= c <= 1.15:
        problems.append(f"the gaps between scheduled times vary by {c:.2f} of their mean; random arrivals vary by about 1.0 (evenly spaced: 0)")
    starts = sorted(int(line.split()[0]) / 1e9 for line in open(log_path) if line.strip())
    a = cv(starts) if len(starts) > 2 else 0
    if a < 0.7:
        problems.append(f"the server saw evenly spaced arrivals (gaps vary by {a:.2f} of their mean): the schedule isn't what was sent")
    print(f"{len(due)} requests scheduled; gaps vary by {c:.2f} of their mean; at the server, {a:.2f}")
    if problems:
        sys.exit("\n".join(problems))


def same(a, b, want):
    equal = scheduled(a) == scheduled(b)
    if equal != (want == "same"):
        sys.exit("the two schedules are " + ("identical" if equal else "different") + f", want {want}")


def uniform(path, rate):
    due = scheduled(path)
    want = [f"{i / float(rate):.6f}" for i in range(len(due))]
    if due != want:
        sys.exit(f"scheduled_s should be i / rate exactly; first values: {due[:4]}")


def seed_of(json_path):
    settings = json.load(open(json_path))
    seed = settings.get("seed")
    if not isinstance(seed, int):
        sys.exit(f"the saved settings have no whole-number seed: {settings.get('seed')!r}")
    print(seed)


def synthetic(folder):
    """Five runs per side, p99 about 6.4 ms in a; b 5 ms slower; c the same as a; d 3 ms
    faster; e about 5 ms slower too, but its runs vary by a couple of ms."""
    for name, shift in (("a", 0.0), ("b", 5.0), ("c", 0.0), ("d", -3.0), ("e", 5.0)):
        os.makedirs(os.path.join(folder, name))
        for run_number in range(5):
            seed = run_number + (10 if name == "c" else 0)
            rng = random.Random(seed)
            run_shift = random.Random(100 + seed).gauss(0, 0.05)
            if name == "e":
                run_shift = (-2.0, 1.5, -1.0, 2.0, -0.5)[run_number]
            with open(os.path.join(folder, name, f"run{run_number}.csv"), "w", newline="") as f:
                w = csv.writer(f)
                w.writerow(HEADER)
                for i in range(400):
                    latency = 5 + shift + run_shift + rng.expovariate(1 / 0.3)
                    w.writerow([i, f"{i / 200:.6f}", f"{i / 200 + 0.0005:.6f}", f"{latency / 1000:.6f}", 201, ""])


if __name__ == "__main__":
    result = globals()[sys.argv[1]](*sys.argv[2:])
    sys.exit(result if isinstance(result, int) else 0)
PY
if ! pybin=$(cd "$work" && uv run --quiet --no-project --python 3.14 python -c 'import sys; print(sys.executable)' 2>&1); then
  echo "can't run Python 3.14 with uv: $pybin"
  exit 1
fi
py() { "$pybin" -I "$work/check.py" "$@"; }
indent() { while IFS= read -r l; do echo "      $l"; done; }
kl() { # SECONDS NAME ARGS...: run kload, output in $work/NAME.out and .err, status in $status
  local seconds=$1 name=$2
  shift 2
  (cd "$dir" && py run "$seconds" "$work/$name.out" "$work/$name.err" uv run --quiet kload "$@")
  status=$?
}
show() { cat "$work/$1.out" "$work/$1.err"; }

# ---------------------------------------------------------------- Extension 1: random arrivals
if [ "$only" = all ] || [ "$only" = arrivals ]; then
  echo "== Extension 1: random arrivals"
  if ! out=$(cd "$gate/delay-fixture" && go build -o "$work/target" . 2>&1); then
    echo "the gate's own server didn't build: $out"
    exit 1
  fi
  start_target() { # LOG
    rm -f "$work/target.out"
    "$work/target" -addr 127.0.0.1:0 -delay 1ms -log "$1" > "$work/target.out" 2>&1 &
    target_pid=$!
    for _ in $(seq 50); do grep -qs listening "$work/target.out" && break; sleep 0.1; done
    url="http://$(sed -n 's/^listening on //p' "$work/target.out")"
  }
  stop_target() { kill -TERM "$target_pid" 2>/dev/null; wait "$target_pid" 2>/dev/null; target_pid=""; }

  start_target "$work/p1.log"
  kl 60 p1 load --url "$url" --rate 500 --duration 4 --arrivals poisson --seed 42 --out "$work/p1.csv"
  stop_target
  if [ "$status" != 0 ]; then
    fail "--arrivals poisson --seed 42 runs" "exit $status:
$(show p1)"
  elif ! grep -qi 'poisson' "$work/p1.out" || ! grep -q '42' "$work/p1.out"; then
    fail "the run's report names poisson arrivals and the seed" "$(show p1)"
  elif out=$(py poisson "$work/p1.csv" "$work/p1.log" 500 4 2>&1); then
    pass "--arrivals poisson: random gaps, in the CSV and at the server, about rate x duration requests"
    echo "$out" | indent
  else
    fail "--arrivals poisson: random gaps, in the CSV and at the server, about rate x duration requests" "$out"
  fi

  start_target "$work/p2.log"
  kl 60 p2 load --url "$url" --rate 500 --duration 4 --arrivals poisson --seed 42 --out "$work/p2.csv"
  kl 60 p3 load --url "$url" --rate 500 --duration 4 --arrivals poisson --seed 43 --out "$work/p3.csv"
  if out=$(py same "$work/p1.csv" "$work/p2.csv" same 2>&1) && out=$(py same "$work/p1.csv" "$work/p3.csv" different 2>&1); then
    pass "the same seed gives the same schedule; another seed, a different one"
  else
    fail "the same seed gives the same schedule; another seed, a different one" "$out"
  fi

  kl 60 p4 load --url "$url" --rate 500 --duration 2 --arrivals poisson --out "$work/p4.csv"
  if [ "$status" = 0 ] && seed=$(py seed_of "$work/p4.json" 2>&1); then
    kl 60 p5 load --settings "$work/p4.json" --url "$url" --out "$work/p5.csv"
    if [ "$status" = 0 ] && grep -q "$seed" "$work/p4.out" && out=$(py same "$work/p4.csv" "$work/p5.csv" same 2>&1); then
      pass "without --seed, kload picks one, prints it, saves it, and --settings repeats the schedule"
    else
      fail "without --seed, kload picks one, prints it, saves it, and --settings repeats the schedule" "seed $seed; exit $status
${out:-}
$(show p4)"
    fi
  else
    fail "without --seed, kload picks one and saves it in the settings" "exit $status: ${seed:-}
$(show p4)"
  fi

  kl 60 u1 load --url "$url" --rate 100 --duration 1 --out "$work/u1.csv"
  if [ "$status" = 0 ] && out=$(py uniform "$work/u1.csv" 100 2>&1); then
    pass "without --arrivals, the schedule is evenly spaced, as before"
  else
    fail "without --arrivals, the schedule is evenly spaced, as before" "exit $status ${out:-}"
  fi
  stop_target

  ok=1
  for args in "--arrivals bursty" "--arrivals poisson --seed -1" "--arrivals poisson --seed x"; do
    # shellcheck disable=SC2086
    kl 30 bad load --url http://127.0.0.1:9 --rate 10 --duration 1 $args --out "$work/bad.csv"
    # An option kload doesn't know also exits 2, so it must be one it knows.
    if [ "$status" != 2 ] || [ -e "$work/bad.csv" ] || grep -q 'unrecognized arguments' "$work/bad.err"; then
      fail "kload load $args is refused" "want exit 2 and no results; got exit $status
$(show bad)"
      ok=0
    fi
  done
  [ "$ok" = 1 ] && pass "an unknown --arrivals, or a --seed that isn't a whole number of 0 or more, exits 2 before sending"
fi

# ---------------------------------------------------------------- Extension 2: a budget for compare
if [ "$only" = all ] || [ "$only" = budget ]; then
  echo "== Extension 2: a regression budget for kload compare"
  py synthetic "$work/runs"
  r="$work/runs"
  budget() { # NAME WANT_EXIT WANT_REGRESSION_LINE(yes|no) ARGS...
    local name=$1 want=$2 line=$3
    shift 3
    kl 60 cmp compare "$@"
    local has=no
    grep -q '^regression' "$work/cmp.out" && has=yes
    # An option kload doesn't know also exits 2, so it must be one it knows.
    if [ "$status" = "$want" ] && [ "$has" = "$line" ] && ! grep -q 'unrecognized arguments' "$work/cmp.err"; then
      pass "$name"
    else
      fail "$name" "want exit $want$([ "$line" = yes ] && echo ' and a line starting "regression"'); got exit $status:
$(show cmp)"
    fi
  }
  budget "B is 5 ms slower, budget 2 ms: a regression, exit 4" 4 yes "$r/a" "$r/b" --max-slowdown-ms 2
  budget "B is 5 ms slower, budget 8 ms: within budget, exit 0" 0 no "$r/a" "$r/b" --max-slowdown-ms 8
  budget "B is about 5 ms slower but varies by 2 ms, budget 4 ms: over budget only by the point estimate, not shown, exit 0" 0 no "$r/a" "$r/e" --max-slowdown-ms 4
  budget "B is the same as A, budget 0: no regression shown, exit 0" 0 no "$r/a" "$r/c" --max-slowdown-ms 0
  budget "B is 3 ms faster, budget 0: exit 0" 0 no "$r/a" "$r/d" --max-slowdown-ms 0
  budget "without --max-slowdown-ms, compare exits 0 as before" 0 no "$r/a" "$r/b"
  budget "--max-slowdown-ms below 0 exits 2" 2 no "$r/a" "$r/b" --max-slowdown-ms -1
fi

# ---------------------------------------------------------------- the module's gate
echo "== the module's gate"
if out=$(bash "$gate/run.sh" "$dir" 2>&1); then
  pass "the module's gate still passes"
else
  fail "the module's gate still passes" "$(echo "$out" | grep -A6 '^FAIL' | head -30)"
fi

if [ "$failed" -eq 0 ]; then
  echo "Extensions done."
else
  echo "Not yet: fix the FAIL lines above and run it again."
fi
exit "$failed"
