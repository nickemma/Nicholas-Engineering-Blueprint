"""Make up a small collection for the gate, with vectors from the stand-in model.

Usage: python3 collection.py WORKSPACE DATA_DIR

Nothing here is real text, and nothing is downloaded. The same files come out every
time.
"""

import json
import random
import sys
from array import array
from pathlib import Path

DIM = 64
POSTS = 6000
QUESTIONS = 300
TENANTS = ["unix"] * 8 + ["programmers"] * 5 + ["android"] * 2 + ["webmasters"]

workspace, out = Path(sys.argv[1]), Path(sys.argv[2])
sys.path[:0] = [str(workspace / "corpus"), str(workspace / "lab")]
sys.argv = ["stub.py", "0", str(DIM)]
import stub
import vecfile

rng = random.Random(7)


def unit(text: str) -> list[float]:
    row = stub.embed(text)
    length = sum(x * x for x in row) ** 0.5
    return [x / length for x in row]


def save(name: str, records: list[dict], texts: list[str]) -> None:
    (out / f"{name}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
    numbers = array("f", (x for text in texts for x in unit(text)))
    if sys.byteorder == "big":
        numbers.byteswap()
    vecfile.write(out / f"{name}.vec", DIM, numbers.tobytes())


posts = []
for i in range(POSTS):
    topic = rng.randrange(200)
    title = " ".join(f"t{topic}w{rng.randrange(60)}" for _ in range(6))
    # One word that no other post has, and that the title doesn't give away.
    body = f"code{i} " + "the of it " * rng.randrange(1, 40)
    tenant = TENANTS[topic % len(TENANTS)]
    posts.append({"id": i, "forum": tenant, "title": title, "text": body})

questions = []
for q in range(QUESTIONS):
    post = posts[rng.randrange(POSTS)]
    # Words alone find the first kind. The second kind is near its post's title.
    text = f"the code{post['id']}" if q % 2 else post["title"].rsplit(" ", 1)[0]
    questions.append({"forum": post["forum"], "text": text, "relevant": [post["id"]]})

out.mkdir(parents=True, exist_ok=True)
save("docs", posts, [post["title"] for post in posts])
save("queries", questions, [question["text"] for question in questions])
print(f"{POSTS} made-up posts, {QUESTIONS} questions")
