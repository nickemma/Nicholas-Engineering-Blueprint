#!/usr/bin/env bash
# Checks the engine of this module: the plain loop, pages, batches, int8, guesses, and the
# kernel that reads pages. Run it from your lab directory, or pass the directory. It needs no
# GPU: Triton's interpreter runs the kernel. Nothing here is about speed.
#
# After your own code, it plants seven bugs in copies of it, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in gguf tokens model plain pages batch engine int8 times guess paged; do
    [[ -f py/$file.py ]] || fail "there's no py/$file.py in $PWD"
done
[[ -f src/times.cpp ]] || fail "there's no src/times.cpp in $PWD"
[[ -f models/stories260K.gguf ]] || fail "there's no models/stories260K.gguf: see lesson 00"
python=$PWD/.venv/bin/python
"$python" -c 'import torch, triton' 2> /dev/null || fail "PyTorch or Triton is missing in .venv: see lesson 00"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
seed=${GATE_SEED:-$RANDOM}
export OMP_NUM_THREADS=2 PYTHONDONTWRITEBYTECODE=1 TRITON_INTERPRET=1

copy() { # DIR: the lab's code, with its own compiled kernel
    mkdir -p "$work/$1/build"
    cp -R py src "$work/$1/"
    ln -s "$PWD/models" "$work/$1/models"
}
copy own
g++ -O3 -march=native -fopenmp -shared -fPIC src/times.cpp -o "$work/own/build/times.so" || fail "src/times.cpp doesn't compile"

plant() { # LABEL FILE OLD NEW: a copy of the lab's code with the last OLD replaced
    copy "$1"
    cp "$work/own/build/times.so" "$work/$1/build/"
    python3 - "$work/$1/$2" "$3" "$4" <<'PY' || fail "'$1' needs the lesson's code in $2: $3"
import sys
path, old, new = sys.argv[1:]
before, found, after = open(path).read().rpartition(old)
open(path, "w").write(before + new + after)
sys.exit(not found)
PY
}
plant writes-in-a-shared-page py/pages.py 'pool.users[self.pages[self.length // size]] > 1' 'False'
plant gives-back-half-a-page py/pages.py 'keep = -(-length // self.pool.size)' 'keep = length // self.pool.size'
plant evicts-the-oldest py/engine.py 'self.running.pop()' 'self.running.pop(0)'
plant one-dice-for-all py/engine.py ', generator=request.dice' ''
plant one-code-too-many py/int8.py '2 ** (bits - 1) - 1' '2 ** (bits - 1)'
plant keeps-wrong-guesses py/guess.py 'table.cut(table.length - (ahead - right))' 'pass'
plant the-wrong-key-head py/paged.py 'head // (HEADS // KV_HEADS)' 'head % KV_HEADS'

# One line for each job: a name, a directory with py/, and a group of checks. The longest come first.
cat > "$work/jobs" <<JOBS
own $work/own engine
own $work/own pages
bug-evicts-the-oldest $work/evicts-the-oldest engine
own $work/own paged
own $work/own model
own $work/own guess
own $work/own int8
bug-writes-in-a-shared-page $work/writes-in-a-shared-page pages
bug-gives-back-half-a-page $work/gives-back-half-a-page pages
bug-one-dice-for-all $work/one-dice-for-all engine
bug-one-code-too-many $work/one-code-too-many int8
bug-keeps-wrong-guesses $work/keeps-wrong-guesses guess
bug-the-wrong-key-head $work/the-wrong-key-head paged
JOBS
# shellcheck disable=SC2016
job='cd "$2" && timeout 200 "$PYTHON" "$GATE/check.py" "$3" "$SEED" > "$WORK/$1.$3.txt" 2>&1; echo $? > "$WORK/$1.$3.exit"'
export PYTHON=$python GATE=$gate SEED=$seed WORK=$work
xargs -P 4 -L 1 bash -c "$job" job < "$work/jobs"

echo "== your code, with random texts from seed $seed"
for group in model pages engine int8 guess paged; do
    grep -E '^(PASS|FAIL)' "$work/own.$group.txt" || true
    [[ $(< "$work/own.$group.exit") = 0 ]] || { tail -5 "$work/own.$group.txt" >&2; fail "'$group' fails (GATE_SEED=$seed repeats it)"; }
done
echo "== planted bugs"
for exit in "$work"/bug-*.exit; do
    name=$(basename "$exit" .exit) out=${exit%.exit}.txt
    label=${name#bug-} label=${label%.*}
    [[ $(< "$exit") = 42 ]] || { tail -5 "$out" >&2; fail "nobody noticed '$label' (exit $(< "$exit"))"; }
    echo "caught: ${label//-/ }: $(grep -m1 '^FAIL' "$out" | sed 's/^FAIL  //')"
done
echo "engine gate: pass"
