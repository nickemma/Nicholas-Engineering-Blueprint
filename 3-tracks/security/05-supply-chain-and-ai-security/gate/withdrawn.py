"""withdrawn.py LAB: offers the same good release again and again. Only the list of withdrawn programs changes."""
import hashlib
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

lab = Path(sys.argv[1])
LIST, SIGNATURE = lab / "out/withdrawn.json", lab / "out/withdrawn.json.sig"
program, now, day = lab / "out/ada/release/labels", int(time.time()), 86_400
this = {hashlib.sha256(program.read_bytes()).hexdigest(): "it prints the wrong street"}
other = {"0" * 64: "an older one"}
wrong = 0


def sign(who: Path, programs: dict, signed: int = now, purpose: str = "labels-withdrawn") -> None:
    LIST.write_text(json.dumps({"signed": signed, "programs": programs}))
    SIGNATURE.unlink(missing_ok=True)
    subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", who, "-n", purpose, LIST], check=True, capture_output=True)


def expect(what: str, may_go: bool) -> None:
    global wrong
    answer = subprocess.run([sys.executable, "gatekeeper.py", program, "out/ada.json", "out/bob.json"], cwd=lab, capture_output=True, text=True)
    said = (answer.stdout + answer.stderr).strip()
    good = answer.returncode == 0 and said.startswith("may go") if may_go else answer.returncode != 0 and "REFUSED" in said
    wrong += not good
    print(f"{'PASS' if good else 'FAIL'}  {what}{'' if good else ': ' + (said.splitlines() or ['it said nothing'])[-1][:110]}")


def withdraw(*arguments: object) -> None:
    subprocess.run([sys.executable, "withdraw.py", *map(str, arguments)], cwd=lab, check=True, capture_output=True)


ada, bob = lab / "keys/ada", lab / "keys/bob"
for builder in ("ada", "bob"):
    subprocess.run([sys.executable, "papers.py", builder], cwd=lab, check=True, capture_output=True)
LIST.unlink(missing_ok=True), SIGNATURE.unlink(missing_ok=True)
expect("no list at all: refused", False)
withdraw("ada")
expect("your withdraw.py signs an empty list: may go", True)
withdraw("bob", program, "it prints the wrong street")
expect("your withdraw.py puts it on the list, and one builder is enough: refused", False)
withdraw("ada")
expect("Ada signs again, and it's still on the list: refused", False)
sign(ada, other)
expect("only another program is on the list: may go", True)
sign(ada, {}, now - 8 * day)
expect("the list is eight days old: refused", False)
sign(ada, {}, now + 30 * day)
expect("the list is from next month: refused", False)
sign(ada, this)
LIST.write_text(LIST.read_text().replace(next(iter(this)), "1" * 64))
expect("somebody has changed the list after it was signed: refused", False)
sign(ada, {}, purpose="labels-release")
expect("the signature is for something else: refused", False)
with tempfile.TemporaryDirectory() as folder:
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "ada", "-f", f"{folder}/key"], check=True)
    sign(Path(folder, "key"), {})
expect("a stranger has signed the list: refused", False)
sys.exit(wrong > 0)
