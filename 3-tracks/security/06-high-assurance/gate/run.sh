#!/usr/bin/env bash
# Checks the proof lab: nodes that join, the model with them in it, mistakes of the gate's own, and the whole case at the end.
# Run it from your lab directory, or pass the directory. It works in a copy.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in check.sh tlc.py seen.py breaks.py case.py case.json model/Keys.tla model/Keys.cfg keys/keys.go keys/cluster.go keys/model_test.go keys/promise.go; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
[[ -x check.sh ]] || fail "check.sh has to be a program: chmod +x check.sh"
export PYTHONDONTWRITEBYTECODE=1
export TLA2TOOLS_JAR=${TLA2TOOLS_JAR:-$PWD/tla2tools.jar}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cp -a . "$work/lab"
cd "$work/lab"

echo "== your own check"
timeout 180 ./check.sh > "$work/check.txt" 2>&1 || { tail -20 "$work/check.txt" >&2; fail "your own check.sh fails, or takes longer than three minutes"; }
echo "PASS  ./check.sh"

echo "== nodes that join"
cp "$gate/join_test.go" keys/gate_join_test.go
go test -race -count=1 -timeout 90s -v -run TestGate ./keys > "$work/join.txt" 2>&1 || { grep -v -E '^(=== |\s+/)' "$work/join.txt" | head -20 >&2; fail "a node that joins has to be as safe as one that was always there"; }
grep -E '^--- PASS' "$work/join.txt" | python3 -c 'import re, sys; print(*("PASS  " + re.sub(r"(?<!^)([A-Z])", lambda m: " " + m[1].lower(), re.search(r"TestGate(\w+)", line)[1]) for line in sys.stdin), sep="\n")'
rm keys/gate_join_test.go

echo "== the drawing with them in it"
python3 "$gate/drawing.py" "$work/lab" || fail "the model has to know that nodes can come at any time"

echo "== mistakes that the gate has made"
python3 "$gate/plant.py" "$work/lab" "$work" || fail "your check has to notice these, too. Write the test that's missing"

echo "== the case"
if grep -q "list of all nodes" case.json; then fail "case.json still assumes that Revoke gets a list of all nodes. Nobody has to assume that any more"; fi
python3 case.py > "$work/case.txt" 2>&1 || { cat "$work/case.txt" >&2; fail "your case has a hole"; }
sed 's/^ok  /PASS/' "$work/case.txt"
echo "high assurance gate: pass"
