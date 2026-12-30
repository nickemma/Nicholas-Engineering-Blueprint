#!/usr/bin/env bash
# Checks the attention of this module without a GPU. Run it from your lab directory, or
# pass the directory.
#
# It runs your kernel in Triton's interpreter against a reference in double, changes the
# future, compiles the kernel for the T4, and rehearses the session. Then it plants six
# bugs in copies of your code, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in py/attention.py py/running.py py/flash.py tools/gpu-session.sh gpu/REPORT.md; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
python=$PWD/.venv/bin/python
"$python" -c 'import torch, triton' 2> /dev/null || fail "there's no Triton in .venv: see lesson 00"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
seed=${GATE_SEED:-$RANDOM}
export OMP_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1 TRITON_CACHE_DIR=$work/triton

plant() { # LABEL FILE OLD NEW: a copy of the lab's code with the last OLD replaced
    mkdir -p "$work/$1"
    cp -R py "$work/$1/"
    python3 - "$work/$1/$2" "$3" "$4" <<'PY' || fail "'$1' needs the lesson's code in $2: $3"
import sys
path, old, new = sys.argv[1:]
before, found, after = open(path).read().rpartition(old)
open(path, "w").write(before + new + after)
sys.exit(not found)
PY
}
plant no-repair py/flash.py 'acc * shrink[:, None]' 'acc'
plant no-repair-for-one-row py/running.py 'total * shrink + p.sum(), acc * shrink + p @ values' 'total + p.sum(), acc + p @ values'
plant keys-that-do-not-exist py/flash.py 'allowed = keys[None, :] < t' 'allowed = keys[None, :] < t + 999'
plant the-future-in-its-own-tile py/flash.py '(keys[None, :] <= rows[:, None])' '(keys[None, :] < end)'
plant work-on-the-future py/flash.py 'tl.minimum(t, first + M) if CAUSAL else t' 't'
plant shares-in-half py/flash.py 'tl.dot(p.to(v.dtype), v,' 'tl.dot(p.to(tl.float16), v.to(tl.float16),'

# One line for each job: a name, a directory with py/, and a group of checks.
cat > "$work/jobs" <<JOBS
own $PWD float16
own $PWD float32
own $PWD future
bug-no-repair $work/no-repair float32
bug-shares-in-half $work/shares-in-half float32
bug-keys-that-do-not-exist $work/keys-that-do-not-exist float32
own $PWD code
own $PWD running
bug-the-future-in-its-own-tile $work/the-future-in-its-own-tile future
bug-work-on-the-future $work/work-on-the-future future
bug-no-repair-for-one-row $work/no-repair-for-one-row running
JOBS
# shellcheck disable=SC2016
job='cd "$2" && export TRITON_INTERPRET=1 && { [ "$3" != code ] || unset TRITON_INTERPRET; }
    "$PYTHON" -W ignore::RuntimeWarning "$GATE/check.py" "$3" "$SEED" > "$WORK/$1.$3.txt" 2>&1; echo $? > "$WORK/$1.$3.exit"'
export PYTHON=$python GATE=$gate SEED=$seed WORK=$work
./tools/gpu-session.sh --rehearse > "$work/rehearsal.txt" 2>&1 & rehearsal=$!
xargs -P 4 -L 1 bash -c "$job" job < "$work/jobs"

echo "== your code, with data from seed $seed"
for group in running float32 float16 future code; do
    [[ $group != code ]] || echo "== what the T4 would run"
    cat "$work/own.$group.txt"
    [[ $(< "$work/own.$group.exit") = 0 ]] || fail "'$group' fails (GATE_SEED=$seed repeats it)"
done
echo "== the session"
wait $rehearsal || { cat "$work/rehearsal.txt" >&2; fail "the rehearsal fails"; }
echo "PASS  every step has a prediction, and what can run here runs"
echo "== planted bugs"
for exit in "$work"/bug-*.exit; do
    name=$(basename "$exit" .exit) out=${exit%.exit}.txt
    label=${name#bug-} label=${label%.*}
    [[ $(< "$exit") = 42 ]] || { tail -5 "$out" >&2; fail "nobody noticed '$label' (exit $(< "$exit"))"; }
    echo "caught: ${label//-/ }: $(grep -m1 '^FAIL' "$out" | sed 's/^FAIL  //')"
done
echo "attention gate: pass"
