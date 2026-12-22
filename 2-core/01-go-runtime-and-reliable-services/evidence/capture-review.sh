#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2088  # commands are quoted on purpose: they run inside the capture shell
# Core 01 review lab: the pull request applied, reviewed and reproduced, then the review gate
# against the pull request as written, a reference fix, and four partial fixes. User "ada" in a
# fresh ubuntu:24.04 (blueprint-capture image), Go 1.27.4, netcat-openbsd as Foundations 04
# installs it. Mounts: /module (the module as the lessons leave it) /patch (pr-42.patch)
# /blueprint (this repository: the gate and the shared review checker) /variants (read-only),
# /cap (output). The fixes are not published: the lab has no
# solution, so only their gate output is kept.
set -u
export LANG=C.UTF-8
W=~/blueprint/switchyard
cap() {
  local name=$1
  shift
  { echo "\$ $*"; timeout 120 bash -lc "cd $W; $*" 2>&1; echo "[exit $?]"; } > "/cap/$name.txt"
}
for _ in 1 2 3; do sudo apt-get update -qq >/dev/null 2>&1 && break; sleep 5; done
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq netcat-openbsd iproute2 >/dev/null || { echo "apt-get install failed"; exit 1; }
cd ~ && curl -fsSLO https://go.dev/dl/go1.27.4.linux-amd64.tar.gz && sudo tar -C /usr/local -xzf go1.27.4.linux-amd64.tar.gz && rm go1.27.4.linux-amd64.tar.gz
echo 'export PATH=$PATH:/usr/local/go/bin:$HOME/go/bin' >> ~/.profile
mkdir -p "$W" && cp -r /module/. "$W/" && rm -rf "${W:?}/bin"
cp /patch/pr-42.patch "$W/"
bash -lc "cd $W && go mod download" > /tmp/setup.log 2>&1 || { cat /tmp/setup.log; exit 1; }
git config --global user.name "Ada Lovelace"; git config --global user.email ada@example.com
git config --global init.defaultBranch main
(cd "$W" && printf '/bin/\npr-42.patch\n' > .gitignore && git init -q && git add -A && git commit -qm "Core 01 finished")

# 1. Apply the pull request, and its tests pass.
cap r01-apply 'git switch -c pr-42 && git apply --check pr-42.patch && git apply pr-42.patch && git status --short'
cap r02-test 'go vet ./... && go test -race -count=1 ./internal/notify ./cmd/switchyard'
(cd "$W" && git add -A && git commit -qm "Notify a receiver when a job finishes (PR #42)")

# 2. Reproduce: a receiver that accepts and never answers.
cap r03-build 'go build -o bin/switchyard ./cmd/switchyard && go build -o bin/worker ./cmd/worker && ls bin'
cap r04-hang '
nc -lk 127.0.0.1 7070 > /dev/null &
NOTIFY_URL=http://127.0.0.1:7070/events NOTIFY_TIMEOUT=500ms bin/switchyard > /tmp/cp.log 2> /tmp/cp.err &
sleep 0.5
bin/worker > /tmp/worker.log 2>&1 &
sleep 1
curl -s localhost:8080/metrics | grep -E "^(go_goroutines|notify_)"
go run ./cmd/loadjobs -rate 100 -for 5s -job 1ms > /dev/null
curl -s localhost:8080/metrics | grep -E "^(go_goroutines|notify_)"
sleep 5
curl -s localhost:8080/metrics | grep -E "^(go_goroutines|notify_)"'
cap r05-ss 'ss -tn "( dport = :7070 )" | awk "NR > 1 {print \$1}" | sort | uniq -c'
cap r06-dump 'kill -QUIT "$(pgrep -x switchyard)"; sleep 0.5
grep -o "^goroutine [0-9]* gp=[^ ]* m=[^ ]* \[[^]]*\]" /tmp/cp.err | sed "s/.*\[//; s/\]//" | sort | uniq -c | sort -rn
grep -c "notify.go:113" /tmp/cp.err'
pkill -x worker; pkill -x nc; sleep 0.5

# The receiver dies: each request fails at once, and its goroutine stays behind.
cap r07-gone '
nc -lk 127.0.0.1 7070 > /dev/null &
nc_pid=$!
NOTIFY_URL=http://127.0.0.1:7070/events NOTIFY_TIMEOUT=500ms bin/switchyard > /tmp/cp.log 2> /tmp/cp.err &
sleep 0.5
bin/worker > /tmp/worker.log 2>&1 &
sleep 1
go run ./cmd/loadjobs -rate 100 -for 5s -job 1ms > /dev/null
sleep 5
kill $nc_pid
sleep 2
curl -s localhost:8080/metrics | grep -E "^(go_goroutines|notify_)"
kill -QUIT "$(pgrep -x switchyard)"; sleep 0.5
grep -c "notify.go:120" /tmp/cp.err
awk "/^goroutine /{b=\"\"} {b=b \$0 \"\\n\"} /notify.go:120/{printf \"%s\", b; exit}" /tmp/cp.err | sed "s/ fp=.*//; s/ gp=[^ ]* m=[^ ]*//"'
pkill -x worker; sleep 0.5

# A nit: a malformed NOTIFY_URL is accepted at start and fails on every send.
cap r08-url '
NOTIFY_URL=127.0.0.1:7070 bin/switchyard > /tmp/cp.log 2>&1 &
sleep 0.5
bin/worker > /tmp/worker.log 2>&1 &
sleep 1
go run ./cmd/jobsctl create "one job" 1 > /dev/null
sleep 1
grep -m1 "notification failed" /tmp/cp.log
pkill -x switchyard'
pkill -x worker; sleep 0.5

# 3. The review gate: the pull request as written, the reference fix, and four partial fixes.
gaterun() {
  local name=$1 v=$2 d=/tmp/review-$1
  rm -rf "$d"; cp -r "$W" "$d"
  [ -n "$v" ] && cp -r "/variants/$v/." "$d/"
  { echo "\$ bash gate/review-lab.sh ~/blueprint/switchyard   # $name"; timeout 900 bash -lc "bash /blueprint/2-core/01-go-runtime-and-reliable-services/gate/review-lab.sh $d" 2>&1; echo "[exit $?]"; } > "/cap/gate-$name.txt"
  pkill -x switchyard; pkill -x worker; sleep 1
}
gaterun pr ""
gaterun fixed fix
for v in deadline leak queue blocking; do gaterun "$v" "$v"; done
echo "captures done"
