#!/usr/bin/env bash
# Reservations and inventory gate. Run from the learner workspace, or pass it.
set -euo pipefail

cd "${1:-.}"
root=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "== inventory (Rust)"
cargo fmt --manifest-path inventory/Cargo.toml --check
cargo clippy --locked --quiet --manifest-path inventory/Cargo.toml --all-targets -- -D warnings
cargo test --locked --quiet --manifest-path inventory/Cargo.toml
cargo build --locked --quiet --release --manifest-path inventory/Cargo.toml
target=$(cargo metadata --manifest-path inventory/Cargo.toml --locked --no-deps --format-version 1 |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])')
export INV_BIN="$target/release/inv"

echo "== trips (Go)"
test -z "$(gofmt -l trips)"
go -C trips vet ./...
go -C trips test -race -count=1 ./...
go -C trips build -o "$work/bin/" ./cmd/...

echo "== seats, search and rebooking on the generated schedule"
"$work/bin/searchbench" 1 300 | tee "$work/search.txt"
grep -q 'per-leg and batched kept the same itineraries' "$work/search.txt"
"$work/bin/rebookbench" LHR
cargo run --locked --quiet --release --manifest-path inventory/Cargo.toml --example applycost

# Each negative control copies the sources, makes one change, and requires a
# named test to fail with a named message.
mutate() { # file old new
    python3 - "$@" <<'PY'
import sys
path, old, new = sys.argv[1:]
code = open(path).read()
if code.count(old) != 1:
    sys.exit(f"gate: expected the lesson's code in {path}: {old!r}")
open(path, "w").write(code.replace(old, new, 1))
PY
}
expect_fail() { # label message command...
    local label=$1 message=$2; shift 2
    if "$@" >"$work/out.txt" 2>&1; then
        cat "$work/out.txt" >&2
        echo "gate: the $label control passed; it must fail" >&2
        exit 1
    fi
    if ! grep -q -- "$message" "$work/out.txt"; then
        cat "$work/out.txt" >&2
        echo "gate: the $label control failed without: $message" >&2
        exit 1
    fi
    echo "negative control: $label -> $message"
}
rust_variant() {
    rm -rf "$work/inv"
    mkdir -p "$work/inv"
    cp -R inventory/Cargo.toml inventory/Cargo.lock inventory/src "$work/inv/"
}
go_variant() {
    rm -rf "$work/trips"
    cp -R trips "$work/trips"
}
vtest() { CARGO_TARGET_DIR="$work/vt" cargo test --offline --locked --quiet --manifest-path "$work/inv/Cargo.toml" "$@"; }

echo "== negative controls"
rust_variant
mutate "$work/inv/src/leg.rs" '        (0..=class)
            .map(|j| self.limits[j] - self.used(j))
            .min()
            .unwrap()' '        self.limits[class] - self.used(class)'
expect_fail "own-nest availability" "seed 1:" vtest never_sells

rust_variant
mutate "$work/inv/src/state.rs" '        self.clock = self.clock.max(now);' '        let _ = now;
        self.clock = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;'
expect_fail "wall clock in apply" "replicas gave clients different answers" vtest replicas

go_variant
mutate "$work/trips/internal/orders/service.go" '				s.releaseAll(holds)
				return err' '				return err'
expect_fail "no compensation" "the failed hold kept seats on the first leg" \
    go -C "$work/trips" test -count=1 -run TestTwoLegHold ./internal/orders

go_variant
mutate "$work/trips/internal/schedule/graph.go" 'a.Time+mct[a.Airport]' 'a.Time'
expect_fail "no MCT" "want only F3" go -C "$work/trips" test -count=1 ./internal/schedule

go_variant
mutate "$work/trips/internal/search/search.go" '			case schedule.Wait:
				next = a.To' '			case schedule.Wait:
				if len(s.path) == 0 {
					next = a.To
				}'
expect_fail "wait only at the origin" "brute force:" go -C "$work/trips" test -count=1 ./internal/search

go_variant
mutate "$work/trips/internal/rebook/flow.go" '			n.adj[v][e.rev].cap += push
' ''
expect_fail "no reverse room" "passengers placed" go -C "$work/trips" test -count=1 -run TestGreedy ./internal/rebook

go_variant
mutate "$work/trips/internal/rebook/flow.go" '					potential[v] += dist[v]' '					_ = dist[v]'
expect_fail "no potentials" "negative reduced cost" go -C "$work/trips" test -count=1 -run TestFlowMatches ./internal/rebook

echo "reservations gate: pass"
