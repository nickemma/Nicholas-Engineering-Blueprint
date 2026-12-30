#!/usr/bin/env bash
# shellcheck disable=SC2016  # commands are quoted on purpose: they run inside the capture shell
# Owner triage lab: the inherited changes applied, the scenario run until the gateway runs out
# of files, the evidence the worked triage quotes, then the lab's gate against the inherited
# code, a reference fix, and three partial fixes. Captured on a Linux host.
#
#   bash capture-triage.sh MODULE PATCH FIXES OUT
#   GATES_ONLY=1 bash capture-triage.sh ...   # only the gate runs, keeping the scenario's captures
#
# MODULE is Core 08 as its lessons leave it (replayed), PATCH the inherited changes, FIXES a
# folder of complete repositories (fix, leak, limit, ticks) each with a TRIAGE.md, OUT where the
# captures go. The fixes are not published: the lab has no solution, so only their gate output
# is kept.
set -u
module=$1 patch=$2 fixes=$3 out=$4
blueprint=$(cd "$(dirname "$0")/../.." && pwd -P)
W=$(mktemp -d)/switchyard-metad
mkdir -p "$W" "$out"
cp -r "$module/." "$W/"
rm -rf "${W:?}/klog/target" "${W:?}/bin" "${W:?}/run" "${W:?}/.git"
export blueprint W
cap() {
  local name=$1 limit=$2
  shift 2
  { echo "\$ $*"; timeout "$limit" bash -c "cd $W; $*" 2>&1; echo "[exit $?]"; } > "$out/$name.txt"
}
(cd "$W" && git init -q -b main && git add -A && git -c user.name="Ada Lovelace" -c user.email=ada@example.com commit -qm "Core 08 finished")
cp "$patch" "$W/inherited.patch"

# Step 1: apply the inherited changes; their tests pass.
cap t01-apply 60 'git switch -c on-call && git apply --check inherited.patch && git apply inherited.patch && rm inherited.patch && git status --short'
cap t02-test 600 'test -z "$(gofmt -l .)" && go vet ./... && go test -race -count=1 ./... 2>&1 | grep -v "no test files"'
(cd "$W" && git add -A && git -c user.name="Ada Lovelace" -c user.email=ada@example.com commit -qm "Inherited changes")

if [ -z "${GATES_ONLY:-}" ]; then
# Step 2: start production.
cap t03-up 600 'bash ops/triage/up.sh'
sleep 20
gw='gw=$(awk '"'"'$1=="gateway"{print $2}'"'"' run/pids)'
cap t04-first-look 30 'tail -n 3 run/probe.jsonl; tail -n 2 run/importer.jsonl; grep -v "command status" run/gateway.log | tail -n 3'
cap t05-peers 30 'for p in 1 2 3; do curl -s --unix-socket run/peer-$p.sock http://metad/status; echo; done'
cap t06-limits 30 "$gw"'; grep "open files" /proc/$gw/limits; ls /proc/$gw/fd | wc -l; ls -l /proc/$gw/fd | grep -c socket:'
# Writer latency with the importer running, then paused with SIGSTOP, then resumed.
cap t07-noisy 120 'imp=$(awk '"'"'$1=="importer"{print $2}'"'"' run/pids)
measure() { bin/ship-load -url https://127.0.0.1:9443/command -ca run/pki/ca.crt -cert run/pki/writer.crt -key run/pki/writer.key -op put -key-prefix check -concurrency 2 -duration 5s | sed -n 2,4p; }
echo "importer running:"; measure
kill -STOP $imp; sleep 2
echo "importer paused:"; measure
kill -CONT $imp'
cap t08-log-noise 30 'grep -c "TLS handshake error" run/gateway.log; grep -m 2 "TLS handshake error" run/gateway.log; grep -n "dev/tcp" ops/triage/up.sh'
cap t09-log-lines 30 'grep -m 3 "command status" run/gateway.log; grep -c "command status" run/gateway.log'
# Watch the gateway's open files and the term until the gateway runs out (at most 12 minutes).
cap t10-watch 800 "$gw"'; for i in $(seq 24); do n=$(ls /proc/$gw/fd | wc -l); t=$(curl -s -m 1 --unix-socket run/peer-1.sock http://metad/status | grep -o "\"Term\":[0-9]*"); echo "$(date -u +%T) open_files=$n $t elected_lines=$(cat run/peer-*.log | grep -c elected)"; [ "$n" -ge 4090 ] && break; sleep 30; done'
sleep 10
cap t11-after 30 'grep -c "too many open files" run/gateway.log; grep -m 1 "too many open files" run/gateway.log; tail -n 2 run/probe.jsonl; tail -n 2 run/importer.jsonl'
cap t12-which-files 30 "$gw"'; ls -l /proc/$gw/fd | grep -o "socket:" | wc -l; ss -xp 2>/dev/null | grep -c "pid=$gw,"'
cap t13-down 30 'bash ops/triage/down.sh'
fi

# Step 4: the gate on the inherited code, before any triage is written.
cap gate-inherited 900 'bash "$blueprint/ownership/gate/triage-lab.sh" "$PWD"'

# Step 5: the gate on a reference fix and on three partial ones.
for f in fix leak limit ticks; do
  rm -rf "$W.$f" && cp -r "$fixes/$f" "$W.$f" && rm -rf "$W.$f/run" "$W.$f/bin"
  { echo "\$ bash \"\$blueprint/ownership/gate/triage-lab.sh\" \"\$PWD\""; timeout 900 bash "$blueprint/ownership/gate/triage-lab.sh" "$W.$f" 2>&1; echo "[exit $?]"; } > "$out/gate-$f.txt"
done
echo "captures in $out"
