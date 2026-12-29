#!/usr/bin/env bash
# Checks PR #57: your review, quiet.py itself, and whether your test_quiet.py notices seven broken versions of it.
# Run it from your lab directory, or pass the directory. It works in copies, and needs no VM and no network.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$gate/../../../.." && pwd)
cd "${1:-.}"
[[ -f quiet.py && -f test_quiet.py ]] || { echo "there's no quiet.py in $PWD: apply the pull request first" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export PYTHONDONTWRITEBYTECODE=1
lab=$PWD failed=0
(cd "$root/review-labs/check-review" && go run . "$lab") || failed=1
mkdir "$work/lab" && cp -r ./*.py rules cases "$work/lab/"
timeout 60 python3 "$gate/review/lab_checks.py" "$work/lab" || failed=1

own() { (cd "$1" && timeout 60 python3 "$2" > said.txt 2>&1); }
if own "$work/lab" test_quiet.py && own "$work/lab" test_rules.py; then echo "PASS  your own tests pass"; else
    echo "FAIL  your own tests pass"; sed 's/^/      /' "$work/lab/said.txt" | tail -4; failed=1
fi
python3 - "$gate/review" "$work" <<'PY' || failed=1
import json, pathlib, shutil, subprocess, sys
here, work = map(pathlib.Path, sys.argv[1:])
missed = []
for i, version in enumerate([{"what": "right"}, *json.loads((here / "broken.json").read_text())]):
    copy = work / f"version-{i}"
    shutil.copytree(work / "lab", copy)
    for file in ("quiet.py", "rules.py", "store.py"):
        text = (here / f"{file}.txt").read_text()
        if version.get("file") == file:
            assert text.count(version["now"]) == 1, version["what"]
            text = text.replace(version["now"], version["then"])
        (copy / file).write_text(text)
    run = subprocess.run([sys.executable, "test_quiet.py"], cwd=copy, capture_output=True, text=True, timeout=60)
    last = (run.stderr.strip().splitlines() or [""])[-1]
    if version["what"] == "right":
        if run.returncode:
            missed.append(f"it fails on a version that's right: {last}")
            break
    elif not run.returncode:
        missed.append(f"not caught: {version['what']}")
print("FAIL " if missed else "PASS ", "test_quiet.py notices seven broken versions")
for line in missed:
    print("     ", line)
sys.exit(bool(missed))
PY
exit $failed
