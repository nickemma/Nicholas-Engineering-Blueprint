"""The log's protocol and file format, written a second time from the lessons' pictures.
Shares no code with the crate, so that a mistake in one of them can't hide in both."""

import atexit
import os
import signal
import socket
import struct
import subprocess
from pathlib import Path

TABLE = []
for n in range(256):
    for _ in range(8):
        n = n >> 1 ^ (0x82F63B78 if n & 1 else 0)
    TABLE.append(n)


def crc32c(data):
    crc = 0xFFFFFFFF
    for byte in data:
        crc = crc >> 8 ^ TABLE[(crc ^ byte) & 0xFF]
    return crc ^ 0xFFFFFFFF


def frame(payload):
    head = struct.pack("<II", len(payload), crc32c(payload))
    return head + struct.pack("<I", crc32c(head)) + payload


def frames(data):
    """All whole frames in data, as (place, payload)."""
    place = 0
    while place + 12 <= len(data):
        size, check, guard = struct.unpack_from("<III", data, place)
        assert crc32c(data[place:place + 8]) == guard, f"header at {place}"
        payload = data[place + 12:place + 12 + size]
        if len(payload) < size:
            return
        assert crc32c(payload) == check, f"payload at {place}"
        yield place, payload
        place += 12 + size


def batch(records, producer=0, sequence=0, count=None, first=0):
    """records: (key, value) with value None for a tombstone."""
    out = struct.pack("<QQQQI", first, 0, producer, sequence, len(records) if count is None else count)
    for delta, (key, value) in enumerate(records):
        length = 0xFFFFFFFF if value is None else len(value)
        out += struct.pack("<III", delta, len(key), length) + key + (value or b"")
    return out


def unbatch(payload):
    """(first, next, producer, sequence, [(offset, key, value)])"""
    first, _, producer, sequence, count = struct.unpack_from("<QQQQI", payload)
    place, records = 36, []
    while place < len(payload):
        delta, key, value = struct.unpack_from("<III", payload, place)
        place += 12
        size = 0 if value == 0xFFFFFFFF else value
        text = payload[place + key:place + key + size]
        records.append((first + delta, payload[place:place + key], None if value == 0xFFFFFFFF else text))
        place += key + size
    return first, first + count, producer, sequence, records


class Refused(Exception):
    pass


class Client:
    def __init__(self, port):
        self.socket = socket.create_connection(("127.0.0.1", port), timeout=15)

    def exactly(self, size):
        data = b""
        while len(data) < size:
            part = self.socket.recv(size - len(data))
            if not part:
                raise ConnectionError("the server hung up")
            data += part
        return data

    def ask(self, kind, *numbers, rest=b""):
        self.socket.sendall(frame(bytes([kind]) + struct.pack(f"<{len(numbers)}Q", *numbers) + rest))
        head = self.exactly(12)
        [(_, answer)] = frames(head + self.exactly(struct.unpack_from("<I", head)[0]))
        kind, body = answer[0], answer[1:]
        if kind in (0, 4):
            raise Refused(body.decode())
        if kind == 2:
            return self.exactly(struct.unpack("<Q", body)[0])
        numbers = struct.unpack(f"<{len(body) // 8}Q", body)
        return numbers[0] if kind == 1 else [numbers[i:i + 4] for i in range(0, len(numbers), 4)]

    def append(self, payload, partition=0):
        return self.ask(1, partition, rest=payload)

    def fetch(self, offset, partition=0, most=1 << 20, wait=0):
        return self.ask(2, partition, offset, most, wait)


class Server:
    def __init__(self, bin, dir, *options, before=()):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        command = [*before, bin / "logd", dir, f"127.0.0.1:{self.port}", *options]
        self.process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        atexit.register(self.stop)  # also if a check fails
        self.first = self.process.stdout.readline()
        if not self.first:
            raise RuntimeError(self.process.communicate()[1])

    def client(self):
        return Client(self.port)

    def stop(self):
        if self.process.poll() is not None:
            return
        # Under strace, the server is its child. If only strace ended, the server would live on.
        pid = self.process.pid
        children = Path(f"/proc/{pid}/task/{pid}/children").read_text().split()
        for target in map(int, children or [pid]):
            os.kill(target, signal.SIGTERM)
        self.process.communicate(timeout=10)
