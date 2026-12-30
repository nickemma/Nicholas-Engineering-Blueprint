#!/usr/bin/env bash
# Checks the hunt lab: your check, your list of mistakes, an attack on PUT /results, and mistakes of the gate's own.
# Run it from your lab directory, or pass the directory. It works in copies and needs no network.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in check.sh undo.py finds.json fuzz.sh Cargo.toml intake/src/lib.rs pins/src/lib.rs gateway/main.go recent/{recent.c,test.sh} desk/{server,client,desk_test,rules_test}.go; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/lab"
tar -c --exclude=./target --exclude=./klog --exclude=./fuzz --exclude=./crashes --exclude=./bin --exclude=./recent/bin --exclude=./logs --exclude=./.git . | tar -x -C "$work/lab"

echo "== your lab"
(cd "$work/lab" && ./check.sh) > "$work/check.txt" 2>&1 || { cat "$work/check.txt" >&2; fail "your own check fails"; }
echo "PASS  check.sh is happy"

# The attack and your own list don't depend on each other.
cp -r "$work/lab/desk" "$work/attacked" && cp "$gate/attack_test.go" "$work/attacked/gate_attack_test.go"
(cd "$work/attacked" && go test -race -count=1 -run '^TestGate' .) > "$work/attack.txt" 2>&1 & attack=$!
(cd "$work/lab" && python3 undo.py) > "$work/undo.txt" 2>&1 & undo=$!
attacked=0 undone=0
wait "$attack" || attacked=1
wait "$undo" || undone=1
[[ $attacked = 0 ]] || { grep -vE '^(FAIL|ok|exit)' "$work/attack.txt" | head -30 >&2; fail "PUT /results doesn't do what it should"; }
echo "PASS  PUT /results: inside, within its limits, and never half a file"
[[ $undone = 0 ]] || { tail -30 "$work/undo.txt" >&2; fail "undo.py isn't happy"; }
new=$(python3 - "$work/lab/finds.json" <<'PY'
import json, sys
print(sum(1 for f in json.load(open(sys.argv[1])) if f["file"].startswith("desk/") and f["file"] not in ("desk/server.go", "desk/client.go") or "store" in f["name"]))
PY
)
((new >= 3)) || fail "finds.json has $new mistakes about the upload. Add at least three, with names that begin with store-"
echo "PASS  undo.py: your check notices each mistake on your list, $new of them about the upload"

echo "== mistakes that the gate has made"
python3 "$gate/plant.py" "$work/lab" "$work" || fail "your check has to notice these, too. Write the test that's missing"
echo "finding bugs gate: pass"
