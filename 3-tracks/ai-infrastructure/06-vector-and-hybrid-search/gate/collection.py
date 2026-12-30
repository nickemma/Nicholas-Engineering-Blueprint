"""Make up a small collection in the format of lesson 01, for the gate.

Usage: python3 collection.py CORPUS_DIR DATA_DIR

CORPUS_DIR is the learner's corpus/ directory: its vecfile.py writes the vectors
that the Rust program then reads. Nothing here is real text, and nothing is
downloaded. The same files come out every time.
"""

import json
import random
import sys
from array import array
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import vecfile

DIM = 64
POSTS = 24_000
QUESTIONS = 400
TOPICS = 160
# Tenants are as unequal as the real forums. `vs filter` looks for these names.
FORUMS = ["unix"] * 10 + ["programmers"] * 6 + ["android"] * 3 + ["webmasters"]

rng = random.Random(20)


def near(centre: list[float], spread: float) -> list[float]:
    row = [c + spread * rng.gauss(0, 1) for c in centre]
    length = sum(x * x for x in row) ** 0.5
    return [x / length for x in row]


def save(name: str, records: list[dict], vectors: list[list[float]]) -> None:
    out = Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    lines = "".join(json.dumps(record) + "\n" for record in records)
    (out / f"{name}.jsonl").write_text(lines)
    numbers = array("f", (x for row in vectors for x in row))
    if sys.byteorder == "big":
        numbers.byteswap()
    vecfile.write(out / f"{name}.vec", DIM, numbers.tobytes())


centres = [near([0.0] * DIM, 1.0) for _ in range(TOPICS)]
posts, vectors = [], []
for i in range(POSTS):
    topic = rng.randrange(TOPICS)
    # A forum has its own topics, as real ones do.
    forum = FORUMS[topic % len(FORUMS)]
    words = [f"topic{topic}word{rng.randrange(40)}" for _ in range(rng.randrange(5, 60))]
    # One word that no other post has, like an error code or a part number.
    text = " ".join([f"code{i}", "the", "of", *words])
    posts.append({"id": i, "forum": forum, "title": f"post {i}", "text": text})
    vectors.append(near(centres[topic], 0.12))

questions, asked = [], []
for q in range(QUESTIONS):
    post = posts[rng.randrange(POSTS)]
    if q % 4 < 2:
        # Two in four, as `vs judge` looks at every other one. Only the words can
        # find these: an embedding makes nothing of a code.
        text, vector = f"what is code{post['id']}", near([0.0] * DIM, 1.0)
    else:
        # Only the meaning can find it: the question shares no rare word with it.
        text, vector = "the way of it", near(vectors[post["id"]], 0.03)
    questions.append({"forum": post["forum"], "text": text, "relevant": [post["id"]]})
    asked.append(vector)

save("docs", posts, vectors)
save("queries", questions, asked)
print(f"{POSTS} made-up posts, {QUESTIONS} questions")
