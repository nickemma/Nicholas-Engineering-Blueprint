#!/usr/bin/env bash
# Gate for this module's review lab: faster left joins, reviewed and fixed.
#
#   bash "$blueprint/3-tracks/data-infrastructure/03-a-query-engine/gate/review-lab.sh" "$PWD"
#
# Run it from your lab directory, with the pull request applied and fixed, and your REVIEW.md
# at its top. It asks questions of its own about left joins, and gives engine/tests/left_join.rs
# three broken engines to catch. Then it runs the module's gate.
set -uo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}" || exit 2
failed=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; [[ -z ${2:-} ]] || sed 's/^/      /' <<< "$2"; failed=1; }
for file in engine/src/rules.rs engine/tests/left_join.rs; do
    [[ -f $file ]] || { echo "There's no $file in $PWD. Apply the pull request first (review-lab.md, step 1)."; exit 1; }
done
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GATE_SEED=${GATE_SEED:-$RANDOM} PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=$PWD/py CARGO_TERM_COLOR=never RUST_BACKTRACE=0  # the module's gate uses the same seed
unset BROKEN
python=$PWD/.venv/bin/python
echo "== the pull request, with tables from seed $GATE_SEED"
(cd "$gate/../../../../review-labs/check-review" && go build -o "$work/check-review" .) || { echo "the review checker didn't build"; exit 1; }
"$work/check-review" "$PWD" || failed=1

mkdir "$work/lab" && cp -R Cargo.toml colfile engine "$work/lab/" && rm -rf "$work"/lab/*/target
[[ ! -f Cargo.lock ]] || cp Cargo.lock "$work/lab/"
sed -i 's/^members = .*/members = ["colfile", "engine"]/' "$work/lab/Cargo.toml"
rules=$work/lab/engine/src/rules.rs
sed -i 's/^pub fn optimize(/fn optimize_yours(/' "$rules" && cat "$gate/review/broken.rs" >> "$rules"
(cd "$work/lab" && cargo test -q --release --no-run --test left_join) > "$work/build.txt" 2>&1 || { tail -20 "$work/build.txt"; echo "it doesn't compile"; exit 1; }

for group in null or order limit fast; do
    (timeout 100 "$python" "$gate/review/drive.py" "$work/lab/target/release/engine" "$group" "$GATE_SEED" > "$work/$group.txt" 2>&1; echo $? > "$work/$group.exit") &
done
wait
for bad in none null or order; do
    (cd "$work/lab" && BROKEN=${bad/none/} timeout 100 cargo test -q --release --test left_join > ../"t-$bad.txt" 2>&1; echo $? > ../"t-$bad.exit")
done
verdict() { if [[ $(< "$work/$1.exit") = 0 ]]; then pass "$2"; else fail "$2" "$(head -4 "$work/$1.txt" | cut -c1-200)"; fi; }
verdict null "IS NULL finds the rows without a partner"
verdict or "a condition that a row without a partner can pass keeps the left join"
verdict order "ORDER BY ... LIMIT gives the first rows of the answer"
verdict limit "LIMIT gives as many rows as it should"
verdict fast "a condition that no row without a partner passes makes it a plain join"
if [[ $(< "$work/t-none.exit") = 0 ]]; then pass "left_join.rs passes on your engine"; else fail "left_join.rs passes on your engine" "$(grep -A4 panicked "$work/t-none.txt" | head -5 | cut -c1-200)"; fi
missed=""
[[ $(< "$work/t-null.exit") = 101 ]] || missed+="a plain join in spite of IS NULL"$'\n'
[[ $(< "$work/t-or.exit") = 101 ]] || missed+="a plain join in spite of an OR about the left side"$'\n'
[[ $(< "$work/t-order.exit") = 101 ]] || missed+="a LIMIT that comes before the ORDER BY"$'\n'
[[ $(< "$work/t-none.exit") = 0 ]] || missed="nothing useful: it fails on your own engine too"$'\n'
[[ -z $missed ]] && pass "left_join.rs notices three broken engines" || fail "left_join.rs notices three broken engines" "not caught:"$'\n'"${missed%$'\n'}"

echo
echo "== the module's gate, on the same code"
bash "$gate/run.sh" "$PWD" || failed=1
echo
if [[ $failed = 0 ]]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
