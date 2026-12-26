#!/usr/bin/env bash
# Gate for Cloud and Network 03's review lab: the tenant routes pull request,
# reviewed and fixed.
#
#   bash "$BLUEPRINT_ROOT/3-tracks/cloud-and-network/03-proxy-control-plane/gate/review-lab.sh" "$PWD"
#
# Run it from your workspace for this module, with the pull request applied
# and fixed, and your REVIEW.md at its top. It builds YOUR proxy, starts it in
# managed mode between two origins, and sends whole tenant tables to its
# tenants.sock: a good one, one with a bad route, an old one, a steady series
# while it measures request latency, and a burst over several connections
# while it reads the proxy's memory from /proc. Then it runs the module's
# gate, because a fix must not break what you built.
# Needs Go, Rust and Bash. Exits 0 when every check passes.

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

if [ -z "$dir" ] || [ ! -f "$dir/Cargo.toml" ] || [ ! -f "$dir/src/admin.rs" ] || [ ! -d "$dir/control" ]; then
  echo "usage: bash gate/review-lab.sh FOLDER   (FOLDER is your workspace for this module, with Cargo.toml, src/ and control/)"
  exit 1
fi
dir=$(cd "$dir" && pwd -P)
if [ ! -f "$dir/src/tenants.rs" ]; then
  echo "There's no src/tenants.rs in $dir. Apply the pull request first (review-lab.md, step 1)."
  exit 1
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

(cd "$gate/review" && go build -o "$work/review" .) || { echo "the gate's own driver didn't build"; exit 1; }
(cd "$gate/../../../../review-labs/check-review" && go build -o "$work/check-review" .) || { echo "the review checker didn't build"; exit 1; }

# ---------------------------------------------------------------- the written review comes first
"$work/check-review" "$dir" || failed=1

# ---------------------------------------------------------------- the Rust checks, as the module's gate runs them
cd "$dir" || exit 1
if out=$(cargo fmt --check 2>&1 && cargo clippy --quiet --locked --target-dir target --all-targets -- -D warnings 2>&1); then
  pass "cargo fmt and cargo clippy are clean"
else
  fail "cargo fmt and cargo clippy are clean" "$(echo "$out" | head -20)"
fi
if out=$(cargo test --quiet --locked --target-dir target 2>&1); then
  pass "cargo test"
else
  fail "cargo test" "$(echo "$out" | grep -v '^running\|^$' | head -20)"
fi
if ! out=$(cargo build --quiet --locked --target-dir target 2>&1); then
  fail "switchyard-edge builds" "$out"
  exit 1
fi

# ---------------------------------------------------------------- bad, old, frequent and flapping tables
"$work/review" -proxy "$dir/target/debug/switchyard-edge" -work "$work/drive" || failed=1

# ---------------------------------------------------------------- the module's gate still passes
echo
echo "== the module's gate, on the same code"
bash "$gate/run.sh" "$dir" || failed=1

echo
if [ $failed = 0 ]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
