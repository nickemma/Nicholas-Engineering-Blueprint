#!/usr/bin/env bash
# Package the stream processor and your results into one archive that runs
# its gate without the Blueprint checkout.
#
#   export.sh WORKSPACE RESULTS NEW-ARCHIVE.tar.gz
set -euo pipefail

gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$gate/../../../.." && pwd)
learner=$(cd "${1:?provide your workspace}" && pwd)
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
project="$temp/switchyard-streams"
mkdir -p "$project"/{lab,gate,klog,stream}

for item in go.mod go.sum cmd internal README.md DESIGN.md .gitignore; do
    cp -R "$learner/$item" "$project/"
done
for item in Cargo.toml Cargo.lock src; do
    cp -R "$learner/klog/$item" "$project/klog/"
done
for item in Cargo.toml Cargo.lock src tests examples; do
    cp -R "$learner/stream/$item" "$project/stream/"
done
cp "$learner/lab/streams.py" "$project/lab/"
cp "$repo/2-core/07-distributed-systems-fundamentals/gate/verify.py" "$project/lab/"
cp "$gate/run.sh" "$project/gate/"
cp -R "$results" "$project/evidence"
tar --sort=name --mtime='UTC 1970-01-01' --owner=0 --group=0 --numeric-owner \
    -C "$temp" -czf "$output" switchyard-streams
echo "wrote $output"
