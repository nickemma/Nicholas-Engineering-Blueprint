# 07 Against Parquet

## The problem

You have a file format. The world has [Parquet](https://parquet.apache.org/docs/): Spark, DuckDB, Snowflake, BigQuery and every data team read and write it. If yours is so much simpler, what does Parquet have that you don't? And if you open such a file with a hex viewer, is it still a black box?

## The mental model

Nearly everything has a counterpart:

| Yours | Parquet |
|---|---|
| `COL1` at both ends, footer last | `PAR1` at both ends, footer last |
| row group, chunk | row group, column chunk |
| – | a chunk consists of **pages**, about 20,000 rows each |
| packed, runs | RLE, a mix of runs and packed groups of eight |
| dictionary | dictionary page, then codes |
| delta | DELTA_BINARY_PACKED, in blocks that each have their own width |
| nulls: one bit for each row | definition levels |
| – | general compression on top: Snappy, Zstandard |
| low, high, Bloom filter | statistics, Bloom filter, and a page index |
| your own footer | the footer in Thrift, a way to write structures |

## The pattern

Read the real bytes before you believe a description, even this one.

## Build it

### Step 1. The same rows, five times

Create `py/write.py`. It writes the events with PyArrow in its usual way, then with choices of ours, and once with DuckDB:

<!-- file: py/write.py -->
~~~python
"""Writes the same events as Parquet files, in several ways."""
import duckdb
import pyarrow.parquet as pq

import colfile

events = colfile.File("data/events.col").table()
delta = {"use_dictionary": ["tenant", "kind", "type"], "column_encoding": dict.fromkeys(["job", "happened", "units"], "DELTA_BINARY_PACKED")}
ways = {"plain": {"compression": "none"}, "snappy": {}, "delta": {"compression": "none"} | delta, "delta-zstd": {"compression": "zstd"} | delta}
for name, options in ways.items():
    pq.write_table(events, f"data/{name}.parquet", row_group_size=100_000, **options)
duckdb.sql("COPY events TO 'data/duckdb.parquet' (FORMAT parquet, ROW_GROUP_SIZE 100000)")
~~~

<!-- run: uv run -q python py/write.py && ls -l data/events.col data/*.parquet | awk '{ print $5, $9 }' | sort -n -->

~~~bash
uv run -q python py/write.py
ls -l data/events.col data/*.parquet | awk '{ print $5, $9 }' | sort -n
~~~

~~~text
$ uv run -q python py/write.py
$ ls -l data/events.col data/*.parquet | awk '{ print $5, $9 }' | sort -n
50876548 data/delta-zstd.parquet
51699201 data/events.col
58699361 data/delta.parquet
92806408 data/duckdb.parquet
121449928 data/snappy.parquet
165469326 data/plain.parquet
~~~

Your format is smaller than every Parquet file without general compression, and close to the best with it. Before you celebrate, ask why. The file `plain` is three times as large, and the bytes inside will tell.

### Step 2. The footer, by hand

<!-- run: head -c 4 data/plain.parquet | xxd && tail -c 8 data/plain.parquet | xxd -->

~~~bash
head -c 4 data/plain.parquet | xxd
tail -c 8 data/plain.parquet | xxd
~~~

~~~text
$ head -c 4 data/plain.parquet | xxd
00000000: 5041 5231                                PAR1
$ tail -c 8 data/plain.parquet | xxd
00000000: 150b 0100 5041 5231                      ....PAR1
~~~

The length of the footer, and `PAR1`. The footer itself is written in Thrift's compact protocol. A structure is a list of fields. Each starts with a byte: the upper four bits say how far the field's number is from the last one, and the lower four say the type. Numbers take 7 bits of each byte, and the eighth says whether more follows. No names are stored. For those you need the [description](https://github.com/apache/parquet-format/blob/master/src/main/thrift/parquet.thrift). Open it beside the code. Create `py/parquet.py`:

<!-- file: py/parquet.py -->
~~~python
"""Reads the footer of a Parquet file by hand, and one kind of page."""
import struct
import sys


class Thrift:
    """The compact protocol: small numbers in few bytes, fields by number, no names."""

    def __init__(self, data, at=0):
        self.data, self.at = data, at

    def varint(self):
        n = shift = 0
        while True:
            byte = self.data[self.at]
            self.at += 1
            n |= (byte & 127) << shift
            shift += 7
            if byte < 128:
                return n

    def zigzag(self):
        n = self.varint()
        return n >> 1 ^ -(n & 1)

    def value(self, kind):
        if kind in (1, 2):
            return kind == 1
        if kind == 3:
            self.at += 1
            return self.data[self.at - 1]
        if kind in (4, 5, 6):
            return self.zigzag()
        if kind == 7:
            self.at += 8
            return struct.unpack("<d", self.data[self.at - 8 : self.at])[0]
        if kind == 8:
            length = self.varint()
            self.at += length
            return self.data[self.at - length : self.at]
        if kind == 9:
            head = self.data[self.at]
            self.at += 1
            count = self.varint() if head >> 4 == 15 else head >> 4
            return [self.value(head & 15) for _ in range(count)]
        if kind == 12:
            return self.struct()
        raise ValueError(f"thrift type {kind}")

    def struct(self):
        fields, field = {}, 0
        while head := self.data[self.at]:
            self.at += 1
            field = field + (head >> 4) if head >> 4 else self.zigzag()
            fields[field] = self.value(head & 15)
        self.at += 1
        return fields


ENCODINGS = {0: "PLAIN", 2: "PLAIN_DICTIONARY", 3: "RLE", 4: "BIT_PACKED", 5: "DELTA_BINARY_PACKED", 6: "DELTA_LENGTH_BYTE_ARRAY", 7: "DELTA_BYTE_ARRAY", 8: "RLE_DICTIONARY", 9: "BYTE_STREAM_SPLIT"}


def footer(file):
    file.seek(-8, 2)
    end = file.tell()
    length, magic = struct.unpack("<I4s", file.read(8))
    assert magic == b"PAR1", "not a Parquet file"
    file.seek(end - length)
    return Thrift(file.read(length)).struct()


def main(path):
    with open(path, "rb") as file:
        meta = footer(file)
        print(meta[3], "rows in", len(meta[4]), "groups, written by", meta[6].decode())
        for column in range(len(meta[4][0][1])):
            chunks = [group[1][column][3] for group in meta[4]]
            first = chunks[0]
            low, high = (first.get(12, {}).get(k, b"") for k in (6, 5))
            show = (lambda b: b.decode()) if first[1] == 6 else (lambda b: struct.unpack("<q", b)[0])
            ways = ", ".join(ENCODINGS[e] for e in first[2])
            print(f"{first[3][0].decode():9} {sum(c[7] for c in chunks):9} bytes  {show(low)} to {show(high)}  {ways}")


if __name__ == "__main__":
    main(sys.argv[1])
~~~

<!-- run: for file in plain delta duckdb; do uv run -q python py/parquet.py data/$file.parquet; echo; done -->

~~~bash
for file in plain delta duckdb; do uv run -q python py/parquet.py data/$file.parquet; echo; done
~~~

~~~text
$ for file in plain delta duckdb; do uv run -q python py/parquet.py data/$file.parquet; echo; done
10000000 rows in 100 groups, written by parquet-cpp-arrow version 27.0.0
job        44979700 bytes  0 to 33333  PLAIN, RLE, RLE_DICTIONARY
tenant     10305499 bytes  tenant-000 to tenant-199  PLAIN, RLE, RLE_DICTIONARY
kind        2568377 bytes  checksum to sort  PLAIN, RLE, RLE_DICTIONARY
type        2555000 bytes  failed to submitted  PLAIN, RLE, RLE_DICTIONARY
happened  100310380 bytes  1793491200017888 to 1793493078696757  PLAIN, RLE, RLE_DICTIONARY
units       4681985 bytes  1 to 200  PLAIN, RLE, RLE_DICTIONARY

10000000 rows in 100 groups, written by parquet-cpp-arrow version 27.0.0
job         1493339 bytes  0 to 33333  RLE, DELTA_BINARY_PACKED
tenant     10305499 bytes  tenant-000 to tenant-199  PLAIN, RLE, RLE_DICTIONARY
kind        2568377 bytes  checksum to sort  PLAIN, RLE, RLE_DICTIONARY
type        2555000 bytes  failed to submitted  PLAIN, RLE, RLE_DICTIONARY
happened   36707436 bytes  1793491200017888 to 1793493078696757  RLE, DELTA_BINARY_PACKED
units       5005679 bytes  1 to 200  RLE, DELTA_BINARY_PACKED

10000000 rows in 100 groups, written by DuckDB version v2.0.1 (build 8d78114e90)
job        23377168 bytes  0 to 33333  PLAIN
tenant      7739152 bytes  tenant-000 to tenant-199  PLAIN_DICTIONARY
kind        1727841 bytes  checksum to sort  PLAIN_DICTIONARY
type         569637 bytes  failed to submitted  PLAIN_DICTIONARY
happened   55524895 bytes  1793491200017888 to 1793493078696757  PLAIN
units       3737741 bytes  1 to 200  PLAIN_DICTIONARY
~~~

70 lines, and a file from any of these systems tells you how it was written. Three things to see:

- **PyArrow's usual way** makes a dictionary for *every* column, even for the times, where nearly all values are different. When the dictionary gets too large, it goes on without one: that's the `PLAIN` in the list. So `happened` takes 100 MB, more than plain numbers would.
- **With delta encoding**, `job` and `happened` get close to yours. Nobody chose it for you. The default has to work for every reader, also for old ones.
- **DuckDB** makes other choices again: plain numbers for `job` and `happened`, and Snappy over everything. Snappy finds that `type` repeats the same three codes over and over, so that column gets tiny. A format says what a file may look like. How good it is depends on the *writer*.

If your company's files are too large, print this list before you buy anything.

### Step 3. One page, by hand

Now the values. A chunk is a row of pages, and each page starts with a header in Thrift. First comes the dictionary, and then the codes. Append to the program, above its last two lines:

<!-- edit: py/parquet.py -->
~~~python
if __name__ == "__main__":
    main(sys.argv[1])
~~~
~~~python
def codes(data, at, n, width):
    """Runs and packed groups of eight, in any order. The lowest bit of the head says which."""
    found, thrift = [], Thrift(data, at)
    while len(found) < n:
        head = thrift.varint()
        size = (head >> 1) * width if head & 1 else (width + 7) // 8
        number = int.from_bytes(data[thrift.at : thrift.at + size], "little")
        thrift.at += size
        if head & 1:
            found += [number >> i * width & (1 << width) - 1 for i in range((head >> 1) * 8)]
        else:
            found += [number] * (head >> 1)
    return found[:n]


def texts(path, column, group=0):
    """All values of a text column in one group, if it has a dictionary, no unknown values and no compression."""
    with open(path, "rb") as file:
        chunk = footer(file)[4][group][1][column][3]
        file.seek(chunk[11])
        thrift = Thrift(file.read(chunk[7]))
    head, words, values = thrift.struct(), [], []
    for _ in range(head[7][1]):
        length = int.from_bytes(thrift.data[thrift.at : thrift.at + 4], "little")
        words.append(thrift.data[thrift.at + 4 : thrift.at + 4 + length].decode())
        thrift.at += 4 + length
    while thrift.at < len(thrift.data):
        head = thrift.struct()
        page, levels = head[8], thrift.data[thrift.at : thrift.at + head[8][5]]
        start = thrift.at + page[5] + page[6]
        if not values:
            print("dictionary:", words)
            print("first page:", page[1], "rows, levels", levels.hex(" "), "| width", thrift.data[start], "| data", thrift.data[start + 1 : start + 9].hex(" "))
        values += [words[code] for code in codes(thrift.data, start + 1, page[1], thrift.data[start])]
        thrift.at += head[3]
    return values


if __name__ == "__main__":
    main(sys.argv[1])
~~~

And compare it with PyArrow's own answer:

<!-- run: printf '%s\n' 'import sys' 'sys.path.insert(0, "py")' 'import parquet, pyarrow.parquet as pq' 'mine = parquet.texts("data/plain.parquet", 3)' 'theirs = pq.ParquetFile("data/plain.parquet").read_row_group(0, columns=["type"])["type"].to_pylist()' 'print(len(mine), mine[:4], mine == theirs)' | (uv run -q python -) -->

~~~bash
uv run -q python - <<'E'
import sys
sys.path.insert(0, "py")
import parquet, pyarrow.parquet as pq
mine = parquet.texts("data/plain.parquet", 3)
theirs = pq.ParquetFile("data/plain.parquet").read_row_group(0, columns=["type"])["type"].to_pylist()
print(len(mine), mine[:4], mine == theirs)
E
~~~

~~~text
$ uv run -q python - <<'E'
import sys
sys.path.insert(0, "py")
import parquet, pyarrow.parquet as pq
mine = parquet.texts("data/plain.parquet", 3)
theirs = pq.ParquetFile("data/plain.parquet").read_row_group(0, columns=["type"])["type"].to_pylist()
print(len(mine), mine[:4], mine == theirs)
E
dictionary: ['submitted', 'started', 'finished', 'failed']
first page: 20000 rows, levels c0 b8 02 01 | width 2 | data 7f 24 4d 92 24 49 92 24
100000 ['submitted', 'started', 'finished', 'submitted'] True
~~~

Take the first page apart with a pencil:

- `levels`: the definition levels of 20,000 rows in four bytes. `c0 b8 02` is a number with 7 bits in each byte: 40,000. The lowest bit is 0, so it's a run, and it's 20,000 long. Its value is `01`: *there's a value*. So if nothing is missing, that costs four bytes for a page.
- `data`: the first bytes are the head of a packed part. After it come codes with 2 bits each, the lowest first. Write out the first byte after the head: which types are the first four events?

### Step 4. How much is read?

A file can be small and still need a lot of reading. Ask both formats for one hour, and count. Create `py/reads.py`:

<!-- file: py/reads.py -->
~~~python
"""How much of a Parquet file does PyArrow read to find the events of one hour?"""
import os
import sys

import pyarrow.parquet as pq


class Counted:
    """Passes everything on to a file, and counts."""

    closed = False

    def __init__(self, path):
        self.file, self.bytes, self.reads = open(path, "rb"), 0, 0

    def __getattr__(self, name):
        return getattr(self.file, name)

    def read(self, n=-1):
        data = self.file.read(n)
        self.bytes, self.reads = self.bytes + len(data), self.reads + 1
        return data


for path in sys.argv[1:]:
    file = Counted(path)
    hour = [("happened", ">=", 1793530800000000), ("happened", "<=", 1793534400000000)]
    rows = pq.read_table(file, columns=["happened"], filters=hour).num_rows
    print(f"{path}: {rows} rows, {file.bytes / 1000:.0f} kB in {file.reads} reads")

# PyArrow's threads may still be letting go of our files. If Python shuts down just then, both
# can wait for each other forever. So print everything, and leave without the shutdown.
sys.stdout.flush()
os._exit(0)
~~~

The last two lines look odd, and they're there for a reason. Without them, about 1 run in 500 printed everything and then never ended. PyArrow reads with threads of its own, and they need Python to let go of a file that's a Python object. Once Python is shutting down, it stops any thread that asks for it, and PyArrow waits for that thread.

<!-- run: uv run -q python py/reads.py data/plain.parquet data/delta.parquet data/duckdb.parquet && strace -f -e trace=pread64 -o /tmp/trace target/release/col count data/events.col happened 1793530800000000 1793534400000000 && awk '{ bytes += $NF } END { print bytes / 1000 " kB in " NR " reads" }' /tmp/trace -->

~~~bash
uv run -q python py/reads.py data/plain.parquet data/delta.parquet data/duckdb.parquet
strace -f -e trace=pread64 -o /tmp/trace target/release/col count data/events.col happened 1793530800000000 1793534400000000
awk '{ bytes += $NF } END { print bytes / 1000 " kB in " NR " reads" }' /tmp/trace
~~~

~~~text
$ uv run -q python py/reads.py data/plain.parquet data/delta.parquet data/duckdb.parquet
data/plain.parquet: 216027 rows, 3143 kB in 5 reads
data/delta.parquet: 216027 rows, 1167 kB in 4 reads
data/duckdb.parquet: 216027 rows, 1798 kB in 5 reads
$ strace -f -e trace=pread64 -o /tmp/trace target/release/col count data/events.col happened 1793530800000000 1793534400000000
216027 rows, 3 of 100 groups read, 1087 kB
$ awk '{ bytes += $NF } END { print bytes / 1000 " kB in " NR " reads" }' /tmp/trace
1131.07 kB in 8 reads
~~~

The same idea works in all of them: read the footer, skip 97 groups, read three chunks. That's between 1 and 3 MB, out of 10 million rows.

So why does the world use Parquet, and not something like yours? Not because of the size. Look at the table at the top again, and find the reasons:

- **Pages** let a reader skip *within* a group, and unpack 20,000 rows at a time instead of 100,000.
- **Levels** carry any nesting.
- **Blocks with their own width**: one strange value makes only its small block wide. In yours, it's the whole chunk.
- **General compression** helps where no encoding fits, like with long texts.
- And the main one: **everything reads it.** That took more than ten years, a specification, and test files that all implementations share.

So use Parquet at work. You now know what to look for in it.

## Break it

One strange value. Let a single event in each group have a broken clock, and look at both formats:

<!-- run: printf '%s\n' 'import sys' 'sys.path.insert(0, "py")' 'import colfile, numpy as np, pyarrow as pa, pyarrow.parquet as pq' 'happened = colfile.File("data/events.col").table(["happened"])["happened"].to_numpy()[:100_000].copy()' 'def sizes(name):' '    pq.write_table(pa.table({"happened": happened}), "/tmp/one.parquet", compression="none", use_dictionary=False, column_encoding="DELTA_BINARY_PACKED")' '    steps = np.diff(happened)' '    yours = [(100_000 * int(x.max() - x.min()).bit_length() + 7) // 8 for x in (happened, steps)]' '    print(f"{name}: Parquet {pq.ParquetFile('\''/tmp/one.parquet'\'').metadata.row_group(0).total_byte_size}, yours {min(yours)}")' 'sizes("good clocks")' 'happened[50_000] = 0' 'sizes("one bad clock")' | (uv run -q python -) -->

~~~bash
uv run -q python - <<'E'
import sys
sys.path.insert(0, "py")
import colfile, numpy as np, pyarrow as pa, pyarrow.parquet as pq
happened = colfile.File("data/events.col").table(["happened"])["happened"].to_numpy()[:100_000].copy()
def sizes(name):
    pq.write_table(pa.table({"happened": happened}), "/tmp/one.parquet", compression="none", use_dictionary=False, column_encoding="DELTA_BINARY_PACKED")
    steps = np.diff(happened)
    yours = [(100_000 * int(x.max() - x.min()).bit_length() + 7) // 8 for x in (happened, steps)]
    print(f"{name}: Parquet {pq.ParquetFile('/tmp/one.parquet').metadata.row_group(0).total_byte_size}, yours {min(yours)}")
sizes("good clocks")
happened[50_000] = 0
sizes("one bad clock")
E
~~~

~~~text
$ uv run -q python - <<'E'
import sys
sys.path.insert(0, "py")
import colfile, numpy as np, pyarrow as pa, pyarrow.parquet as pq
happened = colfile.File("data/events.col").table(["happened"])["happened"].to_numpy()[:100_000].copy()
def sizes(name):
    pq.write_table(pa.table({"happened": happened}), "/tmp/one.parquet", compression="none", use_dictionary=False, column_encoding="DELTA_BINARY_PACKED")
    steps = np.diff(happened)
    yours = [(100_000 * int(x.max() - x.min()).bit_length() + 7) // 8 for x in (happened, steps)]
    print(f"{name}: Parquet {pq.ParquetFile('/tmp/one.parquet').metadata.row_group(0).total_byte_size}, yours {min(yours)}")
sizes("good clocks")
happened[50_000] = 0
sizes("one bad clock")
E
good clocks: Parquet 367097, yours 362500
one bad clock: Parquet 367812, yours 637500
~~~

One event in 100,000, and your column nearly doubles. Parquet hardly notices. Real data always has such values. A better packing is one of the [exercises](../exercises.md).

## A format that's in use

There's one part that no lesson has shown you, and it's the hardest one: *changing* a format. Your files are out there. Floats are the last column type that you store plainly, 8 bytes each, and Switchyard wants to store amounts like `12.99`. Nearly all of them have two decimals.

Your job, before the gate: **make floats with few decimals small.** Four rules:

1. Every value comes back with *exactly* the same bits, whatever it is: `0.1 + 0.2`, `-0.0`, `NaN`.
2. Every file that was written until today can still be read, by Rust and by Python.
3. An *old* reader that gets a new file must refuse it, if it can't read it rightly. It must never give wrong numbers.
4. A hostile file still can't do any harm.

`FORMAT.md` changes first. Think about rule 3 before you write any code: what does your old reader look at, and in which order? You can't change the old readers any more. That's what makes this different from all other code in this module.

## Check it

<!-- run: set -o pipefail && cargo test -q 2>&1 | grep -E 'test result: ok. [23]' && cargo clippy -q --all-targets -- -D warnings -->

~~~bash
cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
cargo clippy -q --all-targets -- -D warnings
~~~

~~~text
$ cargo test -q 2>&1 | grep -E 'test result: ok. [23]'
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.82s
test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.18s
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.12s
$ cargo clippy -q --all-targets -- -D warnings
~~~

**Explain it:** What's a page for? Why did PyArrow need 100 MB for the times, and how would you find that out about a file at work? What do the four bytes of levels say? Why does one bad clock hurt your format more? Who has to be able to read a new file, and who has to refuse it?

**Read.** The [encodings of Parquet](https://parquet.apache.org/docs/file-format/data-pages/encodings/), the part about DELTA_BINARY_PACKED. Then Maximilian Kuschewski and others, [*BtrBlocks: Efficient Columnar Compression for Data Lakes*](https://www.cs.cit.tum.de/fileadmin/w00cfj/dis/papers/btrblocks.pdf) (2023), section 2. How does it choose an encoding without trying all of them on all values?

Now do the job, and run the [gate](../gate/README.md). After that, [the query engine](../../03-a-query-engine/README.md) asks SQL questions to your files.
