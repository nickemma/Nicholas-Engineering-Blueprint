#!/usr/bin/env python3
"""Checks a practical coding round from the outside, whatever language it's written in.

    python3 interviews/coding/check.py ROUND PROGRAM [ARGUMENT...]

ROUND is counter, limiter, pool, cache or alerts. PROGRAM is what you built, for example
./limiter. The checker adds the options that the round asks for. Python 3.12 or later, on
Linux or macOS, and nothing to install. It exits 0 if every check passes, and 1 if not.
"""

import collections
import contextlib
import datetime
import json
import os
import random
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

failed = 0


class Wrong(Exception):
    """What a check says when the program doesn't do what was asked."""


def check(name: str, test) -> None:
    global failed
    try:
        note = test()
    except (Wrong, OSError) as why:
        failed += 1
        print(f"FAIL  {name}")
        for line in str(why).splitlines() or [type(why).__name__]:
            print(f"      {line}")
    else:
        print(f"PASS  {name}" + (f" ({note})" if note else ""))
    sys.stdout.flush()


def want(ok: object, why: str) -> None:
    if not ok:
        raise Wrong(why)


# ------------------------------------------------------------------ programs that listen


class Server:
    """The program under test, listening on a free port."""

    def __init__(self, command: list[str], *options: object) -> None:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.log = tempfile.TemporaryFile()
        full = [*command, "-listen", f"127.0.0.1:{self.port}", *map(str, options)]
        self.process = subprocess.Popen(full, stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log)

    def __enter__(self) -> "Server":
        end = time.monotonic() + 5
        while time.monotonic() < end:
            if self.process.poll() is not None:
                break
            with contextlib.suppress(OSError):
                socket.create_connection(("127.0.0.1", self.port), 1).close()
                return self
            time.sleep(0.02)
        self.__exit__()
        self.log.seek(0)
        said = self.log.read().decode(errors="replace").strip()[-600:]
        raise Wrong(f"it doesn't listen on its -listen address after 5 s\n{said}")

    def __exit__(self, *_: object) -> None:
        self.process.kill()
        self.process.wait()

    def client(self) -> "Client":
        return Client(self.port)

    def memory(self) -> float:
        """Resident memory in MB."""
        out = subprocess.run(
            ["ps", "-o", "rss=", "-p", str(self.process.pid)], capture_output=True, text=True
        ).stdout.strip()
        want(out, "the program is gone")
        return int(out) / 1024


class Client:
    def __init__(self, port: int) -> None:
        self.socket = socket.create_connection(("127.0.0.1", port), 5)
        self.socket.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.socket.settimeout(5)
        self.answers = self.socket.makefile("rb")

    def send(self, text: str) -> None:
        self.socket.sendall(text.encode())

    def line(self) -> str:
        try:
            line = self.answers.readline()
        except TimeoutError:
            raise Wrong("no answer within 5 s") from None
        want(line.endswith(b"\n"), "the connection was closed instead of an answer")
        return line.decode(errors="replace").rstrip("\r\n")

    def ask(self, line: str) -> str:
        self.send(line + "\n")
        return self.line()

    def many(self, lines: list[str], batch: int = 500) -> list[str]:
        """Sends a batch of lines without waiting for each answer, and then reads the answers."""
        answers = []
        for i in range(0, len(lines), batch):
            part = lines[i : i + batch]
            self.send("".join(line + "\n" for line in part))
            answers += [self.line() for _ in part]
        return answers

    def close(self) -> None:
        self.answers.close()
        self.socket.close()


def together(n: int, work) -> list:
    """Runs work(0) to work(n-1) at the same time, and returns what they return."""
    results: list = [None] * n
    errors: list[Exception] = []
    ready = threading.Barrier(n)

    def run(i: int) -> None:
        try:
            ready.wait(10)
            results[i] = work(i)
        except Exception as why:
            errors.append(why)

    threads = [threading.Thread(target=run, args=(i,)) for i in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    if errors:
        raise errors[0] if isinstance(errors[0], (Wrong, OSError)) else Wrong(repr(errors[0]))
    return results


def others_go_on(server: Server, question: str) -> None:
    """One client says half a line and another says nothing. A third still gets its answers."""
    quiet, half = server.client(), server.client()
    half.send(question[:1])
    third = server.client()
    start = time.monotonic()
    for _ in range(20):
        third.ask(question)
    took = time.monotonic() - start
    want(took < 1, f"20 answers took {took:.1f} s while two other clients were silent")
    for c in (quiet, half, third):
        c.close()


# ------------------------------------------------------------------ counter, the worked round


def counter(command: list[str]) -> None:
    def counts() -> None:
        with Server(command) as s:
            c = s.client()
            got = [c.ask(k) for k in ("a", "a", "b", "a")]
            want(got == ["1", "2", "1", "3"], f"a, a, b, a should give 1, 2, 1, 3. It gave {', '.join(got)}")

    def nothing_lost() -> str:
        with Server(command) as s:
            together(20, lambda _: s.client().many(["k"] * 2000))
            got = s.client().ask("k")
            want(got == "40001", f"20 clients counted to 2,000 each. The next answer should be 40001, not {got}")
        return "20 clients, 40,000 lines"

    def silent() -> None:
        with Server(command) as s:
            others_go_on(s, "k")

    def long_line() -> None:
        with Server(command) as s:
            c = s.client()
            with contextlib.suppress(OSError):
                c.send("x" * 5000 + "\n")
                got = c.line()
                want(got.startswith("error"), f"a line of 5,000 bytes should give an error, not {got[:40]!r}")
            want(s.client().ask("k") == "1", "other clients should go on after that")

    check("counts each key", counts)
    check("no count is lost", nothing_lost)
    check("silent clients hold up nobody", silent)
    check("a line over 1 KiB is an error for that client only", long_line)


# ------------------------------------------------------------------ limiter


def limiter(command: list[str]) -> None:
    def wait_of(answer: str) -> float:
        m = re.fullmatch(r"wait (\d+)", answer)
        want(m, f"the answer should be `ok` or `wait MS`, not {answer!r}")
        return int(m[1]) / 1000

    def burst() -> None:
        with Server(command, "-rate", 5, "-burst", 10) as s:
            c = s.client()
            got = c.many(["k"] * 11)
            want(got[:10] == ["ok"] * 10, f"a new key may do 10 at once. The answers were {got}")
            ms = wait_of(got[10]) * 1000
            want(1 <= ms <= 200, f"at 5 per second the next one is at most 200 ms away, not {ms:.0f}")

    def told_time() -> None:
        with Server(command, "-rate", 5, "-burst", 1) as s:
            c = s.client()
            c.ask("k")
            for i in range(5):
                pause = wait_of(c.ask("k"))
                want(0 < pause <= 0.2, f"a wait of {pause * 1000:.0f} ms, and one token takes 200 ms")
                time.sleep(pause)
                got = c.ask("k")
                want(got == "ok", f"round {i + 1}: we waited as long as it said, and the answer was {got!r}")

    def fractions() -> str:
        # 20 a second, asked every 7 ms: whoever rounds the time down at each question gives too few.
        with Server(command, "-rate", 20, "-burst", 1) as s:
            c, ok, start = s.client(), 0, time.monotonic()
            while time.monotonic() - start < 3:
                ok += c.ask("k") == "ok"
                time.sleep(0.007)
            want(50 <= ok <= 62, f"3 s at 20 per second should allow about 57 to 61. It allowed {ok}")
        return f"{ok} in 3 s at 20 per second"

    def crowd() -> str:
        with Server(command, "-rate", 100, "-burst", 50) as s:
            clients = [s.client() for _ in range(50)]
            start = time.monotonic()

            def ask(i: int) -> int:
                ok = 0
                while time.monotonic() - start < 2:
                    ok += sum(a == "ok" for a in clients[i].many(["k"] * 10))
                return ok

            ok = sum(together(50, ask))
            most = 50 + 100 * (time.monotonic() - start)
            want(ok <= most + 1, f"50 clients with one key got {ok} in {time.monotonic() - start:.2f} s. At most {most:.0f} is right")
            want(ok >= 225, f"50 clients with one key got only {ok} in 2 s. About 250 is right")
        return f"{ok} allowed, at most {most:.0f}"

    def own_bucket() -> None:
        with Server(command, "-rate", 1, "-burst", 2) as s:
            c = s.client()
            c.many(["greedy"] * 50)
            got = c.many(["polite"] * 2)
            want(got == ["ok", "ok"], f"another key used up its own tokens, and `polite` got {got}")

    def full_again() -> None:
        with Server(command, "-rate", 50, "-burst", 5) as s:
            c = s.client()
            c.many(["k"] * 20)
            time.sleep(1)  # enough for 50 tokens, but a bucket holds 5
            ok = c.many(["k"] * 30).count("ok")
            want(5 <= ok <= 7, f"after a rest, a bucket of 5 allowed {ok} at once")

    def silent() -> None:
        with Server(command, "-rate", 1000, "-burst", 1000) as s:
            others_go_on(s, "k")

    def forgets() -> str:
        # A key that nobody has used for burst/rate seconds has a full bucket, like a new one.
        with Server(command, "-rate", 10, "-burst", 5) as s:
            sizes = []
            for wave in range(6):
                c = s.client()
                c.many([f"wave-{wave}-client-with-a-long-name-{i:07d}" for i in range(100_000)], 2000)
                c.close()
                sizes.append(s.memory())
                time.sleep(1.5)
            first, last = max(sizes[:2]), sizes[-1]
            want(
                last < 2 * first,
                f"memory after each 100,000 new keys: {', '.join(f'{m:.0f}' for m in sizes)} MB\n"
                "keys that nobody uses any more are still there",
            )
        return f"{first:.0f} MB after 200,000 keys, {last:.0f} MB after 600,000"

    check("a new key may use its whole burst", burst)
    check("whoever waits as long as told gets an ok", told_time)
    check("fractions of a token aren't lost", fractions)
    check("a bucket never holds more than its burst", full_again)
    check("keys don't share tokens", own_bucket)
    check("50 clients on one key get no more than the rate allows", crowd)
    check("silent clients hold up nobody", silent)
    check("unused keys don't pile up in memory", forgets)


# ------------------------------------------------------------------ pool


class Pool:
    def __init__(self, command: list[str], *options: object) -> None:
        full = [*command, *map(str, options)]
        self.process = subprocess.Popen(
            full, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
        )
        self.start = time.monotonic()
        self.results: list[tuple[float, dict]] = []
        self.odd: list[str] = []
        self.reader = threading.Thread(target=self._read)
        self.reader.start()

    def _read(self) -> None:
        for line in self.process.stdout:
            try:
                result = json.loads(line)
                if not isinstance(result, dict):
                    raise ValueError
                self.results.append((time.monotonic() - self.start, result))
            except ValueError:
                self.odd.append(line.decode(errors="replace").strip())

    def give(self, *jobs: object) -> None:
        text = "".join((j if isinstance(j, str) else json.dumps(j)) + "\n" for j in jobs)
        self.process.stdin.write(text.encode())
        self.process.stdin.flush()

    def end(self, limit: float) -> int:
        """Ends the input and waits for the program."""
        with contextlib.suppress(OSError):
            self.process.stdin.close()
        try:
            code = self.process.wait(limit)
        except subprocess.TimeoutExpired:
            raise Wrong(f"still running {limit} s after the end of its input") from None
        self.reader.join(2)
        want(not self.reader.is_alive(), "it ended, but something that it started still holds its output")
        want(not self.odd, f"not a JSON object: {self.odd[:1]}")
        return code

    def of(self, name: str) -> dict:
        found = [r for _, r in self.results if r.get("id") == name]
        want(len(found) == 1, f"job {name} was reported {len(found)} times")
        return found[0]

    def close(self) -> None:
        self.process.kill()
        self.process.wait()


def job(name: str, script: str) -> dict:
    return {"id": name, "run": ["sh", "-c", script]}


def alive(marker: str) -> list[str]:
    out = subprocess.run(["ps", "-axo", "pid=,args="], capture_output=True, text=True).stdout
    return [line for line in out.splitlines() if marker in line]


def pool(command: list[str]) -> None:
    def run(test, *options: object):
        def body():
            p = Pool(command, *options)
            try:
                return test(p)
            finally:
                p.close()

        return body

    def outcomes(p: Pool) -> None:
        p.give(job("good", "exit 0"), job("bad", "exit 3"), {"id": "ghost", "run": ["/no/such/program"]})
        code = p.end(5)
        for name, result, exit_code in (("good", "ok", 0), ("bad", "failed", 3), ("ghost", "failed", None)):
            r = p.of(name)
            want(r.get("result") == result, f"{name} should be {result}: {r}")
            want(exit_code is None or r.get("code") == exit_code, f"{name} ended with {exit_code}: {r}")
        want(code == 1, f"one job failed, so the exit code should be 1, not {code}")

    def all_good(p: Pool) -> None:
        p.give(*(job(f"j{i}", "exit 0") for i in range(20)))
        want((code := p.end(5)) == 0, f"every job was ok, so the exit code should be 0, not {code}")
        want(len(p.results) == 20, f"20 jobs, {len(p.results)} results")

    def width(p: Pool) -> str:
        with tempfile.TemporaryDirectory() as d:
            script = f'touch "{d}/$$"; ls "{d}" | wc -l; sleep 0.2; rm "{d}/$$"'
            peak = Path(d).parent / (Path(d).name + ".peak")
            script = script.replace("| wc -l", f'| wc -l >> "{peak}"')
            p.give(*(job(f"j{i}", script) for i in range(20)))
            p.end(10)
            took = p.results[-1][0]
            most = max(int(n) for n in peak.read_text().split())
            peak.unlink()
        want(most <= 4, f"with -workers 4, {most} jobs ran at the same time")
        want(took < 1.8, f"20 jobs of 0.2 s with 4 workers should take about 1 s, not {took:.1f}")
        return f"20 jobs of 0.2 s in {took:.1f} s"

    def as_they_end(p: Pool) -> None:
        p.give(job("slow", "sleep 1"), job("fast", "exit 0"))
        time.sleep(0.5)
        names = [r.get("id") for _, r in p.results]
        want(names == ["fast"], f"after half a second, `fast` should be on the output. There was {names}")
        p.end(5)

    def too_long(p: Pool) -> None:
        marker = str(random.randrange(10**6, 10**7))
        p.give(job("stuck", f"sleep 30.{marker} & wait"), job("quick", "exit 0"))
        code = p.end(5)
        r = p.of("stuck")
        want(r.get("result") == "timeout", f"it ran longer than -timeout: {r}")
        want(p.of("quick").get("result") == "ok", "the job beside it should be ok")
        want(code == 1, f"a timeout isn't ok, so the exit code should be 1, not {code}")
        time.sleep(0.1)
        want(not alive(marker), "the job's shell is dead, but the program that the shell started still runs")

    def malformed(p: Pool) -> None:
        p.give(job("a", "exit 0"), "{oops", '{"id": "no-run"}', "", job("b", "exit 0"))
        code = p.end(5)
        want(p.of("a").get("result") == p.of("b").get("result") == "ok", "the good lines should still run")
        bad = sorted(r.get("line", 0) for _, r in p.results if r.get("result") == "bad")
        want(bad == [2, 3, 4], f'lines 2, 3 and 4 are bad. {{"result":"bad","line":N}} came for {bad}')
        want(code == 1, f"there were bad lines, so the exit code should be 1, not {code}")

    def reads_slowly(p: Pool) -> str:
        line = (json.dumps({"id": "x", "run": ["sleep", "2"], "note": "y" * 900}) + "\n").encode()
        sent = 0
        out = p.process.stdin.fileno()
        os.set_blocking(out, False)
        end = time.monotonic() + 1
        while time.monotonic() < end:
            try:
                sent += os.write(out, line)
            except BlockingIOError:
                time.sleep(0.01)
        want(
            sent < 1 << 20,
            f"both workers were busy, and it read {sent >> 20} MB of jobs. It should stop reading",
        )
        return f"took {sent >> 10} KB and stopped"

    def interrupted(p: Pool) -> str:
        marker = str(random.randrange(10**6, 10**7))
        p.give(*(job(f"j{i}", f"sleep 20.{marker} & wait") for i in range(6)))
        time.sleep(0.6)
        want(len(alive(f"sleep 20.{marker}")) >= 2, "two jobs should be running by now")
        p.process.send_signal(signal.SIGINT)
        start = time.monotonic()
        try:  # its input is still open: it has to end without that
            code = p.process.wait(2)
        except subprocess.TimeoutExpired:
            raise Wrong("still running 2 s after Ctrl-C") from None
        took = time.monotonic() - start
        p.reader.join(2)
        results = collections.Counter(r.get("result") for _, r in p.results)
        want(code == 130, f"after Ctrl-C, the exit code should be 130, not {code}")
        ran = [r for _, r in p.results if r.get("id") in ("j0", "j1")]
        want(len(ran) == 2, f"two jobs were running, and {len(ran)} of them were reported")
        want(set(results) == {"cancelled"}, f"after Ctrl-C, every job is cancelled: {dict(results)}")
        time.sleep(0.1)
        want(not alive(marker), "it ended, and left jobs running")
        return f"{took:.2f} s"

    check("says how each job ended", run(outcomes, "-workers", 2, "-timeout", "5s"))
    check("exits 0 if every job was ok", run(all_good, "-workers", 4, "-timeout", "5s"))
    check("uses all its workers, and never more", run(width, "-workers", 4, "-timeout", "5s"))
    check("reports a job when it ends, not at the end", run(as_they_end, "-workers", 2, "-timeout", "5s"))
    check("a timeout ends the job and everything it started", run(too_long, "-workers", 2, "-timeout", "300ms"))
    check("a bad line costs only itself", run(malformed, "-workers", 2, "-timeout", "5s"))
    check("doesn't read jobs that it can't start", run(reads_slowly, "-workers", 2, "-timeout", "5s"))
    check("Ctrl-C ends it quickly, and leaves nothing behind", run(interrupted, "-workers", 2, "-timeout", "60s"))


# ------------------------------------------------------------------ cache


def cache(command: list[str]) -> None:
    def entries(c: Client) -> int:
        m = re.fullmatch(r"entries (\d+)", got := c.ask("LEN"))
        want(m, f"LEN should give `entries N`, not {got!r}")
        return int(m[1])

    def expect(c: Client, *pairs: tuple[str, str]) -> None:
        for question, answer in pairs:
            got = c.ask(question)
            want(got == answer, f"{question} should give {answer!r}, not {got!r}")

    def basics() -> None:
        with Server(command, "-capacity", 10) as s:
            expect(
                s.client(), ("GET a", "none"), ("SET a 60000 one", "ok"), ("GET a", "value one"),
                ("SET a 60000 two words", "ok"), ("GET a", "value two words"), ("GET b", "none"), ("LEN", "entries 1"),
            )

    def oldest_goes() -> None:
        with Server(command, "-capacity", 3) as s:
            expect(
                s.client(), ("SET a 60000 1", "ok"), ("SET b 60000 2", "ok"), ("SET c 60000 3", "ok"),
                ("GET a", "value 1"), ("SET d 60000 4", "ok"), ("GET b", "none"), ("GET a", "value 1"),
                ("SET c 60000 5", "ok"), ("SET e 60000 6", "ok"), ("GET d", "none"), ("GET c", "value 5"),
                ("LEN", "entries 3"),
            )

    def expires() -> None:
        with Server(command, "-capacity", 10) as s:
            c = s.client()
            expect(c, ("SET a 300 1", "ok"), ("SET b 300 1", "ok"), ("SET b 60000 2", "ok"), ("SET c 60000 1", "ok"), ("SET c 300 2", "ok"))
            time.sleep(0.15)
            expect(c, ("GET a", "value 1"))  # looking at it doesn't make it live longer
            time.sleep(0.25)
            expect(c, ("GET a", "none"), ("GET b", "value 2"), ("GET c", "none"))

    def dead_first() -> None:
        with Server(command, "-capacity", 3) as s:
            c = s.client()
            expect(c, ("SET old 60000 1", "ok"), ("SET older 60000 2", "ok"), ("SET brief 100 3", "ok"))
            time.sleep(0.2)
            expect(c, ("SET new 60000 4", "ok"), ("GET old", "value 1"), ("GET older", "value 2"), ("GET new", "value 4"))

    def lets_go() -> str:
        with Server(command, "-capacity", 100_000) as s:
            c = s.client()
            c.many([f"SET k{i} 1000 v" for i in range(50_000)])
            full = entries(c)
            time.sleep(2.2)
            left = entries(c)
            want(left == 0, f"{left} of {full} entries are still there, 2 s after nobody could get them any more")
        return "50,000 entries"

    def crowd() -> str:
        with Server(command, "-capacity", 100) as s:

            def work(i: int) -> int:
                dice, c = random.Random(i), s.client()
                for _ in range(40):
                    lines, keys = [], []
                    for _ in range(50):
                        k = f"k{dice.randrange(200)}"
                        keys.append(k)
                        lines.append(f"GET {k}" if dice.random() < 0.5 else f"SET {k} {dice.choice((5, 60000))} {k}-{i}")
                    for k, line, got in zip(keys, lines, c.many(lines)):
                        good = got == "ok" if line[0] == "S" else got == "none" or got.startswith(f"value {k}-")
                        want(good, f"{line} gave {got!r}")
                    want((n := entries(c)) <= 100, f"{n} entries, and the capacity is 100")
                return 2000

            return f"{sum(together(16, work)):,} operations from 16 clients"

    def quick() -> str:
        with Server(command, "-capacity", 100_000) as s:
            c = s.client()
            c.many([f"SET k{i} 60000 v" for i in range(100_000)])
            start = time.monotonic()
            c.many([f"SET n{i} 60000 v" for i in range(50_000)])
            took = time.monotonic() - start
        want(took < 4, f"50,000 SETs into a full cache of 100,000 took {took:.1f} s. Does each one look at every entry?")
        return f"50,000 SETs into a full cache in {took:.1f} s"

    def silent() -> None:
        with Server(command, "-capacity", 10) as s:
            others_go_on(s, "GET a")

    check("gets what was set", basics)
    check("a full cache drops what was used longest ago", oldest_goes)
    check("an entry ends on time, and GET doesn't extend it", expires)
    check("an expired entry goes before one that's still good", dead_first)
    check("expired entries leave without being asked for", lets_go)
    check("16 clients at once, and never over the capacity", crowd)
    check("a full cache of 100,000 is still quick", quick)
    check("silent clients hold up nobody", silent)


# ------------------------------------------------------------------ alerts

START = datetime.datetime(2026, 12, 29, 10, tzinfo=datetime.UTC)


def stamp(ms: int) -> str:
    t = START + datetime.timedelta(milliseconds=ms)
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"


def expected(events: list[tuple[int, bool]], window: int, percent: int, least: int) -> list[str]:
    """The right answer, worked out another way: everything in memory, in whole numbers."""
    events = sorted(events)
    out, inside, bad, on = [], collections.deque(), 0, False
    for i, (t, error) in enumerate(events):
        inside.append((t, error))
        bad += error
        if i + 1 < len(events) and events[i + 1][0] == t:
            continue
        while inside[0][0] <= t - window:
            bad -= inside.popleft()[1]
        now = len(inside) >= least and bad * 100 >= percent * len(inside)
        if now != on:
            on = now
            out.append(f"{'on' if on else 'off'} {stamp(t)}")
    return out


def alerts(command: list[str]) -> None:
    def write(path: Path, events: list[tuple[int, bool]]) -> str:
        lines = (f"{stamp(t)} {503 if error else 200} {t % 90} /api/jobs/{t % 1000}\n" for t, error in events)
        path.write_text("".join(lines))
        return str(path)

    def run(*arguments: object, window: str = "60s", percent: int = 10, least: int = 20) -> subprocess.CompletedProcess:
        full = [*command, "-window", window, "-percent", str(percent), "-min", str(least), *map(str, arguments)]
        try:
            return subprocess.run(full, capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            raise Wrong("no end after 30 s") from None

    def same(done: subprocess.CompletedProcess, right: list[str]) -> None:
        got = done.stdout.splitlines()
        want(done.returncode == 0, f"exit code {done.returncode}: {done.stderr.strip()[-300:]}")
        for i in range(max(len(got), len(right))):
            a, b = (x[i] if i < len(x) else "nothing" for x in (got, right))
            want(a == b, f"line {i + 1} should be {b!r}, not {a!r}")

    def small() -> None:
        with tempfile.TemporaryDirectory() as d:
            events = [(i * 1000, i in (5, 6, 7)) for i in range(20)]
            f = write(Path(d) / "a.log", events)
            # Four in the window of 4 s: half of them are errors from second 6 to second 9.
            same(run(f, window="4s", percent=50, least=4), [f"on {stamp(6000)}", f"off {stamp(10000)}"])

    def made_up(seed: int, files: int, count: int, step: int) -> tuple[list[list[tuple[int, bool]]], list]:
        dice, t, parts, everything = random.Random(seed), 0, [[] for _ in range(files)], []
        for i in range(count):
            t += dice.choice((0, 0, 1, step, 2 * step))
            sick = i // (count // 8) % 2 == 1
            e = (t, dice.random() < (0.2 if sick else 0.02))
            dice.choice(parts).append(e)
            everything.append(e)
        return parts, everything

    def many_files() -> str:
        parts, everything = made_up(3, 5, 20_000, 40)
        with tempfile.TemporaryDirectory() as d:
            names = [write(Path(d) / f"{i}.log", p) for i, p in enumerate(parts)]
            names.append(write(Path(d) / "empty.log", []))
            right = expected(everything, 60_000, 10, 20)
            want(len(right) > 6, "the checker's own data has too few alerts")
            same(run(*names), right)
        return f"6 files, {len(right)} changes"

    def one_after_the_other() -> None:
        first, second = [(i * 100, i % 4 == 0) for i in range(500)], [(60_000 + i * 100, False) for i in range(500)]
        with tempfile.TemporaryDirectory() as d:
            # The later one comes first on the command line.
            names = [write(Path(d) / "b.log", second), write(Path(d) / "a.log", first)]
            same(run(*names, window="10s"), expected(first + second, 10_000, 10, 20))

    def broken_lines() -> None:
        events = [(i * 100, i % 100 > 80) for i in range(1000)]
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "a.log"
            write(f, events)
            lines = f.read_text().splitlines()
            for at, bad in ((900, "2026-12-29T10:00:05.000Z abc 3 /x"), (500, "nonsense"), (200, ""), (0, "2026-12-29 200")):
                lines.insert(at, bad)
            f.write_text("\r\n".join(lines))  # and no newline at the end
            done = run(f, window="5s")
            same(done, expected(events, 5000, 10, 20))
            want("skipped 4" in done.stderr, f"standard error should say `skipped 4`: {done.stderr.strip()[-200:]!r}")

    def missing() -> None:
        done = run("/no/such/file.log")
        want(done.returncode == 2 and done.stderr.strip(), f"a missing file: exit code 2 and a message, not {done.returncode}")
        want("/no/such/file.log" in done.stderr, "the message should name the file")

    def large() -> str:
        with tempfile.TemporaryDirectory() as d:
            names, events, size = [], [], 0
            for i in range(4):
                part = [(k * 40 + i * 10, k // 40_000 % 2 == 1 and (k + i) % 6 == 0) for k in range(400_000)]
                events += part
                names.append(write(Path(d) / f"{i}.log", part))
                size += os.path.getsize(names[-1])
            peak = Path(d) / "peak"
            code = (
                "import resource,subprocess,sys\n"
                "r=subprocess.run(sys.argv[2:],stdout=open(sys.argv[1]+'.out','w'))\n"
                "open(sys.argv[1],'w').write(str(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss))\n"
                "sys.exit(r.returncode)"
            )
            full = [sys.executable, "-c", code, str(peak), *command, "-window", "60s", "-percent", "10", "-min", "20", *names]
            start = time.monotonic()
            try:
                done = subprocess.run(full, capture_output=True, text=True, timeout=60)
            except subprocess.TimeoutExpired:
                raise Wrong("no end after 60 s") from None
            took = time.monotonic() - start
            done.stdout = Path(f"{peak}.out").read_text()
            same(done, expected(events, 60_000, 10, 20))
            mb = int(peak.read_text()) / (1 << 20 if sys.platform == "darwin" else 1024)
            want(mb <= 48, f"{size >> 20} MB of logs took {mb:.0f} MB of memory. 48 is the limit")
        return f"{size >> 20} MB of logs in {took:.1f} s, with {mb:.0f} MB of memory"

    check("on and off, in one small file", small)
    check("six files are read as one, in the order of time", many_files)
    check("the order on the command line doesn't matter", one_after_the_other)
    check("broken lines are skipped and counted", broken_lines)
    check("a missing file is an error with a name", missing)
    check("large files don't have to fit into memory", large)


ROUNDS = {"counter": counter, "limiter": limiter, "pool": pool, "cache": cache, "alerts": alerts}


def main() -> None:
    if len(sys.argv) < 3 or sys.argv[1] not in ROUNDS:
        sys.exit(__doc__)
    command = sys.argv[2:]
    if not (os.access(command[0], os.X_OK) and Path(command[0]).is_file()):
        sys.exit(f"{command[0]} isn't a program. Build it first, and give its path")
    command[0] = str(Path(command[0]).resolve())
    ROUNDS[sys.argv[1]](command)
    print(f"\n{failed} failed" if failed else f"\n{sys.argv[1]}: every check passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
