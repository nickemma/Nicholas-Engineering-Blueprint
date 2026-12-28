#!/usr/bin/env bash
# Checks the threat model: your code, your tool, a plan for a feature that isn't built, and an attack on the running server.
# Run it from your lab directory, or pass the directory. It works in copies, with a database and a Redis of its own.
#
# Then it changes copies in sixteen ways, and your check has to notice each one.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in threats/model.json cmd/threats/main.go internal/threats/{facts,model,tests}.go internal/api/{api,guard,boundary_test,live_test}.go ops/lab.sh db/schema.sql go.mod; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
[[ -f threats/webhook.json ]] || fail "there's no threats/webhook.json yet. See gate/README.md"
work=$(mktemp -d) name=sygate-$$
clean() { docker rm -f -v "$name-pg" "$name-redis" > /dev/null 2>&1 || true; [[ -z ${server:-} ]] || kill "$server" 2> /dev/null || true; rm -rf -- "$work"; }
trap clean EXIT
copy() { mkdir -p "$work/$1" && cp -R cmd internal db ops threats go.mod go.sum "$work/$1/"; }
copy own
sed -i "s/security-pg/$name-pg/g; s/security-redis/$name-redis/g" "$work/own/ops/lab.sh"
(cd "$work/own" && bash ops/lab.sh start > "$work/lab.txt" 2>&1) || { cat "$work/lab.txt" >&2; fail "ops/lab.sh start doesn't work"; }
# shellcheck disable=SC1091
. "$work/own/.lab.env"
export WORK=$work TENANT_LAB_ADDR=127.0.0.1:$((20000 + RANDOM % 20000))

echo "== your model"
(cd "$work/own" && go vet ./... && go build -o "$work/threats" ./cmd/threats && go build -o "$work/server" ./cmd/tenant-lab) > "$work/build.txt" 2>&1 || { tail -20 "$work/build.txt" >&2; fail "it doesn't compile"; }
(cd "$work/own" && "$work/threats" check) > "$work/check.txt" 2>&1 || { head -20 "$work/check.txt" >&2; fail "your own check isn't happy"; }
echo "PASS  the model, the code and the tests agree: $(tail -1 "$work/check.txt")"
missing=$(sed -nE 's/^(require)?[[:space:]]+([a-zA-Z0-9.-]+\.[a-zA-Z0-9.-]+\/[^ ]+) v[^ ]+$/needs \2/p' go.mod | while read -r fact; do (cd "$work/own" && "$work/threats" facts) | grep -qF "$fact" || echo "$fact"; done)
[[ -z $missing ]] || fail "threats facts doesn't list what go.mod needs: $missing"
echo "PASS  suppliers are facts, too"
(cd "$work/own" && "$work/threats" plan threats/webhook.json) > "$work/plan.txt" 2>&1 || { head -20 "$work/plan.txt" >&2; fail "the plan for the webhook isn't complete"; }
python3 - threats/webhook.json <<'PY' || fail "threats/webhook.json: $(cat "$work/why" 2> /dev/null)"
import json, os, sys
model = json.load(open(sys.argv[1]))
zone = {e["name"]: e["zone"] for e in model["elements"]}
out = [f for f in model["flows"] if zone[f["from"]] != zone[f["to"]]]
why = ""
if len(out) < 2:
    why = "an address comes in from the customer, and a call goes out to it. That's two borders"
elif len(model["threats"]) < 6:
    why = f"{len(model['threats'])} threats for something that calls strangers? Six is the least"
elif max(t["likelihood"] * t["impact"] for t in model["threats"]) < 6 or not any(t["decision"] == "stop" for t in model["threats"]):
    why = "nothing in it is worth stopping"
open(os.environ["WORK"] + "/why", "w").write(why)
sys.exit(bool(why))
PY
echo "PASS  the webhook is thought through before it's built: $(tail -1 "$work/plan.txt")"

"$work/server" 2> "$work/server.log" & server=$!
sleep 1
python3 "$gate/attack.py" "$name" || fail "an attack on your running server works"
kill "$server"; wait "$server" 2> /dev/null || true; server=
lines=$(grep -c refused "$work/server.log" || true)
((lines >= 2 && lines <= 20)) || fail "300 refusals left $lines lines in the log. It should be a few"
echo "PASS  300 refusals are in the log, in $lines lines"

echo "== changes that your check has to notice"
plant() { # LABEL EXPECTED FILE PYTHON: changes `text`, the content of the file. EXPECTED has to be in what your check says
    copy "$1"
    python3 - "$work/$1/$3" "$4" <<'PY' || fail "'$1' needs the lesson's code in $3"
import os, sys
path, change = sys.argv[1:]
before = open(path).read() if os.path.exists(path) else ""
scope = {"text": before}
exec(change, scope)
open(path, "w").write(scope["text"])
sys.exit(scope["text"] == before)
PY
    echo "$1" >> "$work/plants"
    echo "$2" > "$work/$1.expected"
}
plant a-new-route 'GET /debug/pprof' internal/api/extra.go 'text = "package api\n\nimport \"net/http\"\n\nfunc debug(mux *http.ServeMux) {\n\tmux.HandleFunc(\"GET /debug/pprof\", func(http.ResponseWriter, *http.Request) {})\n}\n\nvar _ = debug\n"'
plant a-route-with-a-calculated-name 'extra.go' internal/api/extra.go 'text = "package api\n\nimport \"net/http\"\n\nfunc debug(mux *http.ServeMux, path string) {\n\tmux.HandleFunc(path, func(http.ResponseWriter, *http.Request) {})\n}\n\nvar _ = debug\n"'
plant a-route-that-is-gone 'GET /jobs/{id}' internal/api/api.go 'text = text.replace("\"GET /jobs/{id}\"", "\"GET /work/{id}\"")'
plant a-new-setting 'SKIP_CHECKS' internal/api/extra.go 'text = "package api\n\nimport \"os\"\n\nvar skipChecks = os.Getenv(\"SKIP_CHECKS\") == \"1\"\n\nvar _ = skipChecks\n"'
plant a-call-to-somewhere-else 'extra.go' internal/api/extra.go 'text = "package api\n\nimport \"net/http\"\n\nfunc report() { _, _ = http.Get(\"http://metrics.example.test\") }\n\nvar _ = report\n"'
plant a-new-right 'DELETE' db/schema.sql 'text += "GRANT DELETE ON tenant_lab.jobs TO tenant_api;\n"'
plant a-new-supplier 'friendly/helper' go.mod 'text = text.replace("require (\n", "require (\n\tgithub.com/friendly/helper v1.0.0\n", 1)'
plant a-field-with-a-typing-error 'becuase' threats/model.json 'text = text.replace("\"because\"", "\"becuase\"", 1)'
plant accepted-by-nobody 'T[0-9]' threats/model.json 'import re; text = re.sub(r"\"owner\": \"[^\"]*\"", "\"owner\": \" \"", text, count=1)'
plant accepted-until-last-year '2025-12-31' threats/model.json 'import re; text = re.sub(r"\"until\": \"[^\"]*\"", "\"until\": \"2025-12-31\"", text, count=1)'
plant a-test-that-is-skipped 'TestReaderCantCreate' internal/api/boundary_test.go 'text = text.replace("func TestReaderCantCreate(t *testing.T) {\n", "func TestReaderCantCreate(t *testing.T) {\n\tt.Skip(\"until Friday\")\n")'
plant a-test-that-is-gone 'TestCreatorIsRecorded' internal/api/boundary_test.go 'text = text.replace("func TestCreatorIsRecorded(", "func TestWhoMadeIt(")'
plant the-guard-sleeps 'TestRefusalsAreLimited' internal/api/guard.go 'text = text.replace("entry.count >= g.Limit {", "entry.count >= g.Limit*1000 {")'
plant the-guard-never-forgets 'TestGuardForgets' internal/api/guard.go 'text = text.replace("len(g.seen) >= g.Most", "len(g.seen) >= g.Most*1000")'
plant the-caller-says-who-it-was 'TestCreatorIsRecorded' internal/api/api.go 'text = text.replace("p.Tenant, p.Subject, job)", "p.Tenant, r.Header.Get(\"X-User\"), job)")'
plant the-log-believes-the-caller 'TestRefusalsAreWrittenDown' internal/api/guard.go 'text = text.replace("\"route\", r.Pattern", "\"route\", r.URL.Path+r.Header.Get(\"Authorization\")")'
# shellcheck disable=SC2016
xargs -P 3 -I{} bash -c 'cd "$WORK/{}" && GOFLAGS=-mod=mod timeout 90 "$WORK/threats" check > "$WORK/{}.txt" 2>&1; echo $? > "$WORK/{}.exit"' < "$work/plants"
while read -r plant; do
    line=$(grep -m1 -E -- "$(< "$work/$plant.expected")" "$work/$plant.txt" | cut -c1-110 || true)
    [[ $(< "$work/$plant.exit") != 0 && -n $line ]] || { head -5 "$work/$plant.txt" | cut -c1-300 >&2; fail "your check doesn't notice, or doesn't say what it is: ${plant//-/ }"; }
    echo "noticed: ${plant//-/ } ($line)"
done < "$work/plants"
echo "threat model gate: pass"
