"""The gate's own comparison with DuckDB. compare.py ENGINE FIRST-SEED ROUNDS plain|distinct [OPTIONS...]

It needs colfile.py from your lab on PYTHONPATH. Exits with 42 if an answer is wrong.
"""
import math
import random
import subprocess
import sys
import tempfile

import duckdb

import colfile

ENGINE, QUESTIONS, DISTINCT = sys.argv[1] + "/", 60, sys.argv[4] == "distinct"


class Questions:
    """SQL that both must be able to answer, with every feature in every place."""

    def __init__(self, rng):
        self.rng = rng

    def pick(self, *options):
        return self.rng.choice(options)

    def number(self, tables, depth=0):
        t = self.pick(*tables)
        if depth > 1 or self.rng.random() < 0.5:
            return self.pick(f"{t}.n", f"{t}.n", f"{t}.id", str(self.rng.randrange(-3, 5)))
        a, b = self.number(tables, depth + 1), self.number(tables, depth + 1)
        return self.pick(f"({a} + {b})", f"({a} - {b})", f"({a} * {b})", f"({a} % {self.pick(2, 3, -4)})")

    def float(self, tables):
        t = self.pick(*tables)
        return self.pick(f"{t}.x", f"({t}.x + {self.number(tables)})", f"({t}.x * 0.5)", f"({self.number(tables)} / {self.pick(2, -4)})")

    def text(self, tables):
        return f"{self.pick(*tables)}.s"

    def value(self, tables):
        return self.pick(self.number, self.number, self.float, self.text)(tables)

    def condition(self, tables, depth=0):
        if depth < 2 and self.rng.random() < 0.5:
            a, b = self.condition(tables, depth + 1), self.condition(tables, depth + 1)
            return self.pick(f"({a} AND {b})", f"({a} OR {b})", f"NOT ({a})", f"({a} AND {b})")
        compare = self.pick("=", "<>", "<", "<=", ">", ">=")
        return self.pick(
            f"{self.number(tables)} {compare} {self.number(tables)}",
            f"{self.float(tables)} {compare} {self.pick(self.float, self.number)(tables)}",
            f"{self.text(tables)} {compare} {self.pick(self.text(tables), repr(self.pick('', 'a', 'ab', 'zz')))}",
            f"{self.value(tables)} IS {self.pick('', 'NOT ')}NULL",
            f"{self.number(tables)} BETWEEN {self.rng.randrange(-3, 1)} AND {self.rng.randrange(0, 4)}",
            f"{self.text(tables)} {self.pick('', 'NOT ')}IN ('a', 'ä')",
        )

    def question(self):
        tables, source = ["a"], f"t{self.rng.randrange(3)} a"
        for name in "bc"[: self.pick(0, 0, 1, 1, 2)]:
            outer = self.rng.random() < 0.5
            key = self.pick("n", "n", "s", "id", "x")
            on = f"{self.pick(*tables)}.{key} = {name}.{key}"
            if self.rng.random() < 0.3:
                on = f"{self.pick(*tables)}.id % 5 = {name}.n"
            if self.rng.random() < 0.4:
                on += f" AND {self.condition([name] if outer else [*tables, name], 1)}"
            source += f" {'LEFT JOIN' if outer else 'JOIN'} t{self.rng.randrange(3)} {name} ON {on}"
            tables.append(name)
        where = f" WHERE {self.condition(tables)}" if self.rng.random() < 0.6 else ""
        if DISTINCT or self.rng.random() < 0.5:
            keys = [self.value(tables) for _ in range(self.pick(0, 1, 1, 2))]
            calls = ["count(*)"] + [f"{self.pick('sum', 'avg')}({self.pick(self.number, self.float)(tables)})" for _ in range(self.pick(0, 1, 2))]
            if DISTINCT:
                calls += [f"count(DISTINCT {self.pick(self.number, self.number, self.float, self.text)(tables)})" for _ in range(self.pick(1, 1, 2))]
            calls += [f"{self.pick('min', 'max', 'count')}({self.value(tables)})" for _ in range(self.pick(0, 1, 2))]
            having = f" HAVING {self.pick('count(*) > 1', calls[-1] + ' IS NOT NULL', *[k + ' IS NOT NULL' for k in keys])}" if self.rng.random() < 0.3 else ""
            keys = [k for k in keys if any(f"{t}." in k for t in tables)]  # a constant isn't a key
            group = f" GROUP BY {', '.join(keys)}" if keys else ""
            having = "" if having and not any(part in having for part in [*keys, *calls]) else having
            return f"SELECT {', '.join(keys + calls)} FROM {source}{where}{group}{having}", None
        items = [self.value(tables) for _ in range(self.pick(1, 2, 3))]
        if self.rng.random() < 0.15:
            return f"SELECT DISTINCT {', '.join(items)} FROM {source}{where}", None
        if self.rng.random() < 0.5:
            down = [self.pick("", " DESC") for _ in items]
            order = ", ".join(f"{i + 1}{d}" for i, d in enumerate(down))
            limit = f" LIMIT {self.pick(0, 1, 5, 40)}" if self.rng.random() < 0.5 else ""
            return f"SELECT {', '.join(items)} FROM {source}{where} ORDER BY {order}{limit}", True
        return f"SELECT {', '.join(items)} FROM {source}{where}", None


def cell(value):
    """What both can agree on. Floats are compared with nine digits, because the order of a sum matters."""
    if value is None or value == "NULL":
        return "NULL"
    if isinstance(value, bool):
        return str(value).lower()
    try:
        number = float(value)
    except ValueError:
        return value
    return "nan" if math.isnan(number) else f"{number + 0.0:.9g}".replace("-0", "0") if number == 0 else f"{number:.9g}"


def round_(seed, options):
    questions = Questions(random.Random(seed))
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run([ENGINE + "tables", folder, "random", str(seed)], check=True)
        db = duckdb.connect(config={"threads": 1})
        for t in range(3):
            db.register(f"t{t}", colfile.File(f"{folder}/t{t}.col").table())
        asked = [questions.question() for _ in range(QUESTIONS)]
        out = subprocess.run([ENGINE + "engine", folder, "-", *options], input="\n".join(q for q, _ in asked), capture_output=True, text=True)
        if out.returncode:
            print(f"FAIL  the engine ended with {out.returncode}, seed {seed}: {out.stderr.strip()[-600:]}")
            sys.exit(42)
        answers = out.stdout.split("\n.\n")
        for (question, ordered), answer in zip(asked, answers):
            theirs = [[cell(v) for v in row] for row in db.sql(question).fetchall()]
            ours = [[cell(v) for v in line.split("\t")] for line in answer.split("\n")[1:]]
            if not ordered:
                ours, theirs = sorted(ours), sorted(theirs)
            if ours != theirs:
                print(f"FAIL  another answer than DuckDB\n{question}\nours   {len(ours)} rows: {answer[:300] if answer.startswith('error') else ours[:5]}\nDuckDB {len(theirs)} rows: {theirs[:5]}")
                sys.exit(42)
    return sum(1 for _ in asked)


if __name__ == "__main__":
    first, rounds = int(sys.argv[2]), int(sys.argv[3])
    print(sum(round_(seed, sys.argv[5:]) for seed in range(first, first + rounds)), "questions, all answers the same")
