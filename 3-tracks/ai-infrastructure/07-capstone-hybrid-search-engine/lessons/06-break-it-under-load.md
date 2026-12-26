# 06 Break it under load

> Hybrid search engine capstone · Week 2 · Time: ~5 h · Builds on: 05

## The problem

So far every fault came alone, and you knew what it was. Real ones come while people are writing and searching, and two at a time. A copy restarts just as its leader freezes. The model dies during a merge.

You can't list those cases, so you can't write a test for each. What you can list is what must be true **whatever** happens.

## The mental model

~~~text
 12 writers ──▶ searchd ──▶ 4 leaders ──▶ 4 copies       2 troublemakers:
     │             ▲            and the model             freeze or kill something
     │ "saved"     │                                      for 0.2, 1 or 7 seconds
     ▼             │
 what was confirmed, and when ◀──compare── 6 searchers
~~~

| Term | Meaning here |
|---|---|
| **Promise** (invariant) | Something that's true of every answer, on the worst day too |
| **Confirmed** | The client was told "written". Before that, a change may count or not |
| **Pending** | Sent, not confirmed. Both the old and the new version are right answers |
| **Seed** | The number that picks the faults, so a run can be started again with the same ones |

## The pattern

**Check promises, not outcomes.** With faults at random you can't say what the answer should be. You can say what it may never be.

## Build it

### Step 1: Write down the promises

From what you built in lessons 03 to 05, list everything a client may rely on, even with half of the machines gone. Be exact about time. Then compare:

<details>
<summary>The promises</summary>

1. **A confirmed change is seen, or its shard is named.** If a search starts more than 6 seconds after a change was confirmed, then either the answer has that version or a newer one, or `missing` has the post's shard.
2. **A deleted post doesn't come back**, under the same terms.
3. **Nobody is shown another tenant's post.** There are no exceptions to this one.
4. **An answer comes within 2 seconds**, or a refusal.
5. **When everything is running again, nothing is missing**, and every confirmed change is there.

Why 6 seconds? A copy may be 5 seconds behind before its answers have to say so, and one more is for the machine that runs the test.

</details>

A client can check promise 1 because it can work out a post's shard, with the same hash as the coordinator.

### Step 2: A stand-in for the model

The run needs a model it can kill, and it shouldn't need Docker. Create `lab/stub.py`:

<!-- file: lab/stub.py -->
~~~python
"""A stand-in for the embedding server: texts that share words get similar vectors.

Usage: python3 lab/stub.py PORT DIM
"""

import json
import random
import sys
from functools import cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DIM = int(sys.argv[2]) if len(sys.argv) > 2 else 16


@cache
def word(text: str) -> tuple[float, ...]:
    rng = random.Random(text)
    return tuple(rng.gauss(0, 1) for _ in range(DIM))


def embed(text: str) -> list[float]:
    words = text.lower().split() or [""]
    return [sum(numbers) for numbers in zip(*map(word, words), strict=True)]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self) -> None:
        texts = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["input"]
        data = [{"index": i, "embedding": embed(text)} for i, text in enumerate(texts)]
        body = json.dumps({"data": data}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        try:
            self.end_headers()
            self.wfile.write(body)
        except ConnectionError:
            self.close_connection = True  # the coordinator has stopped waiting, as it should

    def log_message(self, *args: object) -> None:
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
~~~

Each word gets a random vector, always the same one, and a text is the sum of its words. It understands nothing, but texts that share words are near each other.

### Step 3: Trouble

Create `lab/chaos.py`:

<!-- file: lab/chaos.py -->
~~~python
"""Run everything, keep breaking it, and check that no answer breaks a promise.

Usage: python3 lab/chaos.py EMPTY_DIR [SECONDS] [SEED]
"""

import contextlib
import json
import random
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path

import cluster

SHARDS = 4
DIM = "16"
FIRST, FRONT, MODEL = 7301, 7300, 7399
WRITERS, SEARCHERS, POSTS = 12, 6, 15  # posts for each writer
SEEN_AFTER = 6.0  # seconds; a copy may be 5 behind before an answer has to say so
ANSWERED_IN = 2.0  # seconds


def home(post: int) -> int:
    """The same sum as the coordinator's: FNV-1a of the id's four bytes."""
    total = 2166136261
    for byte in post.to_bytes(4, "little"):
        total = (total ^ byte) * 16777619 % 2**32
    return total % SHARDS


def call(path: str, body: object, timeout: float) -> dict:
    request = urllib.request.Request(f"http://127.0.0.1:{FRONT}{path}", json.dumps(body).encode())
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


class System:
    """Every process, by name, with what it takes to start it again."""

    def __init__(self, folder: Path) -> None:
        self.log = (folder / "log.txt").open("ab")
        self.commands: dict[str, list[str]] = {
            "model": [sys.executable, "lab/stub.py", str(MODEL), DIM]
        }
        pairs = []
        for s in range(SHARDS):
            leader, copy = f"127.0.0.1:{FIRST + s}", f"127.0.0.1:{FIRST + 10 + s}"
            pairs.append(f"{leader}/{copy}")
            stores = [str(folder / f"leader{s}"), str(folder / f"copy{s}")]
            self.commands[f"leader{s}"] = [cluster.vsd(), stores[0], DIM, leader, "20"]
            self.commands[f"copy{s}"] = [cluster.vsd(), stores[1], DIM, copy, "copy", leader]
        self.commands["front"] = ["./searchd", "-listen", f"127.0.0.1:{FRONT}", "-dim", DIM]
        self.commands["front"] += ["-embed", f"http://127.0.0.1:{MODEL}", "-shards", ",".join(pairs)]
        self.running = {name: self.start(name) for name in self.commands}
        self.locks = {name: threading.Lock() for name in self.commands}

    def start(self, name: str) -> subprocess.Popen:
        return subprocess.Popen(self.commands[name], stderr=self.log)

    def freeze(self, names: list[str], seconds: float) -> None:
        for name in names:
            self.running[name].send_signal(signal.SIGSTOP)
        time.sleep(seconds)
        for name in names:
            self.running[name].send_signal(signal.SIGCONT)

    def kill(self, names: list[str], seconds: float) -> None:
        for name in names:
            self.running[name].kill()
            self.running[name].wait()
        time.sleep(seconds)
        for name in names:
            self.running[name] = self.start(name)

    def stop(self) -> None:
        for process in self.running.values():
            process.kill()
            process.wait()


class Run:
    def __init__(self, seed: int) -> None:
        self.seed = seed
        self.over = threading.Event()
        self.lock = threading.Lock()
        self.counts: Counter[str] = Counter()
        self.broken: list[str] = []
        # For each post, its confirmed versions: (when, version). 0 means deleted.
        self.confirmed: dict[int, list[tuple[float, int]]] = {}
        # Sent and not confirmed. It may count already, and it may not.
        self.pending: dict[int, int] = {}

    def count(self, what: str) -> None:
        with self.lock:
            self.counts[what] += 1

    def complain(self, text: str) -> None:
        with self.lock:
            self.broken.append(text)

    def write(self, writer: int) -> None:
        """Change posts that no other writer touches, each until it's confirmed."""
        rng = random.Random(f"writer {writer} {self.seed}")
        version = 0
        while not self.over.is_set():
            version += 1
            posts = rng.sample(range(writer * POSTS, (writer + 1) * POSTS), 3)
            versions = [version if rng.random() < 0.8 else 0 for _ in posts]
            changes = [
                {"put": {"id": p, "tenant": f"tenant{p % 2}", "title": f"post{p} version{v}", "body": ""}}
                if v
                else {"delete": p}
                for p, v in zip(posts, versions, strict=True)
            ]
            with self.lock:
                self.pending.update(zip(posts, versions, strict=True))
            while True:
                try:
                    call("/write", changes, 15)
                    break
                except (OSError, urllib.error.HTTPError):
                    self.count("writes sent again")
                    if self.over.wait(0.05):
                        return
            now = time.monotonic()
            with self.lock:
                self.counts["changes confirmed"] += len(posts)
                for p, v in zip(posts, versions, strict=True):
                    self.confirmed.setdefault(p, []).append((now, v))
                    del self.pending[p]
            time.sleep(0.005)

    def search(self, searcher: int) -> None:
        rng = random.Random(f"searcher {searcher} {self.seed}")
        while not self.over.is_set():
            with self.lock:
                known = list(self.confirmed)
            if known:
                self.check(rng.choice(known))
            time.sleep(0.01)

    def check(self, post: int, seen_after: float = SEEN_AFTER, complete: bool = False) -> None:
        """Look for one post, and compare the answer with what was confirmed."""
        tenant, begin = f"tenant{post % 2}", time.monotonic()
        with self.lock:
            past = [v for when, v in self.confirmed[post] if when < begin - seen_after]
        try:
            answer = call("/search", {"tenant": tenant, "text": f"post{post}", "n": 50}, 10)
        except (OSError, urllib.error.HTTPError):
            self.count("searches refused")
            return
        took = time.monotonic() - begin
        missing = answer["missing"]
        self.count("searches answered")
        for what in missing:
            self.count(f"without: {what.rstrip('0123456789 ')}")
        with self.lock:
            later = [v for _, v in self.confirmed[post][len(past) :]]
            later += [self.pending[post]] if post in self.pending else []
        found = {p["id"]: int(p["title"].split("version")[1]) for p in answer["posts"]}
        if took > ANSWERED_IN:
            self.complain(f"an answer took {took:.1f} s")
        if any(p % 2 != post % 2 for p in found):
            self.complain(f"{tenant} was shown another tenant's post")
        if complete and missing:
            self.complain(f"everything is running, and {missing} is missing")
        if not past or f"shard {home(post)}" in missing or f"latest of shard {home(post)}" in missing:
            return
        self.count("answers held to a confirmed change")
        got = found.get(post, 0)
        if got not in [past[-1], *later]:
            self.complain(f"post {post}: found version {got}, confirmed {past[-1]}, missing {missing}")

    def disturb(self, system: System, number: int) -> None:
        rng = random.Random(f"faults {number} {self.seed}")
        targets = [["model"], ["front"]]
        for i in range(SHARDS):
            targets += [[f"leader{i}"], [f"copy{i}"], [f"copy{i}", f"leader{i}"]]
        while not self.over.wait(rng.uniform(0, 0.5)):
            names = rng.choice(targets)
            # A frozen front can't answer anybody, and there's nothing to learn from that.
            how = system.kill if names == ["front"] else rng.choice([system.freeze, system.kill])
            seconds = rng.choice([0.2, 1, 7])
            with contextlib.ExitStack() as locks:
                for name in names:  # always in the same order, so nobody waits in a circle
                    locks.enter_context(system.locks[name])
                how(names, seconds)
            self.count(f"{how.__name__} {' and '.join(name.rstrip('0123456789') for name in names)}")


def main() -> None:
    folder = Path(sys.argv[1])
    seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 40
    seed = int(sys.argv[3]) if len(sys.argv) > 3 else 1
    if folder.exists() and any(folder.iterdir()):
        raise SystemExit(f"{folder} isn't empty")
    folder.mkdir(parents=True, exist_ok=True)
    # By default `kill` would end this program and leave the others running.
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    system, run = System(folder), Run(seed)
    try:
        for s in range(SHARDS):
            cluster.wait_until_up(FIRST + s, system.running[f"leader{s}"])
            cluster.wait_until_up(FIRST + 10 + s, system.running[f"copy{s}"])
        threads = [threading.Thread(target=run.write, args=[i]) for i in range(WRITERS)]
        threads += [threading.Thread(target=run.search, args=[i]) for i in range(SEARCHERS)]
        faults = [threading.Thread(target=run.disturb, args=[system, i]) for i in range(2)]
        for thread in threads + faults:
            thread.start()
        time.sleep(seconds)
        run.over.set()
        for thread in threads + faults:
            thread.join()
        for s in range(SHARDS):
            cluster.wait_until_up(FIRST + s, system.running[f"leader{s}"])
            cluster.wait_until_up(FIRST + 10 + s, system.running[f"copy{s}"])
        time.sleep(2)  # for the breakers, and for the copies' last changes
        for post in run.confirmed:
            run.check(post, seen_after=0, complete=True)
        for s in range(SHARDS):
            line = (folder / f"leader{s}" / "MANIFEST").read_text()
            run.counts["files started by leaders"] += json.loads(line.split(" ", 1)[1])["next"] - 1
    finally:
        run.over.set()
        system.stop()
    for what, count in sorted(run.counts.items()):
        print(f"{count:7} {what}")
    for text in run.broken[:10]:
        print("BROKEN:", text)
    if run.broken:
        raise SystemExit(f"{len(run.broken)} promises broken")
    print("every promise was kept")


if __name__ == "__main__":
    main()
~~~

- **`pending` is easy to forget.** A write that got no answer may have been done all the same. The first version of this script left it out and reported two lost posts, which had in fact been deleted, by a delete that hadn't been confirmed yet. When a checker complains, suspect the checker too.
- **Writers send the same changes until they're confirmed**, and only then make new ones. That's the client's half of the deal from lesson 03.
- **A third of the faults on shards take both replicas.** Two troublemakers choosing at random would almost never hit the same shard, and promise 1 would never be tested where it matters.

~~~bash
python3 lab/chaos.py /tmp/chaos
~~~

<!-- run: python3 lab/chaos.py stores/chaos 15 && rm -r stores lab/__pycache__ -->

~~~text
  10615 answers held to a confirmed change
   1299 changes confirmed
    236 files started by leaders
      6 freeze copy
      4 freeze copy and leader
      4 freeze leader
      5 kill copy
      4 kill copy and leader
      1 kill front
      5 kill leader
      2 kill model
  15758 searches answered
    342 searches refused
   1386 without: latest of shard
     52 without: meaning
  10581 without: shard
   1881 writes sent again
every promise was kept
exit 0
~~~

Your counts will differ, because threads don't take turns in the same order twice, even with the same seed.

**Read the counts before you believe the last line.** Were changes confirmed while things were dying? Were there answers without a shard, and answers that were held to a confirmed change? Did leaders start new files, which means that logs were sealed and merged? If one of these were zero, "every promise was kept" would say little.

Run it with a few more seeds: `python3 lab/chaos.py /tmp/chaos2 40 2`.

### Step 4: What it found

When this run was first tried, on code that had passed every test in lessons 03 to 05, it stopped within seconds:

~~~text
TypeError: 'NoneType' object is not iterable
~~~

No post matched, and the API had answered `"posts":null`. In Go, a list that nothing was ever added to is `nil`, and JSON writes that as `null`. Every client that loops over `posts` would have crashed, on the day when a small tenant's shard was down. The fix is in the `api.go` you typed, with the comment `// never null`, and a test.

Nobody had thought of testing an empty answer. The run hadn't either: it just got there.

### Step 5: Break it: confirm too much

In `Write`, the last line returns the first error. Make it `return nil`, build `searchd`, and run again:

~~~text
BROKEN: post 68: found version 4, confirmed 11, missing ['shard 0']
BROKEN: post 148: found version 3, confirmed 9, missing ['shard 0']
BROKEN: post 52: found version 7, confirmed 0, missing ['shard 0']
436 promises broken
~~~

Post 68 was at version 4 while the client had been told about version 11: seven changes lost, each with a cheerful "written". And `missing` names shard 0, which *isn't* that post's shard. An answer that's incomplete in one way must not be an excuse for being wrong in another.

Put the line back and build again.

### Step 6: What it can't find

In lesson 05, an answer from a copy that's far behind says `latest of shard 1`. Take that check out of `Search` and run this again. **It passes.** Why? Think before you open the answer.

<details>
<summary>Answer</summary>

Here, a copy falls behind only because its leader is dead or frozen. Then no change is confirmed either, so the copy isn't missing anything.

The dangerous case is a leader that's alive and confirming changes while the *network* between it and its copy is cut. This run has no such fault, so it can't tell. `TestACopyThatMayLackChangesSaysSo` does.

</details>

Other things it can't show: a power cut (killing a process loses nothing the system had already accepted, as you saw in AI 06), a disk that returns wrong bytes, and a coordinator that nobody restarts.

There's one more, and it's a real gap in the design. A client gives up on a write to a frozen leader and sends it again. Both copies of the request are now waiting there. If the client then makes a *newer* change, and it's confirmed before the oldest request gets its turn, the old version comes back. It takes a freeze of over 10 seconds and bad luck. Closing the gap needs a version number on each change, which the store would have to remember even for deleted posts. **Write it in your design document as a known limit.** A limit you've named is a decision. One you haven't is a bug.

## Check it

~~~bash
python3 lab/chaos.py /tmp/chaos3 40 3; echo "exit $?"
~~~

It ends with `every promise was kept` and exit code 0, and none of the counts that matter is zero. Then remove `/tmp/chaos*`.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `already open in another process` in `log.txt` | Shards from a run you stopped hard. `pkill -x vsd` |
| `an answer took 2.3 s` | The machine is overloaded. Close other programs, or lower `SEARCHERS` |
| Broken promises only right at the end | The copies had no time to catch up. Look in `log.txt` for a copy that couldn't |
| Very few changes confirmed | Most lists touch three shards, and one of them is often down. That's expected |

Next: [Measure it and write it down](07-measure-it-and-write-it-down.md).
