#!/usr/bin/env bash
# export.sh LAB RESULTS NEW-ARCHIVE.tar.gz: one archive with the agent, its gate and your results, without your secret key, which runs without the Blueprint.
set -euo pipefail
gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
lab=$(cd "${1:?which lab?}" && pwd)
results=$(cd "${2:?which results?}" && pwd)
output=$(realpath -m "${3:?a new archive}")
fail() { echo "export: $*" >&2; exit 1; }
[[ -s $results/README.md ]] || fail "write a README.md in $results, with your numbers and what they don't show"
[[ $results != "$(realpath -m "$gate/../evidence")"* ]] || fail "that's the Blueprint's evidence. Package your own"
grep -q '^## What changed' "$lab/DESIGN.md" 2> /dev/null || fail "DESIGN.md needs its last section, '## What changed'"
[[ ! -e $output ]] || fail "$output is there already"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/agent/gate"
(cd "$lab" && tar -c --exclude=target --exclude=./bin --exclude=./out --exclude="*.secret" --exclude=.git --exclude=__pycache__ --exclude=./results .) | tar -x -C "$work/agent"
cp "$gate"/{run.sh,exam.sh,judge.py,plant.py,plants.json,tries.rs} "$work/agent/gate/"
cp -R "$results" "$work/agent/evidence"
tar --sort=name --mtime='UTC 1970-01-01' --owner=0 --group=0 --numeric-owner -C "$work" -czf "$output" agent
echo "wrote $output"
