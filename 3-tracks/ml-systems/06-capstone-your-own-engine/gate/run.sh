#!/usr/bin/env bash
# Checks the server of this capstone: the door, the desk, the whole program with its keeper,
# and the reader for Hugging Face's format. Run it from your workspace, or pass the directory.
# It needs no GPU and no network, and judges no timings.
#
# After your own code, it plants ten bugs in copies of it, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in tickets door desk serve keep hf client fire engine pages paged plain; do
    [[ -f py/$file.py ]] || fail "there's no py/$file.py in $PWD"
done
[[ -f models/stories260K.gguf ]] || fail "there's no models/stories260K.gguf: see module 05's lesson 00"
python=$PWD/.venv/bin/python
"$python" -c 'import torch, triton' 2> /dev/null || fail "PyTorch or Triton is missing in .venv: see module 05's lesson 00"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
seed=${GATE_SEED:-$RANDOM}
export PYTHONDONTWRITEBYTECODE=1

copy() { # DIR: the lab's code
    mkdir -p "$work/$1/build"
    cp -R py "$work/$1/"
    ln -s "$PWD/models" "$work/$1/models"
}
copy own
plant() { # LABEL FILE OLD NEW: a copy of the lab's code with the last OLD replaced
    copy "$1"
    python3 - "$work/$1/$2" "$3" "$4" <<'PY' || fail "'$1' needs the lesson's code in $2: $3"
import sys
path, old, new = sys.argv[1:]
before, found, after = open(path).read().rpartition(old)
open(path, "w").write(before + new + after)
sys.exit(not found)
PY
}
plant half-letters py/door.py 'self.bytes.decode(raw)' 'raw.decode(errors="replace")'
plant done-after-an-error py/door.py '"type": "server_error", "code": 500}})' '"type": "server_error", "code": 500}}); send(b"[DONE]")'
plant deaf-to-hang-ups py/door.py 'if readable and' 'if False and'
plant silent-about-what-it-cannot-do py/door.py 'if body.get(name) not in (None, only):' 'if False:'
plant loses-pages py/desk.py 'request.table.cut(0)' 'pass'
plant loses-count py/desk.py 'self.leave(ticket, "cancelled")' 'self.requests.pop(ticket)'
plant an-endless-line py/desk.py 'if self.inside >= self.line:' 'if False:'
plant closes-too-early py/serve.py $'    desk.close()\n    door.finish()\n' ''
plant a-keeper-that-gives-up py/keep.py 'if closing or code == 0:' 'if True:'
plant the-wrong-pairs py/hf.py 'tensor = in_pairs(tensor, heads if "attn_q" in name else kv_heads)' 'pass'

# One line for each job: a name, a directory with py/, and a group of checks. The longest come first.
cat > "$work/jobs" <<JOBS
own $work/own process
bug-closes-too-early $work/closes-too-early process
bug-a-keeper-that-gives-up $work/a-keeper-that-gives-up process
own $work/own desk
bug-loses-pages $work/loses-pages desk
bug-loses-count $work/loses-count desk
bug-an-endless-line $work/an-endless-line desk
own $work/own door
own $work/own weights
bug-half-letters $work/half-letters door
bug-done-after-an-error $work/done-after-an-error door
bug-deaf-to-hang-ups $work/deaf-to-hang-ups door
bug-silent-about-what-it-cannot-do $work/silent-about-what-it-cannot-do door
bug-the-wrong-pairs $work/the-wrong-pairs weights
JOBS
# shellcheck disable=SC2016
job='cd "$2" && timeout 240 "$PYTHON" "$GATE/check.py" "$3" "$SEED" > "$WORK/$1.$3.txt" 2>&1; echo $? > "$WORK/$1.$3.exit"'
export PYTHON=$python GATE=$gate SEED=$seed WORK=$work
xargs -P 3 -L 1 bash -c "$job" job < "$work/jobs"

echo "== your code, with random requests from seed $seed"
for group in door desk process weights; do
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
echo "server gate: pass"
