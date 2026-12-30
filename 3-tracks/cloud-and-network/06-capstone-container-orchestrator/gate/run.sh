#!/usr/bin/env bash
# Container orchestrator gate.
#
#   run.sh [WORKSPACE] [build|labs|controls]
#
# Without a part, it runs all three.
set -euo pipefail

gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
part=${2:-all}
case $part in all | build | labs | controls) ;; *) echo "gate: no part called $part" >&2; exit 2 ;; esac
fail() { echo "gate: $*" >&2; exit 1; }
[[ -x lab/scope.sh && -d control && -d agent && -d runbox ]] || fail "no lab/, control/, agent/ and runbox/ in $PWD"
command -v slirp4netns >/dev/null || fail "slirp4netns is missing: see Cloud 05, lesson 00"
[ -z "${CARGO_TARGET_DIR:-}" ] || fail "unset CARGO_TARGET_DIR: the lab looks for rb and agent in their target/"
wants() { [[ $part == all || $part == "$1" ]]; }
results=${ORCH_EVIDENCE_DIR:-}
if [ -n "$results" ]; then mkdir -p "$results"; results=$(realpath "$results"); fi
keep() { if [ -n "$results" ]; then tee "$results/$1.txt"; else cat; fi; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The nodes need a part of the cgroup tree. Each lab gets a new one, whatever your shell has.
lab() { env -u RB_CGROUP lab/scope.sh python3 -B "$@"; }

echo "== build"
lab/build.sh

if wants build; then
    echo "== tests"
    for crate in runbox agent; do
        cargo fmt --manifest-path $crate/Cargo.toml --check
        cargo clippy --locked --quiet --release --manifest-path $crate/Cargo.toml --all-targets -- -D warnings
    done
    cargo test --locked --quiet --release --manifest-path agent/Cargo.toml --test node
    [ -z "$(gofmt -l control web)" ] || fail "run gofmt -w control web"
    go -C web vet ./...
    go -C control vet ./...
    go -C control test -race ./... | grep -v "no test files"
fi

if wants labs; then
    echo "== faults"
    lab lab/faults.py | tee "$work/faults" | keep faults
    grep -q "4 of 4 replicas are still the same" "$work/faults" || fail "a restart of orchd moved replicas"
    echo "== rollouts under load"
    lab lab/rollout.py | tee "$work/rollout" | keep rollout
    ! grep -q "FAILED" "$work/rollout" || fail "a rollout lost requests"
    [ "$(grep -c " requests: " "$work/rollout")" = 5 ] || fail "not all five rollouts ran"
    echo "== chaos"
    lab lab/chaos.py --only rollout --method POST --seconds 15 | tee "$work/rollouts" | keep chaos-rollouts
    # The dice may leave out a kind of fault. That says nothing about the system, so roll again.
    # A run that loses a request ends the gate at once.
    for try in 1 2 3; do
        lab lab/chaos.py --seconds 40 | tee "$work/chaos" | keep chaos
        missing=
        for event in rollout crash stick plug freeze orchd; do
            grep -q "^events:.* $event" "$work/chaos" || missing="$missing $event"
        done
        [ -n "$missing" ] || break
        echo "run $try had no$missing"
    done
    [ -z "$missing" ] || fail "three chaos runs proved little: the last one had no$missing. Run it again"
fi

# Each negative control copies the sources, makes one change, and requires a named
# check to fail with a named message.
change() { # file old new
    rm -rf "$work/copy"
    mkdir -p "$work/copy/agent"
    cp -R control lab "$work/copy/"
    cp -R agent/{Cargo.toml,Cargo.lock,src,tests} "$work/copy/agent/"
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
go_test() { go -C "$work/copy/control" test -timeout 60s "./$1" -run "$2"; }
agent_test() {
    CARGO_TARGET_DIR="$work/target" cargo test --offline --locked --quiet \
        --manifest-path "$work/copy/agent/Cargo.toml" --test node "$1"
}
rollout() { # the whole system, with a broken orchd
    mkdir -p "$work/copy/"{runbox,agent}/target/release && cp -R bin "$work/copy/" &&
        cp runbox/target/release/rb "$work/copy/runbox/target/release/" &&
        cp agent/target/release/agent "$work/copy/agent/target/release/" &&
        go -C "$work/copy/control" build -o ../bin/ ./cmd/orchd &&
        (cd "$work/copy" && lab lab/rollout.py) >"$work/broken" 2>&1
    cat "$work/broken"
    ! grep -q "FAILED: 502" "$work/broken"
}

if wants controls; then
    echo "== negative controls"
    cluster=control/cluster/cluster.go
    change agent/src/replica.rs 'pause = (pause * 2).min(longest);' ''
    expect_fail "no longer pauses" "no pauses" agent_test what_ends

    change agent/src/node.rs 'self.replicas.retain(|_, replica| !replica.is_gone());' \
        'self.replicas.retain(|id, _| wanted.iter().any(|w| w.id == *id));'
    expect_fail "forgotten before it's gone" "forgotten while it was still there" agent_test it_is_reported

    change control/place/place.go 'return a.CPU <= free.CPU && a.Memory <= free.Memory' 'return a.CPU <= free.CPU'
    expect_fail "memory doesn't count" "which is full" go_test place BothHaveToFit

    change control/place/place.go 'n.Same < nodes[best].Same || n.Same == nodes[best].Same && score > bestScore' \
        'score > bestScore'
    expect_fail "all on one node" "put two of them on one node" go_test place KeepApart

    change $cluster 'start: now(), now: now' 'start: time.Time{}, now: now'
    expect_fail "no patience after a restart" "a restart moved everything" go_test cluster OurOwnRestart

    change $cluster 'case c.unknown(r):' 'case false && c.unknown(r):'
    expect_fail "unknown taken for not ready" "replicas are ready, want at least" go_test cluster ARestartInTheMiddle

    change $cluster 'n.reports[r.ID] = Report{ID: r.ID, State: "sent", Size: r.Size}' ''
    expect_fail "sent and forgotten" "and they don't fit" go_test cluster WhatWasSent

    change $cluster 'ready > s.Replicas)' 'ready >= s.Replicas)'
    expect_fail "one too few" "replicas are ready, want at least" go_test cluster ARolloutKeeps

    change $cluster '!d.seen.After(since) || ' ''
    expect_fail "an old report believed" "0 replicas are running, want 3" go_test cluster NoNewsFromADoor

    change control/door/door.go 'request.Method != http.MethodGet && request.Method != http.MethodHead' 'false'
    expect_fail "a POST sent twice" "perhaps it was done 2 times" go_test door OnlyAQuestion

    change control/door/door.go '			continue // it has never seen the request' \
        '			asked++
			continue // it has never seen the request'
    expect_fail "three refusals and out" "one of six is well" go_test door ADeadNode

    change $cluster 'case r.Draining && c.drained(id):' 'case r.Draining:'
    expect_fail "stopped without waiting for the door" "FAILED: 502" rollout
fi

echo "orchestrator gate: pass"
