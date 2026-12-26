"""Use the runtime from outside, like a user and like an attacker.

Usage: python3 battery.py RB PEER ROOTFS_SCRIPT WORK_DIRECTORY

It needs RB_CGROUP, as lab/scope.sh sets it. The first thing that's wrong ends it.
"""

import atexit
import hashlib
import os
import signal
import socket
import statistics
import subprocess
import sys
import tarfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from registry import TOKEN, Registry, digest, directory, entry, layer

RB, PEER, ROOTFS = sys.argv[1:4]
WORK = Path(sys.argv[4])
STORE = WORK / "store"
GROUPS = Path(os.environ["RB_CGROUP"])
PROGRAMS = ["sh", "cat", "grep", "head", "hostname", "id", "ls", "sleep", "stat", "true"]
ENV = os.environ | {"RB_STORE": str(STORE), "HOST_SECRET": "hunter2"}


def fail(why: str) -> None:
    sys.exit(f"gate: {why}")


def check(good: bool, why: str, seen: object = "") -> None:
    if not good:
        fail(f"{why}\n  seen: {seen}" if seen != "" else why)


def ok(what: str) -> None:
    print(f"ok  {what}", flush=True)


def rb(*args: str, **more) -> subprocess.CompletedProcess:
    return subprocess.run([RB, *args], env=ENV, capture_output=True, text=True, timeout=60, **more)


def sh(script: str, *options: str, image: str = "", **more) -> str:
    out = rb("run", *options, image or IMAGE, "sh", "-c", script, **more)
    check(out.returncode == 0, "a container failed", out)
    return out.stdout


def tree(root: Path) -> str:
    """One digest for every name, kind, mode and content below a directory."""
    whole = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        about = path.lstat()
        whole.update(f"{path.relative_to(root)} {about.st_mode:o}\n".encode())
        if path.is_symlink():
            whole.update(os.readlink(path).encode())
        elif path.is_file():
            whole.update(path.read_bytes())
    return whole.hexdigest()


def until(done, why: str, seconds: float = 5) -> None:
    deadline = time.monotonic() + seconds
    while not done():
        check(time.monotonic() < deadline, why)
        time.sleep(0.02)


def free_port() -> int:
    with socket.create_server(("127.0.0.1", 0)) as s:
        return s.getsockname()[1]


def talk(port: int, message: bytes) -> bytes:
    """Sends it, and returns everything that comes back."""
    with socket.create_connection(("127.0.0.1", port), timeout=10) as s, ThreadPoolExecutor() as pool:
        def send():
            s.sendall(message)
            s.shutdown(socket.SHUT_WR)
        sending = pool.submit(send)
        answer = b"".join(iter(lambda: s.recv(1 << 16), b""))
        sending.result()
        return answer


def groups() -> list[str]:
    return [g.name for g in GROUPS.glob("box-*")]


def helpers() -> list[str]:
    """Processes that serve one of our containers. Ours have the store in their environment."""
    found = []
    for process in Path("/proc").glob("[0-9]*"):
        try:
            line = (process / "cmdline").read_bytes().replace(b"\0", b" ").decode()
            if (b"RB_STORE=" + str(STORE).encode()) in (process / "environ").read_bytes():
                found.append(line)
        except OSError:
            pass  # not ours, or gone
    return found


# ---- The images

registry = Registry()
IMAGE = f"{registry.host}/gate/app:v1"
base = WORK / "base"
subprocess.run([ROOTFS, base, *PROGRAMS, PEER], check=True)

START = b"""#!/bin/sh
[ $# -eq 0 ] || exec "$@"
# Process 1 has to say what a signal means to it.
trap 'echo goodbye; exit 0' TERM
echo "$GREETING from $(pwd)"
peer serve 0.0.0.0:80 &
wait
"""
LONG = "app/" + "/".join(["a-name-that-is-too-long-for-an-old-archive"] * 5)
layers = [
    layer([directory("app"), directory("app/old"),
           entry("app/version", b"one\n"), entry("app/gone", b"delete me\n"),
           entry("app/old/first", b"1\n"), entry(LONG, b"long\n")], root=base),
    # The first layer with something to replace, to remove, and to start again.
    layer([entry("app/version", b"two\n"), entry("app/.wh.gone"),
           entry("app/old/.wh..wh..opq"), entry("app/old/second", b"2\n")]),
    layer([entry("app/version", b"three\n"), entry("app/start", START, mode=0o755),
           entry("app/as-owner", b"", mode=0o4755),
           entry("app/etc", kind=tarfile.SYMTYPE, link="/etc")]),
]
CONFIG = {"Env": ["GREETING=hello"], "Entrypoint": ["/app/start"], "WorkingDir": "/app"}
DIGEST = registry.add("v1", layers, CONFIG)

victim = WORK / "victim"
victim.mkdir()
(victim / "diary").write_text("dear diary\n")
up = "../" * 40
inside = str(victim)[1:]
HOSTILE = {
    # tag: what's wrong, what it has to say, and the image
    "climbs": ("a path full of ..", ".. in it",
               [layer([entry(f"{up}{inside}/planted", b"x")])]),
    "link": ("a link to a directory of yours, and a file through it", "",
             [layer([entry("out", kind=tarfile.SYMTYPE, link=str(victim)), entry("out/planted", b"x")])]),
    "hard": ("a second name for a file of yours", "",
             [layer([entry("mine", kind=tarfile.LNKTYPE, link=f"/{inside}/diary"), entry("mine", b"x")])]),
    "bomb": ("a file of a terabyte", "unpacks to more than",
             [layer([entry("big", b"x" * 512, claims=1 << 40)])]),
}
for tag, (_, _, hostile) in HOSTILE.items():
    registry.add(tag, hostile)
HOSTILE["spoiled"] = ("one bit flipped on the way", "wanted sha256:", [])
registry.add("spoiled", [layer([entry("a", os.urandom(4096))])], spoil=True)
HOSTILE["swapped"] = ("another layer than the config promises", "wanted sha256:", [])
registry.add("swapped", [layer([entry("a", b"good")])], lie=layer([entry("a", b"bad")]))

# ---- Pull

biggest = max(registry.blobs, key=lambda d: len(registry.blobs[d]))
registry.cut.add(biggest)
before = time.monotonic()
out = rb("pull", IMAGE)
took = time.monotonic() - before
check(out.returncode == 0, "the image doesn't arrive", out.stderr)
check(out.stderr.split()[-1] == DIGEST, "it reports another digest than the registry's", out.stderr)
paths = [Path(line) for line in out.stdout.split()]
check([p.name for p in paths] == [digest(plain)[7:] for plain in layers], "the wrong layers", paths)
ok(f"pulled {len(layers)} layers by digest, in {took:.1f} s")

asked = [(path, headers) for who, path, headers in registry.log if who == "warehouse"]
check(all(TOKEN not in str(headers) for _, headers in asked),
      "the token went to a host that it isn't for")
tries = [headers.get("Range") for path, headers in asked if path[1:] == biggest]
check(len(tries) == 2 and tries[1] == f"bytes={len(registry.blobs[biggest]) // 2}-",
      "a download that broke off didn't go on where it stopped", tries)
ok("kept the token to itself, and went on after a broken download")

untouched = tree(victim)
for tag, (what, reason, _) in HOSTILE.items():
    finished = {p.name for p in (STORE / "layers").iterdir() if p.suffix != ".part"}
    out = rb("pull", f"{registry.host}/gate/app:{tag}")
    check(out.returncode == 1 and reason in out.stderr, f"not refused: {what}", out)
    now = {p.name for p in (STORE / "layers").iterdir() if p.suffix != ".part"}
    check(now == finished, f"refused, and kept all the same: {what}", now - finished)
    check(tree(victim) == untouched, f"it reached a file of yours: {what}", sorted(victim.iterdir()))
ok(f"refused {len(HOSTILE)} hostile images, and none reached a file outside")

registry.close()  # from here on, there's only what we have

# ---- Run

STARTED = {tag: tree(p) for tag, p in zip("abc", paths)}
seen = sh(f"""cat version; ls gone 2> /dev/null; ls old; cat {LONG.removeprefix("app/")}
    stat -c %a as-owner; ls -a . | grep wh; echo $GREETING $(pwd)""")
check(seen == "three\nsecond\nlong\n755\nhello /app\n", "the layers don't add up", repr(seen))
ok("stacked the layers: replaced, removed, started again, and no program that runs as you")


def careful(number: int) -> str:
    return sh(f"cat version; echo {number} > version; rm start; sleep 0.2; cat version")


with ThreadPoolExecutor(8) as pool:
    seen = list(pool.map(careful, range(8)))
check(seen == [f"three\n{n}\n" for n in range(8)], "containers see each other's changes", seen)
check({tag: tree(p) for tag, p in zip("abc", paths)} == STARTED, "a container changed the image")
ok("ran 8 at once from the same layers, each with changes of its own")

seen = sh("echo $$ $(id -u) $(hostname); ls /sys/class/net; echo ${HOST_SECRET:-none}; "
          "grep -E '^(CapEff|NoNewPrivs|Seccomp):' /proc/self/status; "
          "cat /proc/keys /proc/interrupts; ls -d /proc/[0-9]* | wc -l".replace("wc -l", "grep -c ."))
lines = seen.split("\n")
check(lines[:3] == ["1 0 box", "lo", "none"], "it isn't in a world of its own", seen)
check([l.split()[1] for l in lines[3:6]] == [f"{0x4fb:016x}", "1", "2"], "it has powers left", seen)
check(int(lines[6]) <= 4, "it sees processes that aren't its own", seen)
mounts = [line.split()[4] for line in sh("cat /proc/self/mountinfo").splitlines()]
check(mounts.count("/") == 1, "the old root is still there, under the new one", mounts)
ok("found itself alone, with 8 powers out of 41")

handle = os.open(victim, os.O_RDONLY)
seen = sh(f"cat /proc/self/fd/{handle}/diary; echo x > /proc/self/fd/{handle}/planted; "
          f"cat {victim}/diary; true", pass_fds=[handle])
os.close(handle)
check(seen == "", "it read a file of yours", seen)
check(tree(victim) == untouched, "it wrote to a directory of yours", sorted(victim.iterdir()))
shared = WORK / "shared"
shared.mkdir()
(shared / "note").write_text("shared\n")
# The image has a link by that name, and it leads to /etc. Whose?
seen = sh("cat /etc/note; echo x > /etc/new; ls /etc", "--volume", f"{shared}:/app/etc:ro")
check(seen == "shared\nnote\n", "a read-only volume isn't where it should be, or isn't read-only", seen)
check(os.listdir(shared) == ["note"], "it wrote to a read-only volume", os.listdir(shared))
ok("couldn't use a file that you left open, or write to a read-only volume")

out = rb("run", "--memory", "32M", IMAGE, "sh", "-c", "head -c 100M /dev/zero | head -c -90M > /dev/null; echo still here")
check(out.stdout == "", "half of the container went on without the other half", out)
check(out.returncode == 137 and "more than its 32 MB" in out.stderr, "the memory limit didn't hold", out)
many = "for i in 1 2 3 4 5 6 7 8; do sleep 1 & done"
out = rb("run", "--pids", "5", "--usage", IMAGE, "sh", "-c", many)
check("Cannot fork" in out.stderr and "1 forks refused" in out.stderr, "the process limit didn't hold", out)
ok("stopped at its limits, and said which one it was")

# ---- Serve


class Server:
    def __init__(self) -> None:
        self.port = free_port()
        self.rb = subprocess.Popen(
            [RB, "run", "--read-only", "--memory", "64M", "--pids", "32",
             "--publish", f"{self.port}:80", IMAGE],
            env=ENV, stdout=subprocess.PIPE, text=True)
        atexit.register(self.rb.kill)  # whatever goes wrong below, it doesn't stay
        said = [self.rb.stdout.readline(), self.rb.stdout.readline()]
        check(said == ["hello from /app\n", "ready\n"], "the server didn't start", said)


server = Server()
message = os.urandom(1 << 20)
with ThreadPoolExecutor(4) as pool:
    answers = list(pool.map(lambda _: talk(server.port, message), range(8)))
check(all(a == b"10.0.2.100\n" + message + b"end\n" for a in answers),
      "what came back isn't what was sent", [len(a) for a in answers])
try:
    socket.create_connection(("127.0.0.2", server.port), timeout=2).close()
    fail("the port is open on every address of this machine")
except OSError:
    pass
ok("answered 8 clients with 1 MB each, on a port for this machine only")

with socket.create_server(("127.0.0.1", 0)) as private:
    private.settimeout(0.1)
    # In the background: if it does get through, it waits for an answer that never comes.
    sh(f"peer ask 10.0.2.2:{private.getsockname()[1]} & sleep 1", "--network")
    try:
        private.accept()
        fail("a container reached a server that's private to this machine")
    except TimeoutError:
        pass
ok("didn't reach what listens on 127.0.0.1 here")

before = time.monotonic()
server.rb.send_signal(signal.SIGTERM)
rest = server.rb.communicate(timeout=20)[0]
check((server.rb.returncode, rest) == (0, "goodbye\n"), "it didn't end well", (server.rb.returncode, rest))
check(time.monotonic() - before < 5, "it had to be killed")
until(lambda: not helpers(), "a helper outlived its container")
check(not groups(), "a cgroup is left", groups())
ok("said goodbye when it was asked to stop")

server = Server()
check(len(helpers()) > 1, "the check for helpers sees none, so it proves nothing", helpers())
server.rb.kill()
server.rb.wait()
until(lambda: not helpers(), "rb was killed, and something of it lives on")
# The container ends a moment after its rb. Until then, nobody can remove its group.
until(lambda: all("populated 0" in (GROUPS / g / "cgroup.events").read_text() for g in groups()),
      "rb was killed, and its container lives on")
sh("true")  # the next start cleans up after it
check(not groups(), "a killed rb left a cgroup, and the next one didn't remove it", groups())
left = [p.name for p in (STORE / "containers").iterdir()]
check(not left, "a killed rb left files, and the next one didn't remove them", left)
ok("left nothing behind, not even when rb was killed")

check(tree(victim) == untouched, "a file of yours has changed", sorted(victim.iterdir()))
check({tag: tree(p) for tag, p in zip("abc", paths)} == STARTED, "the image has changed")


def start_time(*options: str) -> float:
    before = time.monotonic()
    check(rb("run", *options, IMAGE, "true").returncode == 0, "true failed")
    return 1000 * (time.monotonic() - before)


alone, connected = (statistics.median(start_time(*o) for _ in range(20)) for o in ([], ["--network"]))
print(f"a container starts and ends in {alone:.0f} ms, and with a network in {connected:.0f} ms")
