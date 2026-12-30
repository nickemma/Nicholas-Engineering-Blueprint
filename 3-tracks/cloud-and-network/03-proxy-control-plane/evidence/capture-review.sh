#!/usr/bin/env bash
# shellcheck disable=SC2016  # commands are quoted on purpose: they run inside the capture shell
# Cloud and Network 03 review lab: the pull request applied, reviewed and reproduced, then the
# review gate against the pull request as written, a reference fix, and five partial fixes.
# Captured on a Linux host like the rest of this module's evidence.
#
#   bash capture-review.sh MODULE PATCH TENANTS_PY VARIANTS OUT
#
# MODULE is the workspace as lessons 01-08 leave it (replayed), PATCH the pull request,
# TENANTS_PY the lab's tenants.py, VARIANTS a folder with one subfolder of changed files per fix,
# OUT where the captures go. The fixes are not published: the lab has no solution, so only their
# gate output is kept. The reproductions use ports 7100-7102 on 127.0.0.1.
set -u
module=$1 patch=$2 tenants=$3 variants=$4 out=$5
blueprint=$(cd "$(dirname "$0")/../../../.." && pwd -P)
lab=3-tracks/cloud-and-network/03-proxy-control-plane
W=$(mktemp -d)/edge
mkdir -p "$W" "$out"
cp -r "$module/." "$W/"
rm -rf "$W/target"
export blueprint W
cap() {
  local name=$1
  shift
  { echo "\$ $*"; timeout 300 bash -c "cd $W; $*" 2>&1; echo "[exit $?]"; } > "$out/$name.txt"
}
# The learner commits the finished workspace, then saves the patch (step 1) and tenants.py (step 2).
(cd "$W" && printf 'target/\n__pycache__/\nbench/edge-bench\n' > .gitignore && git init -q -b main && git add -A && git -c user.name="Ada Lovelace" -c user.email=ada@example.com commit -qm "Part 03 finished")
cp "$patch" "$W/pr-31.patch"

# 1. Apply the pull request, and its checks pass.
cap r01-apply 'git switch -c pr-31 && git apply --check pr-31.patch && git apply pr-31.patch && rm pr-31.patch && git status --short'
cap r02-test 'cargo fmt --check && cargo clippy --quiet --locked --target-dir target --all-targets -- -D warnings && cargo test --quiet --locked --target-dir target tenants && cargo build --quiet --locked --target-dir target'

# 2. Reproduce, against a fresh proxy and two origins each time.
cp "$tenants" "$W/tenants.py"
up='rm -rf /tmp/edge-review; mkdir -m 700 /tmp/edge-review; python3 tenants.py origins 127.0.0.1:7101 127.0.0.1:7102 > /dev/null & o=$!; target/debug/switchyard-edge managed 127.0.0.1:7100 127.0.0.1:7101 127.0.0.1:7102 /tmp/edge-review/admin.sock > /dev/null 2> /tmp/edge-review/proxy.err & proxy=$!; trap "kill $o $proxy; wait" EXIT; S=/tmp/edge-review/tenants.sock; P=127.0.0.1:7100; sleep 1; '
cap r03-bad "${up}"'python3 tenants.py send $S 1:even && sleep 1 && python3 tenants.py routes $P && python3 tenants.py send $S '"'"'2:odd!25000'"'"' && sleep 1 && python3 tenants.py routes $P && cat /tmp/edge-review/proxy.err'
cap r04-stale "${up}"'python3 tenants.py send $S 3:even && sleep 1 && python3 tenants.py send $S 2:odd && sleep 1 && python3 tenants.py routes $P && cat /tmp/edge-review/proxy.err'
cap r05-latency "${up}"'python3 tenants.py send $S 1:even && sleep 1 && python3 tenants.py latency $P 3; python3 tenants.py send $S 2-31:alt --every 0.1 & s=$!; sleep 0.2; python3 tenants.py latency $P 3; wait $s'
# top's USER column would print the capturing account's name: keep only the PID, CPU and thread name.
r06=$(cat <<'EOF'
python3 tenants.py send $S 1:even && sleep 1; python3 tenants.py send $S 2-31:alt --every 0.1 > /dev/null & s=$!; sleep 1; top -H -b -w 100 -n 2 -d 1 -p $proxy | awk '/^top -/ {n++} n == 2 && ($1 == "PID" || $1 ~ /^[0-9]+$/) {printf "%-8s %6s  %s\n", $1, $9, $12}' | head -5; wait $s
EOF
)
cap r06-threads "${up}${r06}"
cap r07-memory "${up}"'python3 tenants.py send $S 1:even && sleep 1 && grep VmRSS /proc/$proxy/status && python3 tenants.py send $S 100-195:alt --conns 8 && grep VmRSS /proc/$proxy/status && for i in 1 2 3 4 5 6; do sleep 5; grep VmRSS /proc/$proxy/status; done && awk "/ applied/ { if (\$3 < last) n++; last = \$3 } END { print n + 0, \"tables applied after a newer one\" }" /tmp/edge-review/proxy.err'
cap r08-ack "${up}"'python3 tenants.py send $S 1:even && python3 tenants.py send $S '"'"'2:odd!1'"'"'; echo "send exited $?"; sleep 1; cat /tmp/edge-review/proxy.err'

# 3. The review gate: the pull request as written, the reference fix, and partial fixes.
gaterun() {
  local name=$1 v=$2 d
  d=$(mktemp -d)/edge
  mkdir -p "$d"; cp -r "$W/." "$d/"
  rm -rf "$d/target"
  [ -n "$v" ] && cp -r "$variants/$v/." "$d/"
  { echo "\$ bash \"\$BLUEPRINT_ROOT/$lab/gate/review-lab.sh\" \"\$PWD\"   # $name"
    (cd "$d" && timeout 900 bash "$blueprint/$lab/gate/review-lab.sh" "$d" 2>&1)
    echo "[exit $?]"; } | sed "s#$d#~/edge#g" > "$out/gate-$name.txt"
}
gaterun pr ""
gaterun fixed fix
for v in skip stale lock runtime queue; do gaterun "$v" "$v"; done
echo "captures done"
