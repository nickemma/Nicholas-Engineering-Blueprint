#!/usr/bin/env bash
# Container runtime gate. Run from the learner workspace, or pass it.
set -euo pipefail

gate=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
[[ -x lab/scope.sh && -f runbox/Cargo.toml ]] || fail "no lab/scope.sh and runbox/ in $PWD"
command -v slirp4netns >/dev/null || fail "slirp4netns is missing: see lesson 00"
# All of it needs a part of the cgroup tree. So it starts again, inside one. Even if your shell has
# one already: the containers in there are yours, and would look like leftovers.
[ -n "${GATE_SCOPE:-}" ] || exec env -u RB_CGROUP GATE_SCOPE=1 lab/scope.sh bash "$gate/run.sh" "$PWD"

echo "== runbox (Rust)"
manifest=runbox/Cargo.toml
cargo fmt --manifest-path $manifest --check
cargo clippy --locked --quiet --manifest-path $manifest --all-targets -- -D warnings
cargo test --locked --quiet --manifest-path $manifest
cargo build --locked --quiet --manifest-path $manifest
target=$(cargo metadata --manifest-path $manifest --locked --no-deps --format-version 1 |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])')

# On the same disk as the tests, because not every file system can hold overlayfs layers.
mkdir -p "$target/gate"
work=$(mktemp -d "$target/gate/work.XXXXXX")
# Overlayfs leaves a directory that not even its owner may open.
trap 'chmod -R u+rwX "$work"; rm -rf "$work"' EXIT

echo "== a made-up image, from a registry on this machine"
python3 -B "$gate/battery.py" "$target/debug/rb" "$target/debug/peer" "$PWD/lab/rootfs.sh" "$work"

# Each negative control copies the sources, makes one change, and requires a named test to fail
# with a named message. They share a build directory that stays, so only the first run is slow.
plant() { # file old new
    rm -rf "$work/copy"
    mkdir "$work/copy" "$work/copy/runbox"
    cp -R lab "$work/copy/"
    cp -R runbox/Cargo.toml runbox/Cargo.lock runbox/src runbox/tests "$work/copy/runbox/"
    python3 - "$work/copy/runbox/src/$1" "$2" "$3" <<'PY'
import sys
path, old, new = sys.argv[1:]
code = open(path).read()
if code.count(old) != 1:
    sys.exit(f"gate: expected the lesson's code in {path}: {old!r}")
open(path, "w").write(code.replace(old, new, 1))
PY
}
expect_fail() { # label message test-program test
    if CARGO_TARGET_DIR="$target/gate/build" CARGO_PROFILE_DEV_DEBUG=0 \
        timeout 300 cargo test --offline --locked --quiet \
        --manifest-path "$work/copy/runbox/Cargo.toml" --test "$3" "$4" >"$work/out" 2>&1; then
        cat "$work/out" >&2
        fail "the $1 control passed; it must fail"
    fi
    if ! grep -qF -- "$2" "$work/out"; then
        cat "$work/out" >&2
        fail "the $1 control failed without: $2"
    fi
    echo "negative control: $1 -> $2"
}

echo "== negative controls"
plant start.rs 'Step::ResetSignals => sys::reset_signals(),' \
    'Step::ResetSignals => {
                std::hint::black_box(vec![1]);
                sys::reset_signals()
            }'
expect_fail "memory in the child" "left: 99" start nothing_is_allocated

plant root.rs '    steps.push(Step::LeaveOldRoot);
' ''
expect_fail "old root kept" "no_mount_of_ours_is_left" root no_mount_of_ours

plant limit.rs '            group.set("memory.oom.group", 1)?;
' ''
expect_fail "half a container killed" "still here" limit too_much_memory

plant sys.rs 'libc::RESOLVE_IN_ROOT | libc::RESOLVE_NO_MAGICLINKS' 'libc::RESOLVE_NO_MAGICLINKS'
expect_fail "links followed outside" "a_link_leads_nowhere_outside" unpack a_link_leads

plant store.rs '        verify(id, &plain.digest())?;
' ''
expect_fail "layer not compared" "a_layer_must_be" pull a_layer_must_be

plant stack.rs 'lower.iter().rev().copied()' 'lower.iter().copied()'
expect_fail "layers upside down" "case 0" stack layers_mean

plant net.rs 'SocketAddr::from((Ipv4Addr::LOCALHOST, port))' 'SocketAddr::from((Ipv4Addr::UNSPECIFIED, port))'
expect_fail "port open to everybody" "it_is_published_for_this_machine_only" net it_is_published

plant lock.rs 'jump(BPF_JEQ, PROCESSOR, 1, 0),' 'jump(BPF_JEQ, PROCESSOR, 1, 1),'
expect_fail "any kind of processor" "a 32-bit call" lock every_number

plant start.rs '        Step::Shut,
        Step::Hostname' '        Step::Hostname'
expect_fail "open files handed on" "the secret leaked in" escape the_callers

plant limit.rs '        sweep(parent);
' ''
expect_fail "dead groups kept" "the dead one's group is still there" limit the_group_of_a_killed

echo "runtime gate: pass"
