#!/usr/bin/env bash
# Gate for this module's review lab: totals for the customers' page, reviewed and fixed.
#
#   bash "$blueprint/3-tracks/data-infrastructure/01-a-pipeline-that-people-rely-on/gate/review-lab.sh" "$PWD"
#
# Run it from your lab directory, with the pull request applied and fixed, and your REVIEW.md
# at its top. It runs usage.totals on events of its own, and gives tests/test_totals.py three
# broken versions to catch. Then it runs the module's gate.
set -uo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}" || exit 2
failed=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; [[ -z ${2:-} ]] || sed 's/^/      /' <<< "$2"; failed=1; }
for file in usage/totals.py tests/test_totals.py; do
    [[ -f $file ]] || { echo "There's no $file in $PWD. Apply the pull request first (review-lab.md, step 1)."; exit 1; }
done
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GATE_SEED=${GATE_SEED:-$RANDOM} GATE=$gate PYTHONDONTWRITEBYTECODE=1  # the module's gate uses the same seed
unset USAGE_KAFKA FAULT EVENTS
python=$PWD/.venv/bin/python
echo "== the pull request, with events from seed $GATE_SEED"
(cd "$gate/../../../../review-labs/check-review" && go build -o "$work/check-review" .) || { echo "the review checker didn't build"; exit 1; }
"$work/check-review" "$PWD" || failed=1

for group in clock again late addresses money; do
    mkdir "$work/$group" && cp -R usage sql "$work/$group/"
    (cd "$work/$group" && timeout 100 "$python" "$gate/review/drive.py" "$group" > ../"$group.txt" 2>&1; echo $? > ../"$group.exit") &
done
for bad in none again late addresses; do
    mkdir "$work/t-$bad" && cp -R usage sql tests pyproject.toml "$work/t-$bad/" && cp "$gate/review/totals.py" "$work/t-$bad/usage/totals.py"
done
cp -R "$work/t-none" "$work/t-own" && cp usage/totals.py "$work/t-own/usage/"
for bad in own none again late addresses; do
    (cd "$work/t-$bad" && BROKEN=${bad/none/} timeout 100 "$python" -m pytest -q -x tests/test_totals.py > ../"t-$bad.txt" 2>&1; echo $? > ../"t-$bad.exit") &
done
wait
verdict() { if [[ $(< "$work/$1.exit") = 0 ]]; then pass "$2"; else fail "$2" "$(tail -3 "$work/$1.txt")"; fi; }
verdict clock "one run gives the totals of all days, whatever today's date is"
verdict again "running it again changes nothing"
verdict late "a late job is counted, whatever its day"
verdict addresses "a customer with three addresses pays once, and one with none isn't lost"
verdict money "money is a whole number, and the same as in the facts"
verdict t-own "test_totals.py passes on your totals"
verdict t-none "test_totals.py passes on totals that are right"
missed=""
[[ $(< "$work/t-again.exit") = 1 ]] || missed+="totals that count a day twice if it runs twice"$'\n'
[[ $(< "$work/t-late.exit") = 1 ]] || missed+="totals that miss late jobs"$'\n'
[[ $(< "$work/t-addresses.exit") = 1 ]] || missed+="totals that multiply by the number of addresses"$'\n'
[[ $(< "$work/t-none.exit") = 0 ]] || missed="nothing useful: it fails on right totals too"$'\n'
[[ -z $missed ]] && pass "test_totals.py notices three broken versions" || fail "test_totals.py notices three broken versions" "not caught:"$'\n'"${missed%$'\n'}"

echo
echo "== the module's gate, on the same code"
bash "$gate/run.sh" "$PWD" || failed=1
echo
if [[ $failed = 0 ]]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
