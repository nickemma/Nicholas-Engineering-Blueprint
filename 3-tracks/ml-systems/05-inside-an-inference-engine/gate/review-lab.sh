#!/usr/bin/env bash
# Gate for this module's review lab: pages that are kept for later, reviewed and fixed.
#
#   bash "$blueprint/3-tracks/ml-systems/05-inside-an-inference-engine/gate/review-lab.sh" "$PWD"
#
# Run it from your lab directory, with the pull request applied and fixed, and your
# REVIEW.md at its top. It runs py/remember.py on texts that share pages in several ways,
# and gives py/check_remember.py three broken engines to catch. Then it runs the module's gate.
set -uo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}" || exit 2
failed=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; [[ -z ${2:-} ]] || sed 's/^/      /' <<< "$2"; failed=1; }
for file in remember check_remember; do
    [[ -f py/$file.py ]] || { echo "There's no py/$file.py in $PWD. Apply the pull request first (review-lab.md, step 1)."; exit 1; }
done
[[ -f build/stories.json ]] || { echo "There's no build/stories.json: run py/write_stories.py (lesson 03)."; exit 1; }
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GATE_SEED=${GATE_SEED:-$RANDOM}  # the module's gate uses the same one
echo "== the pull request, with texts from seed $GATE_SEED"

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

for bad in none key whole last; do
    mkdir -p "$work/b-$bad/build" && cp -R py "$work/b-$bad/" && cp "$gate/review/broken.py" "$work/b-$bad/py/remember.py"
    ln -s "$PWD/models" "$work/b-$bad/models" && ln -s "$PWD/build/stories.json" "$work/b-$bad/build/stories.json"
done
export PYTHON=$PWD/.venv/bin/python WORK=$work OMP_NUM_THREADS=2 PYTHONDONTWRITEBYTECODE=1
{
    for group in beginnings whole unread memory saves; do echo "$PWD $group $gate/review/drive.py $group $GATE_SEED"; done
    echo "$PWD own-check py/check_remember.py"
    for bad in none key whole last; do echo "$work/b-$bad b-$bad py/check_remember.py"; done
} > "$work/jobs"
# shellcheck disable=SC2016
xargs -P 4 -L 1 bash -c 'cd "$1" && BROKEN=${2#b-} timeout 90 "$PYTHON" "$3" ${4:-} ${5:-} > "$WORK/$2.txt" 2>&1
    echo $? > "$WORK/$2.exit"' job < "$work/jobs"

verdict() { # GROUP WHAT
    if [[ $(< "$work/$1.exit") = 0 ]]; then pass "$2"; else fail "$2" "$(tail -4 "$work/$1.txt")"; fi
}
verdict beginnings "a page is reused only after the same beginning"
verdict whole "a prompt that's known to its end gets its answer"
verdict unread "only tokens that were read are remembered"
verdict memory "memories make room for requests"
verdict saves "a known beginning isn't read again, and every page comes back"
verdict own-check "check_remember passes your engine"
verdict b-none "check_remember passes an engine that's right"
missed=""
[[ $(< "$work/b-key.exit") != 0 ]] || missed+="an engine that reuses a page after any beginning"$'\n'
[[ $(< "$work/b-whole.exit") != 0 ]] || missed+="an engine that never answers a known prompt"$'\n'
[[ $(< "$work/b-last.exit") != 0 ]] || missed+="an engine that remembers a token it never read"$'\n'
[[ -z $missed ]] && pass "check_remember notices three broken engines" || fail "check_remember notices three broken engines" "it passes these:"$'\n'"${missed%$'\n'}"

echo
echo "== the module's gate, on the same code"
unset OMP_NUM_THREADS
bash "$gate/run.sh" "$PWD" || failed=1
echo
if [[ $failed = 0 ]]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
