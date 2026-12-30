# 00 Before you start

For most of your code, tests are enough. If something's wrong, somebody notices, and you repair it. But there are a few small pieces for which that isn't good enough: the brake of a car, the lock on a vault, the switch that turns a stolen key off. If *they* are wrong, you hear about it from the newspaper.

For such pieces, people do four things that you'll do here with one of your own: say **exactly** what it promises. Search **all** orders in which things can happen, not just those that you've thought of. Show that the code does what the plan says. And write down the whole argument, so that somebody else can attack it.

That costs a lot of time for each line. So the art is to choose the right hundred lines.

You need Go from [Go from zero](../../../../1-foundations/03-go-from-zero/README.md), and [Identity and access](../../03-identity-and-access/README.md). You need no mathematics except "and", "or" and "not". If you've done [Consensus in depth](../../../storage-engines/02-consensus-in-depth/README.md), you've met TLA+ already. If not, you'll meet it here.

**[The rules](../../01-threat-modelling/lessons/00-before-you-start.md#the-rules) hold here, too,** though you won't attack anything but your own thoughts.

## The piece

In Identity and access, you pressed "revoke", and the key was still good for 20 seconds. The cause was a cache. You made it shorter and wrote down how long it takes.

Now we want more: when "revoke" is done, the key is dead. On every machine, and not "soon". And still, the machines shouldn't have to ask a central place for each request. That's about a hundred lines of Go, and it's surprisingly hard to get right. (We didn't, the first time.)

## Set up

~~~bash
mkdir ~/proof-lab && cd ~/proof-lab
~~~

<!-- run: git init -q && git config user.name Ada && git config user.email ada@example.com && printf 'tla2tools.jar\nmodel/keys.dot\n__pycache__/\n' > .gitignore -->

~~~bash
git init -q && git config user.name Ada && git config user.email ada@example.com
printf 'tla2tools.jar\nmodel/keys.dot\n__pycache__/\n' > .gitignore
~~~

<!-- file: go.mod -->
~~~text
module proof

go 1.27
~~~

The tool that searches all orders is called TLC. It's one file of 2 MB, and needs Java 21 or newer:

~~~bash
java -version
~~~

This little program fetches it, checks its hash, starts it, and shows its answer in a form that's easy to read:

<!-- file: tlc.py -->
~~~python
"""tlc.py [NAME] [--graph]: checks model/NAME.tla with the settings in model/NAME.cfg. If the promise is broken, it prints the shortest way there."""
import hashlib
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar"
SUM = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"


def jar() -> Path:
    path = Path(os.environ.get("TLA2TOOLS_JAR", HERE / "tla2tools.jar"))
    if not path.exists():
        urllib.request.urlretrieve(URL, path)
    if hashlib.sha256(path.read_bytes()).hexdigest() != SUM:
        sys.exit(f"{path} isn't the file that we know")
    return path


def values(state: str) -> dict[str, str]:
    """Takes a state apart, so that we can show what has changed: check[a].yes = TRUE"""
    found = {}
    for part in re.split(r"^/\\ ", state, flags=re.M)[1:]:
        name, _, value = (" ".join(part.split())).partition(" = ")
        rows = re.findall(r"(\w+) :> (\[.*?\]|[^ @)]+)", value) or [("", value)]
        for key, row in rows:
            place = f"{name}[{key}]" if key else name
            fields = re.findall(r"(\w+) \|-> ([^,\]]+)", row)
            found |= {f"{place}.{f}": v.strip() for f, v in fields} if fields else {place: row}
    return found


def run(name: str, *more: str) -> tuple[int, str]:
    with tempfile.TemporaryDirectory() as folder:
        # TLC puts files into the directory for temporary things, always with the same names. So each run gets a directory of its own.
        command = ["java", f"-Djava.io.tmpdir={folder}", "-XX:+UseParallelGC", "-cp", jar(), "tlc2.TLC", "-workers", "1", "-nowarning", "-metadir", folder, *more, f"{name}.tla"]
        done = subprocess.run(command, cwd=HERE / "model", capture_output=True, text=True)
    return done.returncode, done.stdout + done.stderr


def main() -> int:
    names = [a for a in sys.argv[1:] if a[0] != "-"] or ["Keys"]
    code, said = run(names[0], *(["-dump", "dot,actionlabels", "keys.dot"] if "--graph" in sys.argv else []))
    before: dict[str, str] = {}
    for number, action, state in re.findall(r"^State (\d+): <([\w ]+?)(?: line [^>]*)?>\n(.*?)\n\n", said, flags=re.M | re.S):
        now = values(state)
        changed = [f"{k} = {v}" for k, v in now.items() if before.get(k) != v]
        print(f"{number:>3}  {'(the start)' if number == '1' else action:<12} {'' if number == '1' else ', '.join(changed)}")
        before = now
    if broken := re.search(r"Error: (Invariant \w+ is violated)", said):
        print(broken[1].upper())
    if count := re.findall(r"(\d+) states generated, (\d+) distinct", said):
        print(f"{count[-1][1]} states, {count[-1][0]} steps" + ("" if code else ". Every one of them keeps the promise"))
    else:
        print(said[-1500:])
    return code


if __name__ == "__main__":
    sys.exit(main())
~~~

**Read.** [Use of formal methods at Amazon Web Services](https://lamport.azurewebsites.net/tla/formal-methods-amazon.pdf). It's a few pages, written by people who had to be convinced themselves.
