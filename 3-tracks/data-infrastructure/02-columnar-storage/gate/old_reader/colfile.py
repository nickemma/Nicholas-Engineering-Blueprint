"""Reads .col files. Written from FORMAT.md, without looking at the Rust code."""
import struct
import zlib

import numpy as np
import pyarrow as pa


class Take:
    def __init__(self, data):
        self.data, self.at = memoryview(data), 0

    def bytes(self, n):
        if n < 0 or self.at + n > len(self.data):
            raise ValueError(f"{n} bytes wanted, {len(self.data) - self.at} left")
        self.at += n
        return self.data[self.at - n : self.at]

    def number(self, form):
        return struct.unpack("<" + form, self.bytes(struct.calcsize("<" + form)))[0]

    def text(self):
        return str(self.bytes(self.number("I")), "utf-8")

    def value(self):
        kind = self.number("B")
        return None if kind == 0 else self.text() if kind == 3 else self.number({1: "q", 2: "d"}[kind])


def unpack(take, n, width):
    if width > 56:
        raise ValueError(f"a width of {width} bits")
    data = np.frombuffer(bytes(take.bytes((n * width + 7) // 8)) + bytes(8), np.uint8)
    bits = np.arange(n, dtype=np.int64) * width
    window = np.zeros(n, np.uint64)
    for k in range(8):
        window |= data[(bits >> 3) + k].astype(np.uint64) << np.uint64(8 * k)
    return (window >> (bits & 7).astype(np.uint64) & np.uint64((1 << width) - 1)).astype(np.int64)


def ints(take, n):
    how = take.number("B")
    if how == 0:
        return np.frombuffer(take.bytes(8 * n), "<i8")
    if how == 1:
        low, width = take.number("q"), take.number("B")
        return unpack(take, n, width) + low
    if how == 2:
        first, low, width = take.number("q"), take.number("q"), take.number("B")
        return np.cumsum(np.concatenate([[first], unpack(take, n - 1, width) + low])) if n else np.zeros(0, np.int64)
    if how == 3:
        runs = take.number("I")
        values, lengths = ints(take, runs), ints(take, runs)
        if lengths.sum() != n:
            raise ValueError(f"runs of {lengths.sum()} values in a column of {n}")
        return np.repeat(values, lengths)
    raise ValueError(f"ints written in the unknown way {how}")


def plain_texts(take, n):
    ends = np.concatenate([[0], np.cumsum(ints(take, n))]).astype(np.int32)
    return pa.StringArray.from_buffers(n, pa.py_buffer(ends), pa.py_buffer(bytes(take.bytes(int(ends[-1])))))


def column(kind, rows, data):
    take = Take(data)
    valid = np.ones(rows, bool)
    if take.number("B"):
        valid = np.unpackbits(np.frombuffer(take.bytes((rows + 7) // 8), np.uint8), bitorder="little")[:rows].astype(bool)
    known = int(valid.sum())
    place = np.cumsum(valid) - 1  # the number of the known value that belongs to each row
    if kind == 2 and take.number("B") == 4:
        different = plain_texts(take, take.number("I"))
        codes = ints(take, known)
        return pa.DictionaryArray.from_arrays(pa.array(codes[place] if known else place, pa.int32(), mask=~valid), different)
    if kind == 2:
        return plain_texts(take, known).take(pa.array(place, mask=~valid))
    values = ints(take, known) if kind == 0 else np.frombuffer(take.bytes(8 * known), "<f8")
    return pa.array(values[place] if known else place, pa.int64() if kind == 0 else pa.float64(), mask=~valid)


class File:
    def __init__(self, path):
        self.file = open(path, "rb")
        self.file.seek(-12, 2)
        end = self.file.tell()
        length, crc, magic = struct.unpack("<II4s", self.file.read(12))
        self.file.seek(end - length)
        take = Take(self.file.read(length))
        if magic != b"COL1" or zlib.crc32(take.data) != crc:
            raise ValueError("not a COL1 file, or a damaged one")
        self.schema = [(take.text(), take.number("B")) for _ in range(take.number("I"))]
        self.groups = [(take.number("I"), [self.chunk(take) for _ in self.schema]) for _ in range(take.number("I"))]

    @staticmethod
    def chunk(take):
        return {"offset": take.number("Q"), "length": take.number("I"), "crc": take.number("I"), "low": take.value(), "high": take.value(), "bloom": take.number("I")}

    def read(self, group, name):
        rows, chunks = self.groups[group]
        at = [n for n, _ in self.schema].index(name)
        self.file.seek(chunks[at]["offset"])
        data = self.file.read(chunks[at]["length"])
        if zlib.crc32(data) != chunks[at]["crc"]:
            raise ValueError(f"group {group}, column {name}: damaged")
        return column(self.schema[at][1], rows, data)

    def table(self, names=None):
        texts = pa.dictionary(pa.int32(), pa.string())  # one group may have a dictionary, and the next one not
        types = {name: (pa.int64(), pa.float64(), texts)[kind] for name, kind in self.schema if not names or name in names}
        fit = lambda values: values.dictionary_encode() if values.type == pa.string() else values
        parts = [pa.table({name: fit(self.read(g, name)) for name in types}) for g in range(len(self.groups))]
        return pa.concat_tables([pa.schema(types.items()).empty_table(), *parts]).unify_dictionaries()
