#!/usr/bin/env bash
# Checks the column format: every bit, every old file, small floats, statistics and hostile files.
# Run it from your lab directory, or pass the directory. It works in a temporary copy.
#
# After your own code, it plants seven bugs in the copy, one at a time, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in Cargo.toml colfile/src/{column,data,encode,file,skip}.rs py/colfile.py; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
python=$PWD/.venv/bin/python
"$python" -c 'import pyarrow' 2> /dev/null || fail "there's no PyArrow in .venv: run uv sync"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GATE_SEED=${GATE_SEED:-$RANDOM} GATE_FILES=$work CARGO_TERM_COLOR=never PYTHONDONTWRITEBYTECODE=1 RUST_BACKTRACE=0

# Only colfile: the modules that come later may have added crates to your workspace.
mkdir "$work/lab" && cp -R colfile py "$work/lab/" && rm -rf "$work/lab/colfile/tests" "$work/lab/colfile/target"
sed 's/^members = .*/members = ["colfile"]/' Cargo.toml > "$work/lab/Cargo.toml"
[[ ! -f Cargo.lock ]] || cp Cargo.lock "$work/lab/"
mkdir "$work/lab/colfile/tests" && cp "$gate/gate.rs" "$work/lab/colfile/tests/"
"$python" "$gate/files.py" write "$work"

check() { # runs all checks and leaves their output in $work/out.txt
    (cd "$work/lab" && timeout 100 cargo test -q --test gate) > "$work/out.txt" 2>&1 &&
        "$python" "$gate/files.py" read "$work/old.col" "$work/lab/py" >> "$work/out.txt" 2>&1 &&
        "$python" "$gate/files.py" read "$work/new.col" "$work/lab/py" >> "$work/out.txt" 2>&1 &&
        "$python" "$gate/files.py" old "$work/new.col" "$gate/old_reader" > "$work/old_reader.txt" 2>&1
}
why() { grep -hE -A1 'panicked at|memory allocation|overflowed|^column|^[A-Za-z]*Error|^error\[' "$work/out.txt" "$work/old_reader.txt" 2> /dev/null | grep -vE 'panicked at|^--|^note|RUST_BACKTRACE' | cut -c1-200 | ${1:-cat} || true; }

echo "== your format, with data from seed $GATE_SEED"
check || { why >&2; [[ ! -s $work/old_reader.txt ]] || echo "(that's the old reader in Python, with a new file)" >&2; fail "a check fails (GATE_SEED=$GATE_SEED repeats it)"; }
echo "PASS  every value comes back with the same bits"
echo "PASS  amounts with 0 to 4 decimals take less than 3.2 bytes each"
echo "PASS  bounds and Bloom filters never hide a value"
echo "PASS  30000 hostile files, and none did any harm"
echo "PASS  Rust and Python read a file from before the change"
echo "PASS  Python reads the new file"
echo "PASS  the old reader and the new file: $(< "$work/old_reader.txt")"

echo "== planted bugs"
plant() { # LABEL FILE OLD NEW: a copy in which the last OLD became NEW
    local file=$work/lab/$2
    cp "$file" "$work/kept"
    "$python" - "$file" "$3" "$4" <<'PY' || fail "'$1' needs the lesson's code in $2: $3"
import sys
path, old, new = sys.argv[1:]
before, found, after = open(path).read().rpartition(old)
open(path, "w").write(before + new + after)
sys.exit(not found)
PY
    if check; then fail "nobody noticed: $1"; fi
    ! grep -q 'could not compile' "$work/out.txt" || { cat "$work/out.txt" >&2; fail "'$1' doesn't compile"; }
    echo "caught: $1: $(why "head -1")"
    cp "$work/kept" "$file"
}
plant "a cut upper bound" colfile/src/skip.rs '.filter(|t| t.len() <= LONGEST).map(|t| Value::Text(t.to_string()))' '.map(|t| Value::Text(t[..t.floor_char_boundary(LONGEST)].to_string()))'
plant "minus zero isn't zero" colfile/src/skip.rs 'mix((v + 0.0).to_bits())' 'mix(v.to_bits())'
plant "a number of runs is believed" colfile/src/encode.rs 'if runs > n {' 'if false {'
plant "too few values are fine" colfile/src/encode.rs 'if values.len() != n {' 'if false {'
plant "a letter cut in half" colfile/src/encode.rs 'if ends.iter().any(|&end| !all.is_char_boundary(end as usize)) {' 'if false {'
plant "a chunk past the end" colfile/src/file.rs 'if end.is_none_or(|end| end > start) {' 'if false {'
plant "Python reads the bits backwards" py/colfile.py 'bitorder="little"' 'bitorder="big"'
echo "columnar storage gate: pass"
