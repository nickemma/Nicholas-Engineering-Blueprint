#!/usr/bin/env bash
# The gate for lesson 08's router. It needs loopback sockets, but no model.
set -euo pipefail
cd "${1:-.}"

cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --test placement --test router
cargo run --locked --quiet --release --example sim

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cp -R Cargo.toml Cargo.lock src tests examples "$work/"
# One copy with one build directory of its own. Each change is newer than the last build.
control() { # name, file, old, new, the message that must appear
  cp "$2" "$work/$2"
  python3 -E - "$work/$2" "$3" "$4" <<'PY'
from pathlib import Path
import sys

path, old, new = sys.argv[1:]
text = Path(path).read_text()
assert text.count(old) == 1, f"{old!r} must appear once"
Path(path).write_text(text.replace(old, new))
PY
  if cargo test --locked --no-fail-fast --manifest-path "$work/Cargo.toml" --target-dir "$work/target" \
    --test placement --test router > "$work/output" 2>&1; then
    echo "router gate: '$1' passed the tests" >&2
    exit 1
  fi
  grep -Fq "$5" "$work/output" || { cat "$work/output" >&2; exit 1; }
  echo "negative control: $1 -> $5"
  cp "$2" "$work/$2"
}
control "tenants share a fingerprint" src/placement.rs \
  "tenant.hash(&mut hasher);" "let _ = tenant;" "found another tenant's prompt"
control "evicting is free" src/placement.rs \
  " + replica.lost(slot, known)" "" "threw out a document to save a short wait"
control "a queue is free" src/placement.rs \
  "Policy::LeastWork => replica.unread + unread" "Policy::LeastWork => unread" "queued behind a prefix"
control "an unread prompt is remembered" src/placement.rs \
  "self.replicas[place.replica].slots[place.slot].holds.clear();" "" "remembered a prompt that wasn't read"
control "the first tenant pays for everybody" src/gateway.rs \
  "gateway.backend.chat(tenant," "gateway.backend.chat(0," "the gateway named the wrong tenant"
echo "router gate: pass"
