"""Files for the gate, and what Python readers say about them.

files.py write DIR            an old file, written from the FORMAT.md of lesson 06, and what's in it
files.py read FILE READER     compare what a reader (a directory with colfile.py) finds with FILE's list
files.py old FILE READER      the same, but the reader may refuse the file
"""
import os
import random
import struct
import sys
import zlib

rng = random.Random(int(os.environ["GATE_SEED"]))


def packed(values, width):
    return sum(v << i * width for i, v in enumerate(values)).to_bytes((len(values) * width + 7) // 8, "little")


def ints(values, ways=(0, 1, 2, 3)):
    """Any allowed way, also ones that no sensible writer would choose."""
    steps = [b - a for a, b in zip(values, values[1:])]
    how = rng.choice(ways)
    low, slack = min(values, default=0), rng.randrange(3)
    width = min(56, (max(values, default=0) - low).bit_length() + slack)
    if how == 1 and max(values, default=0) - low < 1 << width:
        return struct.pack("<BqB", 1, low, width) + packed([v - low for v in values], width)
    low = min(steps, default=0)
    width = min(56, (max(steps, default=0) - low).bit_length() + slack)
    if how == 2 and max(steps, default=0) - low < 1 << width and abs(low) < 1 << 62:
        return struct.pack("<BqqB", 2, values[0] if values else 0, low, width) + packed([s - low for s in steps], width)
    if how == 3:
        runs = []
        for value in values:
            if runs and runs[-1][0] == value and rng.random() < 0.9:  # equal runs side by side are allowed
                runs[-1][1] += 1
            else:
                runs.append([value, 1])
        return struct.pack("<BI", 3, len(runs)) + ints([r[0] for r in runs], (0, 1, 2)) + ints([r[1] for r in runs], (0, 1, 2))
    return b"\0" + struct.pack(f"<{len(values)}q", *values)


def chunk(kind, values):
    known = [v for v in values if v is not None]
    out = b"\0"
    if len(known) < len(values) or rng.random() < 0.3:  # the bits may be there although nothing is missing
        out = b"\1" + packed([v is not None for v in values], 1)
    if kind == 0:
        return out + ints(known)
    if kind == 1:
        return out + struct.pack(f"<{len(known)}d", *known)
    if rng.random() < 0.5:
        texts = [t.encode() for t in known]
        return out + b"\0" + ints([len(t) for t in texts]) + b"".join(texts)
    words = [*{*known}, *(["never used"] if len({*known}) < len(known) else [])]
    rng.shuffle(words)
    texts = [w.encode() for w in words]
    return out + struct.pack("<BI", 4, len(words)) + ints([len(t) for t in texts]) + b"".join(texts) + ints([words.index(k) for k in known])


def text(value):
    data = value.encode()
    return struct.pack("<I", len(data)) + data


def line(values):
    show = {int: str, float: lambda v: struct.pack(">d", v).hex(), str: lambda v: f"'{v}'", type(None): lambda v: "-"}
    return " ".join(show[type(v)](v) for v in values) + "\n"


def write(folder):
    kinds = [0, 1, 2, 0, 2]
    body, lines, groups = b"COL1", "", b""
    count = 40
    for g in range(count):
        rows = rng.choice((0, 1, 2, 9, 200))
        groups += struct.pack("<I", rows)
        for kind in kinds:
            most = rng.choice((1, 9, 5000, 1 << 40, 1 << 63))
            slope = rng.choice((0, 0, 1000))
            make = {
                0: lambda i: rng.randrange(most) - (most >> 1) + i * slope if rng.random() < 0.6 else 3,
                1: lambda i: rng.choice((rng.randrange(100_000) / 100, 0.1 + 0.2, -0.0, 1e300)),
                2: lambda i: f"größe-{rng.randrange(most)}",
            }[kind]
            values = [None if g % 2 and rng.random() < 0.2 else make(i) for i in range(rows)]
            data = chunk(kind, values)
            groups += struct.pack("<QII", len(body), len(data), zlib.crc32(data)) + b"\0\0" + struct.pack("<I", 0)
            body += data
            lines += line(values)
    footer = struct.pack("<I", len(kinds)) + b"".join(text(f"column {i}") + bytes([kind]) for i, kind in enumerate(kinds))
    footer += struct.pack("<I", count) + groups
    with open(f"{folder}/old.col", "wb") as file:
        file.write(body + footer + struct.pack("<II", len(footer), zlib.crc32(footer)) + b"COL1")
    with open(f"{folder}/old.txt", "w") as file:
        file.write(lines)


def dump(path):
    import colfile

    file = colfile.File(path)
    return "".join(line(file.read(g, name).to_pylist()) for g in range(len(file.groups)) for name, _ in file.schema)


if __name__ == "__main__":
    what, path = sys.argv[1:3]
    if what == "write":
        write(path)
        sys.exit()
    sys.path.insert(0, sys.argv[3])
    with open(path.removesuffix(".col") + ".txt") as file:
        wanted = file.read()
    try:
        found = dump(path)
    except Exception as error:  # whatever it is, nobody got a wrong number
        if what == "read":
            raise
        print(f"refused: {type(error).__name__}: {error}")
        sys.exit()
    if found != wanted:
        at = next(i for i, (a, b) in enumerate(zip(found.splitlines(), wanted.splitlines())) if a != b)
        sys.exit(f"column {at} of the file: found {found.splitlines()[at][:150]}\nbut it's {wanted.splitlines()[at][:150]}")
    print("read it all, and rightly")
