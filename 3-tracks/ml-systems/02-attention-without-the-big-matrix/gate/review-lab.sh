#!/usr/bin/env bash
# Gate for this module's review lab: attention over a sliding window, reviewed and fixed.
#
#   bash "$blueprint/3-tracks/ml-systems/02-attention-without-the-big-matrix/gate/review-lab.sh" "$PWD"
#
# Run it from your lab directory, with the pull request applied and fixed, and your
# REVIEW.md at its top. It runs py/window.py in Triton's interpreter on prompts, windows
# and scores that the pull request didn't try, compares what py/bench_window.py compares,
# and gives py/check_window.py three broken kernels to catch. Then it runs the module's
# gate. It needs no GPU.
set -uo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}" || exit 2
failed=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; [[ -z ${2:-} ]] || sed 's/^/      /' <<< "$2"; failed=1; }
for file in window check_window bench_window; do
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

# Everything at once, at most four at a time: the checks on the kernel, and the pull
# request's own check on your kernel, on a right one, and on three broken ones.
for bad in none holes wide halves; do
    mkdir "$work/$bad" && cp -R py "$work/$bad/" && cp "$gate/review/broken.py" "$work/$bad/py/window.py"
done
export PYTHON=$PWD/.venv/bin/python WORK=$work TRITON_INTERPRET=1 OMP_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1
{
    for group in numbers width scores linear opponent; do echo "$PWD $group $gate/review/drive.py $group $GATE_SEED"; done
    echo "$PWD own py/check_window.py"
    for bad in none holes wide halves; do echo "$work/$bad $bad py/check_window.py"; done
} > "$work/jobs"
# shellcheck disable=SC2016
xargs -P 4 -L 1 bash -c 'cd "$1" && BROKEN=$2 timeout 100 "$PYTHON" -W ignore::RuntimeWarning "$3" ${4:-} ${5:-} > "$WORK/$2.txt" 2>&1
    echo $? > "$WORK/$2.exit"' job < "$work/jobs"

verdict() { # GROUP WHAT
    if [[ $(< "$work/$1.exit") = 0 ]]; then pass "$2"; else fail "$2" "$(tail -8 "$work/$1.txt")"; fi
}
verdict numbers "every window gives numbers, not only multiples of 64"
verdict width "a token sees as many tokens as the window says"
verdict scores "large scores survive 16 bits"
verdict linear "tiles outside the window cost nothing"
verdict opponent "bench_window compares kernels that do the same job"
verdict own "check_window passes your kernel"
verdict none "check_window passes a kernel that's right"
missed=""
[[ $(< "$work/holes.exit") != 0 ]] || missed+="a kernel that gives NaN when the window isn't a multiple of 64"$'\n'
[[ $(< "$work/wide.exit") != 0 ]] || missed+="a kernel whose window is one token too long"$'\n'
[[ $(< "$work/halves.exit") != 0 ]] || missed+="a kernel that keeps its scores in half"$'\n'
[[ -z $missed ]] && pass "check_window notices three broken kernels" || fail "check_window notices three broken kernels" "it passes these:"$'\n'"${missed%$'\n'}"

echo
echo "== the module's gate, on the same code"
unset TRITON_INTERPRET OMP_NUM_THREADS
bash "$gate/run.sh" "$PWD" || failed=1
echo
if [[ $failed = 0 ]]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
