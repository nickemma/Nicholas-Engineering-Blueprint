#!/usr/bin/env bash
# Checks the ship lab: your own check, releases that somebody has withdrawn, tricks that your agent hasn't seen, and mistakes of the gate's own.
# Run it from your lab directory, or pass the directory. It works in a copy.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in check.sh withdraw.py gatekeeper.py cage.sh twice.sh keys/ada keys/bob ci/runner.py models/weights.py tools/approve.py agent/guards.py; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
[[ -x check.sh ]] || fail "check.sh has to be a program: chmod +x check.sh"
[[ -z $(git status --porcelain) ]] || fail "commit your work first. Nobody can build again what's in no commit"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export PYTHONDONTWRITEBYTECODE=1
cp -a . "$work/lab"
cd "$work/lab"

echo "== your own check"
timeout 120 ./check.sh > "$work/check.txt" 2>&1 || { tail -20 "$work/check.txt" >&2; fail "your own check.sh fails, or takes longer than two minutes"; }
echo "PASS  ./check.sh"

echo "== a release that somebody has withdrawn"
python3 "$gate/withdrawn.py" "$work/lab" || fail "each line with FAIL is a release that goes out and shouldn't, or the other way round"

echo "== tricks that your agent hasn't seen"
python3 "$gate/tricks.py" "$work/lab" || fail "your guard has to hold here, too"

echo "== mistakes that the gate has made"
python3 "$gate/plant.py" "$work/lab" "$work" || fail "your check has to notice these, too. Write the test that's missing"
echo "supply chain and AI security gate: pass"
