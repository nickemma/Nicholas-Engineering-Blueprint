#!/usr/bin/env bash
# Gate for core 07's review lab: the snapshot pull request, reviewed and
# fixed.
#
#   bash "$blueprint/2-core/07-distributed-systems-fundamentals/gate/review-lab.sh" "$PWD"
#
# Run it from your Core 07 directory, with the pull request applied and
# fixed, and your REVIEW.md at its top. It builds YOUR Rust writer and drives
# it over the pipe protocol internal/wal uses: it kills it with SIGKILL
# before each file system call of a snapshot (strace's fault injection),
# reads the order of its syncs, damages a snapshot one bit at a time, and
# lays down the files a power cut can leave. Then it runs the module's gate,
# because a fix must not break what you built.
# Needs Go, Rust, Python 3.11+ and strace. Exits 0 when every check passes.

set -u

dir=${1:-}
gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
failed=0
pass() { echo "PASS  $1"; }
fail() {
  echo "FAIL  $1"
  while IFS= read -r l; do echo "      $l"; done <<< "$2"
  failed=1
}

if [ -z "$dir" ] || [ ! -f "$dir/go.mod" ] || [ ! -f "$dir/klog/Cargo.toml" ]; then
  echo "usage: bash gate/review-lab.sh FOLDER   (FOLDER is your Core 07 directory, with go.mod and klog/)"
  exit 1
fi
dir=$(cd "$dir" && pwd -P)
if [ ! -f "$dir/klog/src/snapshot.rs" ]; then
  echo "There's no klog/src/snapshot.rs in $dir. Apply the pull request first (review-lab.md, step 1)."
  exit 1
fi
if ! command -v strace > /dev/null; then
  echo "The gate needs strace (Core 06, lesson 05): sudo apt install strace"
  exit 1
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

(cd "$gate/review" && go build -o "$work/review" .) || { echo "the gate's own driver didn't build"; exit 1; }
(cd "$gate/../../../review-labs/check-review" && go build -o "$work/check-review" .) || { echo "the review checker didn't build"; exit 1; }

# ---------------------------------------------------------------- the written review comes first
"$work/check-review" "$dir" || failed=1

# ---------------------------------------------------------------- the module's own checks, as lesson 06 runs them
cd "$dir" || exit 1
if out=$(cargo fmt --manifest-path klog/Cargo.toml --check 2>&1 && cargo clippy --quiet --manifest-path klog/Cargo.toml --all-targets -- -D warnings 2>&1); then
  pass "cargo fmt and cargo clippy are clean"
else
  fail "cargo fmt and cargo clippy are clean" "$(echo "$out" | head -20)"
fi
if out=$(cargo test --quiet --manifest-path klog/Cargo.toml --target-dir "$work/rust" 2>&1); then
  pass "cargo test"
else
  fail "cargo test" "$(echo "$out" | grep -v '^running\|^$' | head -20)"
fi
if ! out=$(cargo build --quiet --manifest-path klog/Cargo.toml --target-dir "$work/rust" --bin metad-wal 2>&1); then
  fail "metad-wal builds" "$out"
  exit 1
fi
if [ -n "$(gofmt -l .)" ]; then fail "gofmt -l . lists nothing" "$(gofmt -l .)"; else pass "gofmt -l . lists nothing"; fi
if out=$(go vet ./... 2>&1 && METAD_WAL_WRITER="$work/rust/debug/metad-wal" go test -race -count=1 ./... 2>&1); then
  pass "go vet and go test -race, with the Rust writer"
else
  fail "go vet and go test -race, with the Rust writer" "$(echo "$out" | grep -v '^ok\|no test files' | head -20)"
fi

# ---------------------------------------------------------------- crashes, sync order, damage, a power cut's leftovers
mkdir -p "$work/drive"
"$work/review" -writer "$work/rust/debug/metad-wal" -work "$work/drive" || failed=1

# ---------------------------------------------------------------- the module's gate still passes
echo
echo "== the module's gate, on the same code"
bash "$gate/run.sh" "$dir" || failed=1

echo
if [ $failed = 0 ]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
