#!/usr/bin/env bash
# Checks the tables on object storage: random histories, writers at the same time, power cuts and upserts.
# Run it from your lab directory, or pass the directory. Tables live in memory, so no bucket is needed.
#
# After your own code, it plants eight bugs in a copy, one at a time, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in Cargo.toml colfile/src/lib.rs engine/src/lib.rs lake/src/{main,store,table,change}.rs; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
seed=${GATE_SEED:-$RANDOM}
export CARGO_TERM_COLOR=never PYTHONDONTWRITEBYTECODE=1 RUST_BACKTRACE=0 CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_INCREMENTAL=1
unset LAG LOSE_REPLY
mkdir "$work/lab" && cp -R Cargo.toml colfile engine lake "$work/lab/" && rm -rf "$work"/lab/*/target
[[ ! -f Cargo.lock ]] || cp Cargo.lock "$work/lab/"
sed -i 's/^members = .*/members = ["colfile", "engine", "lake"]/' "$work/lab/Cargo.toml"
mkdir -p "$work/lab/lake/src/bin" && cp "$gate/tocol.rs" "$work/lab/lake/src/bin/"
build() { (cd "$work/lab" && cargo build -q --release -p lake) > "$work/build.txt" 2>&1; }
# NAME GROUP SEED: exits with 42 if a table is wrong
check() { timeout 100 python3 "$gate/check.py" "$work/lab/target/release" "$2" "$3" > "$work/$1.txt" 2>&1; }

echo "== your tables, with seed $seed"
build || { tail -20 "$work/build.txt" >&2; fail "it doesn't compile"; }
"$work/lab/target/release/lake" "$work/none" upsert 2> "$work/usage.txt" || true
grep -q upsert "$work/usage.txt" lake/src/main.rs || fail "lake doesn't know the command upsert yet. See gate/README.md"
declare -A jobs
for i in 1 2 3 4; do check "history$i" history $((seed + i)) & jobs[history$i]=$!; done
for i in 1 2 3; do check "writers$i" writers $((seed + i)) & jobs[writers$i]=$!; done
for group in crowd killed careful; do check "$group" $group "$seed" & jobs[$group]=$!; done
verdict() { # LABEL NAME...
    local label=$1 name
    shift
    for name in "$@"; do
        wait "${jobs[$name]}" || { cut -c1-600 "$work/$name.txt" >&2; fail "$label (GATE_SEED=$seed repeats it)"; }
    done
    echo "PASS  $label"
}
verdict "four random histories give the right rows, in old versions too" history{1,2,3,4}
verdict "upserts of the same keys at the same time leave each key once" writers{1,2,3}
verdict "upserts get through beside appends and compactions" crowd
verdict "after a power cut or a lost answer, the table is old or new, and nothing is left over" killed
verdict "an upsert rewrites only what it must, and refuses what makes no sense" careful

echo "== planted bugs"
plant() { # LABEL FILE OLD NEW GROUP
    local label=$1 file=$work/lab/lake/src/$2 i caught="" pids=()
    cp "$file" "$work/kept"
    python3 - "$file" "$3" "$4" <<'PY' || fail "'$label' needs the lesson's code in lake/src/$2: $3"
import sys
path, old, new = sys.argv[1:]
text = open(path).read()
open(path, "w").write(text.replace(old, new))
sys.exit(old not in text)
PY
    build || { grep -A5 '^error' "$work/build.txt" >&2; fail "'$label' doesn't compile"; }
    for i in 1 2 3 4 5 6; do check "bug$i" "$5" $((seed + i)) & pids[i]=$!; done
    for i in 1 2 3 4 5 6; do
        wait "${pids[i]}" || { [[ $? = 42 ]] && caught=$(grep -m1 '^FAIL' "$work/bug$i.txt" | cut -c7-130); }
    done
    [[ -n $caught ]] || { cat "$work"/bug?.txt | tail -5 >&2; fail "nobody noticed: $label"; }
    echo "caught: $label ($caught)"
    cp "$work/kept" "$file"
}
plant "the last writer wins" store.rs 'PutMode::Create' 'PutMode::Overwrite' crowd
plant "a file that's gone is replaced anyway" change.rs 'found < gone.len()' 'found > gone.len()' crowd
plant "a lost answer means failure" table.rs 'there.id == id' 'there.id.is_empty()' killed
plant "a number of a dropped column is used again" table.rs 'now.last_id += 1' 'now.last_id = now.columns.iter().map(|c| c.id).max().unwrap_or(0) + 1' history
plant "expire deletes what the last version needs" change.rs 'old_objects.difference(&needed)' 'old_objects.iter()' history
plant "clean doesn't ask how old something is" change.rs '*changed < limit' '*changed < limit + age' careful
plant "a bound that JSON can't write" table.rs '!v.is_finite()' '*v == 0.25' history
plant "a dead loader's files count" change.rs '!needed.contains(name)' 'needed.len() > 999 && !needed.contains(name)' killed
echo "tables gate: pass"
