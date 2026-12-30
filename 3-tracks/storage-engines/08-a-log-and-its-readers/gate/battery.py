"""Uses the log from outside: over TCP, by reading its files, and by watching its system calls.

battery.py BIN WORK [CHECK ...]: runs all checks, or only the ones that are named."""

import random
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

from wire import Refused, Server, batch, frame, frames, unbatch

BIN, WORK = Path(sys.argv[1]), Path(sys.argv[2])


def need(true, why):
    if not true:
        sys.exit(f"battery: {why}")


def on_disk(dir):
    """Every batch in the partition's files. They have to follow each other without a gap."""
    found, expected = [], None
    for path in sorted(dir.glob("*.log")):
        data, end = path.read_bytes(), 0
        for place, payload in frames(data):
            first, after, *rest = unbatch(payload)
            need(expected in (None, first), f"{path.name} goes on with {first}, not {expected}")
            need(place > 0 or int(path.stem) == first, f"{path.name} starts with {first}")
            found.append((first, *rest))
            expected, end = after, place + 12 + len(payload)
        need(end == len(data), f"{path.name} has {len(data) - end} bytes too many")
    return found, expected


def same_bytes():
    rng, dir = random.Random(1), WORK / "same"
    server = Server(BIN, dir, "segment=5000")
    client, sent, end = server.client(), [], 0
    for _ in range(200):
        records = [(rng.randbytes(rng.randrange(9)), rng.randbytes(rng.randrange(60))) for _ in range(rng.randrange(1, 5))]
        need(client.append(batch(records)) == end, "a wrong offset")
        sent += [(end + n, *record) for n, record in enumerate(records)]
        end += len(records)
    files = sorted((dir / "0").glob("*.log"))
    need([r for *_, records in on_disk(dir / "0")[0] for r in records] == sent, "the files differ from what was sent")
    wire = b"".join(client.fetch(int(path.stem), most=path.stat().st_size) for path in files)
    need(wire == b"".join(path.read_bytes() for path in files), "the answers differ from the files")
    server.stop()
    print(f"  {end} records in {len(files)} files, and the answers are the files, byte for byte")


def bad_input():
    rng = random.Random(2)
    server = Server(BIN, WORK / "bad")
    good = batch([(b"key", b"value")], producer=5)
    client = server.client()
    client.append(good)
    for count in (0, 2, 3_000_000_000):
        try:
            client.append(batch([(b"key", b"value")], count=count))
            need(False, f"took one record that said it was {count}")
        except Refused:
            pass
    whole = frame(b"\x01" + bytes(8) + batch([(b"key", b"value")], producer=5, sequence=1))
    refused = hung_up = 0
    for n in range(400):
        client = server.client()
        if n % 2:  # one wrong byte in a frame, so a checksum doesn't fit
            data = bytearray(whole)
            data[rng.randrange(4, len(data))] ^= 1 << rng.randrange(8)
        else:  # a good frame around nonsense
            data = bytearray(whole[12:])
            for _ in range(rng.randrange(1, 4)):
                data[rng.randrange(len(data) - 5)] = rng.randrange(256)
            data = frame(bytes(data[: rng.randrange(1, len(data))]))
        client.socket.sendall(data)
        client.socket.shutdown(1)
        answer = b"".join(iter(lambda: client.socket.recv(4096), b""))
        refused += answer[12:13] == b"\x04"
        hung_up += not answer
    client = server.client()
    need(client.ask(4, 0) == 1, "nonsense got into the log")
    need(client.append(batch([(b"key", b"value")])) == 1, "it doesn't work any more")
    server.stop()
    print(f"  400 bad messages: {refused} refused, {hung_up} times hung up, and the log is as it was")


def repeats():
    dir = WORK / "repeats"
    for restart in range(3):
        server = Server(BIN, dir, "segment=300")
        client = server.client()
        if restart:
            need(client.append(last) == offset, "a repeat after a restart got a new offset")
        for n in range(restart * 10, restart * 10 + 10):
            last = batch([(b"n", b"%d" % n)], producer=9, sequence=n)
            offset = client.append(last)
            need(offset == n and client.append(last) == n, "a repeat got a new offset")
        try:
            client.append(batch([(b"n", b"")], producer=9, sequence=n + 2))
            need(False, "took a batch although one is missing before it")
        except Refused:
            pass
        server.stop()
    print("  30 batches sent twice or more, through 2 restarts, and 30 are there")


def compaction():
    rng, dir, table = random.Random(3), WORK / "compact", {}
    server = Server(BIN, dir, "segment=2000")
    client = server.client()
    for n in range(300):
        records = []
        for _ in range(rng.randrange(1, 4)):
            key, value = b"k%d" % rng.randrange(30), None if rng.randrange(4) == 0 else b"%d" % n
            records.append((key, value))
            table[key] = value
        client.append(batch(records))
    end = client.ask(4, 0)
    size = lambda: sum(path.stat().st_size for path in (dir / "0").glob("*.log"))
    before = size()
    server.stop()
    server = Server(BIN, dir, "segment=2000", "compact=0")
    until = time.time() + 5
    while "bytes" not in server.process.stdout.readline():
        need(time.time() < until, "nothing was compacted")
    server.stop()
    found, after = on_disk(dir / "0")
    need(after == end, f"the log ends at {after}, not {end}")
    replayed = {}
    for *_, records in found:
        replayed.update((key, value) for _, key, value in records)
    gone = lambda table: {key: value for key, value in table.items() if value is not None}
    need(gone(replayed) == gone(table), "the table changed")
    need(size() < before / 3, "it's hardly smaller")
    print(f"  {before} bytes became {size()}, all {end} offsets are covered, and the table is the same")


def traced(name, calls, *inject):
    path = WORK / f"{name}.trace"
    return path, ("strace", "-f", "--seccomp-bpf", "-o", path, "-e", f"trace={calls}", *inject)


def whole_lines(path):
    """If two threads make calls at the same time, strace cuts lines in two. Joins them, at the
    time when the call was done."""
    begun = {}
    for line in path.read_text().splitlines():
        thread, _, call = line.partition(" ")
        call = call.strip()
        if call.endswith("<unfinished ...>"):
            begun[thread] = call.removesuffix("<unfinished ...>").rstrip()
        elif end := re.match(r"<\.\.\. \w+ resumed>(.*)", call):
            yield thread, begun.pop(thread) + end[1]
        else:
            yield thread, call


def order():
    """Before a new segment gets its name, the one before it must be on disk."""
    path, before = traced("order", "openat,write,fdatasync")
    server = Server(BIN, WORK / "order", "segment=500", before=before)
    # One producer alone would show nothing: each of its batches is synced before the next one
    # comes. With many, one batch fills a segment and another one starts the next, all before
    # their sync.
    def produce(client):
        for n in range(15):
            client.append(batch([(b"n", b"%050d" % n)]))
    producers = [threading.Thread(target=produce, args=[server.client()]) for _ in range(16)]
    for producer in producers:
        producer.start()
    for producer in producers:
        producer.join()
    server.stop()
    dirty, current, rolls = {}, None, 0
    for _, line in whole_lines(path):
        if made := re.search(r'openat\(.*/0/0*(\d+)\.log", .*O_CREAT.* = (\d+)$', line):
            if current is not None:
                need(not dirty.get(current), f"segment {made[1]} was created before the one before it was synced")
                rolls += 1
            current = made[2]
            dirty[current] = False
        elif wrote := re.search(r"^(write|fdatasync)\((\d+)[,)].*= \d+$", line):
            dirty[wrote[2]] = wrote[1] == "write"
    need(rolls > 5, "it never started a new segment")
    print(f"  {rolls} new segments, and each time the old one was synced before")


def sync_errors():
    """From the fifth sync on, the disk fails. An offset is a promise, so there may be four."""
    inject = ("-e", "inject=fdatasync:error=EIO:when=5+")
    path, before = traced("errors", "fdatasync", *inject)
    server = Server(BIN, WORK / "errors", before=before)
    client, promised = server.client(), 0
    for n in range(8):
        try:
            client.append(batch([(b"n", b"%d" % n)]))
            promised += 1
        except Refused:
            pass
    server.stop()
    calls = list(whole_lines(path))
    writer = next(thread for thread, call in calls if "EIO" in call)
    synced = sum(thread == writer and call.endswith("= 0") for thread, call in calls)
    need(promised == synced, f"{promised} batches were promised, and {synced} syncs worked")
    print(f"  {synced} syncs worked, and {promised} batches were promised")


CHECKS = [same_bytes, bad_input, repeats, compaction, order, sync_errors]
names = sys.argv[3:]
for check in CHECKS:
    if not names or check.__name__ in names:
        check()
