#!/usr/bin/env bash
# Gate for this module's review lab: the faster 16-bit kernel, reviewed and fixed.
#
#   bash "$blueprint/3-tracks/ml-systems/01-kernels-that-use-the-whole-gpu/gate/review-lab.sh" "$PWD"
#
# Run it from your lab directory, with the pull request applied and fixed, and your
# REVIEW.md at its top. It runs csrc/matmul_fast.cuh on the CPU at sizes and values that
# the pull request didn't try, reads the T4's machine code, and gives csrc/check_fast.cpp
# three broken kernels to catch. Then it runs the module's gate. It needs no GPU.
set -uo pipefail
gate=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "${1:-.}" || exit 2
failed=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; [[ -z ${2:-} ]] || sed 's/^/      /' <<< "$2"; failed=1; }
for file in csrc/matmul_fast.cuh csrc/check_fast.cpp; do
    [[ -f $file ]] || { echo "There's no $file in $PWD. Apply the pull request first (review-lab.md, step 1)."; exit 1; }
done
nv=$PWD/.cuda-tools/lib/python3.12/site-packages/nvidia/cu13/bin
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export GATE_SEED=${GATE_SEED:-$RANDOM}  # the module's gate uses the same one
seed=$GATE_SEED
echo "== the pull request, with data from seed $seed"
build() { # OUTPUT SOURCES SOURCE FLAGS...
    local out=$1 csrc=$2 source=$3
    shift 3
    g++ -std=c++20 -Wall -Wextra -Wno-unknown-pragmas -pthread -march=native "$@" -I"$gate" -I"$csrc" -o "$out" "$source"
}

# The lab's container has no Go, so the checker can also come from outside it.
checker=$PWD/build/check-review
if command -v go > /dev/null; then
    checker=$work/check-review
    (cd "$gate/../../../../review-labs/check-review" && go build -o "$checker" .) || { echo "the review checker didn't build"; exit 1; }
fi
if [[ -x $checker ]]; then
    "$checker" "$PWD" || failed=1
else
    fail "REVIEW.md has the right shape" "there's no build/check-review: build it as step 3 of review-lab.md says"
fi

# ---------------------------------------------------------------- the pull request's kernel
build "$work/drive" csrc "$gate/review/drive.cpp" -O2 & a=$!
build "$work/threads" csrc "$gate/review/drive.cpp" -O1 -g -fsanitize=thread & b=$!
build "$work/addresses" csrc "$gate/review/drive.cpp" -O1 -g -fsanitize=address & c=$!
for job in $a $b $c; do wait "$job" || { echo "csrc/matmul_fast.cuh doesn't compile"; exit 1; }; done

run() { # FILE LIMIT COMMAND...: its output, and "never finished" after LIMIT seconds
    local out=$1 limit=$2 result=0
    shift 2
    timeout "$limit" "$@" > "$out" 2>&1 || result=$?
    [[ $result != 124 ]] || echo "$*: never finished" | sed "s#$work/##" > "$out"
    return $result
}
sizes=() values=()
for n in 1 63 70 130; do run "$work/size-$n" 20 "$work/drive" "$seed" "$n" -0.5 0.5 & sizes+=("$n:$!"); done
for data in "128 -0.5 0.5" "64 0 1" "128 0 1" "192 0 1" "128 -10 10"; do
    # shellcheck disable=SC2086
    run "$work/values-${data// /_}" 20 "$work/drive" "$seed" $data & values+=("${data// /_}:$!")
done
run "$work/race" 60 env TSAN_OPTIONS=halt_on_error=1 setarch -R "$work/threads" "$seed" 192 -0.5 0.5 & race=$!
run "$work/outside" 60 setarch -R "$work/addresses" "$seed" 128 -0.5 0.5 & outside=$!

# A wrong result and a small error are different findings, so the sizes only look for the first.
wrong=""
for job in "${sizes[@]}"; do
    wait "${job#*:}" || { out=$(cat "$work/size-${job%%:*}"); grep -qE 'never|inf|nan|error [0-9.]+e(\+|-0[12])' <<< "$out" && wrong+="$out"$'\n'; }
done
[[ -z $wrong ]] && pass "every size works, not only multiples of 64" || fail "every size works, not only multiples of 64" "${wrong%$'\n'}"
wrong=""
for job in "${values[@]}"; do wait "${job#*:}" || wrong+="$(cat "$work/values-${job%%:*}")"$'\n'; done
[[ -z $wrong ]] && pass "the error is at most one rounding to half" || fail "the error is at most one rounding to half" "${wrong%$'\n'}"
wait $race; grep -q 'data race' "$work/race" && fail "no data race" "$(grep -m1 -A8 'data race' "$work/race")" || pass "no data race"
wait $outside; grep -q 'AddressSanitizer' "$work/outside" && fail "no access outside the arrays" "$(grep -m1 -A8 ERROR "$work/outside")" || pass "no access outside the arrays"

printf '#include "matmul_fast.cuh"\n' > "$work/fast.cu"
if "$nv/nvcc" -Icsrc -arch=sm_75 -O3 -std=c++20 -Xptxas -v -cubin -o "$work/fast.cubin" "$work/fast.cu" > "$work/fast.log" 2>&1; then
    "$nv/nvdisasm" -c "$work/fast.cubin" > "$work/fast.sass"
    if out=$(python3 "$gate/review/overlap.py" "$work/fast.log" "$work/fast.sass"); then
        pass "the block calculates while the next tiles travel"; echo "$out"
    else
        fail "the block calculates while the next tiles travel"; echo "$out"
    fi
else
    fail "nvcc compiles the kernel" "$(cat "$work/fast.log")"
fi

# ---------------------------------------------------------------- the pull request's check
check() { # LABEL SOURCES: 0 if the check is happy
    build "$work/$1" "$2" "$2/check_fast.cpp" -O2 -w > "$work/$1.txt" 2>&1 || return 2
    timeout 25 "$work/$1" > "$work/$1.txt" 2>&1
}
for bad in nan halves edges; do
    cp -R csrc "$work/src-$bad"
    cp "$gate/review/$bad.cuh" "$work/src-$bad/matmul_fast.cuh"
    check "bad-$bad" "$work/src-$bad" & eval "$bad=$!"
done
check own csrc && pass "check_fast passes your kernel" || fail "check_fast passes your kernel" "$(tail -5 "$work/own.txt")"
missed=""
wait "$nan" && missed+="a kernel that writes NaN into its last row"$'\n'
wait "$halves" && missed+="a kernel that adds up in half from the first product to the last"$'\n'
wait "$edges" && missed+="a kernel whose threads return early outside the matrix"$'\n'
[[ -z $missed ]] && pass "check_fast notices three broken kernels" || fail "check_fast notices three broken kernels" "it passes these:"$'\n'"${missed%$'\n'}"

echo
echo "== the module's gate, on the same code"
bash "$gate/run.sh" "$PWD" || failed=1
echo
if [[ $failed = 0 ]]; then echo "review lab passed"; else echo "review lab failed"; fi
exit $failed
