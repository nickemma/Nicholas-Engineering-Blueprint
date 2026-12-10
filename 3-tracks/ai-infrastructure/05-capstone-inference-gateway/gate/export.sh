#!/usr/bin/env bash
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
work=$(cd "${1:?provide your project directory}" && pwd)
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
if ! grep -q '^## What changed' "$work/DESIGN.md" 2>/dev/null; then
    echo "add DESIGN.md, the design you wrote before lesson 01, with its '## What changed' section filled in" >&2
    exit 1
fi
destination=$(realpath -m "${3:?provide a new archive path}")
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
root=$stage/switchyard-inference-capstone
mkdir "$root"
for item in Cargo.toml Cargo.lock README.md ADR.md DESIGN.md .gitignore src tests bench; do
  cp -R -- "$work/$item" "$root/"
done
find "$root" -type d -name __pycache__ -prune -exec rm -rf -- {} +
cp -R -- "$results" "$root/evidence"
if [[ -e "$destination" ]]; then echo "choose a fresh output archive" >&2; exit 1; fi
tar -C "$stage" -czf "$destination" switchyard-inference-capstone
