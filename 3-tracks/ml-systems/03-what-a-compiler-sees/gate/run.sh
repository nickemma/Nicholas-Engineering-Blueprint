#!/usr/bin/env bash
# Checks the fuser of this module without a GPU. Run it from your lab directory, or pass
# the directory.
#
# It records and fuses programs of its own, runs them in Triton's interpreter, counts the
# graphs that torch.compile makes of your step, and rehearses the session. Then it plants
# seven bugs in copies of your code, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in py/graph.py py/fuse.py py/backend.py py/step.py tools/gpu-session.sh gpu/REPORT.md; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
python=$PWD/.venv/bin/python
"$python" -c 'import torch, triton' 2> /dev/null || fail "there's no Triton in .venv: see lesson 00"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
seed=${GATE_SEED:-$RANDOM}
export OMP_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1 TRITON_INTERPRET=1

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
plant a-guessed-branch py/graph.py 'raise TypeError(f"{self.name} has no value' 'return True or (f"{self.name} has no value'
plant a-reversed-subtraction py/graph.py '"sub", other, self' '"sub", self, other'
plant a-circle py/fuse.py ' and not in_a_circle(joined, group_of)' ''
plant a-lost-result py/fuse.py 'return [n for n in group if n in used]' 'return [n for n in group if n in used][-1:]'
plant one-weight-for-all py/fuse.py '"AT % COLS"' '"AT * 0"'
plant halves-all-the-way py/fuse.py '.to(tl.float32)" for n in ins]' '" for n in ins]'
plant nothing-joined py/fuse.py 'x.op not in MAPS or' 'True or'

# One line for each job: a name, a directory with py/, and a group of checks.
cat > "$work/jobs" <<JOBS
own $PWD compiled
own $PWD programs
own $PWD recorded
own $PWD kernels
own $PWD halves
bug-a-guessed-branch $work/a-guessed-branch recorded
bug-a-reversed-subtraction $work/a-reversed-subtraction recorded
bug-a-circle $work/a-circle programs
bug-a-lost-result $work/a-lost-result programs
bug-one-weight-for-all $work/one-weight-for-all programs
bug-halves-all-the-way $work/halves-all-the-way halves
bug-nothing-joined $work/nothing-joined kernels
JOBS
# shellcheck disable=SC2016
job='cd "$2" && "$PYTHON" -W ignore "$GATE/check.py" "$3" "$SEED" > "$WORK/$1.$3.txt" 2>&1; echo $? > "$WORK/$1.$3.exit"'
export PYTHON=$python GATE=$gate SEED=$seed WORK=$work
./tools/gpu-session.sh --rehearse > "$work/rehearsal.txt" 2>&1 & rehearsal=$!
xargs -P 4 -L 1 bash -c "$job" job < "$work/jobs"

echo "== your code, with programs and data from seed $seed"
for group in recorded programs kernels halves compiled; do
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
echo "graph gate: pass"
