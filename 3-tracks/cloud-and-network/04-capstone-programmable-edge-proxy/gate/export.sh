#!/usr/bin/env bash
set -euo pipefail

module="$(cd "$(dirname "$0")/.." && pwd)"
gate="$module/gate"
workspace="$(cd "${1:?provide learner workspace}" && pwd)"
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
if ! grep -q '^## What changed' "$workspace/DESIGN.md" 2>/dev/null; then
    echo "add DESIGN.md, the design you wrote before lesson 01, with its '## What changed' section filled in" >&2
    exit 1
fi
output="$(realpath -m "${3:?provide output archive}")"
if [[ -e "$output" ]]; then
    echo 'choose a fresh output archive' >&2
    exit 1
fi
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
name=switchyard-edge-capstone
release="$scratch/$name"
mkdir -p "$release"/{bench,gate,lab}
cp -r "$workspace"/{Cargo.toml,Cargo.lock,go.mod,src,control,cmd} "$release/"
cp "$workspace"/bench/{main.go,run.py,profile.sh} "$release/bench/"
cp "$workspace"/lab/{check.py,openbao.sh} "$release/lab/"
cp -r "$workspace/lab/xdp" "$release/lab/"
cp "$module/gate/run.sh" "$release/gate/"
cp "$module/gate/standalone.md" "$release/README.md"
cp "$workspace/ADR.md" "$workspace/DESIGN.md" "$release/"
cp -R "$results" "$release/evidence"
cat > "$release/.gitignore" <<'IGNORE'
/target/
/edge-control
/bench/edge-bench
__pycache__/
IGNORE
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -czf "$output" -C "$scratch" "$name"
