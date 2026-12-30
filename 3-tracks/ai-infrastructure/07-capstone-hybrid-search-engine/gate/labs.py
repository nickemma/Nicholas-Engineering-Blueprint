"""Run the whole system on made-up posts, break it in known ways, and judge what clients see.

Usage: python3 labs.py WORKSPACE DATA_DIR WORK_DIR SEARCHD SEARCHCTL

Run from the workspace. Times are only checked where being wrong means a different
kind of number: a search that waits for a frozen process takes 500 ms.
"""

import json
import re
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

workspace, data, work, searchd, searchctl = sys.argv[1:]
sys.path.insert(0, str(Path(workspace) / "lab"))
import cluster

cluster.DIM = "64"  # as in collection.py
MODEL, FRONT, FIRST, ALL = 7499, 7400, 7401, 7421
SHARDS = 4


def check(ok: bool, text: str) -> None:
    print(("ok      " if ok else "FAILED  ") + text, flush=True)
    if not ok:
        raise SystemExit(1)


def ctl(*args: object) -> str:
    done = subprocess.run([searchctl, *map(str, args)], capture_output=True, text=True, timeout=120)
    if done.returncode:
        raise SystemExit(f"searchctl {' '.join(map(str, args))}: {done.stderr}")
    return done.stdout


def missing(line: str) -> dict[str, int]:
    inside = line[line.index("map[") + 4 : line.rindex("]")]
    return {name: int(n) for name, n in re.findall(r"(\S[^:]*):(\d+)", inside)}


def fire(rate: int, seconds: float) -> dict:
    line = ctl("fire", data, f"127.0.0.1:{FRONT}", rate, seconds).splitlines()[-1]
    sent, p50, p99, _, _, failed = map(float, line.split("map[")[0].split())
    print(f"        {rate}/s: p50 {p50} ms, p99 {p99} ms, {failed:.0f} of {sent:.0f} failed, missing {missing(line)}")
    return {"sent": sent, "p50": p50, "p99": p99, "failed": failed, "missing": missing(line)}


def judge() -> tuple[float, dict[str, int]]:
    line = ctl("judge", data, f"127.0.0.1:{FRONT}").splitlines()[-1]
    return float(line.split()[0]), missing(line)


def stats() -> dict[str, int]:
    with urllib.request.urlopen(f"http://127.0.0.1:{FRONT}/stats", timeout=5) as answer:
        return json.load(answer)


def addresses(first: int, count: int) -> str:
    return ",".join(f"127.0.0.1:{first + i}" for i in range(count))


def main() -> None:
    running: dict[str, subprocess.Popen] = {}

    def start(name: str) -> None:
        kind, s = name[:-1], int(name[-1])
        port = {"leader": FIRST, "copy": FIRST + 10, "all": ALL}[kind] + s
        more = ["copy", f"127.0.0.1:{FIRST + s}"] if kind == "copy" else ["700"]
        running[name] = cluster.start(Path(work) / name, port, *more)
        cluster.wait_until_up(port, running[name])

    def front(*more: str) -> None:
        if "front" in running:
            running["front"].send_signal(signal.SIGTERM)
            check(running["front"].wait(20) == 0, "the coordinator stops when it's asked to")
        pairs = ",".join(f"127.0.0.1:{FIRST + s}/127.0.0.1:{FIRST + 10 + s}" for s in range(SHARDS))
        command = [searchd, "-listen", f"127.0.0.1:{FRONT}", "-dim", cluster.DIM, "-shards", pairs]
        command += ["-embed", f"http://127.0.0.1:{MODEL}", *more]
        running["front"] = subprocess.Popen(command, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                stats()
                return
            except OSError:
                time.sleep(0.05)
        raise SystemExit("the coordinator isn't answering")

    try:
        running["model"] = subprocess.Popen(
            [sys.executable, "-B", str(Path(workspace) / "lab" / "stub.py"), str(MODEL), cluster.DIM]
        )
        for name in ["all0", *(f"leader{s}" for s in range(SHARDS)), *(f"copy{s}" for s in range(SHARDS))]:
            start(name)
        four, copies = addresses(FIRST, SHARDS), addresses(FIRST + 10, SHARDS)
        ctl("load", data, addresses(ALL, 1))
        ctl("load", data, four)

        report = ctl("compare", data, addresses(ALL, 1), four)
        print("        " + report.strip().replace("\n", "\n        "))
        gap = float(re.search(r"B - A: (\S+)", report)[1])
        check(abs(gap) <= 0.02, "four shards answer as well as one")

        time.sleep(1)
        report = ctl("compare", data, four, copies)
        check("same order: 100%" in report, "the copies give the leaders' answers")

        front()
        quality, gone = judge()
        check(quality >= 0.6 and not gone, f"in words, through the coordinator: nDCG@10 {quality}")
        before = stats()

        running["copy1"].send_signal(signal.SIGSTOP)
        seen = fire(100, 5)
        extra = stats()["extra"] - before["extra"]
        running["copy1"].send_signal(signal.SIGCONT)
        check(
            not seen["failed"] and not seen["missing"] and seen["p99"] < 250,
            "nobody waits for a frozen replica",
        )
        check(1 <= extra <= 10 + 0.1 * SHARDS * seen["sent"], f"{extra} extra requests")

        for name in ("copy1", "leader1"):
            running[name].kill()
            running[name].wait()
        seen = fire(100, 2)
        check(
            not seen["failed"] and seen["missing"] == {"shard 1": seen["sent"]},
            "with shard 1 dead, every answer says so",
        )
        for name in ("leader1", "copy1"):
            start(name)
        time.sleep(1.5)
        seen = fire(100, 2)
        check(not seen["failed"] and not seen["missing"], "it's back, and nothing is missing")

        front("-cache", "1")  # so that every question needs the model
        running["model"].send_signal(signal.SIGSTOP)
        seen = fire(100, 3)
        check(
            not seen["failed"] and seen["missing"] == {"meaning": seen["sent"]},
            "without the model, words still find posts, and every answer says so",
        )
        running["model"].send_signal(signal.SIGCONT)

        front()
        judge()
        seen = fire(4000, 2)
        check(0 < seen["failed"] < seen["sent"], "too many searches: some are refused")
        accepted, incomplete = seen["sent"] - seen["failed"], sum(seen["missing"].values())
        # On a small or busy machine a shard still misses its time limit now and
        # then. A coordinator without a limit leaves most answers incomplete.
        check(incomplete <= 0.05 * accepted, "and at least 95% of the others are complete")
    finally:
        for process in running.values():
            process.kill()
            process.wait()


if __name__ == "__main__":
    main()
