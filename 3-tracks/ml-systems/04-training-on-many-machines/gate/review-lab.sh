#!/usr/bin/env bash
# Gate for this module's review lab: checkpoints in the background, reviewed and fixed.
#
#   bash "$blueprint/3-tracks/ml-systems/04-training-on-many-machines/gate/review-lab.sh" "$PWD"
#
# Run it from your lab directory, with the pull request applied and fixed, and your
# REVIEW.md at its top. It runs py/background.py on three ranks with a slow disk, a full
# one and leftover files, and gives py/check_background.py three broken savers to catch.
# Then it runs the module's gate.
set -uo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}" || exit 2
failed=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; [[ -z ${2:-} ]] || sed 's/^/      /' <<< "$2"; failed=1; }
for file in background check_background; do
    [[ -f py/$file.py ]] || { echo "There's no py/$file.py in $PWD. Apply the pull request first (review-lab.md, step 1)."; exit 1; }
done
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GATE_SEED=${GATE_SEED:-$RANDOM}  # the module's gate uses the same one
echo "== the pull request, with data from seed $GATE_SEED"

# The lab's container has no Go, so the checker can also come from outside it.
checker=$PWD/build/check-review
if command -v go > /dev/null; then
    checker=$work/check-review
    (cd "$gate/../../../../review-labs/check-review" && go build -o "$checker" .) || { echo "the review checker didn't build"; exit 1; }
fi
if [[ -x $checker ]]; then
    "$checker" "$PWD" || failed=1
else
    fail "REVIEW.md has the right shape" "there's no build/check-review: build it as step 3 of review-lab.md says"
fi

# Everything at once, at most three at a time: the checks on the saver, and the pull
# request's own check on your saver, on a right one, and on three broken ones.
for bad in none live early silent; do
    mkdir "$work/b-$bad" && cp -R py "$work/b-$bad/" && cp "$gate/review/broken.py" "$work/b-$bad/py/background.py"
done
export PYTHON=$PWD/.venv/bin/python WORK=$work OMP_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1
{
    for group in own leftovers failure both order; do echo "$PWD $group $gate/review/drive.py $group $GATE_SEED"; done
    echo "$PWD own-check py/check_background.py"
    for bad in none live early silent; do echo "$work/b-$bad b-$bad py/check_background.py"; done
} > "$work/jobs"
# shellcheck disable=SC2016
xargs -P 3 -L 1 bash -c 'cd "$1" && BROKEN=${2#b-} timeout 60 "$PYTHON" py/launch.py 3 "$3" ${4:-} ${5:-} > "$WORK/$2.txt" 2>&1
    echo $? > "$WORK/$2.exit"' job < "$work/jobs"

verdict() { # GROUP WHAT
    if [[ $(< "$work/$1.exit") = 0 ]]; then pass "$2"; else fail "$2" "$(tail -8 "$work/$1.txt")"; fi
}
verdict own "a checkpoint holds the weights of its own step"
verdict leftovers "leftover files don't count as finished parts"
verdict failure "a save that fails is reported, and doesn't count"
verdict both "wait() waits for every save"
verdict order "checkpoint.load() gets the state back"
verdict own-check "check_background passes your saver"
verdict b-none "check_background passes a saver that's right"
missed=""
[[ $(< "$work/b-live.exit") != 0 ]] || missed+="a saver that writes weights which are still changing"$'\n'
[[ $(< "$work/b-early.exit") != 0 ]] || missed+="a saver that writes the note too early"$'\n'
[[ $(< "$work/b-silent.exit") != 0 ]] || missed+="a saver that keeps its errors to itself"$'\n'
[[ -z $missed ]] && pass "check_background notices three broken savers" || fail "check_background notices three broken savers" "it passes these:"$'\n'"${missed%$'\n'}"

echo
echo "== the module's gate, on the same code"
unset OMP_NUM_THREADS
bash "$gate/run.sh" "$PWD" || failed=1
echo
if [[ $failed = 0 ]]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
