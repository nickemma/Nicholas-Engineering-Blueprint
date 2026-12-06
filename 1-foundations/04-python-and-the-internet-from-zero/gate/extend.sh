#!/usr/bin/env bash
# Checker for "Extend what you built" in Foundations 04 (optional practice).
#
#   bash gate/extend.sh ~/blueprint/internet           # everything
#   bash gate/extend.sh ~/blueprint/internet echo      # only the echo server
#   bash gate/extend.sh ~/blueprint/internet measure   # only measure.py
#
# It runs YOUR echo server and YOUR measure.py with the commands from
# exercises.md and checks what they do over real connections. It contains no
# solution. measure.py is checked against a small echo server of the
# checker's own, which counts its connections. At the end it runs the
# module's gate, because an extension must not break what you built before.
# Exits 0 when every check passes, 1 otherwise. Works on Linux and macOS.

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

if [ -z "$dir" ] || [ ! -f "$dir/echo/go.mod" ] || [ ! -f "$dir/measure/measure.py" ]; then
  echo "usage: bash gate/extend.sh FOLDER [echo|measure]   (FOLDER holds echo/go.mod and measure/measure.py)"
  exit 1
fi
dir=$(cd "$dir" && pwd -P)
work=$(mktemp -d)
pids=""
# shellcheck disable=SC2317  # called by the trap
cleanup() {
  for p in $pids; do kill "$p" 2>/dev/null; done
  rm -rf "$work"
}
trap cleanup EXIT

cat > "$work/check.py" <<'PY'
import csv, math, os, re, socket, subprocess, sys, threading, time


def say(ok, name, detail=""):
    print(("PASS  " if ok else "FAIL  ") + name)
    if not ok:
        for line in detail.splitlines():
            print("      " + line)
    return ok


def dial(port):
    s = socket.create_connection(("127.0.0.1", port), timeout=3)
    return s, s.makefile("rb")


def hang_up(conn):
    """Close both the reader and the socket: the socket stays open while its reader is."""
    conn[1].close()
    conn[0].close()


def round_trip(conn, msg):
    s, r = conn
    s.sendall(msg + b"\n")
    return r.readline() == msg + b"\n"


def limit(port, n):
    """The echo server runs with -max-conns n."""
    ok = True
    held = []
    for i in range(n):
        c = dial(port)
        held.append(c)
        if not round_trip(c, b"client %d" % i):
            ok = say(False, f"-max-conns {n}: the first {n} clients are served", f"client {i} got no echo")
    if not ok:
        return False
    say(True, f"-max-conns {n}: the first {n} clients are served")

    start = time.monotonic()
    s, r = dial(port)
    try:
        first = r.readline()
        after = r.readline()
        waited = time.monotonic() - start
    except OSError as err:
        first, after, waited = repr(err).encode(), b"?", 0
    want = b"error: too many connections (%d)\n" % n
    ok &= say(first == want and after == b"",
              f"client {n + 1} gets '{want.decode().strip()}', then the end of the stream",
              f"got {first[:80]!r}, then {after[:40]!r}")
    ok &= say(waited < 2.5, f"client {n + 1} is turned away at once", f"it took {waited:.1f} s")
    hang_up((s, r))

    ok &= say(all(round_trip(c, b"still here") for c in held),
              "the clients already connected keep being served")

    hang_up(held[0])
    deadline = time.monotonic() + 3
    reused = False
    while time.monotonic() < deadline and not reused:
        try:
            c = dial(port)
            reused = round_trip(c, b"next")
            hang_up(c)
        except OSError:
            pass
        if not reused:
            time.sleep(0.05)
    ok &= say(reused, "when a client leaves, its slot goes to a new client")
    for c in held[1:]:
        hang_up(c)
    return ok


def server(portfile, countfile):
    """A line echo server that writes its port, and its connection count after each accept."""
    ln = socket.socket()
    ln.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    ln.bind(("127.0.0.1", 0))
    ln.listen(128)
    count = 0
    with open(countfile, "w") as f:
        f.write("0")
    with open(portfile + ".tmp", "w") as f:
        f.write(str(ln.getsockname()[1]))
    os.rename(portfile + ".tmp", portfile)

    def handle(s):
        with s, s.makefile("rb") as r:
            for line in r:
                s.sendall(line)

    while True:
        s, _ = ln.accept()
        count += 1
        with open(countfile, "w") as f:
            f.write(str(count))
        threading.Thread(target=handle, args=(s,), daemon=True).start()


def run(timeout, out, err, *cmd):
    with open(out, "w") as o, open(err, "w") as e:
        try:
            return subprocess.run(cmd, stdout=o, stderr=e, timeout=float(timeout)).returncode
        except subprocess.TimeoutExpired:
            e.write(f"\n(stopped after {timeout} s)\n")
            return 124


def rows(path):
    with open(path, newline="") as f:
        r = list(csv.reader(f))
    return [(int(a), int(b), int(c), float(d)) for a, b, c, d in r[1:]]


def nearest(values, p):
    v = sorted(values)
    return v[math.ceil(p / 100 * len(v)) - 1]


def bysize(outfile, csvfile):
    out = open(outfile).read()
    got = re.findall(r"^size (\d+): (\d+) requests, p50 ([0-9.]+) ms, p99 ([0-9.]+) ms$", out, re.M)
    groups = {}
    for _, _, size, lat in rows(csvfile):
        groups.setdefault(size, []).append(lat)
    want = [(str(s), str(len(v)), f"{nearest(v, 50):.3f}", f"{nearest(v, 99):.3f}")
            for s, v in sorted(groups.items())]
    return say(got == want, "--by-size: one line per size, smallest first, matching the CSV",
               "want:\n" + "\n".join(f"size {a}: {b} requests, p50 {c} ms, p99 {d} ms" for a, b, c, d in want)
               + "\ngot:\n" + ("\n".join(l for l in out.splitlines() if l.startswith("size")) or "(no size lines)"))


def compare(outfile, newcsv, oldcsv, shown):
    out = open(outfile).read()
    new = [r[3] for r in rows(newcsv)]
    old = [r[3] for r in rows(oldcsv)]
    want = [f"compared with {shown} ({len(old)} requests):"]
    for p in (50, 99):
        a, b = nearest(new, p), nearest(old, p)
        pct = "n/a" if b == 0 else f"{(a - b) / b * 100:+.1f}%"
        want.append(f"p{p} {a:.3f} ms, was {b:.3f} ms ({pct})")
    lines = out.splitlines()
    ok = all(w in lines for w in want)
    if ok:
        i = lines.index(want[0])
        ok = lines[i + 1:i + 3] == want[1:]
    return say(ok, "--compare: p50 and p99 against the earlier run, with the change in percent",
               "want these lines, in order:\n" + "\n".join(want) + "\ngot:\n" + out)


if __name__ == "__main__":
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == "limit":
        sys.exit(0 if limit(int(args[0]), int(args[1])) else 1)
    if cmd == "server":
        server(*args)
    if cmd == "run":
        sys.exit(run(*args))
    if cmd == "bysize":
        sys.exit(0 if bysize(*args) else 1)
    if cmd == "compare":
        sys.exit(0 if compare(*args) else 1)
PY
if ! pybin=$(cd "$work" && uv run --quiet --no-project --python 3.14 python -c 'import sys; print(sys.executable)' 2>&1); then
  echo "can't run Python 3.14 with uv: $pybin"
  exit 1
fi
py() { "$pybin" -I "$work/check.py" "$@"; }

# ---------------------------------------------------------------- echo server
if [ "$only" = all ] || [ "$only" = echo ]; then
  echo "== echo/"
  if ! out=$(cd "$dir/echo" && go build -o "$work/echo" . 2>&1); then
    fail "echo/ builds" "$out"
  else
    ok=1
    for bad in 0 -3; do
      py run 5 "$work/e.out" "$work/e.err" "$work/echo" -addr 127.0.0.1:0 -max-conns "$bad"
      code=$?
      # An unknown flag also exits 2, so the reason must come from the server itself.
      if [ "$code" != 2 ] || [ ! -s "$work/e.err" ] || grep -q listening "$work/e.out" ||
        grep -q 'flag provided but not defined' "$work/e.err"; then
        fail "echo -max-conns $bad" "want exit 2 and a reason on standard error, before listening; got exit $code
stdout: $(head -2 "$work/e.out")
stderr: $(head -2 "$work/e.err")"
        ok=0
      fi
    done
    [ "$ok" = 1 ] && pass "-max-conns below 1 is refused with exit 2, before listening"

    "$work/echo" -addr 127.0.0.1:0 -max-conns 2 > "$work/echo.out" 2> "$work/echo.err" &
    pids="$pids $!"
    port=""
    for _ in $(seq 50); do
      port=$(sed -n 's/^listening on 127\.0\.0\.1:\([0-9][0-9]*\)$/\1/p' "$work/echo.out")
      [ -n "$port" ] && break
      sleep 0.1
    done
    if [ -z "$port" ]; then
      fail "echo -max-conns 2 starts and prints 'listening on 127.0.0.1:PORT'" "stdout: $(head -3 "$work/echo.out")
stderr: $(head -3 "$work/echo.err")"
    else
      py limit "$port" 2 || failed=1
    fi
  fi
fi

# ---------------------------------------------------------------- measure.py
if [ "$only" = all ] || [ "$only" = measure ]; then
  echo "== measure/"
  m="$dir/measure"
  "$pybin" -I "$work/check.py" server "$work/port" "$work/count" &
  pids="$pids $!"
  for _ in $(seq 50); do [ -f "$work/port" ] && break; sleep 0.1; done
  sport=$(cat "$work/port" 2>/dev/null)
  measure() {
    (cd "$m" && py run 90 "$work/m.out" "$work/m.err" uv run --quiet measure.py --port "$sport" "$@")
    code=$?
  }

  measure --csv "$work/a.csv" --plot "$work/a.png" --by-size
  if [ "$code" != 0 ]; then
    fail "measure.py --by-size runs" "exit $code: $(tail -5 "$work/m.err")"
  else
    py bysize "$work/m.out" "$work/a.csv" || failed=1
  fi

  measure --csv "$work/b.csv" --plot "$work/b.png" --compare "$work/a.csv"
  if [ "$code" != 0 ]; then
    fail "measure.py --compare runs" "exit $code: $(tail -5 "$work/m.err")"
  else
    py compare "$work/m.out" "$work/b.csv" "$work/a.csv" "$work/a.csv" || failed=1
  fi

  measure --csv "$work/c.csv" --plot "$work/c.png"
  if [ "$code" = 0 ] && ! grep -q '^size \|^compared with' "$work/m.out"; then
    pass "with neither option, it prints what it printed before"
  else
    fail "with neither option, it prints what it printed before" "exit $code:
$(cat "$work/m.out")"
  fi

  printf 'request,connection,bytes,latency_ms\n0,0,16,0.100\n1,0,256,fast\n' > "$work/bad.csv"
  for file in "$work/missing.csv" "$work/bad.csv"; do
    before=$(cat "$work/count")
    measure --csv "$work/d.csv" --plot "$work/d.png" --compare "$file"
    after=$(cat "$work/count")
    name=$(basename "$file")
    if [ "$code" = 1 ] && grep -q "$name" "$work/m.err" && [ ! -s "$work/m.out" ] && [ "$before" = "$after" ] && [ ! -e "$work/d.csv" ]; then
      pass "--compare $name: exit 1 with a message naming the file, before connecting"
    else
      fail "--compare $name: exit 1 with a message naming the file, before connecting" "exit $code (want 1)
connections opened: $((after - before)) (want 0)
stdout: $(head -3 "$work/m.out")
stderr: $(tail -2 "$work/m.err")"
    fi
  done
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
