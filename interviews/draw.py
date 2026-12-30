#!/usr/bin/env python3
"""Draws a question for you, so that you don't know the topic beforehand.

    python3 interviews/draw.py dsa          a problem, without the name of its pattern
    python3 interviews/draw.py code         one of the practical coding rounds
    python3 interviews/draw.py drill        a 15-minute trade-off
    python3 interviews/draw.py design       a 45-minute design, and a change for the middle of it
    python3 interviews/draw.py behavioural  three questions
    python3 interviews/draw.py day          one of each, for a whole interview day

--upto N    dsa: only patterns up to guide N, if you haven't done them all yet
--hard      dsa: hard problems too
--track T   design: only from this folder of system-design/, such as platform
--seed N    the same draw again
"""

import argparse
import random
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HERE = Path(__file__).resolve().parent

CHANGES = (
    "Ten times the load, with the same money.",
    "One region is gone, and it stays gone for a day.",
    "The slowest thing it depends on now takes 20 times as long, but doesn't fail.",
    "One customer is as large as all the others together.",
    "The data of each customer has to stay in their own country.",
    "The last release has a bug that has been writing wrong data for two hours.",
    "It has to cost half as much. What do you stop promising?",
    "A team of two has to run it. What do you take out?",
    "All clients come back at the same second after an outage.",
    "Somebody has the password of one of your services.",
)


def problems(upto: int, hard: bool) -> list[tuple[str, str, str]]:
    """Name, address and guide of the practice problems."""
    found = []
    for guide in sorted((ROOT / "dsa").glob("[0-9][0-9]-*/README.md")):
        if int(guide.parent.name[:2]) > upto:
            break
        _, _, practice = guide.read_text(encoding="utf-8").partition("\n## Practice\n")
        for name, url, level in re.findall(r"^\d+\. \*\*\[(.+?)\]\((\S+?)\)\*\* \((\w+)\)", practice, re.M):
            if hard or level != "hard":
                found.append((name, url, guide.parent.name))
    return found


def headings(file: Path, pattern: str) -> list[tuple[str, str]]:
    """The titles that match, each with the address of its section."""
    titles = re.findall(pattern, file.read_text(encoding="utf-8"), re.M)
    slug = lambda t: re.sub(r"[^\w\- ]", "", t.lower()).replace(" ", "-")
    return [(re.sub(r"^\S*\d+[.:] ", "", t), f"{file.relative_to(ROOT)}#{slug(t)}") for t in titles]


def designs(track: str | None) -> list[tuple[str, str]]:
    found = []
    for page in sorted((ROOT / "system-design").glob("*/README.md")):
        if page.parent.name != "fundamentals" and track in (None, page.parent.name):
            found += headings(page, r"^## (\d+\. .+)$")
    return found


def draw(kind: str, dice: random.Random, args: argparse.Namespace) -> None:
    match kind:
        case "dsa":
            name, url, guide = dice.choice(problems(args.upto, args.hard))
            print(f"Coding · 45 minutes · {name}\n  {url}")
            print("  Afterwards, its pattern:  " + f"dsa/{guide}/"[::-1] + "  (written backwards)")
        case "code":
            page = dice.choice(sorted((HERE / "coding").glob("0[1-9]-*.md")))
            print("Practical coding · the clock starts when you open it")
            print(f"  {page.relative_to(ROOT)}")
        case "drill":
            _, where = dice.choice(headings(HERE / "design-drills.md", r"^## (Drill \d+: .+)$"))
            print(f"Trade-off · 15 minutes\n  {where}")
        case "design":
            title, where = dice.choice(designs(args.track))
            print(f"System design · 45 minutes · {title}\n  {where}")
            print(f"  At minute 25, and not before: {dice.choice(CHANGES)}")
        case "behavioural":
            questions = re.findall(r"^- (Tell me .+|Why this .+)$", (HERE / "behavioural.md").read_text(encoding="utf-8"), re.M)
            print("Behavioural · 45 minutes")
            for question in dice.sample(questions, 3):
                print(f"  - {question}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("kind", choices=("dsa", "code", "drill", "design", "behavioural", "day"))
    parser.add_argument("--upto", type=int, default=99)
    parser.add_argument("--hard", action="store_true")
    parser.add_argument("--track", choices=sorted({w.split("/")[1] for _, w in designs(None)}))
    parser.add_argument("--seed", type=int, default=random.randrange(10**6))
    args = parser.parse_args()
    dice = random.Random(args.seed)
    if args.kind == "dsa" and not problems(args.upto, args.hard):
        parser.error("there are no practice problems up to that guide: begin with --upto 1")
    for kind in ("code", "dsa", "design", "behavioural") if args.kind == "day" else (args.kind,):
        draw(kind, dice, args)
    print(f"\n(--seed {args.seed} draws this again)")


if __name__ == "__main__":
    main()
