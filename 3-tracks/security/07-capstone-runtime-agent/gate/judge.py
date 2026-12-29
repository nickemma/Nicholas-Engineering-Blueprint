"""judge.py WORK: reads what the gate's scripts have said in the VM."""
import sys
from pathlib import Path

work, problems = Path(sys.argv[1]), []
EXAM = {
    "a program, before the end": "yes",
    "a connection, before the end": "yes",
    "a place, before the end": "yes",
    "the program, and the agent is dead": "yes",
    "the program, after the end": "no",
    "the connection, after the end": "no",
    "the place, after the end": "no",
    "what's always allowed": "yes",
    "the program, when the agent is back": "no",
    "a place inside of an allowed one, before the end": "yes",
    "the place inside of an allowed one, after the end": "yes",
    "the place that was only an exception": "no",
    "a program that's always allowed, after its exception": "yes",
    "an exception that was over before it came": "no",
    "two ends for the same, between them, with a new agent": "yes",
    "two ends for the same, after both": "no",
    "a policy without any exception": "no",
    "the desk has heard of it": "yes",
}


def check(what: str, good: bool, why: str) -> None:
    print(f"{'PASS' if good else 'FAIL'}  {what}{'' if good else ': ' + why}")
    if not good:
        problems.append(what)


exam = (work / "exam.txt").read_text()
answers = dict(line.rsplit(": ", 1) for line in exam.splitlines() if ": " in line)
for what, want in EXAM.items():
    check(what, answers.get(what) == want, f"it should be {want}, and it's {answers.get(what, 'not there')}")
for line in exam.splitlines():
    if "doesn't take" in line:
        check(line, False, "a good policy has to arrive")

ways = [line for line in (work / "ways.txt").read_text().splitlines() if " no (" in line or line.endswith("WORKS")]
left = {line[:44].strip() for line in ways if line.endswith("WORKS")}
extra = left - {"... by an allowed one, under another name", "leave an empty file"}
check(f"{len(ways)} ways around the policy", len(ways) == 28 and not extra, f"open: {sorted(extra)}")
root = [line for line in (work / "root.txt").read_text().splitlines() if " no (" in line or line.endswith("WORKS")]
check(f"{len(root)} ways for a service that is root", len(root) == 12 and not any(line.endswith("WORKS") for line in root), str([line for line in root if line.endswith("WORKS")]))
sys.exit(bool(problems))
