#!/usr/bin/env bash
# Gate for "A log and its readers". Run from the learner workspace, or pass it.
set -euo pipefail

gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
[[ -f klog/Cargo.toml && -f stream/Cargo.toml && -f lab/crashes.sh ]] || fail "no klog/, stream/ and lab/ in $PWD"
command -v strace >/dev/null || fail "strace is missing: see lesson 00"

echo "== stream (Rust)"
manifest=stream/Cargo.toml
cargo fmt --manifest-path $manifest --check
cargo clippy --locked --quiet --manifest-path $manifest --all-targets -- -D warnings
cargo test --locked --manifest-path $manifest 2>&1 | grep -E "^test .*FAILED|panicked|^test result.* [1-9][0-9]* passed"
cargo build --locked --quiet --release --bins --examples --manifest-path $manifest
target=$(cargo metadata --manifest-path $manifest --locked --no-deps --format-version 1 |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])')

mkdir -p "$target/gate"
work=$(mktemp -d "$target/gate/work.XXXXXX")
trap 'kill $(jobs -p) 2>/dev/null || true; wait; rm -rf "$work"' EXIT

echo "== from outside, with a client in Python"
mkdir "$work/battery"
python3 -B "$gate/battery.py" "$target/release" "$work/battery"

echo "== the labs"
lab() { # name port what-it-must-say
    bash "lab/$1.sh" "$2" >"$work/$1" 2>&1 || { cat "$work/$1" >&2; fail "lab/$1.sh failed"; }
}
says() { grep -qE -- "$2" "$work/$1" || { cat "$work/$1" >&2; fail "lab/$1.sh doesn't say: $2"; }; }
lab slow-disk 7801 & slow=$!
lab lost-answers 7811 & lost=$!
lab sleeper 7821 & sleeper=$!
lab crashes 7831 & crashes=$!
for job in $slow $lost $sleeper $crashes; do wait "$job"; done
# The producer must hear that the record is safe before the reader gets it.
says slow-disk "reader: +0: ada"
[[ $(grep -n "is safe" "$work/slow-disk" | cut -d: -f1) -lt $(grep -n "ada = 17" "$work/slow-disk" | head -1 | cut -d: -f1) ]] ||
    fail "a reader got a record that wasn't safe"
says lost-answers "killed [1-9][0-9]* times, found 20, 0 of them twice"
[[ $(sed -n '/awake again/,/what they said/p' "$work/sleeper" | awk '$1 ~ /^[01]$/ && $5 == 0' | wc -l) = 2 ]] ||
    { cat "$work/sleeper" >&2; fail "a worker that slept moved the group back"; }
says sleeper "too late: partition 0"
says crashes "the bill is right"
grep -h "killed" "$work/lost-answers" "$work/crashes" | sed 's/^/  /'

# Each negative control copies the sources, makes one change, and requires a named check to fail
# with a named message. Their build directories stay, so only the first run is slow.
control() { # label message file old new check...
    local label=$1 message=$2 file=$3 old=$4 new=$5 copy="$work/$1" build="$target/gate/${1// /-}"
    shift 5
    mkdir "$copy" "$copy/stream"
    cp -R klog "$copy/klog"
    cp -R stream/Cargo.toml stream/Cargo.lock stream/src stream/tests "$copy/stream/"
    python3 - "$copy/stream/src/$file" "$old" "$new" <<'PY'
import sys
path, old, new = sys.argv[1:]
code = open(path).read()
if code.count(old) != 1:
    sys.exit(f"gate: expected the lesson's code in {path}: {old!r}")
open(path, "w").write(code.replace(old, new, 1))
PY
    export CARGO_TARGET_DIR="$build" CARGO_PROFILE_DEV_DEBUG=0 RUSTFLAGS="-Awarnings" TMPDIR="$copy"
    local result=0
    if [[ $1 == battery ]]; then
        cargo build --offline --locked --quiet --bins --manifest-path "$copy/stream/Cargo.toml"
        mkdir "$copy/battery"
        timeout 60 python3 -B "$gate/battery.py" "$build/debug" "$copy/battery" "$2" >"$copy.out" 2>&1 || result=$?
    else
        timeout 120 cargo test --offline --locked --quiet --manifest-path "$copy/stream/Cargo.toml" \
            --test "$1" "$2" >"$copy.out" 2>&1 || result=$?
    fi
    [[ $result != 0 ]] || { cat "$copy.out" >&2; fail "the '$label' control passed; it must fail"; }
    grep -qF -- "$message" "$copy.out" || { cat "$copy.out" >&2; fail "the '$label' control failed without: $message"; }
    echo "negative control: $label -> $message"
}

echo "== negative controls"
running=0
plant() { # up to four at a time
    if ((running == 4)); then wait -n; running=$((running - 1)); fi
    control "$@" &
    running=$((running + 1))
}
plant "sealed without a sync" "was created before the one before it was synced" \
    segment.rs $'        self.sync()?;\n        self.save_index()' '        self.save_index()' battery order
plant "answered before the sync" "batches were promised, and" \
    writer.rs $'        let synced = shared.lock().synced(size, result);\n' \
    $'        let _ = shared.lock().synced(size, result);\n        let synced: io::Result<()> = Ok(());\n' battery sync_errors
plant "served before the sync" "served before the sync" \
    log.rs 'if place + first > segment.safe' 'if place + first > segment.size' serve only_synced
plant "cleaned from the end" "after a crash at" \
    cleaner.rs $'    for segment in sealed {\n        if let Some(new)' $'    for segment in sealed.iter().rev() {\n        if let Some(new)' clean a_crash_between
plant "producers forgotten" "producer 1" \
    log.rs '|batch| producers.note(batch)' '|_| {}' retry a_repeated_batch
plant "old epochs accepted" "old.epoch, 0).is_err()" \
    groups.rs 'if epoch != place.epoch' 'if false' groups the_work_is_shared
plant "a watermark that goes back" "a revision is missing" \
    windows.rs 'self.watermark = self.watermark.max(watermark);' 'self.watermark = watermark;' windows nothing_gets_lost
plant "pending output not saved" "revision of" \
    meter.rs $'            self.state.save(&self.path)?;\n' \
    $'            let pending = std::mem::take(&mut self.state.pending);
            self.state.save(&self.path)?;
            self.state.pending = pending;\n' meter a_crash_at_any
plant "a count that lies" "took one record that said it was" \
    log.rs 'if records != new.count as usize' 'if false' battery bad_input
while ((running > 0)); do wait -n; running=$((running - 1)); done

echo "log gate: pass"
