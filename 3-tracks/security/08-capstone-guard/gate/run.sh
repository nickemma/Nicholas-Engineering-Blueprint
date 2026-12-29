#!/usr/bin/env bash
# Checks the guard: your own check, the gate's judge, the gate's world around it, two networks, and mistakes of the gate's own.
# Run it from your lab directory, or pass the directory. It works in a copy. Add "quick" to leave out Docker.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in check.sh judge.py fuzz.sh lab.sh machines.txt src/lib.rs src/wire.rs src/turns.rs src/bin/high.rs src/bin/low.rs src/bin/try.rs; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
[[ -x check.sh ]] || fail "check.sh has to be a program: chmod +x check.sh"
export PYTHONDONTWRITEBYTECODE=1
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cp -a . "$work/lab"
cd "$work/lab"

echo "== your own check"
timeout 240 ./check.sh > "$work/check.txt" 2>&1 || { tail -20 "$work/check.txt" >&2; fail "your own check.sh fails, or takes longer than four minutes"; }
echo "PASS  ./check.sh"
cargo build -q --release --bins

echo "== what may leave"
python3 "$gate/judge.py" "$work/lab" || fail "the reader isn't right yet"

echo "== the two halves"
python3 "$gate/world.py" "$work/lab" || fail "the halves don't do what they should"

if [[ ${2:-} != quick ]]; then
    echo "== two networks"
    export LAB=guard-gate-$$
    clean() {
        "$work/lab/lab.sh" down
        docker rmi "$LAB-high" "$LAB-low" "$LAB-lab" > /dev/null 2>&1 || true
        rm -rf -- "$work"
    }
    trap clean EXIT
    ./lab.sh up
    sleep 4
    ./lab.sh rogue > "$work/rogue.txt" || { cat "$work/rogue.txt" >&2; fail "a program in the place of the low side has found a way back"; }
    echo "PASS  a taken-over low side can read the wire and write the way back, and nothing else"
    ./lab.sh knock > "$work/knock.txt"
    [[ $(grep -c ': open$' "$work/knock.txt") == 2 ]] || { cat "$work/knock.txt" >&2; fail "each side may reach its own network, and nothing else"; }
    echo "PASS  each side reaches its own network, and nothing else"
    ./lab.sh manners away; sleep 3; ./lab.sh manners flood; sleep 2; ./lab.sh manners good; sleep 4
    ./lab.sh missing > "$work/missing.txt"
    grep -q ' 0 missing' "$work/missing.txt" || { cat "$work/missing.txt" >&2; fail "frames are missing"; }
    echo "PASS  an office that's away and then a flood: $(cat "$work/missing.txt")"
fi

echo "== mistakes that the gate has made"
python3 "$gate/plant.py" "$work/lab" "$work" || fail "your check has to notice these, too. Write the test that's missing"
echo "guard gate: pass"
