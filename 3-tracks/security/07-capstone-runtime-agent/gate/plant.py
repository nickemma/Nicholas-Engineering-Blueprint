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


def noticed(number: int) -> str:
    plant = plants[number]
    copy = work / f"plant-{number}"
    subprocess.run(["cp", "-a", lab, copy], check=True)  # with the times of the files, or else everything is built again
    if "file" in plant:
        path = copy / plant["file"]
        text = path.read_text()
        if text.count(plant["now"]) != 1:
            return f"needs the lesson's line in {plant['file']}: {plant['now']!r}"
        path.write_text(text.replace(plant["now"], plant["then"]))
        subprocess.run(["cargo", "fmt", "--all"], cwd=copy, capture_output=True)  # so that it isn't the format that gives it away
    # A mistake that can't be built would look as if somebody had noticed it.
    build = subprocess.run(["./build.sh"], cwd=copy, capture_output=True, text=True)
    if build.returncode:
        return f"it doesn't build, so nothing is known: {build.stderr[-300:]}"
    try:
        done = subprocess.run(["./check.sh"], cwd=copy, capture_output=True, text=True, timeout=300)
    except subprocess.TimeoutExpired:
        return "your check takes longer than five minutes"
    shutil.rmtree(copy)
    said = (done.stdout + done.stderr)[-300:]
    if "file" not in plant:
        return f"your check fails without a mistake: {said}" if done.returncode else ""
    if "-v" in sys.argv:
        print(f"   {plant['what']}: {said.splitlines()[-1:]}", flush=True)
    return "" if done.returncode else "NOT NOTICED"


# The first one has no mistake. If your check fails there, too, then the others prove nothing.
plants.insert(0, {"what": "no mistake at all, and your check passes"})
free = int(next(line for line in Path("/proc/meminfo").read_text().splitlines() if "MemAvailable" in line).split()[1]) // 1024
with ThreadPoolExecutor(max(1, min(4, (os.cpu_count() or 2) // 4, free // 1300))) as pool:  # each check starts several small VMs
    answers = list(pool.map(noticed, range(len(plants))))
for plant, answer in zip(plants, answers):
    print(f"{'FAIL' if answer else 'PASS'}  {plant['what']}{': ' + answer if answer else ''}")
sys.exit(any(answers))
