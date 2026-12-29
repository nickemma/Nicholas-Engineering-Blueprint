"""world.py LAB: plays the factory, the office and a low side that's been taken over, and watches what the two programs do."""
import contextlib
import json
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

lab = Path(sys.argv[1])
bad = []


def check(what, good, why=""):
    print(f"{'PASS' if good else 'FAIL'}  {what}{'' if good else ': ' + str(why)[:300]}")
    if not good:
        bad.append(what)


def free():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Office:
    """Keeps every text to which it has said ok."""

    def __init__(self, port):
        self.has, self.away = [], False
        self.server = socket.create_server(("127.0.0.1", port))
        threading.Thread(target=self.work, daemon=True).start()

    def work(self):
        while True:
            connection, _ = self.server.accept()
            with connection, contextlib.suppress(OSError):
                connection.settimeout(2)
                text = b""
                while not (text.endswith(b"\n") and b'"readings"' in text) and (some := connection.recv(65536)):
                    text += some
                if self.away:
                    connection.sendall(b"no\n")
                else:
                    connection.sendall(b"ok\n")
                    self.has.append((time.monotonic(), text.decode()))

    def lines(self):
        return [json.loads(line) for _, text in list(self.has) for line in text.splitlines()]


@contextlib.contextmanager
def guard(names, halves, every="0.5"):
    with tempfile.TemporaryDirectory() as dir:
        Path(dir, "list").write_text("".join(f"{name}\n" for name in names))
        ports = free(), free()
        run = {}
        with open(f"{dir}/log", "wb") as log:
            for half in halves:
                args = ["list", f"127.0.0.1:{ports[0]}", dir, every] if half == "high" else ["list", dir, f"127.0.0.1:{ports[1]}"]
                run[half] = subprocess.Popen([lab / "target/release" / half, *args], cwd=dir, stdout=log, stderr=log)
                time.sleep(0.3)
            try:
                yield Path(dir), ports, run
            finally:
                for process in run.values():
                    process.kill()
                    process.wait()


def factory(port):
    return socket.create_connection(("127.0.0.1", port), timeout=2)


def say(connection, **fields):
    connection.sendall((json.dumps({**fields, "at": int(time.time())}) + "\n").encode())


def until(what, seconds=8):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if what():
            return True
        time.sleep(0.05)
    return False


# 1. Alarms and readings, from one end to the other.
with guard(["press-01", "oven-02"], ["high", "low"], "1") as (dir, ports, run):
    office = Office(ports[1])
    machine = factory(ports[0])
    until(lambda: len(office.has) > 1)
    until(lambda: office.has[-1][0] > time.monotonic() - 0.1)  # a frame has just come, so the next one is a second away
    say(machine, machine="press-01", alarm="overheat")
    say(machine, machine="press-01", alarm="stopped")
    say(machine, machine="press-01", alarm="door")
    say(machine, machine="press-01", kind="pressure", value=71.4)
    say(machine, machine="oven-02", kind="alarm", value=1)
    got = lambda: [line for line in office.lines() if "alarm" in line or "value" in line]
    until(lambda: len(got()) >= 2)
    time.sleep(1.5)
    want = [("press-01", "pressure", 71.0), ("press-01", "alarm", "stopped")]
    have = [(line["machine"], line.get("kind", "alarm"), line.get("value", line.get("alarm"))) for line in got()]
    check("an alarm comes to the office, once, and the worst one counts", sorted(map(str, have)) == sorted(map(str, want)), have)
    counts = [(json.loads(text.splitlines()[-1])["readings"], len(text.splitlines()) - 1) for _, text in office.has]
    check("the last line of each frame counts the lines before it", all(a == b for a, b in counts), counts)

    # 2. The office says no for a while.
    office.away = True
    for value in range(100, 104):
        say(machine, machine="press-01", kind="pressure", value=value)
        time.sleep(1)
    say(machine, machine="oven-02", alarm="door")
    time.sleep(1.2)
    office.away = False
    ok = until(lambda: any(line.get("alarm") == "door" for line in office.lines()))
    values = list(dict.fromkeys(line["value"] for line in office.lines() if line.get("value", 0) >= 100))
    check("nothing is lost while the office says no, an alarm neither", ok and values == sorted(values) and len(values) >= 3 and values[-1] == 103, values)

# 3. What's on the wire, as the low side sees it.
with guard(["press-01", "oven-02"], ["high"]) as (dir, ports, run):
    def listen(seconds):
        pieces, end = [], time.monotonic() + seconds
        with open(dir / "wire", "rb", buffering=0) as wire, open(dir / "back", "wb", buffering=0) as back:
            while time.monotonic() < end:
                pieces.append(wire.read(4096))
                back.write(b"01")
        return pieces

    quiet = listen(2)
    machine = factory(ports[0])
    def busy():
        with contextlib.suppress(OSError):
            for i in range(200):
                say(machine, machine="oven-02", alarm=["door", "overheat", "stopped"][i % 3])
                say(machine, machine="press-01", kind="speed", value=50 * (i % 100))
                time.sleep(0.01)
    threading.Thread(target=busy, daemon=True).start()
    loud = listen(2)
    lengths = {len(piece) for piece in [*quiet, *loud][1:]}
    check("on the wire, a loud factory looks like a silent one", len(lengths) == 1 and abs(len(quiet) - len(loud)) <= 3 and len(quiet) >= 15, (sorted(lengths), len(quiet), len(loud)))

    # 4. It never answers, and it stops when the low side is strange.
    machine.settimeout(0.5)
    try:
        answer = machine.recv(1)
    except TimeoutError:
        answer = None
    check("the factory hears nothing", answer is None, answer)
    with open(dir / "back", "wb", buffering=0) as back:
        back.write(b"01\n")
    check("a strange answer stops the guard", until(lambda: run["high"].poll() is not None, 3) and run["high"].returncode != 0)

# 5. The longest list that it accepts.
def frame(count):
    with guard([f"machine-{i}" for i in range(count)], ["high"]) as (dir, ports, run):
        if run["high"].poll() is not None:
            return 0
        with open(dir / "wire", "rb", buffering=0) as wire:
            wire.read(1 << 16)  # what's there already, and then the next one alone
            return len(wire.read(1 << 16))
sizes = {count: frame(count) for count in (100, 200, 230, 260, 300, 400)}
check("a frame is never longer than 4,096 bytes, or the kernel may cut it", 0 < sizes[100] and all(size <= 4096 for size in sizes.values()), sizes)

# 6. Many connections.
with guard(["press-01"], ["high"]) as (dir, ports, run):
    lines = [factory(ports[0]) for _ in range(300)]
    time.sleep(0.5)
    threads = len(list(Path(f"/proc/{run['high'].pid}/task").iterdir()))
    check("300 connections don't make 300 threads", threads < 100, threads)
    for line in lines:
        line.close()
    def again():
        with contextlib.suppress(OSError), factory(ports[0]) as line:
            line.settimeout(0.3)
            try:
                return line.recv(1) != b""
            except TimeoutError:
                return True
    check("and when they're gone, there's room again", until(again))

sys.exit(bool(bad))
