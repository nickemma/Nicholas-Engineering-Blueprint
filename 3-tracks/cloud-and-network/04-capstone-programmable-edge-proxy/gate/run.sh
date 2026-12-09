#!/usr/bin/env bash
set -euo pipefail

cd "${1:-.}"
workspace="$PWD"
case "${2:-portable}" in
    profile) exec bash bench/profile.sh "${3:?profile output directory required}" ;;
    portable) ;;
    *) echo 'usage: run.sh [learner directory [portable|profile [output]]]' >&2; exit 2 ;;
esac
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

cargo fmt --check
cargo clippy --locked --all-targets --all-features --target-dir target -- -D warnings
cargo test --locked --target-dir target
cargo build --locked --target-dir target
test -z "$(gofmt -l bench cmd control)"
go vet ./...
python3 -m py_compile bench/run.py
bash -n bench/profile.sh
env -u EDGE_RELOAD_REPORT EDGE_BIN="$workspace/target/debug/switchyard-edge" go test -race -count=1 -v ./control
python3 lab/check.py "$workspace/target/debug/switchyard-edge" routing pool capacity breaker

if ! grep -q '^continuity-control = \[\]' Cargo.toml; then
    echo 'add the continuity-control feature from lesson 05 step 1' >&2
    exit 1
fi
cargo build --quiet --locked --features continuity-control --target-dir "$scratch/target"
if EDGE_BIN="$scratch/target/debug/switchyard-edge" go test ./control -run '^TestCapstoneHandoff$' -count=1 >"$scratch/failure" 2>&1; then
    echo "gate failed: interrupted held request passed continuity assertion" >&2
    exit 1
fi
if ! grep -F 'held request interrupted at publication: unexpected HTTP result: HTTP/1.1 status 503' "$scratch/failure"; then
    cat "$scratch/failure" >&2
    exit 1
fi
echo "edge proxy capstone gate passed"
