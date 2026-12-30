#!/usr/bin/env bash
# Package the search engine and your results into one archive that runs its gate
# without the Blueprint checkout.
#
#   export.sh WORKSPACE RESULTS NEW-ARCHIVE.tar.gz
set -euo pipefail

gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
learner=$(cd "${1:?provide your workspace}" && pwd)
results=$(cd "${2:?provide your results directory}" && pwd)
output=$(realpath -m "${3:?provide a new archive path}")
stop() { echo "export: $*" >&2; exit 1; }
reference="$gate/../evidence"
if [[ -d $reference && $results == "$(cd "$reference" && pwd)"* ]]; then
    stop "package your own results, not the Blueprint's reference evidence"
fi
[[ -s $results/README.md ]] || stop "add README.md to $results, with your numbers and what they don't show"
[[ -s $learner/README.md ]] || stop "add README.md to $learner, with the commands to build, run and check it"
awk '/^## What changed/ { on = 1; next } /^## / { on = 0 } on && NF { n++ } END { exit n < 3 }' \
    "$learner/DESIGN.md" 2>/dev/null ||
    stop "DESIGN.md needs a '## What changed' section with something in it"
[[ ! -e $output ]] || stop "$output exists: choose a new name"

temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
project="$temp/switchyard-search-engine"
mkdir -p "$project"/{gate,vsearch,shard,corpus}
cp -R "$learner"/{coordinator,lab,README.md,DESIGN.md} "$project/"
cp "$learner"/corpus/*.py "$project/corpus/"
for crate in vsearch shard; do
    cp -R "$learner/$crate"/{Cargo.toml,Cargo.lock,src} "$project/$crate/"
done
cp "$gate"/{run.sh,labs.py,collection.py} "$project/gate/"
cp -R "$results" "$project/results"
find "$project" -name __pycache__ -prune -exec rm -rf {} +
tar --sort=name --mtime='UTC 1970-01-01' --owner=0 --group=0 --numeric-owner \
    -C "$temp" -czf "$output" switchyard-search-engine
echo "wrote $output"
