#!/usr/bin/env bash
# Hybrid search engine gate.
#
#   run.sh [WORKSPACE] [build|labs|controls]
#
# Without a part, it runs all three.
set -euo pipefail

gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
part=${2:-all}
case $part in all | build | labs | controls) ;; *) echo "gate: no part called $part" >&2; exit 2 ;; esac
wants() { [[ $part == all || $part == "$1" ]]; }
results=${SEARCH_EVIDENCE_DIR:-}
if [ -n "$results" ]; then mkdir -p "$results"; results=$(realpath "$results"); fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { echo "gate: $*" >&2; exit 1; }
keep() { if [ -n "$results" ]; then tee "$results/$1.txt"; else cat; fi; }

echo "== build"
for crate in vsearch shard; do
    cargo build --locked --quiet --release --manifest-path $crate/Cargo.toml
done
go -C coordinator build -o "$work/searchd" ./cmd/searchd
go -C coordinator build -o "$work/searchctl" ./cmd/searchctl
target=$(cargo metadata --manifest-path shard/Cargo.toml --locked --no-deps --format-version 1 |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])')
[ "$target" = "$PWD/shard/target" ] || fail "unset CARGO_TARGET_DIR: the lab looks for vsd in shard/target"

if wants build; then
    echo "== tests"
    for crate in vsearch shard; do
        cargo fmt --manifest-path $crate/Cargo.toml --check
        cargo clippy --locked --quiet --release --manifest-path $crate/Cargo.toml --all-targets -- -D warnings
        cargo test --locked --quiet --release --manifest-path $crate/Cargo.toml --lib
    done
    [ -z "$(gofmt -l coordinator)" ] || fail "run gofmt -w coordinator"
    go -C coordinator vet ./...
    go -C coordinator test -race ./... | grep -v "no test files"
fi

if wants labs; then
    echo "== the whole system, on a made-up collection"
    python3 -B "$gate/collection.py" . "$work/data"
    mkdir "$work/labs"
    python3 -B "$gate/labs.py" . "$work/data" "$work/labs" "$work/searchd" "$work/searchctl" | keep labs
    echo "== kills"
    python3 -B lab/killcopy.py "$work/kill" 60 | keep kills
    echo "== chaos"
    cp "$work/searchd" searchd
    python3 -B lab/chaos.py "$work/chaos" 40 1 | tee "$work/chaos.txt" | keep chaos
    for event in "answers held to" "changes confirmed" "files started" "without: shard" "kill copy" "kill leader"; do
        grep -q "$event" "$work/chaos.txt" || fail "this chaos run proved little: no \"$event\""
    done
fi

# Each negative control copies the sources, makes one change, and requires a named
# check to fail with a named message.
change() { # file old new
    rm -rf "$work/copy"
    mkdir -p "$work/copy/vsearch" "$work/copy/shard"
    cp -R coordinator lab "$work/copy/"
    for crate in vsearch shard; do cp -R $crate/{Cargo.toml,Cargo.lock,src} "$work/copy/$crate/"; done
    python3 - "$work/copy/$1" "$2" "$3" <<'PY'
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
    if "$@" >"$work/out" 2>&1; then
        cat "$work/out" >&2
        fail "the $label control passed; it must fail"
    fi
    if ! grep -qF -- "$message" "$work/out"; then
        cat "$work/out" >&2
        fail "the $label control failed without: $message"
    fi
    echo "negative control: $label -> $message"
}
go_test() { go -C "$work/copy/coordinator" test -timeout 60s "./$1" -run "$2"; }
rust_test() { # crate test
    CARGO_TARGET_DIR="$work/target" cargo test --offline --locked --quiet --release \
        --manifest-path "$work/copy/$1/Cargo.toml" --lib "$2"
}
chaos() {
    go -C "$work/copy/coordinator" build -o ../searchd ./cmd/searchd &&
        mkdir -p "$work/copy/shard/target/release" &&
        cp shard/target/release/vsd "$work/copy/shard/target/release/" &&
        (cd "$work/copy" && python3 -B lab/chaos.py "$work/broken" 25 1)
}

if wants controls; then
    echo "== negative controls"
    change shard/src/lib.rs 'let _permits = (admitted, running);' 'drop((admitted, running));'
    expect_fail "work that isn't counted" "called \`Result::unwrap_err()\` on an \`Ok\` value" rust_test shard work_counts

    change shard/src/lib.rs '.ok_or((StatusCode::MISDIRECTED_REQUEST, "still copying".into()))?' '.unwrap_or(0)'
    expect_fail "an empty copy answers" "still copying" rust_test shard a_copy_takes

    change coordinator/cluster/cluster.go \
        'return rank.Fuse(n, rank.Merge(meaning, candidates), rank.Merge(words, candidates)), missing, nil' \
        'var fused [][]rank.Post
	for s := range words {
		fused = append(fused, rank.Fuse(n, meaning[s], words[s]))
	}
	return rank.Merge(fused, n), missing, nil'
    expect_fail "fused on each shard" "want 1 and 2, then 4" go_test cluster MergesEachKind

    change coordinator/embed/embed.go 'context.WithTimeout(ctx, s.limit)' 'context.WithCancel(ctx)'
    expect_fail "the model takes all the time" "it used up all of the caller's time" go_test embed Hangs

    change vsearch/src/store.rs '        // Whole files next.' '        theirs.save(&self.dir)?;
        // Whole files next.'
    expect_fail "manifest before the files" "No such file or directory" rust_test vsearch copying_survives

    change vsearch/src/store.rs '(theirs.active == mine.active || theirs.sealed.contains(&mine.active))' \
        '(theirs.active == mine.active)'
    expect_fail "a log without its end" "built over different vectors" rust_test vsearch a_copy_ends_up

    change vsearch/src/store.rs 'if !same && !(mine' 'if false && !(mine'
    expect_fail "a copy of anything" "another store" rust_test vsearch a_copy_of_something

    change coordinator/cluster/replica.go 'if b.tokens < 1 {' 'if false {'
    expect_fail "asking twice without a budget" "extra requests for 200" go_test cluster StayRare

    change coordinator/cluster/replica.go 'if errors.As(err, &refused) {' 'if false && errors.As(err, &refused) {'
    expect_fail "busy counted as broken" "every replica has been failing" go_test cluster BusyIsNotBroken

    change coordinator/cluster/cluster.go 'if f.BehindMs > stale.Milliseconds() {' 'if false {'
    expect_fail "an old copy that doesn't say so" "after 6 s" go_test cluster MayLackChanges

    change coordinator/api/api.go 'slots: make(chan struct{}, atOnce)' 'slots: make(chan struct{}, 1<<20)'
    expect_fail "searches without a limit" "TestOneSearchTooMany" go_test api OneSearchTooMany

    change coordinator/cluster/cluster.go '	return first
' '	return nil
'
    expect_fail "saved, though it wasn't" "promises broken" chaos
fi

echo "search engine gate: pass"
