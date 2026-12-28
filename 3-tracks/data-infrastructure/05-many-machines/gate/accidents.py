"""Workers that die, freeze and crawl. accidents.py BIN TABLES kill|freeze|slow|skew|tidy SEED

TABLES has the directories shop and reads. Exits with 42 if something isn't as it should be.
"""
import os
import random
import re
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

BIN, TABLES, GROUP, SEED = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], int(sys.argv[4])
rng = random.Random(SEED)
SHOP = [
    "SELECT job, count(*), sum(units) FROM events GROUP BY job ORDER BY 3 DESC, job LIMIT 5",
    "SELECT count(*), max(f.happened - s.happened) FROM events s JOIN events f ON s.job = f.job WHERE s.type = 'submitted' AND f.type = 'finished'",
    "SELECT t.country, e.type, count(*), sum(e.units), min(e.happened) FROM events e JOIN tenants t ON e.tenant = t.tenant GROUP BY t.country, e.type ORDER BY 1, 2",
]
READS = [
    "SELECT f.owner, count(*), sum(r.ms), max(f.kb) FROM reads r JOIN files f ON r.file = f.file GROUP BY f.owner ORDER BY 1",
    "SELECT count(*), count(f.kb), sum(r.ms) FROM reads r LEFT JOIN files f ON r.file = f.file AND f.kb < 2500",
]


def fail(what, seen=""):
    print(f"FAIL  {what}\n      {seen}")
    sys.exit(42)


class Workers:
    """Some workers, each a process that we can hurt."""

    def __init__(self, count=4):
        self.all = [subprocess.Popen([BIN / "worker", "127.0.0.1:0"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) for _ in range(count)]
        self.addresses = ",".join(w.stdout.readline().strip() for w in self.all)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        for w in self.all:
            w.kill()
            w.wait()

    def start(self, tables, question, *options):
        return subprocess.Popen([BIN / "cluster", TABLES / tables, question, f"--workers={self.addresses}", *options], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def ask(self, tables, question, what, patience=25):
        run = self.start(tables, question)
        try:
            out, err = run.communicate(timeout=patience)
        except subprocess.TimeoutExpired:
            run.kill()
            fail(what, f"no answer after {patience} s: {question}")
        if out != right(tables, question):
            fail(what, f"{question}\n      the cluster: {(out or err)[:300]!r}\n      the engine:  {right(tables, question)[:300]!r}")

    def signal(self, worker, number):
        if self.all[worker].poll() is None:
            self.all[worker].send_signal(number)


KNOWN = {}


def right(tables, question):
    if question not in KNOWN:
        KNOWN[question] = subprocess.run([BIN / "engine", TABLES / tables, question], capture_output=True, text=True, check=True).stdout
    return KNOWN[question]


def seconds(work):
    start = time.monotonic()
    work()
    return time.monotonic() - start


def pick():
    return rng.choice([("shop", q) for q in SHOP] + [("reads", q) for q in READS])


def kill():
    for _ in range(4):
        tables, question = pick()
        with Workers() as workers:
            usual = seconds(lambda: workers.ask(tables, question, "four healthy workers answer like the engine"))
            for victim in rng.sample(range(4), rng.choice([1, 1, 2])):
                threading.Timer(rng.random() * usual, workers.signal, [victim, signal.SIGKILL]).start()
            workers.ask(tables, question, "a worker that dies changes nothing in the answer")
    # And if nobody is left, there's no answer, and no half of one.
    with Workers(2) as workers:
        run = workers.start("shop", SHOP[0])
        time.sleep(0.1)
        workers.signal(0, signal.SIGKILL)
        workers.signal(1, signal.SIGKILL)
        try:
            out, _ = run.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            run.kill()
            fail("without any worker, a question ends with an error", "it still waits after 20 s")
        if run.returncode == 0 or out:
            fail("without any worker, a question ends with an error", f"exit status {run.returncode}, and it printed {out[:200]!r}")


def freeze():
    for _ in range(2):
        tables, question = pick()
        with Workers() as workers:
            usual = seconds(lambda: workers.ask(tables, question, "four healthy workers answer like the engine"))
            victim = rng.randrange(4)
            threading.Timer(rng.random() * usual, workers.signal, [victim, signal.SIGSTOP]).start()
            threading.Timer(usual + rng.uniform(2, 4), workers.signal, [victim, signal.SIGCONT]).start()
            workers.ask(tables, question, "a worker that hangs, and comes back later, changes nothing in the answer")
            time.sleep(0.2)
            workers.signal(victim, signal.SIGCONT)
            workers.ask(*pick(), "afterwards, all four can be asked again")


def slow():
    tables, question = "shop", SHOP[0]
    with Workers() as workers:
        usual = min(seconds(lambda: workers.ask(tables, question, "four healthy workers answer like the engine")) for _ in range(2))
        done, victim = threading.Event(), rng.randrange(4)

        def crawl():
            while not done.is_set():
                workers.signal(victim, signal.SIGSTOP)
                time.sleep(0.95)
                workers.signal(victim, signal.SIGCONT)
                time.sleep(0.05)

        thread = threading.Thread(target=crawl)
        thread.start()
        try:
            took = max(seconds(lambda: workers.ask(tables, question, "a slow worker changes nothing in the answer", 60)) for _ in range(2))
            workers.ask(*pick(), "a slow worker changes nothing in the answer", 60)
        finally:
            done.set()
            thread.join()
        limit = 2 * usual + 2
        if took > limit:
            fail("one slow worker doesn't hold up the others", f"with four healthy workers: {usual:.1f} s. With one that has a twentieth of its speed: {took:.1f} s, and {limit:.1f} s are allowed")


def busy(process):
    fields = Path(f"/proc/{process.pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


def skew():
    with Workers() as workers:
        for question in READS:
            before = [busy(w) for w in workers.all]
            for _ in range(3):
                workers.ask("reads", question, "a join with a favourite key gives the right answer")
            spent = [busy(w) - b for w, b in zip(workers.all, before)]
            share = max(spent) / sum(spent)
        # Three fifths of the rows have one key. If it stays with one worker, that one works much more than the others.
        if share > 0.42:
            fail("a favourite key is shared by several workers", f"one of four did {share:.0%} of the work")


def tidy():
    def files():
        links = [link for w in workers.all for link in Path(f"/proc/{w.pid}/fd").iterdir()]
        return sum("(deleted)" in os.readlink(link) for link in links)

    def empty(when):
        for _ in range(40):
            if files() == 0:
                return
            time.sleep(0.1)
        fail(f"workers keep nothing after {when}", f"{files()} files are still open")

    with Workers() as workers:
        workers.ask("shop", SHOP[0], "four healthy workers answer like the engine")
        empty("an answer")
        run = workers.start("shop", SHOP[0])
        for _ in range(200):
            if files() or run.poll() is not None:
                break
            time.sleep(0.01)
        run.kill()
        run.wait()
        empty("the coordinator's death")
        workers.ask(*pick(), "after the coordinator's death, the workers can be asked again")
        # A sum that doesn't fit is the question's fault. Asking all workers one after the other would be a waste.
        run = workers.start("shop", "SELECT sum(happened * 1000) FROM events")
        out, err = run.communicate(timeout=20)
        if run.returncode == 0 or "64 bits" not in err or "gone" in err:
            fail("a question that can't be answered ends at once, with the reason", err[:300])
        # The rows of a large join must not all be in memory at once.
        peak = [int(re.search(r"VmHWM:\s+(\d+)", Path(f"/proc/{w.pid}/status").read_text())[1]) // 1000 for w in workers.all]
        if max(peak) > 250:
            fail("a worker holds only a part of the rows", f"one of them needed {max(peak)} MB")


{"kill": kill, "freeze": freeze, "slow": slow, "skew": skew, "tidy": tidy}[GROUP]()
print("fine")
