#!/usr/bin/env bash
# Stream processor capstone gate. Run it from the learner workspace, or pass
# the workspace as the first argument.
#
#   run.sh [workspace [all|tests|labs|controls|kafka]]
#
# kafka compares with real Kafka in Docker. It's never judged, and not part of
# all. STREAMS_EVIDENCE_DIR keeps the output of every lab.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [[ ! -f "$here/../lab/verify.py" ]]; then
    export BLUEPRINT_ROOT
    BLUEPRINT_ROOT=$(cd "$here/../../../.." && pwd)
fi
cd "${1:-.}"
mode=${2:-all}
case "$mode" in
    all | tests | labs | controls | kafka) ;;
    *) echo 'usage: run.sh [workspace [all|tests|labs|controls|kafka]]' >&2; exit 2 ;;
esac
fail() { echo "gate: $*" >&2; exit 1; }
[[ -f stream/Cargo.toml && -f klog/Cargo.toml && -d internal/streams ]] || fail "no stream/, klog/ and internal/streams/ in $PWD"
command -v strace >/dev/null || fail "strace is missing: see lesson 00"
target_of() {
    cargo metadata --manifest-path "$1/Cargo.toml" --locked --no-deps --format-version 1 |
        python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])'
}
target=$(target_of stream)
mkdir -p "$target/gate"
work=$(mktemp -d "$target/gate/work.XXXXXX")
trap 'kill $(jobs -p) 2>/dev/null || true; wait; rm -rf "$work"' EXIT
evidence=${STREAMS_EVIDENCE_DIR:-"$work/evidence"}
mkdir -p "$evidence"

echo "== build"
cargo build --locked --quiet --manifest-path klog/Cargo.toml --bin metad-wal
cargo build --locked --quiet --release --bins --examples --manifest-path stream/Cargo.toml
go build -race -buildvcs=false -o "$work/metad" ./cmd/metad
export METAD="$work/metad" METAD_WAL_WRITER="$(target_of klog)/debug/metad-wal"

if [[ $mode == all || $mode == tests ]]; then
    echo "== tests"
    test -z "$(gofmt -l cmd internal)" || fail "gofmt has something to say"
    go vet ./...
    go test -race -count=1 ./... | grep -v 'no test files'
    cargo fmt --manifest-path stream/Cargo.toml --check
    cargo clippy --locked --quiet --manifest-path stream/Cargo.toml --all-targets -- -D warnings
    cargo test --locked --manifest-path stream/Cargo.toml 2>&1 |
        grep -E "^test .*FAILED|panicked|^test result.* [1-9][0-9]* passed"
fi

lab() { # mode port
    python3 -B lab/streams.py "$1" "$2" >"$evidence/$1.txt" 2>&1 || { cat "$evidence/$1.txt" >&2; fail "the $1 lab failed"; }
}
says() { # mode pattern
    grep -qE -- "$2" "$evidence/$1.txt" || { cat "$evidence/$1.txt" >&2; fail "the $1 lab doesn't say: $2"; }
    echo "  $1: $(grep -E -m1 -- "$2" "$evidence/$1.txt")"
}
number() { # mode pattern-with-one-number
    grep -oE -- "$2" "$evidence/$1.txt" | grep -oE '[0-9.]+' | head -1
}
if [[ $mode == all || $mode == labs ]]; then
    echo "== labs: three metadata peers and three brokers each"
    # Two at a time. More would only find out how busy this machine is.
    lab leaders 7841 & leaders=$!
    lab clients 7851 & clients=$!
    wait $leaders; wait $clients
    lab swap 7861 & swap=$!
    lab meters 7871 & meters=$!
    wait $swap; wait $meters
    SEED=32 lab chaos 7881
    lab syncs 7891
    says leaders "takes back 2 to 2"
    python3 -c "import sys; sys.exit(not $(number leaders 'after [0-9.]+ s') <= 5)" || fail "a new leader took longer than 5 s"
    says clients "400 records sent, 400 different offsets"
    says clients "400 records done"
    says swap "in sync \[1, 2, 3\]"
    says meters "140 expected, 0 wrong"
    says chaos "all copies equal"
    says chaos "140 expected, 0 wrong"
    says syncs "in 1[0-5] of 15 batches, a copy began"
fi

if [[ $mode == kafka ]]; then
    go build -buildvcs=false -o bin/kafkaload ./cmd/kafkaload
    lab bench 7841
    lab kafka 29090
    cat "$evidence/bench.txt" "$evidence/kafka.txt"
fi

# Each negative control copies the sources, makes one change, and requires a named test to fail
# with a named message. Rust builds keep their directories, so only the first run is slow.
control() { # label message file old new test-command...
    local label=$1 message=$2 file=$3 old=$4 new=$5 copy="$work/$1" result=0
    shift 5
    mkdir "$copy" "$copy/tmp"
    cp -R go.mod go.sum internal cmd "$copy/"
    mkdir "$copy/klog" "$copy/stream"
    cp -R klog/Cargo.toml klog/Cargo.lock klog/src "$copy/klog/"
    cp -R stream/Cargo.toml stream/Cargo.lock stream/src stream/tests stream/examples "$copy/stream/"
    python3 - "$copy/$file" "$old" "$new" <<'PY'
import sys
path, old, new = sys.argv[1:]
code = open(path).read()
if code.count(old) != 1:
    sys.exit(f"gate: expected the lesson's code in {path}: {old!r}")
open(path, "w").write(code.replace(old, new, 1))
PY
    export CARGO_TARGET_DIR="$target/gate/${label// /-}" CARGO_PROFILE_DEV_DEBUG=0 RUSTFLAGS="-Awarnings" TMPDIR="$copy/tmp"
    if [[ $1 == go ]]; then
        (cd "$copy" && timeout 120 go test -vet=off -count=1 -run "$2" ./internal/streams) >"$copy.out" 2>&1 || result=$?
    else
        timeout 300 cargo test --offline --locked --quiet --manifest-path "$copy/stream/Cargo.toml" \
            --test "$1" "$2" >"$copy.out" 2>&1 || result=$?
    fi
    [[ $result != 0 ]] || { cat "$copy.out" >&2; fail "the '$label' control passed; it must fail"; }
    grep -qF -- "$message" "$copy.out" || { cat "$copy.out" >&2; fail "the '$label' control failed without: $message"; }
    echo "negative control: $label -> $message"
}
if [[ $mode == all || $mode == controls ]]; then
    echo "== negative controls"
    running=0
    plant() { # up to four at a time
        if ((running == 4)); then wait -n; running=$((running - 1)); fi
        control "$@" &
        running=$((running + 1))
    }
    src=stream/src
    plant "sent counts as saved" "sent isn't saved" $src/partition.rs \
        $'            if found.is_some() || left.is_zero() {\n                return Ok(found);' \
        $'            if found.is_some() || left.is_zero() {\n                let end = log.end();\n                log.heard(replica, epoch, end)?;\n                return Ok(found);' \
        copy nothing_is_promised
    plant "pasts never compared" "waited too long: the logs to be the same" $src/partition.rs \
        $'        self.align(&mut client, epoch)?;\n' '' lead an_old_leader
    plant "cut but not forgotten" "a_cut_log_is_as_if_the_rest_had_never_been_there --- FAILED" $src/log.rs \
        $'            log.known = learn(&log.dir, log.last.base, &log.sealed)?;\n' '' lead a_cut_log
    plant "on the list too early" "copy 2 doesn't have 5 to 9" $src/replica.rs \
        'let enough = self.high.max(self.began);' 'let enough = self.high;' lead a_copy_joins
    plant "the first answer believed" "the other copies don't have it yet" $src/cluster.rs \
        'found.into_iter().max_by_key(|(_, _, (epoch, _))| *epoch)' 'found.into_iter().next()' cluster the_highest
    plant "a copy answers readers" "still reads from a broker that only copies" $src/broker.rs \
        $'        partition.leads()?;\n' '' cluster a_reader
    plant "owners forgotten" "somebody lost a place" $src/groups.rs \
        'if owner != 0 {' 'if { place.owner = 0; false } {' cluster a_group_keeps
    plant "a stuck coordinator blames others" "a_coordinator_that_was_stuck_blames_nobody --- FAILED" $src/broker.rs \
        $'        groups.excuse(started.elapsed());\n' '' cluster a_coordinator
    plant "old owners not refused" "the old owner wrote a checkpoint" $src/producers.rs \
        'if fence < last.fence {' 'if false {' meter an_old_owner
    plant "the leader's own disk ignored" "promised what the leader itself could lose" $src/replica.rs \
        'me if me == self.me => self.safe,' 'me if me == self.me => self.log.end(),' copy the_leaders_own
    plant "a late change accepted" "brought a dead copy back" internal/streams/state.go \
        'case p.Version != r.Version:' 'case false:' go TestALateChange
    plant "a new disk trusted" "trusts broker 1 as before" internal/streams/state.go \
        'if !known || old.Boot == r.Boot {' 'if true || old.Boot == r.Boot || known {' go TestWhoever
    while ((running > 0)); do wait -n; running=$((running - 1)); done
fi

echo "stream processor gate: $mode pass"
