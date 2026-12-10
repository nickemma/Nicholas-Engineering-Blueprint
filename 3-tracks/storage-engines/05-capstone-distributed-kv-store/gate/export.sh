#!/usr/bin/env bash
set -euo pipefail

gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$gate/../../../.." && pwd)
learner=$(cd "${1:?provide a replayed learner workspace}" && pwd)
results=$(cd "${2:?provide your results directory}" && pwd)
reference=$(cd "$gate/../evidence" && pwd)
if [[ "$results" == "$reference" || "$results" == "$reference"/* ]]; then
    echo "package your own results, not the Blueprint's reference evidence" >&2
    exit 1
fi
if [[ ! -s "$results/README.md" ]]; then
    echo "add README.md to $results summarizing your measurements" >&2
    exit 1
fi
if ! grep -q '^## What changed' "$learner/DESIGN.md" 2>/dev/null; then
    echo "add DESIGN.md, the design you wrote before lesson 01, with its '## What changed' section filled in" >&2
    exit 1
fi
output=$(realpath -m "${3:?provide a new archive path}")
if [[ -e "$output" ]]; then echo "choose a fresh output archive" >&2; exit 1; fi
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
project="$temp/switchyard-kv-capstone"
mkdir -p "$project"/{lab,gate,storage/klog,klog}

for item in go.mod go.sum cmd internal bench README.md ADR.md DESIGN.md .gitignore; do
    cp -R "$learner/$item" "$project/"
done
for item in Cargo.toml Cargo.lock src; do
    cp -R "$learner/klog/$item" "$project/klog/"
    cp -R "$learner/storage/$item" "$project/storage/"
    cp -R "$learner/storage/klog/$item" "$project/storage/klog/"
done
cp "$learner"/lab/{capstone.py,benchmark.py,serve.py,launch.sh} "$project/lab/"
cp "$repo/2-core/07-distributed-systems-fundamentals/gate/verify.py" "$project/lab/"
cp "$gate/run.sh" "$project/gate/"
cp -R "$results" "$project/evidence"
find "$project/evidence" -maxdepth 1 -name 'switchyard-kv-capstone*.tar.gz' -delete
tar --sort=name --mtime='UTC 1970-01-01' --owner=0 --group=0 --numeric-owner \
    -C "$temp" -czf "$output" switchyard-kv-capstone
