#!/usr/bin/env bash
# Checks the kernels of this module without a GPU. Run it from your lab directory, or
# pass the directory.
#
# It runs your kernels on the CPU against double references, under ThreadSanitizer and
# AddressSanitizer, reads the machine code that the T4 would run, and looks for a
# prediction for every step of the session. Then it plants six bugs in copies of your
# kernels, and each one has to be caught.
set -euo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}"
fail() { echo "gate: $*" >&2; exit 1; }
for file in matmul_naive matmul_tiled matmul_registers matmul_ahead matmul_half softmax; do
    [[ -f csrc/$file.cuh ]] || fail "there's no csrc/$file.cuh in $PWD"
done
nv=$PWD/.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
[[ -x $nv/nvcc ]] || fail "there's no compiler in .cuda-tools: see lesson 00"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
seed=${GATE_SEED:-$RANDOM}

compile() { # SOURCES OUTPUT FLAGS...
    local csrc=$1 out=$2
    shift 2
    g++ -std=c++20 -Wall -Wextra -Wno-unknown-pragmas -pthread "$@" -I"$gate" -I"$csrc" -o "$out" "$gate/check.cpp"
}
machine_code() { # SOURCES OUTPUT: what ptxas says, and the disassembly
    "$nv/nvcc" -I"$1" -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o "$2.cubin" "$gate/kernels.cu" 2>&1 | c++filt > "$2.log"
    "$nv/nvdisasm" -c "$2.cubin" | c++filt > "$2.sass"
    python3 "$gate/code.py" "$2.log" "$2.sass"
}
plain=(-O2 -march=native)
# setarch -R below: without it, ThreadSanitizer sometimes refuses to start.
threads=(-O1 -g -fsanitize=thread)
addresses=(-O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined)
# Runs every group of checks, a few at a time, and prints their answers in order.
groups=(naive tiled registers ahead half softmax)
all() { # PROGRAM
    local program=$1 result=0
    printf '%s\n' "${groups[@]}" | xargs -P 3 -I{} sh -c 'setarch -R "$0" "$1" {} > "$0.{}.txt" 2>&1 || exit 1' "$program" "$seed" || result=1
    for group in "${groups[@]}"; do cat "$program.$group.txt"; done > "$program.txt"
    return $result
}

compile csrc "$work/plain" "${plain[@]}" & a=$!
compile csrc "$work/threads" "${threads[@]}" & b=$!
compile csrc "$work/addresses" "${addresses[@]}" & c=$!
for job in $a $b $c; do wait "$job" || fail "your kernels don't compile"; done

echo "== your kernels, with data from seed $seed"
all "$work/plain" & a=$!
all "$work/threads" & b=$!
all "$work/addresses" & c=$!
machine_code csrc "$work/code" > "$work/code.txt" 2>&1 & d=$!
wait $a || { cat "$work/plain.txt" >&2; fail "a kernel gives a wrong answer (GATE_SEED=$seed repeats it)"; }
cat "$work/plain.txt"
wait $b || { grep -m1 -A12 WARNING "$work/threads.txt" >&2; fail "ThreadSanitizer found a race"; }
echo "PASS  no data race, says ThreadSanitizer"
wait $c || { grep -m1 -A12 -E 'ERROR|runtime error' "$work/addresses.txt" >&2; fail "a kernel leaves its arrays"; }
echo "PASS  no access outside the arrays, says AddressSanitizer"

echo "== the T4's machine code"
wait $d || { cat "$work/code.txt" >&2; fail "the machine code isn't what the lessons built"; }
cat "$work/code.txt"

echo "== predictions"
./tools/gpu-session.sh --dry-run > "$work/dry.txt" 2>&1 || { cat "$work/dry.txt" >&2; fail "the session's dry run fails"; }
echo "PASS  every step of the T4 session has a prediction"

echo "== planted bugs"
plant() { # LABEL FILE OLD NEW: a copy with the last OLD replaced
    cp -R csrc "$work/$1"
    python3 - "$work/$1/$2" "$3" "$4" <<'PY' || fail "'$1' needs the lesson's code in $2: $3"
import sys
path, old, new = sys.argv[1:]
before, found, after = open(path).read().rpartition(old)
open(path, "w").write(before + new + after)
sys.exit(not found)
PY
}
caught() { # LABEL WANTED-EXIT WANTED-TEXT COMMAND...
    local label=$1 exit=$2 text=$3 result=0
    shift 3
    "$@" > "$work/$label.txt" 2>&1 || result=$?
    [[ $result != 0 && ( $exit = any || $result = "$exit" ) ]] && grep -qE -- "$text" "$work/$label.txt" ||
        { tail -20 "$work/$label.txt" >&2; fail "nobody noticed '$label' (exit $result)"; }
    echo "caught: ${label//-/ }: $(grep -oE -m1 -- "$text" "$work/$label.txt")"
}
wrong() { # LABEL GROUP TEXT
    compile "$work/$1" "$work/$1.bin" "${plain[@]}" -w && caught "$1" 42 "$3" "$work/$1.bin" "$seed" "$2"
}
plant no-second-barrier matmul_registers.cuh '__syncthreads();' ''
plant no-shift softmax.cuh 'expf(in[i] - top) / sum' 'expf(in[i]) / sum'
sed -i 's/expf(in\[i\] - top)/expf(in[i])/' "$work/no-shift/softmax.cuh"
plant the-largest-starts-at-0 softmax.cuh 'over_block(top, -INFINITY, Max())' 'over_block(top, 0.f, Max())'
plant sums-in-half matmul_half.cuh 'float s[HR] = {};' '__half s[HR] = {};'
plant one-tile-too-many matmul_ahead.cuh 'step + y + i < n && col + j < n ? from_b' 'col + j < n ? from_b'
plant loads-left-to-the-compiler matmul_ahead.cuh 'const volatile float' 'const float'
jobs=()
(compile "$work/no-second-barrier" "$work/race" "${threads[@]}"
 caught no-second-barrier any 'data race' env TSAN_OPTIONS=halt_on_error=1 setarch -R "$work/race" "$seed" registers) & jobs+=($!)
wrong no-shift softmax 'softmax, scores to 1000' & jobs+=($!)
wrong the-largest-starts-at-0 softmax 'softmax, scores near -5000' & jobs+=($!)
wrong sums-in-half half 'matmul_half<FloatSums>, n = [0-9]+' & jobs+=($!)
(compile "$work/one-tile-too-many" "$work/outside" "${addresses[@]}"
 caught one-tile-too-many any 'heap-buffer-overflow' setarch -R "$work/outside" "$seed" ahead) & jobs+=($!)
caught loads-left-to-the-compiler 42 'ahead: every load .* [0-9]+ of [0-9]+' machine_code "$work/loads-left-to-the-compiler" "$work/late" & jobs+=($!)
for job in "${jobs[@]}"; do wait "$job"; done
echo "kernel gate: pass"
