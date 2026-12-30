#!/usr/bin/env bash
# Reservation engine capstone gate. Run it from the learner workspace, or
# pass the workspace as the first argument.
#
#   run.sh [workspace [all|replay|recovery|disrupt|bench|controls]]
#
# Kafka: the disrupt and bench checks start apache/kafka:4.1.0 in Docker,
# unless DISRUPT_BROKERS names a broker. RES_EVIDENCE_DIR keeps the output.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [[ ! -f "$here/../lab/verify.py" ]]; then
    export BLUEPRINT_ROOT
    BLUEPRINT_ROOT=$(cd "$here/../../../.." && pwd)
fi
cd "${1:-.}"
mode=${2:-all}
case "$mode" in
    all|replay|recovery|disrupt|bench|controls) ;;
    *) echo 'usage: run.sh [workspace [all|replay|recovery|disrupt|bench|controls]]' >&2; exit 2 ;;
esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
evidence=${RES_EVIDENCE_DIR:-"$work/evidence"}
mkdir -p "$evidence"
evidence=$(cd "$evidence" && pwd)
bin="$work/bin"

target_of() {
    cargo metadata --manifest-path "$1/Cargo.toml" --locked --no-deps --format-version 1 |
        python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])'
}

echo "== build and test"
cargo fmt --manifest-path inventory/Cargo.toml --check
cargo clippy --locked --quiet --manifest-path inventory/Cargo.toml --all-targets -- -D warnings
cargo test --locked --quiet --manifest-path inventory/Cargo.toml
for profile in dev release; do
    cargo build --locked --quiet --profile "$profile" --manifest-path inventory/Cargo.toml --bin inv
    cargo build --locked --quiet --profile "$profile" --manifest-path klog/Cargo.toml --bin metad-wal
done
inv_target=$(target_of inventory)
wal_target=$(target_of klog)
test -z "$(gofmt -l cmd internal)"
go vet ./...
INV_BIN="$inv_target/debug/inv" METAD_WAL_WRITER="$wal_target/debug/metad-wal" go test -race -count=1 ./...
go build -race -buildvcs=false -o "$bin/metad" ./cmd/metad
go build -buildvcs=false -o "$bin/metad-release" ./cmd/metad
go build -buildvcs=false -o "$bin/" ./cmd/resctl ./cmd/paysim ./cmd/resload ./cmd/disrupt ./cmd/resbench ./cmd/schedule
"$bin/schedule" gen 7 1 >"$work/day.csv"
export RESCTL="$bin/resctl" PAYSIM="$bin/paysim" RESLOAD="$bin/resload" DISRUPT="$bin/disrupt" RESBENCH="$bin/resbench"

# lab MODE [METAD] [debug|release] [FILE]: one lab run, kept as evidence in
# FILE.txt (MODE.txt by default).
lab() {
    local name=$1 metad=${2:-"$bin/metad"} profile=${3:-debug} out="$evidence/${4:-$1}.txt"
    python3 -B lab/reservations.py "$name" "$metad" "$wal_target/$profile/metad-wal" \
        "$inv_target/$profile/inv" "$work/day.csv" >"$out" 2>&1 || {
        tail -n 40 "$out" >&2
        return 1
    }
    grep -v -E '^(applied|checkpoint|compacted|fetched|installed|restored|recovered|listening|elected) peer' \
        "$out" | grep -v -E '^20[0-9]{2}/' || true
}

# overlay NAME [FILE OLD NEW]...: a Go build overlay with each OLD replaced
# by NEW. The lesson's code must contain OLD exactly once.
overlay() {
    python3 - "$work" "$@" <<'PY'
import json, sys
from pathlib import Path
work, name, *edits = sys.argv[1:]
files = {}
for i in range(0, len(edits), 3):
    path, old, new = str(Path(edits[i]).resolve()), edits[i + 1], edits[i + 2]
    code = files.get(path) or Path(path).read_text()
    if code.count(old) != 1:
        sys.exit(f"gate: expected the lesson's code in {path}: {old!r}")
    files[path] = code.replace(old, new, 1)
replace = {}
for n, (path, code) in enumerate(files.items()):
    out = Path(work) / f"{name}-{n}-{Path(path).name}"
    out.write_text(code)
    replace[path] = str(out)
(Path(work) / f"{name}.json").write_text(json.dumps({"Replace": replace}))
PY
}
# expect_fail LABEL MESSAGE COMMAND...: the control must fail, saying MESSAGE.
expect_fail() {
    local label=$1 message=$2
    shift 2
    if "$@" >"$work/out.txt" 2>&1; then
        tail -n 40 "$work/out.txt" >&2
        echo "gate: the '$label' control passed; it must fail" >&2
        exit 1
    fi
    if ! grep -q -F -- "$message" "$work/out.txt"; then
        tail -n 40 "$work/out.txt" >&2
        echo "gate: the '$label' control failed without: $message" >&2
        exit 1
    fi
    echo "negative control: $label -> $message" | tee -a "$evidence/controls.txt"
}
vtest() { # OVERLAY PACKAGE TEST
    INV_BIN="$inv_target/debug/inv" go test -count=1 -overlay "$work/$1.json" -run "^$3\$" "./internal/$2"
}

recovery() {
    echo "== recovery"
    for name in replicate checkpoints payments chaos minority; do lab "$name"; done
}

disrupt() {
    echo "== disruption service"
    lab disrupt
}

bench() {
    echo "== benchmarks (no race detector, release Rust)"
    lab bench "$bin/metad-release" release
}

controls() {
    echo "== negative controls"
    : >"$evidence/controls.txt"

    overlay clock internal/resv/machine.go $'\t"sync"\n' $'\t"sync"\n\t"time"\n' \
        internal/resv/machine.go \
        $'\tm.now = max(m.now, at) // a new leader\'s clock can be behind the old one\'s' \
        $'\tm.now = time.Now().UnixMilli() // BROKEN: this peer\'s own clock'
    expect_fail "wall clock in apply" "two replicas applied the same log and disagree" \
        vtest clock resv TestReplicasAgree

    overlay restore internal/resv/checkpoint.go \
        $'\tdir := Dir(root, man.Index)\n\tif err := Verify(dir, man); err != nil {\n\t\treturn err\n\t}\n' \
        $'\tdir := Dir(root, man.Index) // BROKEN: no Verify\n'
    expect_fail "restore without verify" "a corrupted checkpoint was restored" \
        vtest restore resv TestCheckpointRestores

    overlay settle internal/metad/res_api.go '!requestID.MatchString(req.ID) || req.Outcome != "" ||' \
        '!requestID.MatchString(req.ID) ||'
    expect_fail "client settles its own payment" "accepted true, want false" \
        vtest settle metad TestClientsCannotSettlePayments

    overlay token internal/metad/ops.go \
        '!found || r.opsToken == "" || subtle.ConstantTimeCompare([]byte(given), []byte(r.opsToken)) != 1' \
        '!found && r.opsToken == "" && subtle.ConstantTimeCompare([]byte(given), []byte(r.opsToken)) != 1'
    expect_fail "ops without the token" "want 403" vtest token metad TestOpsNeedsTheToken

    overlay seatcheck internal/orders/service.go \
        $'\t\t\tif err == nil && out.Result != "held" {\n\t\t\t\terr = fmt.Errorf("rebook onto %s: %s", seg.Leg, out.Reason)\n\t\t\t}\n' \
        $'\t\t\t// BROKEN: a refused hold is ignored\n'
    expect_fail "rebook without a seat check" "want a refusal for C" \
        vtest seatcheck orders TestRebookIsAllOrNothing

    overlay suffix internal/raft/stable.go \
        $'\tif save.From != 0 && index >= save.From && index <= save.From+len(save.Entries) {' \
        $'\tif false { // BROKEN: one change per save'
    expect_fail "one change per save" "invalid persisted suffix" vtest suffix raft TestSeveralChangesShareOneSave

    rm -rf "$work/inv"
    mkdir -p "$work/inv"
    cp -R inventory/Cargo.toml inventory/Cargo.lock inventory/src "$work/inv/"
    python3 - "$work/inv/src/state.rs" <<'PY'
import sys
path = sys.argv[1]
code = open(path).read()
old = """        for (&id, hold) in &inv.holds {
            if hold.status == Status::Active {
                inv.due.insert((hold.deadline, id));
            }
        }
"""
if code.count(old) != 1:
    sys.exit(f"gate: expected the lesson's code in {path}")
open(path, "w").write(code.replace(old, "", 1))
PY
    expect_fail "restore forgets the expiry index" "seed 1" env CARGO_TARGET_DIR="$work/vt" \
        cargo test --offline --locked --quiet --manifest-path "$work/inv/Cargo.toml" a_restored_checkpoint

    overlay majority internal/raft/commit.go $'\tindex := matches[(len(matches)-1)/2]' \
        $'\tindex := matches[len(matches)-1] // BROKEN: the leader alone is a majority'
    go build -race -buildvcs=false -overlay "$work/majority.json" -o "$bin/metad-majority" ./cmd/metad
    expect_fail "leader alone is a majority" "the cut-off peer acknowledged a write" lab minority "$bin/metad-majority" debug control-majority

    overlay sideeffect internal/metad/runtime.go $'\treturn r.res.Apply(entry.Index, entry.Command.At, req)\n' \
        $'\treply, err := r.res.Apply(entry.Index, entry.Command.At, req)\n\tif err == nil && req.Kind == "pay" {\n\t\tr.chargeNow(req.Order) // BROKEN: runs on every peer, and again on replay\n\t}\n\treturn reply, err\n' \
        internal/metad/payments.go $'// EnablePayments makes' \
        $'func (r *Runtime) chargeNow(order string) {\n\tclient := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {\n\t\treturn (&net.Dialer{}).DialContext(ctx, "unix", r.payments)\n\t}}}\n\tif p, ok := r.res.Payment(order); ok && r.payments != "" {\n\t\tgo r.callProvider(client, "/charge", map[string]any{"key": p.Key, "amount": p.Amount})\n\t}\n}\n\n// EnablePayments makes'
    go build -race -buildvcs=false -overlay "$work/sideeffect.json" -o "$bin/metad-sideeffect" ./cmd/metad
    expect_fail "side effect in apply" "charged by peers" lab payments "$bin/metad-sideeffect" debug control-sideeffect

    overlay groupcommit internal/metad/runtime.go $'\t\tfor range 256 {' $'\t\tfor range 0 { // BROKEN: no group commit'
    go build -buildvcs=false -overlay "$work/groupcommit.json" -o "$bin/metad-nogroup" ./cmd/metad
    lab groupcommit "$bin/metad-release" release
    expect_fail "no group commit" "32 clients shared too few saves" lab groupcommit "$bin/metad-nogroup" release control-groupcommit

    overlay offset internal/disrupt/stream.go \
        $'\tif err := handle(attempt, record); err != nil {\n\t\treturn fmt.Errorf("partition %d offset %d: %w", record.Partition, record.Offset, err)\n\t}\n\tif err := client.CommitRecords(attempt, record); err != nil {\n\t\treturn fmt.Errorf("commit offset for partition %d: %w", record.Partition, err)\n\t}\n' \
        $'\tif err := client.CommitRecords(attempt, record); err != nil { // BROKEN: committed first\n\t\treturn fmt.Errorf("commit offset for partition %d: %w", record.Partition, err)\n\t}\n\tif err := handle(attempt, record); err != nil {\n\t\treturn fmt.Errorf("partition %d offset %d: %w", record.Partition, record.Offset, err)\n\t}\n'
    go build -buildvcs=false -overlay "$work/offset.json" -o "$bin/disrupt-early" ./cmd/disrupt
    DISRUPT="$bin/disrupt-early"
    expect_fail "offset committed before handling" "stranded orders have a flight with room" \
        lab disrupt "$bin/metad" debug control-offset
    DISRUPT="$bin/disrupt"
}

case "$mode" in
    recovery) recovery ;;
    disrupt) disrupt ;;
    bench) bench ;;
    controls) controls ;;
    replay) recovery; disrupt; controls ;;
    all) recovery; disrupt; controls; bench ;;
esac
echo "gate: $mode passed"
