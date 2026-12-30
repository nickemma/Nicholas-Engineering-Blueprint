"""plant.py LAB WORK: changes copies of the lab, one mistake in each, and wants check.sh to notice all of them."""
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
    shutil.copytree(lab, copy)
    path = copy / plant["file"]
    text = path.read_text()
    if text.count(plant["now"]) != 1:
        return f"needs the lesson's code in {plant['file']}: {plant['now']!r}"
    path.write_text(text.replace(plant["now"], plant["then"]))
    try:
        code = subprocess.run(["./check.sh", plant["part"]], cwd=copy, capture_output=True, timeout=180).returncode
    except subprocess.TimeoutExpired:
        return "your check takes longer than three minutes"
    shutil.rmtree(copy)
    return {0: "NOT NOTICED", 1: ""}.get(code, f"check.sh gives {code}, so it doesn't build. Nothing is known")


with ThreadPoolExecutor(4) as pool:
    answers = list(pool.map(noticed, range(len(plants))))
for plant, answer in zip(plants, answers):
    print(f"{'FAIL' if answer else 'PASS'}  {plant['part']}: {plant['what']}{': ' + answer if answer else ''}")
sys.exit(any(answers))
