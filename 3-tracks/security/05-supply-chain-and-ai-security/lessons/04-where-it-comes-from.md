# 04 Where it comes from

## The problem

You have a good file. Now it travels: to a server for downloads, to a mirror, into an image, to a customer. On each stop, somebody could swap it. So you sign it. Most people stop here, and feel safe.

But what does a signature say? "Ada's key was used on these bytes." It doesn't say what the bytes *are*. An old version with a hole has a good signature. So does a test build from a branch that nobody has read. If your check asks only "is it signed?", then a thief needs no key. They pick one of the many things that Ada has signed.

## The mental model

- **Papers are a claim with a name under it.** "I, Ada's builder, have made the file with this hash, from this commit, with these libraries." The name for it is *provenance*.
- **A signature answers "who says so?".** A *policy* answers "is that enough for us?". You need both.
- **A gatekeeper refuses, unless.** Each question that it can't answer is a no. A missing field, a missing file, an error in the check: all no.
- **A signature needs a purpose.** Ada signs commits, letters and releases. A signature for one must not count for another.

## The pattern

Each builder signs papers about what it has made. The gatekeeper has the public keys and the policy. It checks the signature first, reads the papers only then, and compares each field with what the policy wants. Then you attack the gatekeeper with releases that are signed and still wrong.

You've signed images by their digest in [Kubernetes and delivery](../../../shared-units/kubernetes-and-delivery/lessons/06-build-once-and-promote-by-digest.md), with a ready-made tool. Here you look at what such a tool has to check.

## Build it

### Step 1. Papers

A key for each builder. You know the tool: `ssh-keygen` signs files as well, and it's on nearly every machine.

<!-- file: keys.sh -->
~~~bash
#!/usr/bin/env bash
# keys.sh: a key for each builder. In real life, each key stays on its own machine, and only the public half gets here.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p keys && : > builders
for builder in ada bob; do
    [[ -f keys/$builder ]] || ssh-keygen -q -t ed25519 -N '' -C "$builder" -f "keys/$builder"
    echo "$builder namespaces=\"labels-release\" $(cut -d ' ' -f 1,2 "keys/$builder.pub")" >> builders
done
~~~

<!-- file: papers.py -->
~~~python
"""papers.py BUILDER: writes down what out/BUILDER was made of, and signs it with the builder's key. The builder says this, so it's a claim."""
import hashlib
import json
import subprocess
import sys
import time
import tomllib
from pathlib import Path

HERE = Path(__file__).parent


def run(*command: str) -> str:
    return subprocess.run(command, cwd=HERE, capture_output=True, text=True, check=True).stdout.strip()


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def papers(builder: str) -> dict:
    if run("git", "status", "--porcelain"):
        sys.exit("the source has changes that are in no commit. Nobody could build that again")
    return {
        "program": "labels",
        "version": tomllib.loads((HERE / "app/Cargo.toml").read_text())["package"]["version"],
        "sha256": sha256(HERE / f"out/{builder}/release/labels"),
        "commit": run("git", "rev-parse", "HEAD"),
        "libraries": sha256(HERE / "app/Cargo.lock"),
        "image": run("docker", "image", "inspect", "ship-cage", "--format", "{{.Id}}"),
        "compiler": run("rustc", "--version"),
        "builder": builder,
        "signed": int(time.time()),
    }


def sign(builder: str, statement: dict, folder: Path, purpose: str = "labels-release") -> Path:
    """The signature covers these exact bytes, and what they're for."""
    path = folder / f"{builder}.json"
    path.write_text(json.dumps(statement, indent=2) + "\n")
    path.with_suffix(".json.sig").unlink(missing_ok=True)
    subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", HERE / f"keys/{builder}", "-n", purpose, path], check=True, capture_output=True)
    return path


if __name__ == "__main__":
    print(sign(sys.argv[1], papers(sys.argv[1]), HERE / "out").read_text(), end="")
~~~

- It refuses to write papers if there are changes that are in no commit. Then the commit would be a lie.
- The image and the compiler are in there, too. Lesson 03 has shown that they're inputs.
- `purpose` goes into the signature. `ssh-keygen` calls it a namespace.

<!-- run: echo keys/ >> .gitignore && chmod +x keys.sh && ./keys.sh && git branch -M main && git add -A && git commit -q --allow-empty -m "Papers for each build" && ./twice.sh && python3 papers.py ada && python3 papers.py bob > /dev/null -->

~~~bash
echo keys/ >> .gitignore && chmod +x keys.sh && ./keys.sh
git branch -M main && git add -A && git commit -q --allow-empty -m "Papers for each build"
./twice.sh && python3 papers.py ada && python3 papers.py bob > /dev/null
~~~

~~~text
$ echo keys/ >> .gitignore && chmod +x keys.sh && ./keys.sh
$ git branch -M main && git add -A && git commit -q --allow-empty -m "Papers for each build"
$ ./twice.sh && python3 papers.py ada && python3 papers.py bob > /dev/null
the same, 490944 bytes
{
  "program": "labels",
  "version": "1.0.0",
  "sha256": "b277822eab6fcdfdf132b9af63959e6e7ee2552af392cc98a1f53cb76886a68e",
  "commit": "70fa6432e62acd84309541695dcf342610d94c5a",
  "libraries": "7042e6f921c930cad45cb824cd47087e85cd82a8f433a265824fb6e54b599364",
  "image": "sha256:395d351e10d3193d58ab1c4989ff25f7f1e5563be3c38e1d9b50ace19cbd29ac",
  "compiler": "rustc 1.100.1 (20ddd0171 2026-11-25)",
  "builder": "ada",
  "signed": 1798518896
}
~~~

### Step 2. The gatekeeper

<!-- file: policy.json -->
~~~json
{
  "program": "labels",
  "purpose": "labels-release",
  "builders": 2,
  "branch": "main",
  "at_least": "1.0.0",
  "days": 30
}
~~~

<!-- file: gatekeeper.py -->
~~~python
"""gatekeeper.py PROGRAM PAPERS...: may this file go to our customers? Everything that isn't clearly right is refused."""
import json
import subprocess
import sys
import time
from pathlib import Path

from known import number
from papers import HERE, sha256


class Refused(Exception):
    pass


def signer(paper: Path, purpose: str) -> tuple[str, dict]:
    """Who has signed these bytes? Read them only after that, and take the name from the key, not from the text."""
    data = paper.read_bytes()
    signature = Path(f"{paper}.sig")
    names = [line.split()[0] for line in (HERE / "builders").read_text().splitlines()]
    for name in names:
        check = subprocess.run(["ssh-keygen", "-Y", "verify", "-f", HERE / "builders", "-I", name, "-n", purpose, "-s", signature],
                               input=data, capture_output=True)  # fmt: skip
        if check.returncode == 0:
            return name, json.loads(data)
    raise Refused(f"{paper.name}: no builder of ours has signed this")


def decide(program: Path, papers: list[Path], now: float | None = None) -> str:
    now = now or time.time()
    policy = json.loads((HERE / "policy.json").read_text())
    said = dict(signer(p, policy["purpose"]) for p in papers)
    if len(said) < policy["builders"]:
        raise Refused(f"{len(said)} builder(s) stand behind it, and we want {policy['builders']}")
    first = next(iter(said.values()))
    for name, paper in said.items():
        if paper["builder"] != name:
            raise Refused(f"{name} has signed papers that belong to {paper['builder']}")
        if paper["program"] != policy["program"]:
            raise Refused(f"these are the papers of {paper['program']}")
        if paper["sha256"] != sha256(program):
            raise Refused(f"{name} has built something else")
        if any(paper[key] != first[key] for key in ("version", "commit", "libraries", "image", "compiler")):
            raise Refused("the builders don't agree about what went into it")
        if not 0 <= now - paper["signed"] <= policy["days"] * 86_400:
            raise Refused(f"{name}'s papers aren't from the last {policy['days']} days")
    if number(first["version"]) < number(policy["at_least"]):
        raise Refused(f"version {first['version']} is too old. We want {policy['at_least']} at least")
    if subprocess.run(["git", "merge-base", "--is-ancestor", first["commit"], policy["branch"]], cwd=HERE, capture_output=True).returncode:
        raise Refused(f"commit {first['commit'][:7]} isn't on {policy['branch']}, so nobody has read it")
    return f"{first['program']} {first['version']} from {first['commit'][:7]}, built by {' and '.join(sorted(said))}"


if __name__ == "__main__":
    try:
        print("may go:", decide(Path(sys.argv[1]), [Path(p) for p in sys.argv[2:]]))
    except Refused as why:
        sys.exit(f"REFUSED: {why}")
    except Exception as why:  # a file is missing, a field isn't there, a number is a word: that's a no, too
        sys.exit(f"REFUSED: we couldn't check it ({type(why).__name__}: {why})")
~~~

Three things here are easy to get wrong:

- **It takes the name from the key.** The papers say `"builder": "bob"`, but anybody can write that. `said` is filed under the name whose key fits. So one builder, counted twice, is still one.
- **It verifies the same bytes that it reads.** `data` is read once. If it verified a file and then opened it again, somebody could swap it in between.
- **The last `except` says no.** Whatever goes wrong, the file stays here.

<!-- run: git add -A && git commit -q --allow-empty -m "A gatekeeper" && ./twice.sh > /dev/null; for builder in ada bob; do python3 papers.py $builder > /dev/null; done && python3 gatekeeper.py out/ada/release/labels out/{ada,bob}.json && { python3 gatekeeper.py out/infected/release/labels out/{ada,bob}.json || echo "exit $?"; } && { python3 gatekeeper.py out/ada/release/labels out/ada.json || echo "exit $?"; } -->

~~~bash
git add -A && git commit -q --allow-empty -m "A gatekeeper"
./twice.sh > /dev/null; for builder in ada bob; do python3 papers.py $builder > /dev/null; done
python3 gatekeeper.py out/ada/release/labels out/{ada,bob}.json
python3 gatekeeper.py out/infected/release/labels out/{ada,bob}.json || echo "exit $?"
python3 gatekeeper.py out/ada/release/labels out/ada.json || echo "exit $?"
~~~

~~~text
$ git add -A && git commit -q --allow-empty -m "A gatekeeper"
$ ./twice.sh > /dev/null; for builder in ada bob; do python3 papers.py $builder > /dev/null; done
$ python3 gatekeeper.py out/ada/release/labels out/{ada,bob}.json
may go: labels 1.0.0 from 735c668, built by ada and bob
$ python3 gatekeeper.py out/infected/release/labels out/{ada,bob}.json || echo "exit $?"
REFUSED: ada has built something else
exit 1
$ python3 gatekeeper.py out/ada/release/labels out/ada.json || echo "exit $?"
REFUSED: 1 builder(s) stand behind it, and we want 2
exit 1
~~~

The infected file from lesson 03 is back, with real papers next to it, and it doesn't get through.

### Step 3. Attack it

<!-- file: attacks.py -->
~~~python
"""attacks.py: twelve releases that must not go out, and one that may. What does the gatekeeper say, and what would a mere look at the signature say?"""
import copy
import json
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import gatekeeper
import papers

GOOD = Path("out/ada/release/labels")
BOTH = [papers.papers("ada"), papers.papers("bob")]
wrong = 0


def signed(paper: Path) -> bool:
    """What many people do: is there a good signature by one of ours?"""
    try:
        return bool(gatekeeper.signer(paper, "labels-release"))
    except gatekeeper.Refused:
        return False


def attack(what: str, change, may_go: bool = False) -> None:
    global wrong
    with tempfile.TemporaryDirectory() as name:
        folder = Path(name)
        program = Path(shutil.copy(GOOD, folder / "labels"))
        both = copy.deepcopy(BOTH)
        files = change(folder, program, both) or [papers.sign(p["builder"], p, folder) for p in both]
        naive = any(signed(f) for f in files)
        try:
            verdict = "may go: " + gatekeeper.decide(program, files)
        except gatekeeper.Refused as why:
            verdict = f"refused: {why}"
        except Exception as why:
            verdict = f"refused: couldn't check it ({type(why).__name__})"
    ok = verdict.startswith("may go") == may_go
    wrong += not ok
    print(f"{'ok  ' if ok else 'HOLE'} {what:<44} signature: {'good' if naive else 'bad '}  {verdict}")


def each(**values):
    return lambda folder, program, both: [p.update(values) for p in both] and None


def other_program(folder, program, both):
    program.write_bytes(program.read_bytes() + b"!")


def one_builder_only(folder, program, both):
    return [papers.sign("ada", both[0], folder)]


def the_same_twice(folder, program, both):
    first = papers.sign("ada", both[0], folder)
    for end in ("json", "json.sig"):
        shutil.copy(folder / f"ada.{end}", folder / f"bob.{end}")
    return [first, folder / "bob.json"]


def changed_after_signing(folder, program, both):
    files = [papers.sign(p["builder"], p, folder) for p in both]
    files[1].write_text(files[1].read_text().replace('"1.0.0"', '"1.0.1"'))
    return files


def a_strangers_key(folder, program, both):
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "bob", "-f", folder / "key"], check=True)
    path = folder / "bob.json"
    path.write_text(json.dumps(both[1]))
    subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", folder / "key", "-n", "labels-release", path], check=True, capture_output=True)
    return [papers.sign("ada", both[0], folder), path]


def signed_for_something_else(folder, program, both):
    return [papers.sign("ada", both[0], folder), papers.sign("bob", both[1], folder, purpose="git")]


def ada_signs_for_bob(folder, program, both):
    path = papers.sign("ada", both[1], folder).rename(folder / "bob.json")
    (folder / "ada.json.sig").rename(folder / "bob.json.sig")
    return [papers.sign("ada", both[0], folder), path]


def from_a_branch(folder, program, both):
    commit = papers.run("git", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "nobody has read this")
    each(commit=commit)(folder, program, both)


def no_papers_for_libraries(folder, program, both):
    for p in both:
        del p["libraries"]


attack("nothing is wrong", each(), may_go=True)
attack("another program with the same papers", other_program)
attack("only one builder", one_builder_only)
attack("one builder, counted twice", the_same_twice)
attack("Ada signs for Bob, too", ada_signs_for_bob)
attack("papers changed after they were signed", changed_after_signing)
attack("a stranger calls their key \"bob\"", a_strangers_key)
attack("Bob's signature under something else", signed_for_something_else)
attack("the builders saw different libraries", lambda folder, program, both: both[1].update(libraries="0" * 64))
attack("a commit that isn't on main", from_a_branch)
attack("an old version with a known hole", each(version="0.9.4"))
attack("papers from last year", each(signed=int(time.time()) - 365 * 86_400))
attack("nothing about the libraries", no_papers_for_libraries)
sys.exit(wrong > 0)
~~~

<!-- run: git add -A && git commit -q --allow-empty -m "Attack the gatekeeper" && python3 attacks.py -->

~~~bash
git add -A && git commit -q --allow-empty -m "Attack the gatekeeper"
python3 attacks.py
~~~

~~~text
$ git add -A && git commit -q --allow-empty -m "Attack the gatekeeper"
$ python3 attacks.py
ok   nothing is wrong                             signature: good  may go: labels 1.0.0 from e9847bc, built by ada and bob
ok   another program with the same papers         signature: good  refused: ada has built something else
ok   only one builder                             signature: good  refused: 1 builder(s) stand behind it, and we want 2
ok   one builder, counted twice                   signature: good  refused: 1 builder(s) stand behind it, and we want 2
ok   Ada signs for Bob, too                       signature: good  refused: 1 builder(s) stand behind it, and we want 2
ok   papers changed after they were signed        signature: good  refused: bob.json: no builder of ours has signed this
ok   a stranger calls their key "bob"             signature: good  refused: bob.json: no builder of ours has signed this
ok   Bob's signature under something else         signature: good  refused: bob.json: no builder of ours has signed this
ok   the builders saw different libraries         signature: good  refused: the builders don't agree about what went into it
ok   a commit that isn't on main                  signature: good  refused: commit 69e8fc0 isn't on main, so nobody has read it
ok   an old version with a known hole             signature: good  refused: version 0.9.4 is too old. We want 1.0.0 at least
ok   papers from last year                        signature: good  refused: ada's papers aren't from the last 30 days
ok   nothing about the libraries                  signature: good  refused: couldn't check it (KeyError)
~~~

Look at the column in the middle. **Each of these releases has a good signature on it.** Somebody who only asks "is it signed by one of ours?" lets all twelve of them through, and is sure to have done their duty.

## Break it

You have nine checks and twelve attacks, and everything is `ok`. You know this feeling by now. Take one check at a time out, and see whether an attack gets through:

<!-- file: breaks.py -->
~~~python
"""breaks.py: takes one check at a time out of the gatekeeper. Does one of the attacks get through?"""
import contextlib
import io
import re
import runpy
import subprocess
import sys
import types
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

SOURCE = Path("gatekeeper.py").read_text()
CHECKS = [m.start() for m in re.finditer(r"raise Refused\(", SOURCE)]


def without(at: int) -> tuple[str, list[str]]:
    module = types.ModuleType("gatekeeper")
    module.__file__ = "gatekeeper.py"
    code = SOURCE[:at] + "pass; (" + SOURCE[at + len("raise Refused(") :]
    exec(compile(code, "gatekeeper.py", "exec"), module.__dict__)  # noqa: S102
    sys.modules["gatekeeper"] = module
    said = io.StringIO()
    with contextlib.redirect_stdout(said), contextlib.suppress(SystemExit):
        runpy.run_path("attacks.py")
    return SOURCE[at:].split("\n")[0][14:-1], [line[5:49].strip() for line in said.getvalue().splitlines() if line.startswith("HOLE")]


if __name__ == "__main__":
    if subprocess.run([sys.executable, "attacks.py"], capture_output=True).returncode:
        sys.exit("something is wrong already, before we break anything: python3 attacks.py")
    with ProcessPoolExecutor(4) as pool:
        answers = list(pool.map(without, CHECKS))
    for check, through in answers:
        print(f"{'ok        ' if through else 'NO ATTACK '} without {check[:62]:<62} {', '.join(through)}")
~~~

<!-- run: git add -A && git commit -q --allow-empty -m "Break the gatekeeper" && python3 breaks.py -->

~~~bash
git add -A && git commit -q --allow-empty -m "Break the gatekeeper"
python3 breaks.py
~~~

~~~text
$ git add -A && git commit -q --allow-empty -m "Break the gatekeeper"
$ python3 breaks.py
NO ATTACK  without f"{paper.name}: no builder of ours has signed this"
ok         without f"{len(said)} builder(s) stand behind it, and we want {policy[ only one builder, one builder, counted twice
NO ATTACK  without f"{name} has signed papers that belong to {paper['builder']}"
NO ATTACK  without f"these are the papers of {paper['program']}"
ok         without f"{name} has built something else"                             another program with the same papers
ok         without "the builders don't agree about what went into it"             the builders saw different libraries
ok         without f"{name}'s papers aren't from the last {policy['days']} days"  papers from last year
ok         without f"version {first['version']} is too old. We want {policy['at_l an old version with a known hole
ok         without f"commit {first['commit'][:7]} isn't on {policy['branch']}, so a commit that isn't on main
~~~

Three times, nobody has noticed. Look at each one:

- *Papers that belong to somebody else.* An attack is missing here, and a good one: Bob is in a hurry. He takes Ada's papers, puts his signature under them, and has never built anything. Then your two builders are really one.
- *The papers of another program.* Missing, too.
- *No builder of ours has signed this.* Without this line, the function returns nothing, the caller stumbles over it, and the last `except` refuses. So it's safe, but by luck. The line is still worth having, because it says *why*.

<!-- edit: attacks.py -->
~~~python
"""attacks.py: twelve releases that must not go out, and one that may. What does the gatekeeper say, and what would a mere look at the signature say?"""
~~~
~~~python
"""attacks.py: fourteen releases that must not go out, and one that may. What does the gatekeeper say, and what would a mere look at the signature say?"""
~~~

<!-- edit: attacks.py -->
~~~python
    return [papers.sign("ada", both[0], folder), path]


def from_a_branch(folder, program, both):
    commit = papers.run("git", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "nobody has read this")
~~~
~~~python
    return [papers.sign("ada", both[0], folder), path]


def bob_hasnt_built(folder, program, both):
    path = papers.sign("bob", both[0], folder)
    return [papers.sign("ada", both[0], folder), path]


def from_a_branch(folder, program, both):
    commit = papers.run("git", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "nobody has read this")
~~~

<!-- edit: attacks.py -->
~~~python
attack("papers from last year", each(signed=int(time.time()) - 365 * 86_400))
~~~
~~~python
attack("papers from last year", each(signed=int(time.time()) - 365 * 86_400))
attack("Bob signs Ada's papers without building", bob_hasnt_built)
attack("the papers of another program", each(program="invoices"))
~~~

<!-- run: git add -A && git commit -q --allow-empty -m "Two attacks that were missing" && python3 attacks.py | grep -c ^ok && python3 breaks.py | cut -c1-60 -->

~~~bash
git add -A && git commit -q --allow-empty -m "Two attacks that were missing"
python3 attacks.py | grep -c ^ok
python3 breaks.py | cut -c1-60
~~~

~~~text
$ git add -A && git commit -q --allow-empty -m "Two attacks that were missing"
$ python3 attacks.py | grep -c ^ok
15
$ python3 breaks.py | cut -c1-60
NO ATTACK  without f"{paper.name}: no builder of ours has si
ok         without f"{len(said)} builder(s) stand behind it,
ok         without f"{name} has signed papers that belong to
ok         without f"these are the papers of {paper['program
ok         without f"{name} has built something else"
ok         without "the builders don't agree about what went
ok         without f"{name}'s papers aren't from the last {p
ok         without f"version {first['version']} is too old.
ok         without f"commit {first['commit'][:7]} isn't on {
~~~

What's left can't be mended by a check. Bob could write his own name under a build that he never did. The papers would look right. **A gatekeeper checks what people claim. It can't check whether they're telling the truth.** For that, you need a builder that isn't a person: a machine that signs only what it has built itself, and whose key nobody can take out. You've built the first half of that in [A program without a password](../../03-identity-and-access/lessons/01-a-program-without-a-password.md).

## Check it

1. Where should `policy.json` and `builders` be kept, and who may change them?
2. Bob's key gets stolen. What can the thief do? What do you do, and in which order?
3. Why does the policy have `at_least`, although old papers run out after 30 days?

<details><summary>Answers</summary>

1. Not with those who build. If the builder may change the policy, then it writes its own permission. In this lab, they're in the same repository, and whoever gets a change onto `main` could take `"builders": 2` down to 1. So the change needs a second person, or the policy lives with whoever *installs*.
2. Alone, nothing: two builders are needed, and Ada's build would have another hash. That's what the second one is for. Take his key out of `builders`, bring that file to all gatekeepers, prove that a paper with his old key is refused now, and look at what was signed since the theft. Then a new key.
3. A hole becomes known today, and version 1.0.0 was signed yesterday. Its papers would be good for 29 more days. With `at_least`, you can end a version on the same day. It's the same idea as in "revoked is not dead": end it where it's accepted.

</details>

**Explain it:** What does a good signature prove? Why does the name come from the key and not from the papers? What's the difference between a check that refuses and one that fails?

**Read.** The levels of [SLSA](https://slsa.dev/spec/v1.2/build-track-basics). Say which level this lab reaches, and what exactly is missing for the next one.
