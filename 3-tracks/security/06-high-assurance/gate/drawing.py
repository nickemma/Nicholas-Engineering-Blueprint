"""drawing.py LAB: asks TLC whether nodes really join in the model, and whether the promise still means the same."""
import re
import subprocess
import os
import sys
import tempfile
from pathlib import Path

model = Path(sys.argv[1]) / "model"
KEEPS = r'(revoke = "done" => \A n \in Nodes : ~(now < until[n])) /\ \A n \in Nodes : ~(check[n].late /\ check[n].yes)'
# The first one has to hold. Each of the others is a claim that something never happens, and TLC has to prove it wrong.
ASKS = [
    ("the promise holds, in the gate's own words", "INVARIANT", KEEPS, True),
    ("at the beginning, not all nodes are there", "INVARIANT", r"joined = Nodes", False),
    ("a node joins while Revoke is on its way", "PROPERTY", r"""[][~(revoke = "marked" /\ joined' # joined)]_vars""", False),
    ("a node joins after Revoke has returned", "PROPERTY", r"""[][~(revoke = "done" /\ joined' # joined)]_vars""", False),
    ("a node that joined late remembers nothing, but it asks", "INVARIANT", r'~(\E n \in joined : check[n].late)', False),
    ("Revoke returns although a node never answered", "INVARIANT", r"""~(revoke = "done" /\ now >= marked + Lease /\ \E n \in joined : n \notin dropped /\ check[n].at = "answered" /\ check[n].yes)""", False),
]
settings = re.split(r"^(?:INVARIANT|PROPERT)", (model / "Keys.cfg").read_text(), flags=re.M)[0]
wrong = 0
for what, kind, how, holds in ASKS:
    (model / "Gate.tla").write_text(f"---- MODULE Gate ----\nEXTENDS Keys\nAsk_ == {how}\n====\n")
    (model / "Gate.cfg").write_text(f"{settings}{kind} Ask_\nCHECK_DEADLOCK FALSE\n")
    with tempfile.TemporaryDirectory() as folder:
        said = subprocess.run(["java", f"-Djava.io.tmpdir={folder}", "-XX:+UseParallelGC", "-cp", os.environ["TLA2TOOLS_JAR"], "tlc2.TLC", "-workers", "1", "-nowarning", "-metadir", folder, "Gate.tla"],
                              cwd=model, capture_output=True, text=True).stdout  # fmt: skip
    if "is violated" in said:
        good, why = not holds, "TLC has found a way to break it"
    elif "No error has been found" in said:
        good, why = holds, "it never happens in your model"
    else:
        good, why = False, "TLC can't read it: " + " ".join(said.split())[-260:]
    wrong += not good
    print(f"{'PASS' if good else 'FAIL'}  {what}{'' if good else ': ' + why}")
sys.exit(wrong > 0)
