#!/usr/bin/env bash
# Checks the ring, the training step, the checkpoints and the supervisor of this module.
# Run it from your lab directory, or pass the directory. All ranks are processes on this
# machine, and no link is shaped, so nothing here is about speed.
#
# After your own code, it plants seven bugs in copies of it, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in ring launch net parallel checkpoint faults train supervise; do
    [[ -f py/$file.py ]] || fail "there's no py/$file.py in $PWD"
done
python=$PWD/.venv/bin/python
"$python" -c 'import torch' 2> /dev/null || fail "there's no PyTorch in .venv: see lesson 00"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
seed=${GATE_SEED:-$RANDOM}
export OMP_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1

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
plant a-lost-tail py/ring.py 'len(x) * r // self.world' 'len(x) // self.world * r'
plant send-before-receive py/ring.py 'sending = self.pool.submit(self.next.sendall, out)' 'self.next.sendall(out); sending = self.pool.submit(int)'
plant no-waiting py/parallel.py 'for _ in self.net.spans:' 'for _ in ():'
plant a-rank-of-its-own-length py/parallel.py 'self.ring.all_reduce(total)' 'total'
plant no-hash-check py/checkpoint.py 'if hashlib.sha256(data).hexdigest() != wanted:' 'if not wanted:'
plant a-forgotten-moment py/checkpoint.py 'way.adam.v.copy_(tensors["v"][way.mine])' 'pass'
plant a-gentle-supervisor py/launch.py 'r.kill()' 'r.terminate()'

# One line for each job: a name, a directory with py/, a group of checks, and the number of ranks.
cat > "$work/jobs" <<JOBS
own $PWD recover 0
bug-no-hash-check $work/no-hash-check recover 0
bug-a-forgotten-moment $work/a-forgotten-moment recover 0
bug-a-gentle-supervisor $work/a-gentle-supervisor freeze 0
own $PWD freeze 0
own $PWD ring 5
own $PWD ring 2
own $PWD steps 3
own $PWD steps 4
bug-a-lost-tail $work/a-lost-tail ring 3
bug-no-waiting $work/no-waiting steps 3
bug-a-rank-of-its-own-length $work/a-rank-of-its-own-length steps 3
JOBS
# shellcheck disable=SC2016
job='cd "$2" && start=("$PYTHON"); [ "$4" = 0 ] || start+=(py/launch.py "$4")
    timeout 150 "${start[@]}" "$GATE/check.py" "$3" "$SEED" > "$WORK/$1.$3.$4.txt" 2>&1; echo $? > "$WORK/$1.$3.$4.exit"'
export PYTHON=$python GATE=$gate SEED=$seed WORK=$work
xargs -P 3 -L 1 bash -c "$job" job < "$work/jobs"
# These need a few hundred megabytes each, so they run by themselves.
printf '%s\n' "own $PWD big 2" "bug-send-before-receive $work/send-before-receive big 2" | xargs -P 1 -L 1 bash -c "$job" job

echo "== your code, with data from seed $seed"
for group in ring.2 ring.5 big.2 steps.3 steps.4 recover.0 freeze.0; do
    grep -E '^(PASS|FAIL)' "$work/own.$group.txt" | if [[ $group = ring* ]]; then grep -v 'same bits\|half the way' || true; else cat; fi
    [[ $(< "$work/own.$group.exit") = 0 ]] || { tail -5 "$work/own.$group.txt" >&2; fail "'$group' fails (GATE_SEED=$seed repeats it)"; }
done
echo "== planted bugs"
for exit in "$work"/bug-*.exit; do
    name=$(basename "$exit" .exit) out=${exit%.exit}.txt
    label=${name#bug-} label=${label%.*.*}
    [[ $(< "$exit") = 42 ]] || { tail -5 "$out" >&2; fail "nobody noticed '$label' (exit $(< "$exit"))"; }
    echo "caught: ${label//-/ }: $(grep -m1 '^FAIL' "$out" | sed 's/^FAIL  //')"
done
echo "ring gate: pass"
