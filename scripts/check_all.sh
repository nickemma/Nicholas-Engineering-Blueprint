#!/usr/bin/env bash
# Run every check CI runs: every lesson guide is rebuilt from its own code
# blocks and its checks pass, and every Go module, Python project and Rust
# crate under dsa/ is formatted, linted, and passes its tests.
#
# Usage, from the repository root:  bash scripts/check_all.sh
# With the name of a folder in 3-tracks, it only runs that folder's guides, and
# with "rest" everything else. CI runs all of these parts side by side.
# With CHANGED_SINCE set to a commit, it only replays the guides that the
# changes since then could break. CI does this for a pull request.

set -euo pipefail

cd "$(dirname "$0")/.."

part="${1:-}"
failed=0

echo "== lesson guides"
if [[ -n "${CHANGED_SINCE:-}" ]]; then
  changed=$(python3 scripts/changed_guides.py "$CHANGED_SINCE" ${part:+"--part=$part"})
  if [[ -n "$changed" ]]; then
    mapfile -t guides <<< "$changed"
    python3 scripts/replay_lessons.py "${guides[@]}" || failed=1
  else
    echo "the changes don't touch a step of these guides"
  fi
else
  python3 scripts/replay_lessons.py ${part:+"--part=$part"} || failed=1
fi

if [[ -n "$part" && "$part" != rest ]]; then
  exit "$failed"
fi

echo "== links"
python3 scripts/check_links.py || failed=1

while IFS= read -r modfile; do
  dir="$(dirname "$modfile")"
  echo "== $dir"
  unformatted="$(cd "$dir" && gofmt -l .)"
  if [[ -n "$unformatted" ]]; then
    echo "not gofmt-formatted: $unformatted"
    failed=1
    continue
  fi
  if ! (cd "$dir" && go vet ./... && go test -race -count=1 ./...); then
    failed=1
  fi
done < <(find dsa -name go.mod -not -path '*/practice/*' | sort)

while IFS= read -r pyproject; do
  dir="$(dirname "$pyproject")"
  echo "== $dir"
  if ! (cd "$dir" && uv run --locked ruff format --check -q . && uv run --locked ruff check -q . \
        && uv run --locked pytest -q); then
    failed=1
  fi
done < <(find dsa -name pyproject.toml -not -path '*/practice/*' -not -path '*/.venv/*' | sort)

while IFS= read -r cargo; do
  dir="$(dirname "$cargo")"
  echo "== $dir"
  if ! (cd "$dir" && cargo fmt --check && cargo clippy -q --all-targets -- -D warnings && cargo test -q); then
    failed=1
  fi
done < <(find dsa -name Cargo.toml -not -path '*/practice/*' -not -path '*/target/*' | sort)

exit "$failed"
