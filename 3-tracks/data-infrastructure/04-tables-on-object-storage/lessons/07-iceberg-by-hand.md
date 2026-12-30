# 07 Iceberg by hand

## The problem

Nobody at work will use your format. They'll use Iceberg, or Delta Lake, through a library with a hundred thousand lines, and one day a table will say something strange. Then it's good to know that it's only files, that you can open every one of them, and that you've built each of these ideas yourself.

## The mental model

Iceberg's four kinds of files, and yours:

| Iceberg | Yours | Different |
|---|---|---|
| Metadata file, JSON: columns, all snapshots | `snapshots/00000007.json` | One file knows *all* versions. Yours knows one. |
| Manifest list, Avro: the manifests of one snapshot | The list `manifests` in the snapshot | It also has bounds for whole manifests, so that these can be skipped, too. |
| Manifest, Avro: data files with bounds | `manifests/*.json` | One lowest and highest value for each column of a *file*. |
| Data file, Parquet | `data/*.col` | The number of each column is in the file itself. |

And one big difference: **who decides which version is the newest?** Yours does it with a name that can only be created once. Iceberg's metadata files have random names, and a **catalog** has a pointer to the current one. A commit asks the catalog: "make it *this* file, but only if it's still *that* one." The catalog is a small service with a database behind it. It's the one part of a lake that isn't in the bucket.

## The pattern

When you meet a large system, look for the few ideas that you already know in it. Then read the bytes to see whether you're right.

## Build it

### Step 1. A real table

PyIceberg is the official library for Python. Here, its catalog is a small SQLite file:

<!-- edit: pyproject.toml -->
~~~toml
dependencies = ["duckdb==2.0.1", "numpy>=2.3", "pyarrow==27.0.0"]
~~~
~~~toml
dependencies = [
    "duckdb==2.0.1",
    "numpy>=2.3",
    "pyarrow==27.0.0",
    "pyiceberg[pyarrow,sql-sqlite]==0.12.0",
]
~~~

<!-- file: py/make_iceberg.py -->
~~~python
"""Makes a small Iceberg table with the official library: two loads, a renamed column, and a delete."""
import glob
import shutil
from pathlib import Path

import pyarrow as pa
from pyiceberg.catalog.sql import SqlCatalog

import colfile

home = Path("data/ice").absolute()
shutil.rmtree(home, ignore_errors=True)
home.mkdir(parents=True)
catalog = SqlCatalog("lab", uri=f"sqlite:///{home}/catalog.db", warehouse=f"file://{home}")
catalog.create_namespace("shop")


def rows(files):
    table = pa.concat_tables(colfile.File(name).table() for name in files)
    return pa.table({name: table[name].cast(pa.string()) if name in ("tenant", "kind", "type") else table[name] for name in table.column_names})


files = sorted(glob.glob("data/small/*.col"))
first, second = rows(files[:3]), rows(files[3:5])
table = catalog.create_table("shop.events", first.schema)
table.append(first)
with table.update_schema() as change:
    change.rename_column("units", "seconds")
table.append(second.rename_columns([name if name != "units" else "seconds" for name in second.column_names]))
table.delete("tenant = 'tenant-000'")
print(table.scan().to_arrow().num_rows, "rows, says the library")
~~~

<!-- run: uv run -q python py/make_iceberg.py && find data/ice -type f | sed -E 's/[0-9a-f]{8}-[0-9a-f-]{27}/…/; s/snap-[0-9]*/snap-…/' | cut -d/ -f3- | sort | uniq -c && printf '%s\n' 'import json, sqlite3' '[now, before] = sqlite3.connect("data/ice/catalog.db").execute("SELECT metadata_location, previous_metadata_location FROM iceberg_tables").fetchone()' 'meta = json.load(open(now.removeprefix("file://")))' 'print("now:", now[-52:-47], "before:", before[-52:-47])' 'print("last-column-id:", meta["last-column-id"], [[f"{f['\''id'\'']} {f['\''name'\'']}" for f in s["fields"]][-1] for s in meta["schemas"]])' 'print([(s["summary"]["operation"], s["summary"]["total-data-files"], s["summary"]["total-records"]) for s in meta["snapshots"]])' | (uv run -q python -) -->

~~~bash
uv run -q python py/make_iceberg.py
find data/ice -type f | sed -E 's/[0-9a-f]{8}-[0-9a-f-]{27}/…/; s/snap-[0-9]*/snap-…/' | cut -d/ -f3- | sort | uniq -c
uv run -q python - <<'E'
import json, sqlite3
[now, before] = sqlite3.connect("data/ice/catalog.db").execute("SELECT metadata_location, previous_metadata_location FROM iceberg_tables").fetchone()
meta = json.load(open(now.removeprefix("file://")))
print("now:", now[-52:-47], "before:", before[-52:-47])
print("last-column-id:", meta["last-column-id"], [[f"{f['id']} {f['name']}" for f in s["fields"]][-1] for s in meta["schemas"]])
print([(s["summary"]["operation"], s["summary"]["total-data-files"], s["summary"]["total-records"]) for s in meta["snapshots"]])
E
~~~

~~~text
$ uv run -q python py/make_iceberg.py
8287 rows, says the library
$ find data/ice -type f | sed -E 's/[0-9a-f]{8}-[0-9a-f-]{27}/…/; s/snap-[0-9]*/snap-…/' | cut -d/ -f3- | sort | uniq -c
      1 catalog.db
      3 shop/events/data/00000-0-….parquet
      1 shop/events/data/00000-1-….parquet
      1 shop/events/metadata/00000-….metadata.json
      1 shop/events/metadata/00001-….metadata.json
      1 shop/events/metadata/00002-….metadata.json
      1 shop/events/metadata/00003-….metadata.json
      1 shop/events/metadata/00004-….metadata.json
      1 shop/events/metadata/snap-……231fe7422e8.avro
      1 shop/events/metadata/snap-……4448cdde8ca.avro
      1 shop/events/metadata/snap-……97903623ddf.avro
      3 shop/events/metadata/…-m0.avro
      1 shop/events/metadata/…-m1.avro
$ uv run -q python - <<'E'
import json, sqlite3
[now, before] = sqlite3.connect("data/ice/catalog.db").execute("SELECT metadata_location, previous_metadata_location FROM iceberg_tables").fetchone()
meta = json.load(open(now.removeprefix("file://")))
print("now:", now[-52:-47], "before:", before[-52:-47])
print("last-column-id:", meta["last-column-id"], [[f"{f['id']} {f['name']}" for f in s["fields"]][-1] for s in meta["schemas"]])
print([(s["summary"]["operation"], s["summary"]["total-data-files"], s["summary"]["total-records"]) for s in meta["snapshots"]])
E
now: 4-6cc before: 3-b16
last-column-id: 6 ['6 units', '6 seconds']
[('append', '1', '6000'), ('append', '2', '10000'), ('overwrite', '2', '8287')]
~~~

- **Five metadata files** for five changes: create, append, rename, append, delete. Each is a whole description of the table.
- **`last-column-id`**, the thing that you built in lesson 04 after the accident with the discount. Column 6 was `units` in the first schema, and it's `seconds` in the second.

### Step 2. Read it without the library

Manifests are in Avro, a format for rows. A file has its schema at the beginning, and after that come records without any names, one value after the other. So a reader has to follow the schema step by step. That's 60 lines:

<!-- file: py/iceberg.py -->
~~~python
"""Reads an Iceberg table without Iceberg's library. iceberg.py CATALOG TABLE"""
import io
import json
import sqlite3
import struct
import sys
import zlib

import pyarrow as pa
import pyarrow.parquet as pq


class Avro:
    """A file of records. Its schema is written at the beginning, as JSON."""

    def __init__(self, data):
        self.data = io.BytesIO(data)
        assert self.data.read(4) == b"Obj\x01", "not an Avro file"
        self.meta = self.value({"type": "map", "values": "bytes"})
        self.end = self.data.read(16)  # stands behind every block

    def long(self):
        """Seven bits at a time, lowest first. The last bit of the result is the sign."""
        result = shift = 0
        while True:
            byte = self.data.read(1)[0]
            result |= (byte & 127) << shift
            if byte < 128:
                return result >> 1 ^ -(result & 1)
            shift += 7

    def value(self, schema):
        if isinstance(schema, list):  # one of several types: first which one
            return self.value(schema[self.long()])
        kind = schema["type"] if isinstance(schema, dict) else schema
        if isinstance(kind, (dict, list)):
            return self.value(kind)
        if kind == "record":
            return {field["name"]: self.value(field["type"]) for field in schema["fields"]}
        if kind in ("array", "map"):
            items = []
            while count := self.long():
                if count < 0:  # then the size in bytes follows, for those who want to skip it
                    count, _ = -count, self.long()
                for _ in range(count):
                    key = self.value("string") if kind == "map" else None
                    items.append((key, self.value(schema["values"])) if kind == "map" else self.value(schema["items"]))
            return dict(items) if kind == "map" else items
        if kind in ("bytes", "string"):
            data = self.data.read(self.long())
            return data if kind == "bytes" else data.decode()
        if kind == "fixed":
            return self.data.read(schema["size"])
        if kind == "boolean":
            return self.data.read(1) == b"\x01"
        if kind in ("float", "double"):
            return struct.unpack("<f" if kind == "float" else "<d", self.data.read(4 if kind == "float" else 8))[0]
        if kind in ("int", "long"):
            return self.long()
        assert kind == "null", kind

    def records(self):
        schema, codec = json.loads(self.meta["avro.schema"]), self.meta.get("avro.codec", b"null")
        while self.data.tell() < len(self.data.getbuffer()):
            count, size = self.long(), self.long()
            block = self.data.read(size)
            if codec != b"null":
                assert codec == b"deflate", codec
                block = zlib.decompress(block, -15)
            assert self.data.read(16) == self.end, "a damaged block"
            inside = Avro.__new__(Avro)
            inside.data = io.BytesIO(block)
            yield from (inside.value(schema) for _ in range(count))


def read(url):
    return open(url.removeprefix("file://"), "rb").read()


def files(manifest_list):
    """All data files of one snapshot."""
    for manifest in Avro(read(manifest_list)).records():
        assert manifest["content"] == 0, "this table has lists of deleted rows, and we can't read them"
        for entry in Avro(read(manifest["manifest_path"])).records():
            if entry["status"] != 2:  # 0: was there before, 1: new, 2: deleted by this snapshot
                yield entry["data_file"]


def table(meta, snapshot):
    """The rows of one snapshot, with today's column names."""
    fields = next(s for s in meta["schemas"] if s["schema-id"] == meta["current-schema-id"])["fields"]
    parts = []
    for file in files(snapshot["manifest-list"]):
        rows = pq.read_table(file["file_path"].removeprefix("file://"))  # by its path: see below
        places = {int(field.metadata[b"PARQUET:field_id"]): i for i, field in enumerate(rows.schema)}
        parts.append(pa.table({f["name"]: rows.column(places[f["id"]]) if f["id"] in places else pa.nulls(len(rows)) for f in fields}))
    return pa.concat_tables(parts, promote_options="permissive")


if __name__ == "__main__":
    [location] = sqlite3.connect(sys.argv[1]).execute("SELECT metadata_location FROM iceberg_tables WHERE table_name = ?", [sys.argv[2]]).fetchone()
    meta = json.loads(read(location))
    print("the catalog says:", location.split("/metadata/")[1][:5])
    for snapshot in meta["snapshots"]:
        rows = table(meta, snapshot)
        print(f"{snapshot['summary']['operation']:10} {len(list(files(snapshot['manifest-list'])))} files {rows.num_rows:6} rows, columns {', '.join(rows.column_names)}")
        if snapshot["snapshot-id"] == meta["current-snapshot-id"]:
            print("sum of seconds:", pa.compute.sum(rows["seconds"]).as_py())
    file = next(files(meta["snapshots"][-1]["manifest-list"]))
    low = {bound["key"]: bound["value"] for bound in file["lower_bounds"]}
    print("lowest job in a file:", struct.unpack("<q", low[1])[0], " lowest tenant:", low[2].decode())
~~~

<!-- run: uv run -q python py/iceberg.py data/ice/catalog.db events -->

~~~bash
uv run -q python py/iceberg.py data/ice/catalog.db events
~~~

~~~text
$ uv run -q python py/iceberg.py data/ice/catalog.db events
the catalog says: 00004
append     1 files   6000 rows, columns job, tenant, kind, type, happened, seconds
append     2 files  10000 rows, columns job, tenant, kind, type, happened, seconds
overwrite  2 files   8287 rows, columns job, tenant, kind, type, happened, seconds
sum of seconds: 129819
lowest job in a file: 2000  lowest tenant: tenant-001
~~~

The last version has as many rows as the library says. The old file calls the last column `units`, and we show `seconds`, because we went by the number. And the bounds are there, too, as bytes.

Why does `table()` give PyArrow a path, when `read()` could give it the bytes? PyArrow reads with threads of its own. If those threads hold an object of Python's, they need Python once more to give it back. If Python is already closing at that moment, since version 3.14 it stops such a thread for ever, and the program waits for the thread and never ends. Our first version gave it the bytes, and once it hung like that, after it had printed every correct result. We then repeated only the reading, in a small program of its own: with the bytes, 10 of 796 runs hung, and with a path 0 of 1,260.

## Break it

### The folder isn't the table

This still happens at work every week. Somebody finds the Parquet files, and reads them all:

<!-- run: printf '%s\n' 'import duckdb' 'print(duckdb.sql("SELECT count(*), count(units), count(seconds), count(*) FILTER (tenant = '\''tenant-000'\'') AS deleted_customer FROM read_parquet('\''data/ice/shop/events/data/*.parquet'\'', union_by_name=true)"))' | (uv run -q python -) -->

~~~bash
uv run -q python - <<'E'
import duckdb
print(duckdb.sql("SELECT count(*), count(units), count(seconds), count(*) FILTER (tenant = 'tenant-000') AS deleted_customer FROM read_parquet('data/ice/shop/events/data/*.parquet', union_by_name=true)"))
E
~~~

~~~text
$ uv run -q python - <<'E'
import duckdb
print(duckdb.sql("SELECT count(*), count(units), count(seconds), count(*) FILTER (tenant = 'tenant-000') AS deleted_customer FROM read_parquet('data/ice/shop/events/data/*.parquet', union_by_name=true)"))
E
┌──────────────┬──────────────┬──────────────────┬──────────────────┐
│ count_star() │ count(units) │ count("seconds") │ deleted_customer │
│    int64     │    int64     │      int64       │      int64       │
├──────────────┼──────────────┼──────────────────┼──────────────────┤
│        18287 │         1926 │             3922 │             1713 │
└──────────────┴──────────────┴──────────────────┴──────────────────┘
~~~

Rows that were deleted, rows that are there twice, and one column that became two. Each file is fine. Only the list knows which of them belong together.

### Two writers

<!-- file: py/two_writers.py -->
~~~python
"""Two writers with the official library. Both have read the same version of the table."""
from pathlib import Path

from pyiceberg.catalog.sql import SqlCatalog
from pyiceberg.exceptions import CommitFailedException, ValidationException

home = Path("data/ice").absolute()
catalog = SqlCatalog("lab", uri=f"sqlite:///{home}/catalog.db", warehouse=f"file://{home}")


def both(what, ada_does, ben_does):
    ada, ben = catalog.load_table("shop.events"), catalog.load_table("shop.events")
    ada_does(ada)
    try:
        ben_does(ben)
        print(f"{what}: both worked, {catalog.load_table('shop.events').scan().to_arrow().num_rows} rows")
    except (CommitFailedException, ValidationException) as error:
        print(f"{what}: {type(error).__name__}, {str(error).split(' for ')[0]}")


rows = catalog.load_table("shop.events").scan(row_filter="tenant = 'tenant-001'", limit=10).to_arrow()
both("append and append", lambda table: table.append(rows), lambda table: table.append(rows))
both("append and delete", lambda table: table.append(rows), lambda table: table.delete("tenant = 'tenant-001'"))
~~~

<!-- run: uv run -q python py/two_writers.py -->

~~~bash
uv run -q python py/two_writers.py
~~~

~~~text
$ uv run -q python py/two_writers.py
Commit failed due to a concurrent update, retrying (1/4) in 105 ms
Commit failed due to a concurrent update, retrying (1/4) in 105 ms
append and append: both worked, 8307 rows
append and delete: ValidationException, Added data files were found matching the filter
~~~

Ada and Ben both start from the same version. Two appends work: the second one is refused by the catalog, looks again, and commits on top, like your `commit`. But when Ben *deletes* the rows of a customer while Ada is adding some for the same customer, the library refuses, and asks Ben to start again.

Yours wouldn't. Your `delete` only checks that its own files are still there. Is that wrong? It depends on what you promise. Ben's delete could have run just before Ada's append, and then the result would be the same as yours. So nothing impossible has happened. But for a change that must know *all* rows with some key, it isn't enough to look at your own files. Remember that sentence. The gate will ask you about it.

## Check it

<!-- run: printf '%s\n' 'import subprocess' 'from pathlib import Path' 'from pyiceberg.table import StaticTable' 'import sqlite3' '[location] = sqlite3.connect("data/ice/catalog.db").execute("SELECT metadata_location FROM iceberg_tables").fetchone()' 'rows = StaticTable.from_metadata(location).scan().to_arrow()' 'print(rows.num_rows, "rows, says the library")' | (uv run -q python -) && uv run -q python py/iceberg.py data/ice/catalog.db events | sed -n '/^sum/!p' | tail -2 | head -1 && docker rm -f lab-store > /dev/null -->

~~~bash
uv run -q python - <<'E'
import subprocess
from pathlib import Path
from pyiceberg.table import StaticTable
import sqlite3
[location] = sqlite3.connect("data/ice/catalog.db").execute("SELECT metadata_location FROM iceberg_tables").fetchone()
rows = StaticTable.from_metadata(location).scan().to_arrow()
print(rows.num_rows, "rows, says the library")
E
uv run -q python py/iceberg.py data/ice/catalog.db events | sed -n '/^sum/!p' | tail -2 | head -1
docker rm -f lab-store > /dev/null
~~~

~~~text
$ uv run -q python - <<'E'
import subprocess
from pathlib import Path
from pyiceberg.table import StaticTable
import sqlite3
[location] = sqlite3.connect("data/ice/catalog.db").execute("SELECT metadata_location FROM iceberg_tables").fetchone()
rows = StaticTable.from_metadata(location).scan().to_arrow()
print(rows.num_rows, "rows, says the library")
E
8317 rows, says the library
$ uv run -q python py/iceberg.py data/ice/catalog.db events | sed -n '/^sum/!p' | tail -2 | head -1
append     5 files   8317 rows, columns job, tenant, kind, type, happened, seconds
$ docker rm -f lab-store > /dev/null
~~~

`StaticTable` needs no catalog at all, only the address of one metadata file. What can you do with it, and what not?

**Explain it:** Which file would you open first if an Iceberg table shows strange numbers? What does a catalog decide, and what happens to the table if it's lost? Why does Iceberg keep the number of a column in the data file? Why did the library refuse Ben's delete? What would you have to change to read tables with lists of deleted rows?

**Read.** The section [*Optimistic Concurrency*](https://iceberg.apache.org/spec/#optimistic-concurrency) in the specification, and *Sequence Numbers* after it. Then look at what [DuckLake](https://ducklake.select/) does with the same problem. What does it put into the database that Iceberg puts into files?

You've built a table format, and opened a real one. The [gate](../gate/README.md) has a job that needs both halves of that. After that, [Many machines](../../05-many-machines/README.md) brings the engine and the tables together on more than one computer.
