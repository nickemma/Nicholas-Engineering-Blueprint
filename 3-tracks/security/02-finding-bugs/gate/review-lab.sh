#!/usr/bin/env bash
# Checks PR #41: your review, /fetch itself, and whether your fetch_test.go notices four broken versions of it.
# Run it from your lab directory, or pass the directory. It works in copies and needs no network.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$gate/../../../.." && pwd)
cd "${1:-.}"
[[ -f desk/fetch.go && -f desk/fetch_test.go ]] || { echo "there's no desk/fetch.go in $PWD: apply the pull request first" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
lab=$PWD failed=0
(cd "$root/review-labs/check-review" && go run . "$lab") || failed=1

copy() { mkdir "$work/$1" && cp desk/*.go desk/go.mod "$work/$1/"; }
copy fetch && cp "$gate/review/lab_test.go" "$work/fetch/gate_lab_test.go"
copy own
python3 - "$gate/review" "$work" "$lab/desk" <<'PY'
import json, pathlib, shutil, sys
here, work, desk = map(pathlib.Path, sys.argv[1:])
right = (here / "fetch.go.txt").read_text()
versions = [{"what": "right", "now": "", "then": ""}, *json.loads((here / "broken.json").read_text())]
for i, version in enumerate(versions):
    shutil.copytree(desk, work / f"version-{i}")
    text = right.replace(version["now"], version["then"]) if version["now"] else right
    assert (text != right) == bool(version["now"])
    (work / f"version-{i}/fetch.go").write_text(text)
    (work / f"version-{i}/what").write_text(version["what"])
PY
(cd "$work/fetch" && go vet . > ../vet.txt 2>&1) || { cat "$work/vet.txt" >&2; echo "FAIL  it doesn't compile"; exit 1; }
(cd "$work/fetch" && go test -count=1 -json -run '^TestLab' .) > "$work/fetch.json" 2> "$work/fetch.err" &
(cd "$work/own" && go test -race -count=1 .) > "$work/own.txt" 2>&1 & own=$!
for version in "$work"/version-*; do
    (cd "$version" && if go vet . > said.txt 2>&1; then go test -count=1 -run Fetch . > said.txt 2>&1 && echo ok > result || echo failed > result; else echo "no build" > result; fi) &
done
owned=0
wait "$own" || owned=1
wait
python3 - "$work/fetch.json" <<'PY' || failed=1
import json, sys
names = {
    "TestLabStillWorks": "/fetch keeps a file, and asks for it only once",
    "TestLabOwnDoors": "/fetch doesn't knock at doors inside",
    "TestLabSaysNothingAboutInside": "Bob can't tell what's open inside",
    "TestLabSignedAddresses": "a signed address is only good with its signature",
    "TestLabStaysInside": "Bob can't change or delete Ada's files",
    "TestLabTooLarge": "a file that doesn't say how large it is has a limit, too",
    "TestLabMemory": "what's held in memory has a limit",
}
said, result = {}, {}
for line in open(sys.argv[1]):
    event = json.loads(line)
    test = event.get("Test")
    if test and event["Action"] == "output" and "gate_lab_test.go" in event["Output"] or test and event.get("Output", "").startswith("      "):
        said[test] = said.get(test, "") + "      " + event["Output"].split(": ", 1)[-1].strip()[:150] + "\n"
    if test and event["Action"] in ("pass", "fail"):
        result[test] = event["Action"]
for test, text in names.items():
    print("PASS " if result.get(test) == "pass" else "FAIL ", text)
    if result.get(test) != "pass":
        print(said.get(test, "      it didn't finish\n"), end="")
sys.exit(any(result.get(test) != "pass" for test in names))
PY
if [[ $owned = 0 ]]; then echo "PASS  all tests of your desk pass"; else echo "FAIL  all tests of your desk pass"; grep -E '_test.go|DATA RACE' "$work/own.txt" | head -5; failed=1; fi
missed=()
for version in "$work"/version-*; do
    what=$(< "$version/what") result=$(< "$version/result")
    case $what:$result in
    right:ok | *:failed) [[ $what = right && $result = failed ]] && missed+=("it fails on a version that's right: $(grep -m1 _test.go "$version/said.txt" || true)") ;;
    *:"no build") missed+=("it doesn't build with another fetch.go. Use only lab, ask, newClient and POST /fetch: $(grep -m1 '\.go:' "$version/said.txt" || true)"); break ;;
    *) missed+=("not caught: $what") ;;
    esac
done
if [[ ${#missed[@]} = 0 ]]; then echo "PASS  fetch_test.go notices four broken versions"; else echo "FAIL  fetch_test.go notices four broken versions"; printf '      %s\n' "${missed[@]}"; failed=1; fi
exit $failed
