# 01 Fetch and embed a real corpus

> AI infrastructure track: Vector and hybrid search · Time: ~5 h, plus 10 to 20 minutes of unattended embedding · Builds on: 00

## The problem

Every number later in this module (how fast, how accurate, how much memory) is measured on this corpus. If the data is wrong, every one of those numbers is wrong too, and nothing will crash to tell you. Three ordinary accidents can do it:

- **A download is cut off.** You're left with a file that opens fine and is missing its second half.
- **An embedding run dies at 80%.** You rerun it, it appends to what was there, and from the join onwards every vector belongs to the wrong post.
- **Someone changes the corpus or the model.** The old vectors are still on disk, and still look valid.

This lesson prepares the data so that each of these either repairs itself or stops with an error.

## The mental model

~~~text
 four forums ──fetch.py──▶ docs.jsonl     post 0, 1, 2, ... 119960
 (pinned,                  queries.jsonl  each with the posts that answer it
  checked)                      │
                                ▼
                           embed.py ──titles──▶ embedding server (llama.cpp)
                                │  ◀──vectors──
                                ▼
                           docs.vec, queries.vec   row i is the vector of post i
~~~

The link between the two halves is **position**. Row 5,000 of `docs.vec` is the vector for post 5,000, and nothing in the file says so. That's what makes it compact, and it's why a file with a few bytes too many or too few is dangerous.

| Term | Meaning here |
|---|---|
| **Corpus** | Everything that can be found: 119,961 posts |
| **Embedding** | A list of 384 numbers standing for a text's meaning, from the model you used in AI 04 |
| **Unit vector** | A vector scaled to length 1. The dot product of two unit vectors *is* their cosine similarity |
| **Relevance judgements** | For each query, the posts that people marked as duplicates of it |
| **Checksum** | A short number computed from all the bytes, which changes if any of them do |

## The pattern

**Build under a temporary name, check it, then rename it into place.** A rename within one filesystem is atomic: another program sees either no file or the complete one. Everything in this lesson follows from that: a final name means finished *and* checked, and anything unfinished has a name that says so.

## Build it

### Step 1: Predict the size

Each vector is 384 numbers of 4 bytes. Work out how big `docs.vec` will be for 119,961 posts, before you read on.

<details>
<summary>Answer</summary>

384 × 4 = 1,536 bytes a vector. Times 119,961 is 184,260,096 bytes, about 184 MB. The posts' full text is about 113 MB, so these vectors take more room than the text they stand for, and they only cover the titles. Lesson 05 comes back to that.

</details>

### Step 2: Fetch the forums

Create `corpus/fetch.py`:

<!-- file: corpus/fetch.py -->
~~~python
"""Download four Stack Exchange forums, pinned, resumable and checked, and join them."""

import argparse
import hashlib
import json
import time
import urllib.error
import urllib.request
from pathlib import Path

URL = (
    "https://huggingface.co/datasets/mteb/cqadupstack-{forum}/resolve/{revision}/{file}"
)

# forum: (revision, {file: (bytes, sha256)})
FORUMS = {
    "unix": (
        "3197b09145642430d9db451fcdc1e1987e54d74c",
        {
            "corpus.jsonl": (
                49881412,
                "fd1c0922dc036962440cfc9d440574ca0e22bfcbc5f6059072e7339fdb8d569e",
            ),
            "queries.jsonl": (
                85363,
                "2ed3a6d73a03c06213e5f05f74126d7187528e9d26917d8562d312226947aea9",
            ),
            "qrels/test.tsv": (
                26039,
                "a7bd24ce081b0bb892602e9b0067017dc66fd03e7593563ad095cb3cd05e92ed",
            ),
        },
    ),
    "programmers": (
        "339629ee116f204b54b1cfd50b9084199a6d415c",
        {
            "corpus.jsonl": (
                35424817,
                "8ccab1a30048df7a873dcd1d41ee441f44cbbad430d427fc148051fe3836abd7",
            ),
            "queries.jsonl": (
                74379,
                "ffe238c984b80ac12be76af230835fe6412280b14ab9baa89e630d358bbc8426",
            ),
            "qrels/test.tsv": (
                27053,
                "ed69afa873c64d34298792d694c82c4293e4b7e3c6ea3edc7a73662d4b0cba76",
            ),
        },
    ),
    "android": (
        "e03f271e3f4a75f49787c838a62f671b35bc9004",
        {
            "corpus.jsonl": (
                14649473,
                "2300f8885d3b0b8b614b3b166f1b69ed381faaefd28b69caa7127d05cd198006",
            ),
            "queries.jsonl": (
                56433,
                "7ec52ae637ddc4400b0557e5786b5c68e3a693e076fe21315c239de4f3c2c3d9",
            ),
            "qrels/test.tsv": (
                24781,
                "8965c2259e76144f857a36b197f2dedf073e838c5196e6720990ba10251e322b",
            ),
        },
    ),
    "webmasters": (
        "c691d4af16c19a79df7ee93bfbd12cc186a5bc92",
        {
            "corpus.jsonl": (
                13091333,
                "a9a6805b080fbee8d0b42d4a351db22dedd8e4dec33dc2ad70a293fa5d62155d",
            ),
            "queries.jsonl": (
                40914,
                "adcb482ace5bbae01d9199cb93cf411f99321274ef0408906128d35351bc26d4",
            ),
            "qrels/test.tsv": (
                20452,
                "6b56b9ff5ee60346934d12453dab985648c01ad2b2c67abec1d225e08ecc28de",
            ),
        },
    ),
}


def sha256(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def fetch(url: str, path: Path, size: int, digest: str, attempts: int = 20) -> None:
    """Download to path, continuing a partial file, and keep it only if it matches."""
    if path.exists():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + ".partial")
    for attempt in range(attempts):
        have = partial.stat().st_size if partial.exists() else 0
        if have >= size:
            break
        request = urllib.request.Request(url, headers={"Range": f"bytes={have}-"})
        try:
            # 206 continues where we stopped. A plain 200 is the whole file again.
            with (
                urllib.request.urlopen(request, timeout=30) as response,
                partial.open("ab" if response.status == 206 else "wb") as f,
            ):
                while chunk := response.read(1 << 16):
                    f.write(chunk)
        except (urllib.error.URLError, OSError) as e:
            print(f"  {path.name}: {e}, attempt {attempt + 1}", flush=True)
            time.sleep(min(2**attempt, 15))
    have = partial.stat().st_size if partial.exists() else 0
    if have < size:
        raise SystemExit(f"{path}: {have} of {size} bytes. Run this again to continue.")
    if have != size or sha256(partial) != digest:
        partial.unlink()
        raise SystemExit(f"{path}: wrong contents, deleted. Run this again.")
    partial.replace(path)


def join(raw: Path, out: Path, forums: list[str]) -> tuple[int, int]:
    """Number every post 0, 1, 2... across forums and point each query at its answers."""
    documents = questions = 0
    with (
        (out / "docs.jsonl").open("w") as docs,
        (out / "queries.jsonl").open("w") as qs,
    ):
        for forum in forums:
            number = {}
            with (raw / forum / "corpus.jsonl").open() as f:
                for line in f:
                    post = json.loads(line)
                    title = post["title"].strip() or post["text"].strip()[:200]
                    number[post["_id"]] = documents
                    record = {
                        "id": documents,
                        "forum": forum,
                        "source": post["_id"],
                        "title": title,
                        "text": post["text"],
                    }
                    docs.write(json.dumps(record) + "\n")
                    documents += 1
            relevant: dict[str, list[int]] = {}
            with (raw / forum / "qrels" / "test.tsv").open() as f:
                next(f)  # the column names
                for line in f:
                    query, post_id, score = line.split("\t")
                    if int(score) > 0:
                        relevant.setdefault(query, []).append(number[post_id])
            with (raw / forum / "queries.jsonl").open() as f:
                for line in f:
                    query = json.loads(line)
                    record = {
                        "forum": forum,
                        "text": query["text"],
                        "relevant": sorted(relevant[query["_id"]]),
                    }
                    qs.write(json.dumps(record) + "\n")
                    questions += 1
    return documents, questions


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    args = parser.parse_args()
    raw = args.data / "raw"
    for forum, (revision, files) in FORUMS.items():
        for file, (size, digest) in files.items():
            url = URL.format(forum=forum, revision=revision, file=file)
            fetch(url, raw / forum / file, size, digest)
        print(f"{forum}: ok")
    documents, questions = join(raw, args.data, list(FORUMS))
    print(f"{documents} posts, {questions} queries")


if __name__ == "__main__":
    main()
~~~

The parts that matter:

- **`FORUMS` pins a revision, not a branch.** The publisher can add commits, but this revision's files never change. Each file also has its size and SHA-256.
- **`fetch` continues where it stopped.** The `Range: bytes=N-` header asks for the file from byte N on. A server that honours it answers `206 Partial Content`. One that ignores it answers `200` and sends the whole file, so in that case the file is opened with `"wb"` and starts again. Appending a full copy to a partial one would be the bug.
- **The final name is earned.** `partial.replace(path)` runs only after the size and hash match. Wrong contents are deleted, because continuing from bad bytes can never succeed.
- **`join` numbers the posts.** Post numbers run across all four forums, in file order. The posts' original IDs repeat between forums, so they can't be used on their own.

Run it. If your connection drops, run it again:

~~~bash
python3 corpus/fetch.py data
~~~

~~~text
unix: ok
programmers: ok
android: ok
webmasters: ok
119961 posts, 3153 queries
~~~

### Step 3: Look at what you have

Always read some data before you compute with it:

~~~bash
head -1 data/queries.jsonl
cut -d'"' -f6 data/docs.jsonl | uniq -c
~~~

~~~text
{"forum": "unix", "text": "Yanked USB Key During Move", "relevant": [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35]}
  47382 unix
  32176 programmers
  22998 android
  17405 webmasters
~~~

Notice how unequal the forums are: Unix has almost three times as many posts as webmasters. In lesson 08 the forums stand in for tenants, and the small ones suffer first.

### Step 4: Define the vector file

Create `corpus/vecfile.py`:

<!-- file: corpus/vecfile.py -->
~~~python
"""A checksummed file of equal-length float32 vectors.

Layout, little-endian: b"SWV1", u32 dim, u32 count, count*dim float32, u32 CRC-32.
The checksum covers everything before it.
"""

import os
import struct
import sys
import zlib
from array import array
from pathlib import Path

MAGIC = b"SWV1"
HEADER = struct.Struct("<4sII")


def write(path: Path, dim: int, rows: bytes) -> None:
    """Write rows (raw little-endian float32) so readers see all of it or none."""
    if dim < 1 or len(rows) % (4 * dim):
        raise ValueError(f"{len(rows)} bytes is not a whole number of {dim}-d vectors")
    header = HEADER.pack(MAGIC, dim, len(rows) // (4 * dim))
    crc = zlib.crc32(rows, zlib.crc32(header))
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("wb") as f:
        f.write(header)
        f.write(rows)
        f.write(struct.pack("<I", crc))
        f.flush()
        os.fsync(f.fileno())
    temporary.replace(path)


def read(path: Path) -> tuple[int, array]:
    """Return (dim, all the numbers in one array), or raise ValueError."""
    data = path.read_bytes()
    if len(data) < HEADER.size + 4:
        raise ValueError(f"{path}: too short to be a vector file")
    magic, dim, count = HEADER.unpack_from(data)
    if magic != MAGIC:
        raise ValueError(f"{path}: not a vector file")
    if len(data) != HEADER.size + 4 * dim * count + 4:
        raise ValueError(f"{path}: header says {count} x {dim}, the size disagrees")
    if zlib.crc32(data[:-4]) != struct.unpack("<I", data[-4:])[0]:
        raise ValueError(f"{path}: checksum mismatch")
    numbers = array("f")
    numbers.frombytes(data[HEADER.size : -4])
    if sys.byteorder == "big":
        numbers.byteswap()
    return dim, numbers
~~~

The format is a 12-byte header, the numbers, and a CRC-32 of everything before it. `read` checks in order: the magic bytes, then that the size matches what the header claims, then the checksum. The size check matters most here. Because rows are found by position, a file that's a few bytes out would shift every vector after the mistake.

`flush` and `os.fsync` run before the rename. Without them, a power cut could leave the final name pointing at a file whose contents never reached the disk.

### Step 5: Embed, and survive being stopped

Create `corpus/embed.py`:

<!-- file: corpus/embed.py -->
~~~python
"""Embed titles and queries with a local embedding server. Safe to stop and rerun."""

import argparse
import hashlib
import json
import math
import struct
import time
import urllib.request
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import vecfile

DIM = 384
BATCH = 32
WORKERS = 4
MAX_CHARS = 400

Embedder = Callable[[list[str]], list[list[float]]]


def server(url: str) -> Embedder:
    def embed(texts: list[str]) -> list[list[float]]:
        request = urllib.request.Request(
            url + "/v1/embeddings",
            json.dumps({"input": texts}).encode(),
            {"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=120) as response:
            data = json.load(response)["data"]
        return [d["embedding"] for d in sorted(data, key=lambda d: d["index"])]

    return embed


def unit(vector: list[float]) -> bytes:
    """Scale to length 1, so a dot product is the cosine similarity."""
    if len(vector) != DIM:
        raise ValueError(f"expected {DIM} numbers, got {len(vector)}")
    length = math.sqrt(math.fsum(x * x for x in vector))
    if not math.isfinite(length) or length == 0:
        raise ValueError("a vector with no direction can't be normalised")
    return struct.pack(f"<{DIM}f", *(x / length for x in vector))


def run(texts: list[str], out: Path, model: str, embed: Embedder) -> int:
    """Embed texts into out. Returns how many were embedded by this run."""
    texts = [t[:MAX_CHARS] for t in texts]
    wanted = {
        "model": model,
        "dim": DIM,
        "count": len(texts),
        "texts": hashlib.sha256("\0".join(texts).encode()).hexdigest(),
    }
    stamp = out.with_suffix(".json")
    if out.exists() and stamp.exists() and json.loads(stamp.read_text()) == wanted:
        return 0

    # Finished batches are appended to a partial file. Its name carries what is
    # being embedded, so a changed corpus or model never resumes old work.
    key = hashlib.sha256(json.dumps(wanted, sort_keys=True).encode()).hexdigest()
    partial = out.with_suffix(f".{key[:12]}.partial")
    row = 4 * DIM
    done = partial.stat().st_size // (row * BATCH) * BATCH if partial.exists() else 0
    started, fresh = time.monotonic(), 0
    with partial.open("ab") as f, ThreadPoolExecutor(WORKERS) as pool:
        f.truncate(done * row)  # drop a batch cut off halfway
        batches = [texts[i : i + BATCH] for i in range(done, len(texts), BATCH)]
        for group in range(0, len(batches), WORKERS * 4):
            for batch, vectors in zip(
                batches[group : group + WORKERS * 4],
                pool.map(embed, batches[group : group + WORKERS * 4]),
                strict=True,
            ):
                if len(vectors) != len(batch):
                    raise ValueError(f"sent {len(batch)} texts, got {len(vectors)}")
                f.write(b"".join(unit(v) for v in vectors))
                fresh += len(batch)
            f.flush()
            rate = fresh / (time.monotonic() - started)
            print(f"{done + fresh}/{len(texts)}  {rate:.0f} texts/s", flush=True)
    vecfile.write(out, DIM, partial.read_bytes())
    stamp.write_text(json.dumps(wanted, indent=1) + "\n")
    partial.unlink()
    return fresh


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("--url", default="http://127.0.0.1:8098")
    parser.add_argument("--model", default="bge-small-en-v1.5-q8_0")
    args = parser.parse_args()
    for name, field in (("queries", "text"), ("docs", "title")):
        with (args.data / f"{name}.jsonl").open() as f:
            texts = [json.loads(line)[field] for line in f]
        fresh = run(texts, args.data / f"{name}.vec", args.model, server(args.url))
        print(f"{name}: {len(texts)} vectors, {fresh} embedded now")


if __name__ == "__main__":
    main()
~~~

Read `run` closely; it has two protections:

- **The partial file's name contains a hash** of the model, the count and every text. Change any of them and the name changes, so old work is never continued by mistake.
- **`f.truncate(done * row)`** cuts the partial file back to the last whole batch before adding to it. If the process died halfway through writing a batch, those bytes go, and that batch is embedded again.

`unit` scales each vector to length 1. From here on, "most similar" means "biggest dot product", which is one multiplication and one addition per number.

Only titles are embedded. Titles average about 9 words. Embedding the full posts would take hours on a laptop CPU instead of minutes, and it's your first example of a trade every search system makes: what you leave out of the index can't be found by it. Lesson 06 puts the full text in a keyword index.

### Step 6: Test the accidents

Create `corpus/test_corpus.py`:

<!-- file: corpus/test_corpus.py -->
~~~python
import hashlib
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import ClassVar

import embed
import fetch
import vecfile

BODY = bytes(range(256)) * 2000


class Flaky(BaseHTTPRequestHandler):
    """Honours Range, but hangs up after 200,000 bytes every time."""

    ranges: ClassVar[list[str]] = []

    def do_GET(self) -> None:
        self.ranges.append(self.headers["Range"])
        start = int(self.headers["Range"].removeprefix("bytes=").removesuffix("-"))
        self.send_response(206)
        self.send_header("Content-Length", str(len(BODY) - start))
        self.end_headers()
        self.wfile.write(BODY[start : start + 200_000])

    def log_message(self, *args: object) -> None:
        pass


class CorpusTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.dir = Path(temporary.name)

    def serve(self) -> str:
        Flaky.ranges = []
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), Flaky)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        return f"http://127.0.0.1:{httpd.server_port}/x"

    def test_fetch_continues_after_a_cut(self) -> None:
        path = self.dir / "x"
        fetch.fetch(self.serve(), path, len(BODY), hashlib.sha256(BODY).hexdigest())
        self.assertEqual(path.read_bytes(), BODY)
        self.assertEqual(Flaky.ranges, ["bytes=0-", "bytes=200000-", "bytes=400000-"])

    def test_fetch_never_keeps_wrong_contents(self) -> None:
        path = self.dir / "x"
        with self.assertRaisesRegex(SystemExit, "wrong contents"):
            fetch.fetch(self.serve(), path, len(BODY), "0" * 64)
        self.assertEqual(list(self.dir.iterdir()), [])

    def test_join_numbers_posts_across_forums(self) -> None:
        for forum in ("a", "b"):
            (self.dir / forum / "qrels").mkdir(parents=True)
            post = {"_id": "7", "title": f"title {forum}", "text": "body"}
            query = {"_id": "q", "text": "question"}
            (self.dir / forum / "corpus.jsonl").write_text(json.dumps(post) + "\n")
            (self.dir / forum / "queries.jsonl").write_text(json.dumps(query) + "\n")
            (self.dir / forum / "qrels/test.tsv").write_text("q\tp\ts\nq\t7\t1\n")
        self.assertEqual(fetch.join(self.dir, self.dir, ["a", "b"]), (2, 2))
        lines = (self.dir / "queries.jsonl").read_text().splitlines()
        self.assertEqual([json.loads(line)["relevant"] for line in lines], [[0], [1]])

    def test_embedding_resumes_and_matches_one_clean_run(self) -> None:
        texts = [f"post {i}" for i in range(1000)]
        calls = 0

        def fake(batch: list[str]) -> list[list[float]]:
            return [
                [float(len(t)), float(t.split()[1]) + 1] + [0.5] * 382 for t in batch
            ]

        def dies(batch: list[str]) -> list[list[float]]:
            nonlocal calls
            calls += 1
            if "post 700" in batch:
                raise ConnectionError("server went away")
            return fake(batch)

        clean, broken = self.dir / "clean.vec", self.dir / "broken.vec"
        self.assertEqual(embed.run(texts, clean, "m", fake), 1000)
        with self.assertRaises(ConnectionError):
            embed.run(texts, broken, "m", dies)
        self.assertFalse(broken.exists())
        partial = next(self.dir.glob("broken.*.partial"))
        with partial.open("ab") as f:
            f.write(b"half a row")
        self.assertLess(embed.run(texts, broken, "m", fake), 1000)
        self.assertEqual(clean.read_bytes(), broken.read_bytes())
        self.assertEqual(embed.run(texts, broken, "m", fake), 0)
        self.assertEqual(embed.run(texts, broken, "other model", fake), 1000)

    def test_vector_file_catches_one_flipped_bit(self) -> None:
        path = self.dir / "v.vec"
        vecfile.write(path, 2, bytes(16))
        self.assertEqual(vecfile.read(path)[0], 2)
        data = bytearray(path.read_bytes())
        data[14] ^= 1
        path.write_bytes(data)
        with self.assertRaisesRegex(ValueError, "checksum"):
            vecfile.read(path)


if __name__ == "__main__":
    unittest.main()
~~~

No test touches the network or the model. `Flaky` is a real HTTP server on loopback that hangs up after 200,000 bytes every time, and the embedding tests pass in a fake `embed` function.

~~~bash
python3 -m unittest discover -s corpus -v
~~~

<!-- run: python3 -m unittest discover -s corpus -v -->

~~~text
test_embedding_resumes_and_matches_one_clean_run (test_corpus.CorpusTest.test_embedding_resumes_and_matches_one_clean_run) ... 512/1000  14124 texts/s
1000/1000  14697 texts/s
512/1000  14160 texts/s
1000/1000  16317 texts/s
512/1000  15862 texts/s
1000/1000  16224 texts/s
ok
test_fetch_continues_after_a_cut (test_corpus.CorpusTest.test_fetch_continues_after_a_cut) ... ok
test_fetch_never_keeps_wrong_contents (test_corpus.CorpusTest.test_fetch_never_keeps_wrong_contents) ... ok
test_join_numbers_posts_across_forums (test_corpus.CorpusTest.test_join_numbers_posts_across_forums) ... ok
test_vector_file_catches_one_flipped_bit (test_corpus.CorpusTest.test_vector_file_catches_one_flipped_bit) ... ok

----------------------------------------------------------------------
Ran 5 tests in 1.292s

OK
~~~

The resume test is the important one. It embeds 1,000 texts cleanly, then does it again with a server that dies partway and half a row of junk added to the partial file, and requires the two finished files to be **identical byte for byte**.

### Step 7: Break the resume

Delete the `f.truncate(done * row)` line from `corpus/embed.py`. Predict what happens to the resume test, then run it:

~~~bash
python3 -m unittest discover -s corpus
~~~

~~~text
512/1000  14220 texts/s
1000/1000  15105 texts/s
512/1000  14648 texts/s
1000/1000  12699 texts/s
E....
======================================================================
ERROR: test_embedding_resumes_and_matches_one_clean_run (test_corpus.CorpusTest.test_embedding_resumes_and_matches_one_clean_run)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/home/ada/switchyard-search/corpus/test_corpus.py", line 96, in test_embedding_resumes_and_matches_one_clean_run
    self.assertLess(embed.run(texts, broken, "m", fake), 1000)
                    ~~~~~~~~~^^^^^^^^^^^^^^^^^^^^^^^^^^
  File "/home/ada/switchyard-search/corpus/embed.py", line 83, in run
    vecfile.write(out, DIM, partial.read_bytes())
    ~~~~~~~~~~~~~^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  File "/home/ada/switchyard-search/corpus/vecfile.py", line 21, in write
    raise ValueError(f"{len(rows)} bytes is not a whole number of {dim}-d vectors")
ValueError: 1536010 bytes is not a whole number of 384-d vectors

----------------------------------------------------------------------
Ran 5 tests in 1.205s

FAILED (errors=1)
~~~

1,000 vectors need 1,536,000 bytes, and there are 1,536,010: the 10 bytes of junk stayed in the middle, and every vector after them is out of place. `vecfile.write` refused because the total isn't a whole number of rows.

Now a harder question: what if the leftover had been exactly one whole row? The division would come out even. The next line of defence is the `count` in the header against the number of posts, and you'll check that in Rust when you load both. Two weak checks on different things beat one check you hope is enough. Put the line back and rerun the tests.

### Step 8: Embed the corpus

Start the embedding server, the same image and model as AI 04, with more threads and 16 texts in flight:

~~~bash
docker run -d --rm --name vsearch-embed -p 127.0.0.1:8098:8080 \
  -v "$MODELS":/models:ro --entrypoint /app/llama-server \
  ghcr.io/ggml-org/llama.cpp@sha256:e67d88af487390098c76d7982b1761484339fa147b7e41d3c64ae1318759f78b \
  -m /models/bge-small-en-v1.5-q8_0.gguf --embeddings --pooling cls \
  -t 8 -c 8192 -np 16 -b 4096 -ub 4096 --host 0.0.0.0 --port 8080
curl -s --retry 30 --retry-all-errors --retry-delay 1 http://127.0.0.1:8098/health
~~~

Set `-t` to your number of physical cores. Then run the embedding, and **stop it with Ctrl-C** after a minute:

~~~bash
python3 corpus/embed.py data
ls -l data/*.partial
~~~

Divide the partial file's size by 1,536. On the reference machine it was 52,494,336 bytes, which is 34,176 vectors: a whole number, and a multiple of the batch size, 32. Now run the same command again and let it finish:

~~~text
queries: 3153 vectors, 0 embedded now
34496/119961  256 texts/s
35008/119961  251 texts/s
...
119961/119961  229 texts/s
docs: 119961 vectors, 85977 embedded now
~~~

The first line starts just past 34,176 instead of at zero. Run it once more and it reports `0 embedded now`: the finished file's `.json` stamp matches the texts and the model, so there's nothing to do.

### Step 9: Read the file yourself

Check the header by eye, and the size against your answer from Step 1:

~~~bash
xxd -l 28 data/docs.vec
stat -c '%s bytes' data/docs.vec
~~~

~~~text
00000000: 5357 5631 8001 0000 99d4 0100 1a73 523c  SWV1.........sR<
00000010: 2502 7fbc 1b72 57bc cc93 1f3b            %....rW....;
184260112 bytes
~~~

The bytes `53 57 56 31` are the magic `SWV1`. Then `80 01 00 00` is the dimension, least significant byte first: 0x0180 = 384. `99 d4 01 00` is 0x0001d499 = 119,961. After that come the numbers. The size is Step 1's 184,260,096 plus 12 bytes of header and 4 of checksum.

### Step 10: Ask it something

One script to see whether any of this works. Create `corpus/nearest.py`:

<!-- file: corpus/nearest.py -->
~~~python
"""Print the posts whose titles are nearest to a question, in plain Python."""

import argparse
import heapq
import json
import math
import struct
import time
from pathlib import Path

import embed
import vecfile


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("question")
    parser.add_argument("--url", default="http://127.0.0.1:8098")
    args = parser.parse_args()
    dim, numbers = vecfile.read(args.data / "docs.vec")
    raw = embed.unit(embed.server(args.url)([args.question])[0])
    question = struct.unpack(f"<{dim}f", raw)

    started = time.monotonic()
    scores = (
        (math.sumprod(question, numbers[i : i + dim]), i // dim)
        for i in range(0, len(numbers), dim)
    )
    best = heapq.nlargest(5, scores)
    seconds = time.monotonic() - started

    wanted = {post: score for score, post in best}
    found = {}
    with (args.data / "docs.jsonl").open() as f:
        for post, line in enumerate(f):
            if post in wanted:
                found[post] = json.loads(line)
    for post, score in wanted.items():
        print(f"{score:.3f}  {found[post]['forum']:<12} {found[post]['title']}")
    print(f"compared {len(numbers) // dim} vectors in {seconds:.2f} s")


if __name__ == "__main__":
    main()
~~~

It embeds your question with the same model, then takes the dot product with every one of the 119,961 titles:

~~~bash
python3 corpus/nearest.py data "why is my disk full when I deleted the files"
~~~

~~~text
0.805  unix         How do I simply recover the only file on an empty disk just deleted?
0.802  unix         SSD seems full, but file system says otherwise
0.800  unix         Disk space disappearing
0.796  unix         What's eating my disk space?
0.794  unix         Backup 'empty' parts of disk drive
compared 119961 vectors in 0.97 s
~~~

None of these titles says "why is my disk full", yet all five are about space that's gone missing or been freed. The embedding matched the meaning, not the words. It isn't magic: the top result is about *recovering* a deleted file, which is a different problem, and all five scores sit between 0.79 and 0.81. A score tells you which post is nearer. It doesn't tell you whether a post is an answer. Lesson 07 measures that properly.

It also took about a second to compare 119,961 vectors, one question at a time, using one core. The next lesson does the same work in about 10 milliseconds.

Stop the server when you're done. Later lessons use the saved vectors and don't need it:

~~~bash
docker stop vsearch-embed
~~~

## Check it

- `python3 -m unittest discover -s corpus -v` passes all 5 tests.
- `data/docs.vec` is 184,260,112 bytes: the vectors, 12 bytes of header and 4 of checksum.
- Running `corpus/embed.py data` again embeds nothing.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `... of ... bytes. Run this again to continue.` | The connection kept dropping. Run the same command: it carries on from the partial file |
| `wrong contents, deleted` | The download was damaged, or something between you and the server replaced it (a proxy's error page, for example). Run it again, and look at the bytes if it repeats |
| `Connection refused` from `embed.py` | The server isn't up yet or has stopped. Check `docker logs vsearch-embed` |
| `expected 384 numbers, got ...` | A different model is loaded. Check the file name and its SHA-256 |
| Embedding runs far below 100 texts a second | `-t` is higher than your physical cores, or something else is using the CPU |
| Results have nothing to do with the question | The server was started without `--pooling cls`, or the vectors came from another model |

Next: [Search every vector, and time it](02-search-every-vector.md).
