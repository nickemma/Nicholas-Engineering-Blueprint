#!/usr/bin/env bash
# Gate for core 01's review lab: the completion-notification pull request,
# reviewed and fixed.
#
#   bash gate/review-lab.sh ~/blueprint/switchyard
#
# The folder is your Go module with the pull request applied and fixed, and
# your REVIEW.md at its top. The gate builds YOUR control plane and worker
# with the race detector and points NOTIFY_URL at a receiver it controls.
# The receiver answers, then hangs, then recovers. At the end the gate runs
# the module's own gate, because a fix must not break what you built.
# It uses ports 18280, 18290 and 19290, then the module gate's ports.
# Exits 0 when every check passes, 1 otherwise.

set -u

dir=${1:-}
gate=$(cd "$(dirname "$0")" && pwd -P)
failed=0
pass() { echo "PASS  $1"; }
fail() {
  echo "FAIL  $1"
  while IFS= read -r l; do echo "      $l"; done <<< "$2"
  failed=1
}

if [ -z "$dir" ] || [ ! -f "$dir/go.mod" ]; then
  echo "usage: bash gate/review-lab.sh FOLDER   (FOLDER is your Go module, with the pull request applied)"
  exit 1
fi
dir=$(cd "$dir" && pwd -P)
if [ ! -d "$dir/internal/notify" ]; then
  echo "There's no internal/notify in $dir. Apply the pull request first (review-lab.md, step 1)."
  exit 1
fi
work=$(mktemp -d)
http=127.0.0.1:18280
grpc=127.0.0.1:19290
receiver=127.0.0.1:18290
url=http://$http
# shellcheck disable=SC2317  # called by the trap
cleanup() {
  for f in "$work"/pids/*; do [ -f "$f" ] && kill -KILL "$(cat "$f")" 2>/dev/null; done
  [ -n "${cp:-}" ] && kill -KILL "$cp" 2>/dev/null
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$work/pids" "$work/logs"

(cd "$gate/review" && go build -o "$work/review" .) || { echo "the gate's own driver didn't build"; exit 1; }
(cd "$gate/../../../review-labs/check-review" && go build -o "$work/check-review" .) || { echo "the review checker didn't build"; exit 1; }

# ---------------------------------------------------------------- the written review comes first
"$work/check-review" "$dir" || failed=1

# ---------------------------------------------------------------- static checks and tests
out=$(cd "$dir" && gofmt -l . 2>&1 | grep -v '^bin/')
if [ -n "$out" ]; then fail "gofmt -l . lists nothing" "$out"; else pass "gofmt -l . lists nothing"; fi
if out=$(cd "$dir" && go vet ./... 2>&1); then pass "go vet ./..."; else fail "go vet ./..." "$out"; fi
if out=$(cd "$dir" && go test -race -count=1 ./... 2>&1); then pass "go test -race ./..."; else fail "go test -race ./..." "$(echo "$out" | grep -v '^ok\|no test files' | head -30)"; fi

for cmd in switchyard worker; do
  if ! out=$(cd "$dir" && go build -race -o "$work/$cmd" ./cmd/$cmd 2>&1); then
    fail "cmd/$cmd builds with -race" "$out"
    exit 1
  fi
done
if curl -s -o /dev/null "$url/health" 2>/dev/null; then
  echo "Something is already listening on $http. Stop it, then run the gate again."
  exit 1
fi

# ---------------------------------------------------------------- start the control plane and 4 workers
LISTEN_ADDR=$http GRPC_ADDR=$grpc LEASE_TTL=1s SHUTDOWN_GRACE=5s QUEUE_CAPACITY=20000 \
  NOTIFY_URL=http://$receiver/events NOTIFY_TIMEOUT=500ms NOTIFY_QUEUE_CAPACITY=50 \
  "$work/switchyard" > "$work/logs/control-plane.log" 2>&1 &
cp=$!
for _ in $(seq 50); do curl -s -o /dev/null "$url/health" && break; sleep 0.1; done
for n in 1 2 3 4; do
  CONTROL_PLANE=$grpc WORKER_NAME=w$n SHUTDOWN_GRACE=5s "$work/worker" > "$work/logs/worker-$n.log" 2>&1 &
  echo $! > "$work/pids/w$n"
done
sleep 1.5

# ---------------------------------------------------------------- answer, hang, recover
"$work/review" -url "$url" -listen "$receiver" -timeout 500ms -capacity 50 || failed=1

# ---------------------------------------------------------------- SIGTERM stops everything within the grace period
for f in "$work"/pids/*; do kill -TERM "$(cat "$f")" 2>/dev/null; done
kill -TERM "$cp"
start=$(date +%s)
wait "$cp"
cp_status=$?
cp=
took=$(($(date +%s) - start))
if [ $cp_status = 0 ] && [ $took -le 7 ]; then
  pass "SIGTERM stopped the control plane within the grace period (${took} s)"
else
  fail "SIGTERM stops the control plane within the grace period" "exit status $cp_status after ${took} s (grace 5 s)"
fi

races=$(grep -l 'WARNING: DATA RACE' "$work"/logs/*.log 2>/dev/null)
if [ -z "$races" ]; then
  pass "the race detector reported nothing"
else
  fail "the race detector reported nothing" "$(for f in $races; do echo "in $(basename "$f"):"; grep -A12 -m1 'WARNING: DATA RACE' "$f"; done)"
fi

# ---------------------------------------------------------------- the module's gate still passes
echo
echo "== the module's gate, on the same code"
bash "$gate/run.sh" "$dir" || failed=1

echo
if [ $failed = 0 ]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
