#!/usr/bin/env bash
# Package the platform and your results into one archive that runs its gate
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
[[ -s $learner/README.md ]] || stop "add README.md to $learner, with the commands to run a night, to ask a question and to check it all"
awk '/^## What changed/ { on = 1; next } /^## / { on = 0 } on && NF { n++ } END { exit n < 3 }' \
    "$learner/DESIGN.md" 2>/dev/null || stop "DESIGN.md needs a '## What changed' section with something in it"
[[ ! -e $output ]] || stop "$output exists: choose a new name"

temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
project=$temp/small-data-platform
mkdir -p "$project"/{gate,pipeline}
cp -R "$learner"/{Cargo.toml,Cargo.lock,colfile,engine,lake,cluster,README.md,DESIGN.md} "$project/"
cp -R "$learner"/pipeline/{usage,sql,pyproject.toml,uv.lock} "$project/pipeline/"
[[ ! -d $learner/pipeline/airflow/dags ]] || { mkdir "$project/pipeline/airflow" && cp -R "$learner/pipeline/airflow/dags" "$project/pipeline/airflow/"; }
cp "$gate"/{run.sh,check.py} "$project/gate/"
cp -R "$results" "$project/results"
tar --sort=name --mtime='UTC 1970-01-01' --owner=0 --group=0 --numeric-owner --exclude=__pycache__ --exclude=target \
    -C "$temp" -czf "$output" small-data-platform
echo "wrote $output"
