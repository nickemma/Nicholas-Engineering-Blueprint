"""plant.py LAB WORK: changes copies of the lab, one mistake in each, and wants the lab's own check.sh to notice all of them."""
import json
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
    path = copy / plant["file"]
    text = path.read_text()
    if text.count(plant["now"]) != 1:
        return f"needs the lesson's line in {plant['file']}: {plant['now']!r}"
    path.write_text(text.replace(plant["now"], plant["then"]))
    build = subprocess.run(["./build.sh"], cwd=copy, capture_output=True, text=True)
    if build.returncode:
        return f"it doesn't build, so nothing is known: {build.stderr[-300:]}"
    try:
        code = subprocess.run(["./check.sh"], cwd=copy, capture_output=True, timeout=240).returncode
    except subprocess.TimeoutExpired:
        return "your check takes longer than four minutes"
    shutil.rmtree(copy)
    return "" if code else "NOT NOTICED"


# Each one starts some virtual machines, so not too many at once.
with ThreadPoolExecutor(3) as pool:
    answers = list(pool.map(noticed, range(len(plants))))
for plant, answer in zip(plants, answers):
    print(f"{'FAIL' if answer else 'PASS'}  {plant['what']}{': ' + answer if answer else ''}")
sys.exit(any(answers))
