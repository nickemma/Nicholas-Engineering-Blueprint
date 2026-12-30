#!/usr/bin/env bash
set -euo pipefail
cd "${1:-.}"
root=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

(cd wire/klog && cargo fmt --check && cargo clippy --quiet --all-targets -- -D warnings &&
  cargo test --quiet --lib data_plane::tests && cargo build --release --quiet --bin data-plane)
metadata=$(cargo metadata --manifest-path wire/klog/Cargo.toml --no-deps --format-version 1)
rust_target=$(python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])' <<<"$metadata")
# Lesson 15's drills must stay out of a build that doesn't ask for them.
python3 -c '
import json, sys
features = json.load(sys.stdin)["packages"][0]["features"]
if "drills" in features.get("default", []):
    sys.exit("the drills feature is on by default; the service build would carry the lesson 15 bugs")
' <<<"$metadata"
(cd wire/control && go vet ./internal/wire ./cmd/switchyard &&
  go test -race ./internal/wire ./cmd/switchyard &&
  go test -tags slowwire ./internal/wire &&
  go build -buildvcs=false -o "$work/fast" ./cmd/switchyard &&
  go build -buildvcs=false -tags slowwire -o "$work/slow" ./cmd/switchyard)

python3 wire/smoke.py "$rust_target/release/data-plane" "$work/fast"
python3 wire/smoke.py "$rust_target/release/data-plane" "$work/slow"

# Lesson 15: a drill's core must name the C line under it.
(cd wire/klog && cargo clippy --quiet --all-targets --features drills -- -D warnings &&
  cargo build --quiet --features drills --bin data-plane --bin send-frame)
pattern=$(cat /proc/sys/kernel/core_pattern)
if [[ $pattern == "|"* || $pattern == /* ]]; then
  echo "core_pattern is '$pattern', so no core file lands next to the program." >&2
  echo "See lesson 15, step 1: sudo sysctl -w kernel.core_pattern=core" >&2
  exit 1
fi
gdb=gdb
command -v gdb >/dev/null || gdb="$root/wire/debug/gdb"
mkdir "$work/crash"
cp "$rust_target/debug/data-plane" "$work/crash/"
(
  cd "$work/crash"
  ulimit -c unlimited
  ./data-plane unix "$work/crash/socket" >/dev/null 2>&1 &
  server=$!
  for _ in $(seq 50); do [[ -S socket ]] && break; sleep 0.1; done
  "$rust_target/debug/send-frame" "$work/crash/socket" drill:null >/dev/null
  status=0
  wait "$server" 2>/dev/null || status=$?
  [[ $status == 139 ]] || { echo "the null drill exited $status, not 139 (SIGSEGV)" >&2; exit 1; }
  core=$(ls core* 2>/dev/null | head -1 || true)
  [[ -n $core ]] || { echo "the crash left no core file in $PWD" >&2; exit 1; }
  "$gdb" -batch -ex 'bt 2' ./data-plane "$core" >backtrace.txt 2>&1 || {
    echo "gdb couldn't open the core:" >&2
    cat backtrace.txt >&2
    exit 1
  }
  grep -Eq '^#0 .* sum_bytes \(bytes=0x0, len=[0-9]+\) at native/sum_bytes\.c:[0-9]+' backtrace.txt &&
    grep -Eq '^#1 .* klog::drill::on_frame .* at src/drill\.rs:[0-9]+' backtrace.txt || {
    echo "the backtrace doesn't name the C line under the drill:" >&2
    cat backtrace.txt >&2
    exit 1
  }
  echo "core $core: $(grep -m1 '^#0' backtrace.txt | sed 's/^#0 *0x[0-9a-f]* in //')"
)

if [[ "${2:-}" == --extended || "${SWITCHYARD_C06_EXTENDED:-0}" == 1 ]]; then
  : "${WIRE_PROFILE_OUT:?set WIRE_PROFILE_OUT to a new output directory}"
  python3 "$root/wire/profile_gate.py" "$rust_target/release/data-plane" "$work/slow" "$work/fast" "$WIRE_PROFILE_OUT"
fi
