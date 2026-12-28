#!/usr/bin/env bash
# Checks the keys lab: your own tests, the worker's address, an attack on the glass, and mistakes of the gate's own.
# Run it from your lab directory, or pass the directory. It works in a copy, and uses the lab's database.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in go.mod policy.json never.txt never-ways.txt world.json ops/{up,entries,never}.sh cmd/{agent,api,broker,door,worker}/main.go; do
    [[ -f $file ]] || fail "there's no $file in $PWD"
done
[[ -f .lab.env ]] || fail "there's no .lab.env. Run ops/lab.sh start and ops/keys.sh"
. ./.lab.env
[[ -n ${BROKER_DB_URL:-} && -n ${API_DB_URL:-} && -n ${KEYMASTER_DB_URL:-} ]] || fail ".lab.env isn't complete. Run ops/lab.sh start and ops/keys.sh"
unset KUBECONFIG # the cluster has its own check, in lesson 04
work=$(mktemp -d) trap_pid=
trap '[[ -z $trap_pid ]] || kill "$trap_pid" 2> /dev/null; rm -rf -- "$work"' EXIT
mkdir "$work/lab"
tar -c --exclude=./bin --exclude=./run --exclude=./.git . | tar -x -C "$work/lab"
cd "$work/lab"
mkdir -p bin run

echo "== your lab"
go vet ./... || fail "it doesn't build"
go test -count=1 -v ./... > "$work/tests.txt" 2>&1 || { grep -E '^ *(--- FAIL|.*_test.go)' "$work/tests.txt" | head -20 >&2; fail "your own tests fail"; }
if grep '^--- SKIP' "$work/tests.txt" | grep -v TestMatrix >&2; then fail "a test was skipped, so it says nothing. Is the database there?"; fi
go build -o bin/ ./cmd/...
{ ops/never.sh && bin/reach --never=never-ways.txt; } > "$work/never.txt" 2>&1 || { cat "$work/never.txt" >&2; fail "the policy allows what must never be"; }
echo "PASS  all tests, and nothing that must never be"

echo "== the worker's address"
cat > "$work/trap.py" <<'PY'
import socket, sys
s = socket.create_server(("127.0.0.1", 0))
open(sys.argv[1], "w").write(str(s.getsockname()[1]))
while True:
    c, _ = s.accept()
    open(sys.argv[2], "a").write("somebody was here\n")
    c.close()
PY
python3 "$work/trap.py" "$work/port" "$work/caught" & trap_pid=$!
until [[ -s $work/port ]]; do sleep 0.05; done
port=$(< "$work/port")
ops/entries.sh
ops/up.sh env DB_ADDRESS="postgres://127.0.0.1:$port/postgres?sslmode=disable" PGHOST=127.0.0.1 PGPORT="$port" \
    bin/worker --rounds 2 > "$work/worker.txt" 2>&1 || { cat "$work/worker.txt" >&2; fail "the worker doesn't work"; }
[[ ! -e $work/caught ]] || fail "whoever starts the worker can still send it to a server of their own"
[[ $(grep -c 'sees .* jobs' "$work/worker.txt") = 2 ]] || { cat "$work/worker.txt" >&2; fail "the worker doesn't reach the database"; }
echo "PASS  the worker goes where the broker says, and not where its environment says"

echo "== the glass"
cp "$gate/glass_test.go" cmd/door/gate_glass_test.go
GLASS_LIFE=6s go test -race -count=1 -run '^TestGateGlass$' ./cmd/door > "$work/glass.txt" 2>&1 ||
    { grep -E 'gate_glass_test.go|panic|undefined|FAIL' "$work/glass.txt" | head -20 >&2; fail "the glass doesn't do what it should"; }
rm cmd/door/gate_glass_test.go
echo "PASS  two people, one login, and it ends by itself"

echo "== mistakes that the gate has made"
python3 "$gate/plant.py" "$work/lab" "$work" || fail "your tests have to notice these, too. Write the one that's missing"
echo "identity and access gate: pass"
