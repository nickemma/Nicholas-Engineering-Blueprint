#!/usr/bin/env bash
# Check the lab's RMSNorm operator, then check that the checks catch a planted
# bug: a copy of the source that ignores strides.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
python=.venv/bin/python

"$python" "$gate/check.py" csrc/rms_norm_op.cpp "$work/ours"

# Copy all of csrc/, so the source's own headers come along.
cp -R csrc "$work/planted-src"
"$python" - "$work/planted-src/rms_norm_op.cpp" <<'PY'
import sys
from pathlib import Path

p = Path(sys.argv[1])
s = p.read_text()
needle = "x.contiguous()"
assert s.count(needle) == 1, f"expected {needle} once in csrc/rms_norm_op.cpp"
p.write_text(s.replace(needle, "x"))
PY
result=0
"$python" "$gate/check.py" "$work/planted-src/rms_norm_op.cpp" "$work/planted" > "$work/planted.log" 2>&1 || result=$?
if [[ "$result" != 42 ]]; then
  cat "$work/planted.log" >&2
  echo "expected the planted copy to fail with exit 42, got $result" >&2
  exit 1
fi
echo "negative control: caught a kernel that ignores strides ($(grep -c '^FAIL' "$work/planted.log") failures)"
