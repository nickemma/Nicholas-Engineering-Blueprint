#!/usr/bin/env bash
# Checks the usage pipeline: collector, build, invoices, contract, audit and dbt models.
# Run it from your lab directory, or pass the directory. It works in a temporary copy, with
# plain files as the log and events of its own, and leaves your warehouse alone.
#
# After your own code, it plants eight bugs in copies of it, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in usage/{log,collect,build,audit,backfill,check}.py sql/{schema,contract,check_tables,close_first_week}.sql dbt/models/{stg_events,fact_usage}.sql; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
python=$PWD/.venv/bin/python
"$python" -c 'import duckdb, dbt' 2> /dev/null || fail "there's no DuckDB or dbt in .venv: run uv sync"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GATE_SEED=${GATE_SEED:-$RANDOM} PYTHON=$python GATE=$gate WORK=$work PYTHONDONTWRITEBYTECODE=1
unset USAGE_KAFKA FAULT EVENTS

copy() { mkdir -p "$work/$1" && cp -R usage sql "$work/$1/" && mkdir "$work/$1/dbt" && cp -R dbt/dbt_project.yml dbt/profiles.yml dbt/models "$work/$1/dbt/" && { [[ ! -d dbt/tests ]] || cp -R dbt/tests "$work/$1/dbt/"; }; }
plant() { # LABEL GROUP FILE OLD NEW: a copy of your code in which the last OLD became NEW
    copy "$1"
    "$python" - "$work/$1/$3" "$4" "$5" <<'PY' || fail "'$1' needs the lesson's code in $3: $4"
import sys
path, old, new = sys.argv[1:]
before, found, after = open(path).read().rpartition(old)
open(path, "w").write(before + new + after)
sys.exit(not found)
PY
    echo "$1 $2" >> "$work/jobs"
}
for group in collect bill invoice audit dbt; do copy "own-$group"; echo "own-$group $group" >> "$work/jobs"; done
plant holes-are-ignored collect usage/collect.py 'if first != expected:' 'if False:'
plant write-under-the-real-name collect usage/collect.py 'unfinished = folder / "unfinished.tmp"' 'unfinished = folder / f"{first:012}-{first + len(records) - 1:012}.jsonl"'
plant copies-in-one-batch bill usage/build.py 'qualify row_number() over (partition by event order by sent) = 1' ''
plant days-are-not-emptied bill usage/build.py 'db.execute("delete from fact_usage where day in (from touched)")' 'pass'
plant the-newest-price bill sql/schema.sql 'e.happened >= p.valid_from and e.happened < p.valid_to' "p.valid_to > timestamp '2027-01-01'"
plant an-invoice-that-moves invoice sql/schema.sql 'coalesce(f.amount, 0) - i.amount as amount' '0 as amount'
plant commit-before-the-audit audit usage/build.py 'files = take_in(db, raw)' 'files = take_in(db, raw); db.execute("commit"); db.execute("begin")'
plant only-newer-days dbt dbt/models/fact_usage.sql 'e.day in (select day from {{ ref('"'stg_events'"') }} where loaded > (select max(built) from {{ this }}))' 'e.day > (select max(day) from {{ this }})'

# shellcheck disable=SC2016
xargs -P 4 -L 1 bash -c 'cd "$WORK/$1" && timeout 150 "$PYTHON" "$GATE/check.py" "$2" > "$WORK/$1.txt" 2>&1; echo $? > "$WORK/$1.exit"' job < "$work/jobs"
echo "== your code, with events from seed $GATE_SEED"
for group in collect bill invoice audit dbt; do
    grep -E '^(PASS|FAIL)' "$work/own-$group.txt" || true
    [[ $(< "$work/own-$group.exit") = 0 ]] || { tail -15 "$work/own-$group.txt" >&2; fail "'$group' fails (GATE_SEED=$GATE_SEED repeats it)"; }
done
echo "== planted bugs"
while read -r label _; do
    [[ $label = own-* ]] && continue
    [[ $(< "$work/$label.exit") = 42 ]] || { tail -15 "$work/$label.txt" >&2; fail "nobody noticed '$label' (exit $(< "$work/$label.exit"))"; }
    echo "caught: ${label//-/ }: $(grep -m1 '^FAIL' "$work/$label.txt" | sed 's/^FAIL  //')"
done < "$work/jobs"
echo "pipeline gate: pass"
