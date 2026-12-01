#!/usr/bin/env bash
# Checker for "Extend what you built" in Foundations 03 (optional practice).
#
#   bash gate/extend.sh ~/blueprint/gofromzero            # everything
#   bash gate/extend.sh ~/blueprint/gofromzero tasks      # only the task engine
#   bash gate/extend.sh ~/blueprint/gofromzero loganalyse # only the analyser
#
# It runs YOUR binaries with the commands from exercises.md and compares what
# they print and how they exit. It contains no solution. At the end it runs the
# module's gate, because an extension must not break what you built before.
# Exits 0 when every check passes, 1 otherwise. Works on Linux and macOS (bash 3.2).

set -u

dir=${1:-}
only=${2:-all}
here=$(cd "$(dirname "$0")" && pwd -P)
failed=0
pass() { echo "PASS  $1"; }
fail() {
  echo "FAIL  $1"
  while IFS= read -r l; do echo "      $l"; done <<< "$2"
  failed=1
}

if [ -z "$dir" ] || [ ! -f "$dir/go.mod" ]; then
  echo "usage: bash gate/extend.sh FOLDER [tasks|loganalyse]   (FOLDER is your Go module)"
  exit 1
fi
dir=$(cd "$dir" && pwd -P)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# ---------------------------------------------------------------- tasks
# step EXPECTED_EXIT EXPECTED_STDOUT ARGS...: run tasks in the test folder, compare.
step() {
  local want_code=$1 want_out=$2 got code
  shift 2
  got=$(cd "$work/t" && "$work/tasks" "$@" 2>"$work/stderr")
  code=$?
  if [ "$code" != "$want_code" ] || [ "$got" != "$want_out" ]; then
    fail "tasks $*" "want exit $want_code and:
$want_out
got exit $code and:
$got
stderr: $(cat "$work/stderr")"
    return 1
  fi
  if [ "$want_code" != 0 ] && [ ! -s "$work/stderr" ]; then
    fail "tasks $*" "exited $code but printed no reason on standard error"
    return 1
  fi
}

# unchanged ARGS...: a failing command must leave tasks.json exactly as it was.
unchanged() {
  cp "$work/t/tasks.json" "$work/before.json"
  (cd "$work/t" && "$work/tasks" "$@" >/dev/null 2>&1)
  if ! cmp -s "$work/before.json" "$work/t/tasks.json"; then
    fail "tasks $* leaves the file alone" "it failed, but tasks.json changed"
    return 1
  fi
}

if [ "$only" = all ] || [ "$only" = tasks ]; then
  if ! out=$(cd "$dir" && go build -o "$work/tasks" ./cmd/tasks 2>&1); then
    fail "cmd/tasks builds" "$out"
  else
    mkdir -p "$work/t"
    ok=1
    step 0 "added 1: write the gate" add "write the gate" || ok=0
    step 0 "added 2: test it both ways" add "test it both ways" || ok=0
    step 0 "added 3: read the logs" add "read the logs" || ok=0
    step 0 "done 1: write the gate" "done" 1 || ok=0
    step 0 "2 [ ] test it both ways" get 2 || ok=0
    step 0 "1 [x] write the gate" get 1 || ok=0
    [ "$ok" = 1 ] && pass "tasks get: one task, in the same form as list"

    ok=1
    step 0 "updated 2: test it three ways" update 2 "test it three ways" || ok=0
    step 0 "2 [ ] test it three ways" get 2 || ok=0
    step 0 "updated 1: write the gate again" update 1 "write the gate again" || ok=0
    step 0 "1 [x] write the gate again" get 1 || ok=0
    [ "$ok" = 1 ] && pass "tasks update: new title saved, done state kept"

    ok=1
    step 0 "deleted 2: test it three ways" delete 2 || ok=0
    step 0 "1 [x] write the gate again
3 [ ] read the logs" list || ok=0
    [ "$ok" = 1 ] && pass "tasks delete: removed for good, the others untouched and not renumbered"

    ok=1
    step 1 "" get 2 || ok=0
    step 1 "" delete 2 || ok=0
    step 1 "" update 9 "anything" || ok=0
    step 2 "" get abc || ok=0
    step 2 "" delete || ok=0
    step 2 "" update 1 || ok=0
    step 2 "" update 1 "" || ok=0
    step 2 "" get 1 2 || ok=0
    [ "$ok" = 1 ] && pass "tasks: unknown IDs exit 1, wrong usage exits 2, each with a reason"

    ok=1
    unchanged delete 2 || ok=0
    unchanged update 9 "anything" || ok=0
    unchanged update 1 "" || ok=0
    unchanged get abc || ok=0
    [ "$ok" = 1 ] && pass "tasks: a failed command leaves tasks.json exactly as it was"

    ok=1
    step 0 "added 1: elsewhere" -file other.json add "elsewhere" || ok=0
    step 0 "deleted 1: elsewhere" -file other.json delete 1 || ok=0
    step 0 "no tasks" -file other.json list || ok=0
    step 0 "1 [x] write the gate again
3 [ ] read the logs" list || ok=0
    [ "$ok" = 1 ] && pass "tasks: -file works with the new commands, and only touches that file"
  fi
fi

# ---------------------------------------------------------------- loganalyse
# The same rules as lesson 11's gen.awk, 200,000 lines.
if [ "$only" = all ] || [ "$only" = loganalyse ]; then
  if ! out=$(cd "$dir" && go build -o "$work/loganalyse" ./cmd/loganalyse 2>&1); then
    fail "cmd/loganalyse builds" "$out"
  else
    awk -v n=200000 'BEGIN {
      for (i = 1; i <= n; i++) {
        if (i % 9973 == 0) { print "oops, not json"; continue }
        s = (i % 50 == 0) ? 500 : (i % 7 == 0) ? 404 : 200
        if (i % 10007 == 0) { printf "{\"ts\":\"2026-11-18T09:00:00Z\",\"status\":%d,\"path\":\"/p%d\"}\n", s, i % 13; continue }
        printf "{\"ts\":\"2026-11-18T09:00:00Z\",\"status\":%d,\"path\":\"/p%d\",\"ms\":%d}\n", s, i % 13, (i * 37) % 997
      }
    }' > "$work/mid.log"

    # report FLAGS: the output up to (not including) the malformed lines.
    report() {
      # shellcheck disable=SC2086 # FLAGS is a list of flags, split on purpose
      "$work/loganalyse" $1 "$work/mid.log" 2>&1 | sed '/^malformed lines:/,$d'
    }
    # expect NAME FLAGS WANT: compare, with 1, 2 and 8 workers.
    expect() {
      local name=$1 flags=$2 want=$3 w got
      for w in 1 2 8; do
        got=$(report "-workers $w $flags")
        if [ "$got" != "$want" ]; then
          fail "$name (loganalyse -workers $w $flags)" "want:
$want
got:
$got"
          return 1
        fi
      done
      pass "$name, the same with 1, 2 and 8 workers"
    }

    expect "loganalyse -min-status 500: only failing requests counted" "-min-status 500" "lines: 200000
malformed: 39
matched: 4000
status 500: 4000
slowest: 996 ms /p6 (line 45350)"

    expect "loganalyse -top 5: busiest paths, ties in alphabetical order" "-top 5" "lines: 200000
malformed: 39
status 200: 167965
status 404: 27996
status 500: 4000
slowest: 996 ms /p4 (line 485)
top paths:
  15383 /p3
  15383 /p5
  15382 /p0
  15382 /p2
  15382 /p6"

    expect "loganalyse -min-status 404 -top 2: both together" "-min-status 404 -top 2" "lines: 200000
malformed: 39
matched: 31996
status 404: 27996
status 500: 4000
slowest: 996 ms /p1 (line 4473)
top paths:
  2462 /p11
  2462 /p3"

    got=$(report "-top 100" | sed -n '/^top paths:/,$p' | sed 1d | wc -l | tr -d ' ')
    if [ "$got" = 13 ]; then
      pass "loganalyse -top 100: all 13 paths, no more"
    else
      fail "loganalyse -top 100: all 13 paths, no more" "listed $got paths"
    fi

    got=$(report "")
    if echo "$got" | grep -q '^matched:\|^top paths:'; then
      fail "loganalyse with no new flags prints what it printed before" "$got"
    else
      pass "loganalyse with no new flags prints what it printed before"
    fi

    ok=1
    for flags in "-min-status 42" "-min-status 700" "-top -1"; do
      # shellcheck disable=SC2086
      "$work/loganalyse" $flags "$work/mid.log" >"$work/out" 2>"$work/stderr"
      code=$?
      if [ "$code" != 2 ] || [ ! -s "$work/stderr" ] || [ -s "$work/out" ]; then
        fail "loganalyse $flags" "want exit 2, a reason on standard error and nothing on standard output; got exit $code"
        ok=0
      fi
    done
    [ "$ok" = 1 ] && pass "loganalyse: a bad -min-status or -top exits 2 with a reason"
  fi
fi

# ---------------------------------------------------------------- the module's gate
if out=$(bash "$here/run.sh" "$dir" 2>&1); then
  pass "the module's gate still passes"
else
  fail "the module's gate still passes" "$(echo "$out" | grep -A6 '^FAIL' | head -30)"
fi

if [ "$failed" -eq 0 ]; then
  echo "Extensions done."
else
  echo "Not yet: fix the FAIL lines above and run it again."
fi
exit "$failed"
