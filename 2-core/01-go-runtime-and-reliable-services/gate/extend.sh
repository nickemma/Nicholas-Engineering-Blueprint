#!/usr/bin/env bash
# Checker for "Extend what you built" in core 01 (optional practice).
#
#   bash gate/extend.sh ~/blueprint/switchyard            # both extensions
#   bash gate/extend.sh ~/blueprint/switchyard list       # Extension 1 only
#   bash gate/extend.sh ~/blueprint/switchyard attempts   # Extension 2 only
#
# It builds YOUR control plane and worker with the race detector, runs them,
# and checks the features from exercises.md with real requests, killing
# workers where the exercise says so. It contains no solution. At the end it
# runs the module's gate, because an extension must not break what you built.
# It uses ports 18180, 18181, 19190 and 19191, then the gate's own ports.
# Exits 0 when every check passes, 1 otherwise.

set -u

dir=${1:-}
only=${2:-all}
gate=$(cd "$(dirname "$0")" && pwd -P)
failed=0

if [ -z "$dir" ] || [ ! -f "$dir/go.mod" ]; then
  echo "usage: bash gate/extend.sh FOLDER [list|attempts]   (FOLDER is your Go module, with cmd/switchyard and cmd/worker)"
  exit 1
fi
dir=$(cd "$dir" && pwd -P)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/logs"

for cmd in switchyard worker; do
  if ! out=$(cd "$dir" && go build -race -o "$work/$cmd" ./cmd/$cmd 2>&1); then
    echo "FAIL  cmd/$cmd builds with -race"
    while IFS= read -r l; do echo "      $l"; done <<< "$out"
    exit 1
  fi
done
(cd "$gate/extend" && go build -o "$work/extend" .) || { echo "the checker's own program didn't build"; exit 1; }

"$work/extend" -switchyard "$work/switchyard" -worker "$work/worker" -only "$only" -logs "$work/logs" || failed=1

echo "== the module's gate"
if out=$(bash "$gate/run.sh" "$dir" 2>&1); then
  echo "PASS  the module's gate still passes"
else
  echo "FAIL  the module's gate still passes"
  echo "$out" | grep -A8 '^FAIL' | head -30 | sed 's/^/      /'
  failed=1
fi

if [ "$failed" -eq 0 ]; then
  echo "Extensions done."
else
  echo "Not yet: fix the FAIL lines above and run it again."
fi
exit "$failed"
