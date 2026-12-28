#!/usr/bin/env bash
# Checks the cluster: random questions, workers that die, freeze and crawl, and a favourite key.
# Run it from your lab directory, or pass the directory. All workers are processes on this machine.
#
# After your own code, it plants eight bugs in a copy, one at a time, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in Cargo.toml py/colfile.py engine/src/lib.rs cluster/src/{main,boss,shelf,stages,wire,worker}.rs cluster/src/bin/worker.rs; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
python=$PWD/.venv/bin/python
[[ -x $python ]] || fail "there's no .venv in $PWD: run uv sync"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
seed=${GATE_SEED:-$RANDOM}
export PYTHONPATH=$PWD/py PYTHONDONTWRITEBYTECODE=1 CARGO_TERM_COLOR=never RUST_BACKTRACE=0 CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_INCREMENTAL=1
mkdir "$work/lab" && cp -R Cargo.toml colfile engine cluster "$work/lab/" && rm -rf "$work"/lab/*/target
[[ ! -f Cargo.lock ]] || cp Cargo.lock "$work/lab/"
sed -i 's/^members = .*/members = ["colfile", "engine", "cluster"]/' "$work/lab/Cargo.toml"
cp "$gate/reads.rs" "$work/lab/cluster/src/bin/"
bin=$work/lab/target/release
build() { (cd "$work/lab" && cargo build -q --release) > "$work/build.txt" 2>&1; }
# Both exit with 42 if something is wrong
compare() { local name=$1; shift; timeout 100 "$python" "$gate/compare.py" "$bin" "$((seed * 1000))" "$@" > "$work/$name.txt" 2>&1; }
accident() { timeout 120 python3 "$gate/accidents.py" "$bin" "$work" "$2" "$3" > "$work/$1.txt" 2>&1; }

echo "== your cluster, with seed $seed"
build || { tail -20 "$work/build.txt" >&2; fail "it doesn't compile"; }
"$bin/tables" "$work/shop" story 3000000
"$bin/reads" "$work/reads" 3000000
check() { wait "$1" || { cut -c1-600 "$work/$2.txt" >&2; fail "$3 (GATE_SEED=$seed repeats it)"; }; echo "PASS  $3"; }
compare three 12 plain --local=3 & a=$!
compare parts 10 plain --local=2 --parts=7 --threads=2 --memory=0 & b=$!
compare one 4 plain --local=1 & c=$!
check $a three "three workers answer like DuckDB"
check $b parts "so do two with two threads each, seven parts and no memory"
check $c one "and so does a single one"
# The next ones look at the clock, so they don't all run at once.
accident kill kill "$seed" & a=$!
accident freeze freeze "$seed" & b=$!
check $a kill "workers may die at any moment"
check $b freeze "a worker may hang, and come back"
accident skew skew "$seed" & a=$!
check $a skew "a favourite key is shared by several workers"
accident tidy tidy "$seed" & a=$!
check $a tidy "workers keep nothing, and don't hold all rows at once"
accident slow slow "$seed" & a=$!
check $a slow "one slow worker doesn't hold up the others"

echo "== planted bugs"
plant() { # LABEL FILE OLD NEW GROUP
    local label=$1 file=$work/lab/cluster/src/$2 i caught="" pids=()
    cp "$file" "$work/kept"
    python3 - "$file" "$3" "$4" <<'PY' || fail "'$label' needs the lesson's code in cluster/src/$2: $3"
import sys
path, old, new = sys.argv[1:]
text = open(path).read()
open(path, "w").write(text.replace(old, new))
sys.exit(old not in text)
PY
    build || { grep -A5 '^error' "$work/build.txt" >&2; fail "'$label' doesn't compile"; }
    for i in 1 2 3; do
        if [[ $5 = compare ]]; then (seed=$((seed + i)); compare "bug$i" 8 plain --local=3) & else accident "bug$i" "$5" $((seed + i)) & fi
        pids[i]=$!
    done
    for i in 1 2 3; do
        wait "${pids[i]}" || { [[ $? = 42 ]] && caught=$(grep -m1 '^FAIL' "$work/bug$i.txt" | cut -c7-130); }
    done
    [[ -n $caught ]] || { tail -n 5 "$work"/bug?.txt >&2; fail "nobody noticed: $label"; }
    echo "caught: $label ($caught)"
    cp "$work/kept" "$file"
}
plant "an average divides by the largest count" stages.rs 'both(Func::Count, arg, Func::Sum);' 'both(Func::Count, arg, Func::Max);' compare
plant "counts are counted, not added" stages.rs 'Func::Count => both(Func::Count, arg, Func::Sum)' 'Func::Count => both(Func::Count, arg, Func::Count)' compare
plant "a total comes from every task" stages.rs 'if n == 0 { 1 } else { self.parts }' 'self.parts' compare
plant "the two sides of a join are cut differently" shelf.rs '(hash >> 24)' '(hash >> (24 + self.task.plan.fields().len()))' compare
plant "half of a favourite's partners are missing" boss.rs 'split.as_deref() == Some(table)' 'split.is_some()' skew
plant "the dead worker's rows aren't missed" boss.rs 'output.worker == dead' 'output.worker > 999' kill
plant "somebody else's death is the question's fault" worker.rs 'Answer::Lost(address.clone())' 'Answer::Failed(address.clone())' kill
plant "workers keep their files for ever" worker.rs 'mine.into_iter().for_each(|output| shelf.drop(output));' 'drop(mine);' tidy
echo "cluster gate: pass"
