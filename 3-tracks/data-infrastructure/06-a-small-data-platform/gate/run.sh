#!/usr/bin/env bash
# Checks the platform: fourteen nights with accidents, the health check, a backfill, readers, and a customer who leaves.
# Run it from your lab directory, or pass the directory. It works in copies, and needs no bucket, no Kafka and no Airflow.
#
# After your own code, it plants eight bugs in copies, one at a time, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in Cargo.toml lake/src/change.rs lake/src/bin/tocol.rs cluster/src/bucket.rs pipeline/usage/{build,ship,lake,health,backfill}.py pipeline/sql/schema.sql; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
[[ -f pipeline/usage/forget.py ]] || fail "there's no pipeline/usage/forget.py yet. See gate/README.md"
export PYTHON=$PWD/pipeline/.venv/bin/python
"$PYTHON" -c 'import duckdb' 2> /dev/null || fail "there's no DuckDB in pipeline/.venv: run uv sync there"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GATE_SEED=${GATE_SEED:-$RANDOM} GATE=$gate WORK=$work PYTHONDONTWRITEBYTECODE=1
export CARGO_TERM_COLOR=never RUST_BACKTRACE=0 CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_INCREMENTAL=1
unset USAGE_KAFKA FAULT EVENTS LAKE LAG LOSE_REPLY
mkdir "$work/lab" && cp -R Cargo.toml colfile engine lake cluster "$work/lab/" && rm -rf "$work"/lab/*/target
[[ ! -f Cargo.lock ]] || cp Cargo.lock "$work/lab/"
build() { # NAME: compiles, and keeps the programs in a directory with this name
    (cd "$work/lab" && cargo build -q --release) > "$work/build.txt" 2>&1 || return 1
    mkdir -p "$work/bin/$1" && cp "$work"/lab/target/release/{lake,tocol,cluster,worker} "$work/bin/$1/"
}
job() { # NAME GROUP PROGRAMS
    mkdir -p "$work/$1" && cp -R pipeline/usage pipeline/sql "$work/$1/"
    echo "$1 $2 $3" >> "$work/jobs"
}
swap() { # FILE OLD NEW
    python3 - "$@" <<'PY'
import sys
path, old, new = sys.argv[1:]
text = open(path).read()
open(path, "w").write(text.replace(old, new))
sys.exit(old not in text)
PY
}
script() { # LABEL GROUP FILE OLD NEW: a bug in the pipeline
    job "$1" "$2" own
    swap "$work/$1/$3" "$4" "$5" || fail "'$1' needs the lesson's code in pipeline/$3: $4"
}
program() { # LABEL GROUP FILE OLD NEW: a bug in one of the programs
    cp "$work/lab/$3" "$work/kept"
    swap "$work/lab/$3" "$4" "$5" || fail "'$1' needs the lesson's code in $3: $4"
    build "$1" || { grep -A5 '^error' "$work/build.txt" >&2; fail "'$1' doesn't compile"; }
    cp "$work/kept" "$work/lab/$3"
    job "$1" "$2" "$1"
}
echo "== your platform, with events from seed $GATE_SEED"
build own || { tail -20 "$work/build.txt" >&2; fail "it doesn't compile"; }
for group in nights health backfill readers forget; do job "own-$group" "$group" own; done
run() {
    # shellcheck disable=SC2016
    xargs -P 4 -L 1 bash -c 'cd "$WORK/$1" && PROGRAMS=$WORK/bin/$3 timeout 280 "$PYTHON" "$GATE/check.py" "$2" > "$WORK/$1.txt" 2>&1; echo $? > "$WORK/$1.exit"' job < "$work/jobs"
}
run
verdict() {
    [[ $(< "$work/own-$1.exit") = 0 ]] || { tail -n 12 "$work/own-$1.txt" | cut -c1-900 >&2; fail "$2 (GATE_SEED=$GATE_SEED repeats it)"; }
    echo "PASS  $2"
}
verdict nights "fourteen nights in which every step dies somewhere, and the bill in the lake is right"
verdict health "the health check notices four kinds of damage, and when it can't look"
verdict backfill "a new rule for old days reaches the lake"
verdict readers "who asks while a day is replaced sees it whole, and a worker may die"
verdict forget "a customer is forgotten everywhere, stays forgotten, and no invoice changes"

echo "== planted bugs"
: > "$work/jobs"
script days-are-crossed-off-too-early nights usage/ship.py '    days.sort()' '    days.sort(); db.execute("delete from to_ship where number <= ?", [last])'
script the-build-tells-nobody nights usage/build.py 'db.execute("insert into to_ship (day) from touched")' 'pass'
script a-silent-backfill backfill usage/backfill.py 'db.execute("insert into to_ship (day) values (?)", [day])' 'pass'
script blind-and-happy health usage/health.py "reasons = [f\"can't look: {error}\"]" 'reasons = []'
script only-looks-at-the-lake health usage/health.py 'if ours != days:' 'if False:'
program the-rest-of-the-file-is-lost nights lake/src/change.rs 'let mut added = all(&bytes, |bytes| self.upload(bytes.to_vec(), &now.columns))?;' 'let mut added = all(&bytes[..0], |bytes| self.upload(bytes.to_vec(), &now.columns))?;'
program old-rows-stay nights lake/src/change.rs 'self.replace(&format!("overwrite {condition}"), &gone, &added)' 'self.replace(&format!("overwrite {condition}"), &{ let mut gone: HashSet<&str> = gone; gone.clear(); gone }, &added)'
program unknown-becomes-zero nights lake/src/bin/tocol.rs '(!valid.iter().all(|&v| v)).then_some(valid)' '(valid.len() > 999_999).then_some(valid)'
run
while read -r name _; do
    [[ $(< "$work/$name.exit") = 42 ]] || { tail -n 5 "$work/$name.txt" >&2; fail "nobody noticed: ${name//-/ }"; }
    echo "caught: ${name//-/ } ($(grep -m1 '^FAIL' "$work/$name.txt" | cut -c7-120))"
done < "$work/jobs"
echo "platform gate: pass"
