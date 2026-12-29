"""plant.py LAB WORK: changes copies of the lab, one mistake in each, and wants the lab's own check.sh to notice all of them."""
import json
import os
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

lab, work = Path(sys.argv[1]), Path(sys.argv[2])
plants = json.loads((Path(__file__).parent / "plants.json").read_text())


def noticed(plant: dict) -> str:
    copy = work / plant["what"].replace(" ", "-").replace(",", "")
    subprocess.run(["cp", "-a", lab, copy], check=True)  # with the times of the files, or else everything is built again
    for change in [plant, *plant.get("also", [])] if "file" in plant else []:
        path = copy / change["file"]
        text = path.read_text()
        if text.count(change["now"]) != 1:
            return f"needs the lesson's line in {change['file']}: {change['now']!r}"
        path.write_text(text.replace(change["now"], change["then"]))
    # A mistake that can't be built would look as if somebody had noticed it.
    built = subprocess.run(["cargo", "build", "-q", "--bins"], cwd=copy, capture_output=True, text=True)
    if built.returncode:
        return f"the gate's mistake can't be built in your code: {built.stderr[-300:]}"
    try:
        done = subprocess.run(["./check.sh"], cwd=copy, capture_output=True, text=True, timeout=240)
    except subprocess.TimeoutExpired:
        return "your check takes longer than four minutes"
    shutil.rmtree(copy)
    if "-v" in sys.argv and "file" in plant:
        print(f"   {plant['what']}: {[l for l in (done.stdout + done.stderr).splitlines() if any(w in l for w in ('--- FAILED', 'error:', 'wrong', 'Diff'))][:3]}")
    if "file" not in plant:
        return f"your check fails without a mistake: {(done.stdout + done.stderr)[-300:]}" if done.returncode else ""
    return "" if done.returncode else "NOT NOTICED"


# The first one has no mistake. If your check fails there, too, then the others prove nothing.
plants.insert(0, {"what": "no mistake at all, and your check passes"})
with ThreadPoolExecutor(max(2, min(4, (os.cpu_count() or 2) // 4))) as pool:
    answers = list(pool.map(noticed, plants))
for plant, answer in zip(plants, answers):
    print(f"{'FAIL' if answer else 'PASS'}  {plant['what']}{': ' + answer if answer else ''}")
sys.exit(any(answers))
