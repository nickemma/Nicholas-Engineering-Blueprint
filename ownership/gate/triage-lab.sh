#!/usr/bin/env bash
# Gate for the owner triage lab: the inherited Switchyard, triaged and fixed.
#
#   bash ownership/gate/triage-lab.sh ~/blueprint/switchyard
#
# The folder is your Core 08 repository with the inherited changes applied,
# your fixes made, and your TRIAGE.md at its top. The gate checks TRIAGE.md,
# runs your tests, then builds YOUR metad, gateway and writer and starts them
# the way ops/triage/up.sh does, with the election timeout from YOUR
# ops/triage/switchyard.env. It triggers each fault and checks the system
# holds. At the end it runs the Core 08 gate, because a fix must not break
# what you built. It uses port 19443, then the Core 08 gate's ports.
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
  echo "usage: bash ownership/gate/triage-lab.sh FOLDER   (FOLDER is your Core 08 repository, with the inherited changes applied)"
  exit 1
fi
dir=$(cd "$dir" && pwd -P)
if [ ! -f "$dir/ops/triage/switchyard.env" ] || [ ! -d "$dir/cmd/ship-load" ]; then
  echo "There's no ops/triage/switchyard.env or cmd/ship-load in $dir. Apply the inherited changes first (triage-lab.md, step 1)."
  exit 1
fi
addr=127.0.0.1:19443
if (exec 3<>"/dev/tcp/127.0.0.1/19443") 2>/dev/null; then
  echo "Something is already listening on $addr. Stop it, then run the gate again."
  exit 1
fi
work=$(mktemp -d)
pids=()
# shellcheck disable=SC2317  # called by the trap
cleanup() {
  for p in "${pids[@]}"; do kill -CONT "$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null; done
  rm -rf "$work"
}
trap cleanup EXIT

(cd "$gate/triage" && go build -o "$work/triage" .) || { echo "the gate's own driver didn't build"; exit 1; }
(cd "$gate/check-triage" && go build -o "$work/check-triage" .) || { echo "the triage checker didn't build"; exit 1; }

# ---------------------------------------------------------------- the written triage comes first
"$work/check-triage" "$dir" || failed=1

# ---------------------------------------------------------------- static checks and tests
out=$(cd "$dir" && gofmt -l . 2>&1 | grep -v '^bin/')
if [ -n "$out" ]; then fail "gofmt -l . lists nothing" "$out"; else pass "gofmt -l . lists nothing"; fi
if out=$(cd "$dir" && go vet ./... 2>&1); then pass "go vet ./..."; else fail "go vet ./..." "$out"; fi
if out=$(cd "$dir" && go test -race -count=1 ./... 2>&1); then pass "go test -race ./..."; else fail "go test -race ./..." "$(echo "$out" | grep -v '^ok\|no test files' | head -30)"; fi

# ---------------------------------------------------------------- build what production runs
if ! out=$(cargo build --quiet --release --manifest-path "$dir/klog/Cargo.toml" --target-dir "$work/rust" --bin metad-wal 2>&1); then
  fail "klog's metad-wal builds" "$out"
  exit 1
fi
for cmd in metad ship-gateway; do
  if ! out=$(cd "$dir" && go build -buildvcs=false -o "$work/$cmd" ./cmd/$cmd 2>&1); then
    fail "cmd/$cmd builds" "$out"
    exit 1
  fi
done
# Your production settings. Only the election timeout and the open-file limit are used.
settings=$(cd "$dir" && bash -c 'source ops/triage/switchyard.env >/dev/null 2>&1; printf "%s|%s" "${ELECTION_TICKS:-}" "${GATEWAY_NOFILE:-4096}"')
IFS='|' read -r ELECTION_TICKS GATEWAY_NOFILE <<< "$settings"
election=()
shown="metad's default"
if [ -n "$ELECTION_TICKS" ]; then
  election=(-election-ticks "$ELECTION_TICKS")
  shown=$ELECTION_TICKS
fi
echo "      your settings: ELECTION_TICKS=$shown GATEWAY_NOFILE=$GATEWAY_NOFILE"

# ---------------------------------------------------------------- start three peers and the gateway
run=$work/run
mkdir -m 700 "$run"
bash "$dir/ops/pki.sh" "$run/pki" > /dev/null 2>&1 || { echo "ops/pki.sh failed"; exit 1; }
socks=$run/peer-1.sock,$run/peer-2.sock,$run/peer-3.sock
for id in 1 2 3; do
  "$work/metad" -id "$id" -listen "$run/peer-$id.sock" -peers "$socks" -wal "$run/peer-$id.klog" \
    -writer "$work/rust/release/metad-wal" "${election[@]}" > "$run/peer-$id.log" 2>&1 &
  pids+=($!)
done
for id in 1 2 3; do
  for _ in $(seq 100); do [ -S "$run/peer-$id.sock" ] && break; sleep 0.05; done
done
(ulimit -n "$GATEWAY_NOFILE"; exec "$work/ship-gateway" -listen "$addr" -upstream "$socks" \
  -ca "$run/pki/ca.crt" -cert "$run/pki/gateway.crt" -key "$run/pki/gateway.key") > "$run/gateway.log" 2>&1 &
gw=$!
pids+=("$gw")
for _ in $(seq 100); do grep -q "listen=" "$run/gateway.log" 2>/dev/null && break; sleep 0.05; done
if ! grep -q "listen=" "$run/gateway.log"; then
  fail "the gateway starts" "$(tail -5 "$run/gateway.log")"
  exit 1
fi

# ---------------------------------------------------------------- trigger each fault
"$work/triage" -url "https://$addr/command" -pki "$run/pki" -gateway-pid "$gw" -peers "$socks" \
  -peer-pids "${pids[0]},${pids[1]},${pids[2]}" || failed=1
for p in "${pids[@]}"; do kill -CONT "$p" 2>/dev/null; kill -TERM "$p" 2>/dev/null; done
for p in "${pids[@]}"; do wait "$p" 2>/dev/null; done
pids=()

# ---------------------------------------------------------------- the Core 08 gate still passes
echo
echo "== the Core 08 gate, on the same code"
bash "$gate/../../2-core/08-shipping-safely/gate/run.sh" "$dir" || failed=1

echo
if [ $failed = 0 ]; then echo "triage lab passed"; else echo "triage lab failed"; fi
exit $failed
