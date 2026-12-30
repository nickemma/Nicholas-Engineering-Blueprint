#!/usr/bin/env bash
# Checks the query engine: random questions against DuckDB in every way of running, count(DISTINCT),
# skipping, memory and threads. Run it from your lab directory, or pass the directory.
#
# After your own code, it plants eight bugs in a copy, one at a time, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in Cargo.toml colfile/src/lib.rs engine/src/{main,row,vector,hash,group,totals,join,sort,spill,rules,order}.rs engine/src/bin/tables.rs py/colfile.py; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
python=$PWD/.venv/bin/python
"$python" -c 'import duckdb, pyarrow' 2> /dev/null || fail "there's no DuckDB in .venv: run uv sync"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
seed=${GATE_SEED:-$RANDOM}
export CARGO_TERM_COLOR=never PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=$PWD/py RUST_BACKTRACE=0 CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_INCREMENTAL=1

mkdir "$work/lab" && cp -R Cargo.toml colfile engine "$work/lab/" && rm -rf "$work"/lab/*/target
[[ ! -f Cargo.lock ]] || cp Cargo.lock "$work/lab/"
sed -i 's/^members = .*/members = ["colfile", "engine"]/' "$work/lab/Cargo.toml"
bin=$work/lab/target/release
build() { (cd "$work/lab" && cargo build -q --release) > "$work/build.txt" 2>&1; }
ask() { "$bin/engine" "$work/shop" "$@"; }
# NAME ROUNDS KIND OPTIONS...: random questions. The exit status is 42 if an answer is wrong.
compare() { local name=$1; shift; timeout 100 "$python" "$gate/compare.py" "$bin" "$((seed * 1000))" "$@" > "$work/$name.txt" 2>&1 || return 42; }
show() { grep -v '^  ' "$work/$1.txt" | cut -c1-300 >&2; }

echo "== your engine, with questions from seed $seed"
build || { tail -20 "$work/build.txt" >&2; fail "it doesn't compile"; }
"$bin/tables" "$work/shop" story 3000000
compare rows 10 plain --rows --as-written & a=$!
compare written 12 plain --as-written --threads=1 & b=$!
compare fast 25 plain & c=$!
compare spill 20 plain --memory=0 --threads=3 & d=$!
compare drows 8 distinct --rows & e=$!
compare dfast 20 distinct & f=$!
compare dspill 12 distinct --memory=0 --threads=3 & g=$!
check() { wait "$1" || { show "$2"; fail "$3 (GATE_SEED=$seed repeats it)"; }; echo "PASS  $3"; }
check $a rows "the simple engine answers like DuckDB"
check $b written "so does the fast one, with the plan as written"
check $c fast "and with the rules, on all cores"
check $d spill "and without any memory"
check $e drows "count(DISTINCT ...) in the simple engine"
check $f dfast "count(DISTINCT ...) in the fast engine"
check $g dspill "count(DISTINCT ...) without any memory"

hour="SELECT count(*) FROM events WHERE happened BETWEEN 1793494800000000 AND 1793496000000000"
bytes() { strace -f -e trace=pread64 -o "$work/trace" "$bin/engine" "$work/shop" "$@" > /dev/null; awk '{ sum += $NF } END { print sum }' "$work/trace"; }
few=$(bytes "$hour") all=$(bytes "$hour" --as-written)
((few * 20 < all)) || fail "a question about 20 minutes reads $few bytes, and without rules it reads $all"
echo "PASS  a question about 20 minutes reads less than a twentieth of the file"

peak() { /usr/bin/time -f %M -o "$work/peak" "$bin/engine" "$work/shop" "$@" > /dev/null; cat "$work/peak"; }
for question in "SELECT job, count(*), sum(units) FROM events GROUP BY job LIMIT 1" "SELECT job, happened, type, tenant FROM events ORDER BY happened LIMIT 1" \
    "SELECT count(*), max(a.happened - b.happened) FROM events a JOIN events b ON a.job = b.job AND a.type = b.type"; do
    small=$(peak "$question" --memory=4 --threads=2) large=$(peak "$question" --memory=4096 --threads=2)
    ((small * 3 < large * 2 && small < 90000)) || fail "with a limit of 4 MB, this takes $small kB, and without one $large kB: $question"
done
echo "PASS  a limit of 4 MB is kept by groups, sorting and joins"

echo "== planted bugs"
plant() { # LABEL FILE OLD NEW HOW...: a copy in which the last OLD became NEW, and the comparison that must notice
    local label=$1 file=$work/lab/$2 old=$3 new=$4
    shift 4
    cp "$file" "$work/kept"
    "$python" - "$file" "$old" "$new" <<'PY' || fail "'$label' needs the lesson's code in ${file#"$work/lab/"}: $old"
import sys
path, old, new = sys.argv[1:]
before, found, after = open(path).read().rpartition(old)
open(path, "w").write(before + new + after)
sys.exit(not found)
PY
    build || { grep -A5 '^error' "$work/build.txt" >&2; fail "'$label' doesn't compile"; }
    if compare bug 60 "$@"; then fail "nobody noticed: $label"; fi
    grep -q '^FAIL' "$work/bug.txt" || { cat "$work/bug.txt" >&2; fail "'$label' ended in another way"; }
    echo "caught: $label"
    cp "$work/kept" "$file"
}
plant "a condition moves below a left join" engine/src/rules.rs '} else if outer {' '} else if outer && !condition.uses_only(&|i| i >= split) {' plain
plant "unknown values come first" engine/src/sort.rs '(a, b) => b.cmp(&a)' '(a, b) => a.cmp(&b)' plain
plant "unknown or true isn't true" engine/src/vector.rs ' || decided(&left, i) || decided(&right, i)' '' plain
plant "unknown keys find partners" engine/src/join.rs 'keys.iter().all(|key| key.is_valid(row))' 'keys.len() < 99 || row > 0' plain
plant "what's under an unknown value counts" engine/src/hash.rs 'hashes[i] = mix(before[i], 0x4E55_4C4C)' 'hashes[i] = mix(hashes[i], before[i])' plain
plant "threads forget each other's totals" engine/src/totals.rs 'to[t] += from[f]' 'to[t] = from[f]' plain --threads=4
plant "rows that had to wait are cut in the wrong place" engine/src/join.rs 'self.cut(batch, self.on.iter().map(|(left, _)| left), parts, depth)' 'self.cut(batch, self.on.iter().map(|(left, _)| left), parts, 0)' plain --memory=0
plant "a full table drops new groups" engine/src/group.rs 'if !room {' 'if !room && depth > 0 {' plain --memory=0
echo "query engine gate: pass"
