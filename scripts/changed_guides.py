#!/usr/bin/env python3
"""Name the lesson guides that a change could break, so CI can replay only those.

Usage: python3 scripts/changed_guides.py BASE [--part=PART | --parts]
BASE is a commit. Everything that differs between it and the checkout counts.

It prints one guide per line. With --part, only the guides of that part of CI.
With --parts, it prints the parts that have work, as JSON; "rest" is always one
of them, because it also checks every link.

A guide is affected if a change touches
- the steps in its lessons, or in a module it continues from. Other text isn't
  a step: a corrected sentence or link replays nothing;
- another file of those modules, such as everything in gate/;
- a file elsewhere that those steps or files name.
A change to the replay itself affects every guide, and so does a file that no
rule here knows. main always replays everything.
"""

import json
import re
import subprocess
import sys
import tempfile
from functools import cache
from pathlib import Path

import replay_lessons as lessons

ROOT = lessons.ROOT
# These can't change what a replay does. check_all.sh runs the links and dsa/ itself.
NO_REPLAY = re.compile(r"(site/|dsa/|LICENSE$|\.gitignore$|scripts/check_links\.py$|scripts/templates/|\.github/(?!workflows/lessons\.yml$))")
FOLDERS = "1-foundations|2-core|3-tracks|math|dsa|ownership|system-design|interviews|review-labs"
DATA = re.compile(r"(.*/)?gate/|interviews/|review-labs/")  # programs here can read the markdown next to them
NAMED = re.compile(rf"(?:{FOLDERS})/[\w./-]+|(?:\.\./)+[\w./-]+")


def git(*args: str) -> str:
    return subprocess.run(["git", *args], cwd=ROOT, check=True, capture_output=True, text=True).stdout


def steps(text: str) -> list:
    """The steps in a markdown file's text, without their line numbers."""
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "lesson.md"
        path.write_text(text, encoding="utf-8")
        return [step[2:] for step in lessons.file_actions(path)]


def changed_files(base: str) -> list[Path]:
    """The changed files that matter. A markdown file counts if its steps changed."""
    found = []
    for name in git("diff", "--name-only", "--no-renames", "-z", base, "--").split("\0")[:-1]:
        path = ROOT / name
        if name.endswith(".md") and not DATA.match(name):
            before = subprocess.run(["git", "show", f"{base}:{name}"], cwd=ROOT, capture_output=True, text=True, check=False)
            old = steps(before.stdout) if before.returncode == 0 else []
            new = steps(path.read_text(encoding="utf-8")) if path.exists() else []
            if old == new:
                continue
        elif NO_REPLAY.match(name):
            continue
        found.append(path)
    return found


def named_in(text: str, folder: Path) -> set[Path]:
    """The files and folders of this repository that a text names. For a file, its folder."""
    found = set()
    for name in NAMED.findall(text):
        path = ((folder if name.startswith("../") else ROOT) / name.rstrip("./")).resolve()
        if path.is_relative_to(ROOT) and path != ROOT and path.exists():
            found.add(path if path.is_dir() else path.parent)
    return found


@cache
def sources(guide: Path) -> frozenset[Path]:
    """The files and folders that a replay of guide reads."""
    found = {guide}
    for path, _, kind, arg, content in lessons.actions(guide):
        if kind == "continue":
            found |= sources(lessons.continue_target(path, arg)[0])
        else:
            found |= named_in(f"{arg}\n{content or ''}", path.parent)
    folder = guide if guide.is_dir() else guide.parent / "gate"
    for path in folder.rglob("*"):
        if path.is_file() and path.suffix in (".sh", ".py", ".go", ".rs", ".toml", ".mod", ".json") and "evidence" not in path.parts:
            found |= named_in(path.read_text(encoding="utf-8", errors="ignore"), path.parent)
    return frozenset(found)


def affected(base: str) -> list[Path]:
    guides = lessons.find_guides()
    changed = changed_files(base)
    needs = {g: sources(g.resolve()) for g in guides} if changed else {}
    chosen = set()
    for path in changed:
        users = {g for g, need in needs.items() if any(path == n or n in path.parents for n in need)}
        if not users:
            print(f"{path.relative_to(ROOT)}: no guide is known to use it, so all are replayed", file=sys.stderr)
            return guides
        chosen |= users
    return [g for g in guides if g in chosen]


def main(args: list[str]) -> int:
    base = next(a for a in args if not a.startswith("--"))
    part = next((a.removeprefix("--part=") for a in args if a.startswith("--part=")), None)
    guides = affected(base)
    if "--parts" in args:
        print(json.dumps(sorted({lessons.part_of(g) for g in guides} | {"rest"})))
        return 0
    for guide in guides:
        if part is None or lessons.part_of(guide) == part:
            print(guide)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
