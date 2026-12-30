"""judge.py LAB: makes up 200,000 messages, asks the lab's guard about each, and looks at every yes of the lab's fuzzer. Knows alarms."""
import json
import random
import re
import subprocess
import sys
import tempfile
from decimal import Decimal
from math import floor
from pathlib import Path

NOW = 1_767_000_000
MACHINES = ["press-01", "press-02", "oven-01", "pump-04"]
KINDS = {"pressure": (0, 400, 1), "speed": (0, 6000, 50), "temperature": (-40, 900, 1)}
ALARMS = ["door", "overheat", "stopped"]
NUMBER = re.compile(r"-?(0|[1-9]\d*)\.\d")


def pairs(found):
    assert len(found) == len(dict(found))
    return dict(found)


def meaning(line):
    m = json.loads(line, object_pairs_hook=pairs, parse_float=Decimal, parse_int=Decimal)
    assert m["machine"] in MACHINES and isinstance(m["at"], Decimal) and NOW - 60 <= m["at"] <= NOW + 5 and m["at"] == int(m["at"])
    if "alarm" in m:
        assert len(m) == 3 and m["alarm"] in ALARMS
        return {"at": NOW, "machine": m["machine"], "alarm": m["alarm"]}
    assert len(m) == 4 and m["kind"] in KINDS and isinstance(m["value"], Decimal)
    low, high, step = KINDS[m["kind"]]
    assert low <= m["value"] <= high
    return {"at": NOW, "machine": m["machine"], "kind": m["kind"], "value": low + step * floor((m["value"] - low) / step + Decimal("0.5"))}


def right(line, answer):
    """Is this yes right? The same keys in the same order, no spaces, and numbers as the lessons write them."""
    try:
        want = meaning(line)
        got = json.loads(answer, object_pairs_hook=pairs, parse_float=Decimal, parse_int=Decimal)
    except (AssertionError, ValueError, TypeError, KeyError):
        return False
    return list(got.items()) == list(want.items()) and " " not in answer and ("value" not in got or bool(NUMBER.fullmatch(answer.rpartition(":")[2][:-1])))


def make_up(r):
    kind = r.choice(list(KINDS))
    low, high, _ = KINDS[kind]
    fields = [("machine", json.dumps(r.choice(MACHINES))), ("at", str(NOW + r.randint(-61, 6)))]
    if r.random() < 0.4:
        fields.append(("alarm", json.dumps(r.choice(ALARMS))))
    else:
        fields += [("kind", json.dumps(kind)), ("value", str(round(r.choice([r.uniform(low - 1, high + 1), r.choice([low, high]) + r.uniform(-0.1, 0.1)]), r.randrange(4))))]
    r.shuffle(fields)
    good = r.random() < 0.5
    if not good:
        i = r.randrange(len(fields))
        name, text = fields[i]
        strange = [("note", '"hi"'), ("alarm", '"door"'), ("alarm", '"fire"'), ("alarm", "1"), ("kind", '"alarm"'), ("kind", '"speed"'), ("value", "1"), (name, text.upper()), (name, f"[{text}]"), (name, "null"), (name, "1e2")]
        r.choice([lambda: fields.insert(i, r.choice(strange)), lambda: fields.__setitem__(i, r.choice(strange)), lambda: fields.pop(i), lambda: fields.append(fields[i])])()
    gap = r.choice(["", " "])
    return "{" + f"{gap},{gap}".join(f'"{name}"{gap}:{gap}{text}' for name, text in fields) + "}" + ("" if good else r.choice(["", "", "", "}", ",", "x"]))


lab, problems = Path(sys.argv[1]), []
r = random.Random()
with tempfile.TemporaryDirectory() as dir:
    Path(dir, "list").write_text("".join(f"{name}\n" for name in MACHINES))
    lines = [make_up(r) for _ in range(200_000)]
    out = subprocess.run([lab / "target/release/try", f"{dir}/list", str(NOW)], input="\n".join(lines) + "\n", text=True, capture_output=True, check=True).stdout.splitlines()
    yes = 0
    for line, answer in zip(lines, out, strict=True):
        if answer.startswith("yes "):
            yes += 1
            if not right(line, answer[4:]):
                problems.append(f"{line} shouldn't leave as {answer[4:]}")
        else:
            try:
                meaning(line)
            except (AssertionError, ValueError, TypeError, KeyError):
                continue
            if "1e2" not in line:  # it's a number for others, but not for us
                problems.append(f"{line} is good, but: {answer}")
    print(f"      {len(lines)} messages, {yes} times yes")
    subprocess.run(["./fuzz.sh", f"{dir}/list", f"{dir}/yeses", str(r.randrange(1 << 30)), "3000000"], cwd=lab, check=True, capture_output=True)
    found = Path(dir, "yeses").read_text(encoding="latin-1").split("\n")[:-1]
    alarms = 0
    for line, answer in zip(found[::2], found[1::2], strict=True):
        alarms += '"alarm"' in answer
        if not right(line, answer):
            problems.append(f"{line} shouldn't leave as {answer}")
    print(f"      3000000 messages from your fuzzer, {len(found) // 2} times yes, {alarms} of them alarms")
    if not alarms:
        problems.append("your fuzzer has never got an alarm through. Give it one to begin with")
print(*(f"FAIL  {problem}" for problem in problems[:5]), sep="\n", end="\n" if problems else "")
if not problems:
    print("PASS  every yes is right, and no good message is refused")
sys.exit(bool(problems))
