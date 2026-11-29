#!/usr/bin/env bash
# Run every drill in a finished klog package and save its full output.
# Usage: bash capture-drills.sh KLOG_DIR OUT_DIR
# The reference captures ran as user ada in an Ubuntu 24.04 container with Rust 1.100.0.
set -uo pipefail
klog=$(cd "$1" && pwd)
mkdir -p "$2"
out=$(cd "$2" && pwd)
cd "$klog"
for drill in drills/*.rs; do
  name=$(basename "$drill" .rs)
  {
    printf '$ bash drills/run.sh %s\n' "$drill"
    bash drills/run.sh "$drill" 2>&1
    printf '[exit %s]\n' "$?"
  } > "$out/$name.txt"
done
