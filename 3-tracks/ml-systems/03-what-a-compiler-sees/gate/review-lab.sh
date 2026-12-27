#!/usr/bin/env bash
# Gate for this module's review lab: a cache for fused kernels, reviewed and fixed.
#
#   bash "$blueprint/3-tracks/ml-systems/03-what-a-compiler-sees/gate/review-lab.sh" "$PWD"
#
# Run it from your lab directory, with the pull request applied and fixed, and your
# REVIEW.md at its top. It calls py/cache.py with numbers, types, orders and values that
# the pull request didn't try, and gives py/check_cache.py four broken caches to catch.
# Then it runs the module's gate. It needs no GPU.
set -uo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}" || exit 2
failed=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; [[ -z ${2:-} ]] || sed 's/^/      /' <<< "$2"; failed=1; }
for file in simplify cache check_cache; do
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

# Everything at once, at most four at a time: the checks on the cache, and the pull
# request's own check on your cache, on a right one, and on four broken ones.
for bad in none numbers types zeros order; do
    mkdir "$work/b-$bad" && cp -R py "$work/b-$bad/" && cp "$gate/review/broken.py" "$work/b-$bad/py/cache.py"
done
export PYTHON=$PWD/.venv/bin/python WORK=$work TRITON_INTERPRET=1 OMP_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1
{
    for group in numbers types order infinite reuse; do echo "$PWD $group $gate/review/drive.py $group $GATE_SEED"; done
    echo "$PWD own py/check_cache.py"
    for bad in none numbers types zeros order; do echo "$work/b-$bad b-$bad py/check_cache.py"; done
} > "$work/jobs"
# shellcheck disable=SC2016
xargs -P 4 -L 1 bash -c 'cd "$1" && BROKEN=${2#b-} timeout 100 "$PYTHON" -W ignore "$3" ${4:-} ${5:-} > "$WORK/$2.txt" 2>&1
    echo $? > "$WORK/$2.exit"' job < "$work/jobs"

verdict() { # GROUP WHAT
    if [[ $(< "$work/$1.exit") = 0 ]]; then pass "$2"; else fail "$2" "$(tail -8 "$work/$1.txt")"; fi
}
verdict numbers "a graph with another number gets its own kernels"
verdict types "a graph in another type gets its own kernels"
verdict order "a - b and b - a are different"
verdict infinite "zero times infinity is still NaN"
verdict reuse "the same block is built once, and equal work is done once"
verdict own "check_cache passes your cache"
verdict b-none "check_cache passes a cache that's right"
missed=""
[[ $(< "$work/b-numbers.exit") != 0 ]] || missed+="a cache that ignores Python numbers"$'\n'
[[ $(< "$work/b-types.exit") != 0 ]] || missed+="a cache that ignores the tensors' type"$'\n'
[[ $(< "$work/b-zeros.exit") != 0 ]] || missed+="a cache for which anything times 0 is 0"$'\n'
[[ $(< "$work/b-order.exit") != 0 ]] || missed+="a cache that confuses a - b with b - a"$'\n'
[[ -z $missed ]] && pass "check_cache notices four broken caches" || fail "check_cache notices four broken caches" "it passes these:"$'\n'"${missed%$'\n'}"

echo
echo "== the module's gate, on the same code"
unset TRITON_INTERPRET OMP_NUM_THREADS
bash "$gate/run.sh" "$PWD" || failed=1
echo
if [[ $failed = 0 ]]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
