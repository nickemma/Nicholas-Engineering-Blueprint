#!/usr/bin/env bash
# shellcheck disable=SC2016  # commands are quoted on purpose: they run inside the capture shell
# Core 07 review lab: the pull request applied, reviewed and reproduced, then the review gate
# against the pull request as written, a reference fix, and four partial fixes. Captured on a
# Linux host like the rest of this module's evidence.
#
#   bash capture-review.sh MODULE PATCH DRIVE_PY VARIANTS OUT
#
# MODULE is the module as lessons 01-10 leave it (replayed), PATCH the pull request, DRIVE_PY the
# lab's drive.py, VARIANTS a folder with one subfolder of changed files per fix, OUT where the
# captures go. The fixes are not published: the lab has no solution, so only their gate output is
# kept.
set -u
module=$1 patch=$2 drive=$3 variants=$4 out=$5
blueprint=$(cd "$(dirname "$0")/../../.." && pwd -P)
W=$(mktemp -d)/switchyard-metad
mkdir -p "$W" "$out"
cp -r "$module/." "$W/"
rm -rf "$W/klog/target"
export blueprint W
cap() {
  local name=$1
  shift
  { echo "\$ $*"; timeout 300 bash -c "cd $W; $*" 2>&1; echo "[exit $?]"; } > "$out/$name.txt"
}
# The learner commits the finished module, then saves the patch (step 1) and drive.py (step 2).
(cd "$W" && git init -q -b main && git add -A && git -c user.name="Ada Lovelace" -c user.email=ada@example.com commit -qm "Core 07 finished")
cp "$patch" "$W/pr-17.patch"

# 1. Apply the pull request, and its checks pass.
cap r01-apply 'git switch -c pr-17 && git apply --check pr-17.patch && git apply pr-17.patch && rm pr-17.patch && git status --short'
cap r02-test 'cargo fmt --manifest-path klog/Cargo.toml --check && cargo clippy --quiet --manifest-path klog/Cargo.toml --all-targets -- -D warnings && cargo test --quiet --manifest-path klog/Cargo.toml --lib snapshot && cargo build --quiet --manifest-path klog/Cargo.toml --target-dir klog/target --bin metad-wal && test -z "$(gofmt -l .)" && go vet ./... && METAD_WAL_WRITER="$PWD/klog/target/debug/metad-wal" go test -race -count=1 ./internal/wal'

# 2. Reproduce, in a scratch data directory.
cp "$drive" "$W/drive.py"
setup='w=$W/klog/target/debug/metad-wal; d=$W/drive.py; mkdir -p /tmp/snap && cd /tmp/snap && rm -rf peer.klog* saved && '
cap r03-state "${setup}"'python3 $d $w peer.klog save 1 120 snapshot save 121 150 && mkdir saved && cp peer.klog peer.klog.snap saved/ && wc -c peer.klog*'
again='w=$W/klog/target/debug/metad-wal; d=$W/drive.py; cd /tmp/snap && rm -f peer.klog* && cp saved/* . && '
cap r04-kill "${again}"'strace -f -o /dev/null -e trace=rename -e inject=rename:signal=SIGKILL python3 $d $w peer.klog snapshot; ls peer.klog*; python3 $d $w peer.klog'
cap r05-trace "${again}"'strace -f -yy -o trace.txt -e trace=openat,fsync,rename,unlink,ftruncate python3 $d $w peer.klog snapshot && grep -E "peer\.klog|fsync\([0-9]+</tmp/snap>" trace.txt | sed -E "s/^[0-9]+ +//"'
cap r06-cut "${again}"'python3 $d $w peer.klog snapshot elect 151 155 && cp saved/peer.klog.snap . && python3 $d $w peer.klog'
cap r07-flip "${again}"'python3 $d $w peer.klog && wc -c peer.klog.snap && dd if=peer.klog.snap bs=1 skip=9056 count=24 status=none; echo; printf g | dd of=peer.klog.snap bs=1 seek=9071 conv=notrunc status=none && dd if=peer.klog.snap bs=1 skip=9056 count=24 status=none; echo; python3 $d $w peer.klog'
cap r08-cut-entries "${again}"'python3 $d $w peer.klog snapshot save 151 155 && cp saved/peer.klog.snap . && python3 $d $w peer.klog'

# 3. The review gate: the pull request as written, the reference fix, and partial fixes.
gaterun() {
  local name=$1 v=$2 d
  d=$(mktemp -d)/switchyard-metad
  mkdir -p "$d"; cp -r "$W/." "$d/"
  rm -rf "$d/klog/target"
  [ -n "$v" ] && cp -r "$variants/$v/." "$d/"
  { echo "\$ bash \"\$blueprint/2-core/07-distributed-systems-fundamentals/gate/review-lab.sh\" \"\$PWD\"   # $name"
    (cd "$d" && timeout 900 bash "$blueprint/2-core/07-distributed-systems-fundamentals/gate/review-lab.sh" "$d" 2>&1)
    echo "[exit $?]"; } | sed "s#$d#~/switchyard-metad#g" > "$out/gate-$name.txt"
}
gaterun pr ""
gaterun fixed fix
for v in rename dirsync checksum epoch; do gaterun "$v" "$v"; done
echo "captures done"
