#!/usr/bin/env bash
# Checks the watch lab: your own check, refused tries, a night that you haven't seen, and mistakes of the gate's own.
# Run it from your lab directory, or pass the directory. It works in a copy. All attacks run in the VM, which has no network.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in vm.sh build.sh record.sh check.sh store.py rules.py test_rules.py kernel/src/main.rs sensor/src/main.rs guest/town.sh; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
[[ -x check.sh ]] || fail "check.sh has to be a program: chmod +x check.sh"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
# The copies build with what you've built already, or else each one would take a minute.
mkdir "$work/lab"
tar -c --exclude=./.git --exclude=./out --exclude=./weeks --exclude=./incident --exclude=__pycache__ . | tar -x -C "$work/lab"
cd "$work/lab"

echo "== your own check"
timeout 180 ./check.sh > "$work/check.txt" 2>&1 || { tail -20 "$work/check.txt" >&2; fail "your own check.sh fails, or takes longer than three minutes"; }
echo "PASS  ./check.sh"

echo "== a night that you haven't seen"
rustc --edition 2024 -O --target x86_64-unknown-linux-musl -o "$work/probe" "$gate/probe.rs"
./vm.sh "$gate/night.sh" bin/{kernel.o,sensor,actor,shop} guest/town.sh "$work/probe" "$gate"/scenes/*.try > "$work/night.txt" 2>&1 ||
    { tail -5 "$work/night.txt" >&2; fail "the night didn't come to its end"; }
PYTHONDONTWRITEBYTECODE=1 python3 "$gate/judge.py" "$work/lab" "$work/lab/out" || fail "each line with FAIL is a hole in your watch"

echo "== mistakes that the gate has made"
python3 "$gate/plant.py" "$work/lab" "$work" || fail "your check has to notice these, too. Write the test that's missing"
echo "detection and response gate: pass"
