#!/usr/bin/env bash
# Checks the agent and its desk: your own check, exceptions that end by themselves, the gate's ways around a policy, and mistakes of its own.
# Run it from your lab directory, or pass the directory. It works in a copy. All attacks run in VMs, which have no network.
# Add "quick" to leave out the mistakes.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in vm.sh build.sh check.sh kernel/src/main.rs agent/src/main.rs agent/src/policy.rs desk/rollout.go tries/src/main.rs guest/{town,ways,root}.sh signed/tries-1.json keys/ada.public; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
[[ -x check.sh ]] || fail "check.sh has to be a program: chmod +x check.sh"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
# The copies build with what you've built already, or else each one would take a minute. The secret half of your key stays at home.
mkdir "$work/lab"
tar -c --exclude=./.git --exclude=./out --exclude='*.secret' . | tar -x -C "$work/lab"
cd "$work/lab"

echo "== your own check"
timeout 300 ./check.sh > "$work/check.txt" 2>&1 || { tail -20 "$work/check.txt" >&2; fail "your own check.sh fails, or takes longer than five minutes"; }
echo "PASS  ./check.sh"

echo "== the gate's day"
cp -a "$work/lab" "$work/exam"
cp "$gate/tries.rs" "$work/exam/tries/src/main.rs"
(cd "$work/exam" && ./build.sh)
play() {
    OUT=$work/out-$1 "$work/exam/vm.sh" "$2" "$work"/exam/bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/tries-1.json > "$work/$1.txt" 2>&1 ||
        { echo "gate: $1 didn't come to its end:" >&2; tail -5 "$work/$1.txt" >&2; }
}
play exam "$gate/exam.sh" & play ways guest/ways.sh & play root guest/root.sh & wait
python3 "$gate/judge.py" "$work" || fail "each line with FAIL is a hole, or something that your agent refuses and shouldn't"

if [[ ${2:-} != quick ]]; then
    echo "== mistakes that the gate has made"
    python3 "$gate/plant.py" "$work/lab" "$work" "${@:3}" || fail "your check has to notice these, too. Write the test that's missing"
fi
echo "agent gate: pass"
