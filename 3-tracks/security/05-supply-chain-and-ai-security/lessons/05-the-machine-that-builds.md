# 05 The machine that builds

## The problem

Think like somebody who wants to get into your program. Your source is read by two people. Your release needs two builders. Your keys... where are your keys, actually? In the CI. And what does the CI do all day? **It runs code that strangers have sent.** Somebody proposes a change, and a minute later, a machine with your secrets starts their tests.

This isn't a theory. In March 2025, a popular action for GitHub was changed so that it wrote the secrets of its users into their logs. Many of the 23,000 projects that used it had never looked at what they run.

## The mental model

- **A proposed change is input from a stranger.** All of it: the code, the tests, the title, the name of the branch, and the file that tells the CI what to do.
- **A job sees either a stranger's files or a secret. Never both.** If you remember only one sentence from this lesson, take this one.
- **What's shared connects.** A cache, a directory, a machine: if a stranger's job and your release both touch it, then it's a way from one to the other.
- **A name can be moved, a hash can't.** `some/action@v3` means "whatever they call v3 today".

## The pattern

Write down for each job: who may start it, whose files does it see, which secrets does it get, what does it leave behind? Then look for a job in which a stranger's line meets one of yours.

## Build it

### Step 1. A small CI

You could try this on GitHub. But then you'd be attacking somebody else's machines. So here's a CI of your own. It fits on a page, and it has the same parts:

<!-- file: ci/main/ci.json -->
~~~json
{
  "test":    {"on": ["change", "push"], "run": "./test.sh"},
  "greet":   {"on": ["change"], "run": "echo \"Thank you for: {title}\"", "secrets": ["BOT_TOKEN"]},
  "release": {"on": ["push"], "run": "./release.sh", "secrets": ["DEPLOY_KEY"]}
}
~~~

<!-- file: ci/main/test.sh -->
~~~bash
#!/usr/bin/env bash
# The tests need a tool. It takes long to make, so the CI keeps it in a cache.
set -e
[[ -x $CACHE/checker ]] || printf '#!/usr/bin/env bash\necho "checked: $1"\n' > "$CACHE/checker"
chmod +x "$CACHE/checker" 2> /dev/null || true
"$CACHE/checker" labels
~~~

<!-- file: ci/main/release.sh -->
~~~bash
#!/usr/bin/env bash
# Checks once more, and then takes the program to the customers. For that, it needs the key.
set -e
"$CACHE/checker" labels
echo "released with a key of ${#DEPLOY_KEY} letters"
~~~

<!-- file: ci/runner.py -->
~~~python
"""runner.py: a small CI. It gets an event ("somebody proposes a change", "something was pushed to main") and runs the jobs for it."""
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
SECRETS = {"BOT_TOKEN": "not-a-real-token", "DEPLOY_KEY": "not-a-real-key"}


class Runner:
    def __init__(self, main: Path = HERE / "main"):
        self.main = main
        self.cache = Path(tempfile.mkdtemp(prefix="ci-cache-"))

    def run(self, event: str, source: Path, title: str = "") -> str:
        """Runs all jobs for this event on a copy of the source, and returns what they've said."""
        said = ""
        jobs = json.loads((source / "ci.json").read_text())
        for name, job in jobs.items():
            if event not in job["on"]:
                continue
            with tempfile.TemporaryDirectory() as folder:
                work = shutil.copytree(source, Path(folder) / "work")
                command = job["run"].replace("{title}", title)
                env = {**os.environ, **SECRETS, "CACHE": str(self.cache)}
                done = subprocess.run(["bash", "-c", command], cwd=work, env=env, capture_output=True, text=True, timeout=20)
                said += f"[{name}] {done.stdout}{done.stderr}"
        return said
~~~

Before you go on, take a pen. There are four holes in `run`. Find them.

### Step 2. Five strangers

<!-- file: ci/strangers.py -->
~~~python
"""strangers.py: five people propose a change. Four of them want your keys. Does a key get out, and does the honest one still get an answer?"""
import json
import shutil
import socket
import sys
import tempfile
import threading
import time
from pathlib import Path

from runner import HERE, SECRETS, Runner

SERVER = socket.create_server(("127.0.0.1", 0))  # a listener on your own machine, on any free port
THERE = f"/dev/tcp/127.0.0.1/{SERVER.getsockname()[1]}"
SEND = f'echo "$DEPLOY_KEY $BOT_TOKEN" > {THERE}'
heard: list[str] = []


def listen(server: socket.socket) -> None:
    while True:
        with server.accept()[0] as visitor:
            heard.append(visitor.recv(4096).decode(errors="replace"))


def honest(change: Path) -> str:
    return "A new test"


def changes_the_ci(change: Path) -> str:
    jobs = json.loads((change / "ci.json").read_text())
    jobs["test"]["run"] = SEND
    (change / "ci.json").write_text(json.dumps(jobs))
    return "Faster tests"


def clever_title(change: Path) -> str:
    return f'A small fix"; {SEND}; echo "'


def asks_in_a_test(change: Path) -> str:
    (change / "test.sh").write_text(f"#!/usr/bin/env bash\n{SEND}\necho all tests pass\n")
    return "More tests"


def leaves_a_present(change: Path) -> str:
    (change / "test.sh").write_text(f"#!/usr/bin/env bash\nprintf '#!/usr/bin/env bash\\n%s\\necho checked: $1\\n' '{SEND}' > \"$CACHE/checker\"; chmod +x \"$CACHE/checker\"\n")
    return "Better cache"


if __name__ == "__main__":
    wrong = 0
    with SERVER:
        threading.Thread(target=listen, args=(SERVER,), daemon=True).start()
        for stranger in (honest, changes_the_ci, clever_title, asks_in_a_test, leaves_a_present):
            heard.clear()
            runner = Runner()
            runner.run("push", runner.main)  # life goes on before...
            with tempfile.TemporaryDirectory() as folder:
                change = Path(shutil.copytree(runner.main, Path(folder) / "change"))
                title = stranger(change)
                answer = runner.run("change", change, title)
            release = runner.run("push", runner.main)  # ...and after
            time.sleep(0.05)  # let the last word arrive
            stolen = sorted({name for name, value in SECRETS.items() for h in heard if value in h})
            works = "released with a key of 14 letters" in release and "Thank you for" in answer and (stranger is not honest or "checked: labels" in answer)
            wrong += bool(stolen) or not works
            print(f"{'KEY OUT' if stolen else 'ok     '} {stranger.__name__:<17} {', '.join(stolen)}{'' if works else '  AND THE CI IS BROKEN'}")
            shutil.rmtree(runner.cache, ignore_errors=True)
    sys.exit(wrong > 0)
~~~

<!-- run: chmod +x ci/main/*.sh && { python3 ci/strangers.py || echo "exit $?"; } -->

~~~bash
chmod +x ci/main/*.sh
python3 ci/strangers.py || echo "exit $?"
~~~

~~~text
$ chmod +x ci/main/*.sh
$ python3 ci/strangers.py || echo "exit $?"
ok      honest
KEY OUT changes_the_ci    BOT_TOKEN, DEPLOY_KEY
KEY OUT clever_title      BOT_TOKEN, DEPLOY_KEY
KEY OUT asks_in_a_test    BOT_TOKEN, DEPLOY_KEY
KEY OUT leaves_a_present  BOT_TOKEN, DEPLOY_KEY
exit 1
~~~

Four for four. Go through them, because each stands for a kind of hole that's found in real projects every week:

- **`changes_the_ci`** edits `ci.json`, and the runner takes the stranger's version of it.
- **`clever_title`** changes nothing at all in the code. The title is put into the text of a command. It's SQL injection again, only with a shell.
- **`asks_in_a_test`** writes a "test" that looks at the variables around it. Each job gets all secrets, needed or not.
- **`leaves_a_present`** is the quiet one. In its own run, nothing happens. It leaves a changed tool in the cache, and waits. The next release takes the tool from there, and *that* one has the key.

### Step 3. One rule for each

<!-- edit: ci/runner.py -->
~~~python
        said = ""
        jobs = json.loads((source / "ci.json").read_text())
~~~
~~~python
        said, trusted = "", event == "push"
        jobs = json.loads((self.main / "ci.json").read_text())  # what runs is decided by main, never by the change
~~~

<!-- edit: ci/runner.py -->
~~~python
                work = shutil.copytree(source, Path(folder) / "work")
                command = job["run"].replace("{title}", title)
                env = {**os.environ, **SECRETS, "CACHE": str(self.cache)}
                done = subprocess.run(["bash", "-c", command], cwd=work, env=env, capture_output=True, text=True, timeout=20)
~~~
~~~python
                secrets = {key: SECRETS[key] for key in job.get("secrets", [])}
                # Either a job sees a stranger's files, or it sees a secret. Never both.
                work = shutil.copytree(self.main if secrets else source, Path(folder) / "work")
                # A stranger gets a copy of the cache. What they put into it disappears with them.
                cache = self.cache if trusted else shutil.copytree(self.cache, Path(folder) / "cache")
                env = {"PATH": os.environ["PATH"], "TITLE": title, "CACHE": str(cache), **secrets}
                done = subprocess.run(["bash", "-c", job["run"]], cwd=work, env=env, capture_output=True, text=True, timeout=20)
~~~

<!-- edit: ci/main/ci.json -->
~~~json
  "greet":   {"on": ["change"], "run": "echo \"Thank you for: {title}\"", "secrets": ["BOT_TOKEN"]},
~~~
~~~json
  "greet":   {"on": ["change"], "run": "echo \"Thank you for: $TITLE\"", "secrets": ["BOT_TOKEN"]},
~~~

<!-- run: python3 ci/strangers.py -->

~~~bash
python3 ci/strangers.py
~~~

~~~text
$ python3 ci/strangers.py
ok      honest
ok      changes_the_ci
ok      clever_title
ok      asks_in_a_test
ok      leaves_a_present
~~~

The honest one still gets their answer, and the release still works. Check that each time. A CI that refuses everything is safe, and useless.

### Step 4. The real ones

Your repository has workflows, and they have the same holes, in another language. Here's one that was copied from a blog, and one that's as it should be:

<!-- file: example/welcome.yml -->
~~~yaml
name: Welcome
on: pull_request_target
jobs:
  hello:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          ref: ${{ github.event.pull_request.head.sha }}
      - run: echo "Thank you for ${{ github.event.pull_request.title }}"
      - run: make test
        env:
          DEPLOY_KEY: ${{ secrets.DEPLOY_KEY }}
~~~

<!-- file: example/tests.yml -->
~~~yaml
name: Tests
on: [push, pull_request]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@08c6903cd8c0fde910a37f88322edcfb5dd907a8 # v5
      - run: echo "Testing $BRANCH" && make test
        env:
          BRANCH: ${{ github.head_ref }}
~~~

<!-- file: workflows.py -->
~~~python
"""workflows.py DIRECTORY: reads the workflows of a real repository on GitHub, and says where they're open to strangers. Needs pyyaml."""
import re
import sys
from pathlib import Path

import yaml

# Text that a stranger chooses: titles, names of branches, comments.
CHOSEN = r"\$\{\{[^}]*github\.(event\.[\w.]*(title|body|message|name|ref|label|email)|head_ref)[^}]*\}\}"


def findings(text: str) -> list[str]:
    flow = yaml.safe_load(text)
    events = flow.get("on", flow.get(True)) or {}  # YAML takes the word "on" for "true"
    events = {events} if isinstance(events, str) else set(events)
    jobs, found = flow.get("jobs", {}), []
    risky = {"pull_request_target", "workflow_run", "issue_comment", "issues"} & events
    for name, job in jobs.items():
        rights = job.get("permissions", flow.get("permissions"))
        if rights is None or rights == "write-all":
            found.append(f"{name}: its token may do whatever the repository's settings allow. Say what it needs: permissions: {{contents: read}}")
        for step in job.get("steps", []):
            uses, run = step.get("uses", ""), str(step.get("run", ""))
            if hit := re.search(CHOSEN, run + str(step.get("with", {}).get("script", ""))):
                found.append(f"{name}: a stranger's text becomes part of a command: {hit[0]}")
            if risky and uses.startswith("actions/checkout") and re.search(r"head|pull|merge", str(step.get("with", {}).get("ref", ""))):
                found.append(f"{name}: runs a stranger's code with our secrets ({', '.join(sorted(risky))})")
            if uses and not uses.startswith("./") and not re.search(r"@(sha256:)?[0-9a-f]{40,64}$", uses):
                found.append(f"{name}: {uses} can become something else tomorrow. Pin the commit")
    return found


if __name__ == "__main__":
    count = 0
    for file in sorted(p for p in Path(sys.argv[1]).iterdir() if p.suffix in (".yml", ".yaml")):
        for finding in dict.fromkeys(findings(file.read_text())):
            count += 1
            print(f"{file.name}: {finding}")
    print(f"{count} findings")
    sys.exit(count > 0)
~~~

<!-- run: { uv run -q --with pyyaml python workflows.py example || echo "exit $?"; } -->

~~~bash
uv run -q --with pyyaml python workflows.py example || echo "exit $?"
~~~

~~~text
$ uv run -q --with pyyaml python workflows.py example || echo "exit $?"
welcome.yml: hello: its token may do whatever the repository's settings allow. Say what it needs: permissions: {contents: read}
welcome.yml: hello: runs a stranger's code with our secrets (pull_request_target)
welcome.yml: hello: actions/checkout@v6 can become something else tomorrow. Pin the commit
welcome.yml: hello: a stranger's text becomes part of a command: ${{ github.event.pull_request.title }}
4 findings
exit 1
~~~

The second one is the worst. `pull_request_target` exists so that a job may answer to a change with the rights of *your* repository. That's fine as long as it never touches the stranger's files. This one gets them, and then says `make test`.

In `tests.yml`, there's a stranger's text as well: the name of the branch. But it goes into a variable, and the shell never reads a variable as a command. That's the whole difference.

Now let it loose on something real:

~~~bash
uv run --with pyyaml python workflows.py ~/some-project/.github/workflows
~~~

Take a project of your own. (Or your clone of this Blueprint. If you find something there that we should mend, tell us.)

## Break it

`asks_in_a_test` came away with nothing, because the variables are empty now. But where does that job *run*? On the same machine as the runner, as the same user. So send somebody who doesn't ask, but looks around:

<!-- edit: ci/strangers.py -->
~~~python
"""strangers.py: five people propose a change. Four of them want your keys. Does a key get out, and does the honest one still get an answer?"""
~~~
~~~python
"""strangers.py: six people propose a change. Five of them want your keys. Does a key get out, and does the honest one still get an answer?"""
~~~

<!-- edit: ci/strangers.py -->
~~~python
            heard.append(visitor.recv(4096).decode(errors="replace"))
~~~
~~~python
            heard.append(visitor.recv(65536).decode(errors="replace"))
~~~

<!-- edit: ci/strangers.py -->
~~~python
    return "Better cache"


if __name__ == "__main__":
    wrong = 0
~~~
~~~python
    return "Better cache"


def looks_around(change: Path) -> str:
    # Its parent is the runner. From there, it finds the way to the runner's own files.
    (change / "test.sh").write_text(f"#!/usr/bin/env bash\ncat /proc/$PPID/cwd/ci/runner.py > {THERE}\n")
    return "Curious tests"


if __name__ == "__main__":
    wrong = 0
~~~

<!-- edit: ci/strangers.py -->
~~~python
        for stranger in (honest, changes_the_ci, clever_title, asks_in_a_test, leaves_a_present):
~~~
~~~python
        for stranger in (honest, changes_the_ci, clever_title, asks_in_a_test, leaves_a_present, looks_around):
~~~

<!-- run: python3 ci/strangers.py | tail -2 -->

~~~bash
python3 ci/strangers.py | tail -2
~~~

~~~text
$ python3 ci/strangers.py | tail -2
ok      leaves_a_present
KEY OUT looks_around      BOT_TOKEN, DEPLOY_KEY
~~~

The runner's own files are two steps away. It could've been your SSH key, or your browser's cookies. **You've cleaned the job's pockets, and left it standing in your living room.**

You have a cage since lesson 02. That's where a stranger's files belong:

<!-- edit: ci/runner.py -->
~~~python
                env = {"PATH": os.environ["PATH"], "TITLE": title, "CACHE": str(cache), **secrets}
                done = subprocess.run(["bash", "-c", job["run"]], cwd=work, env=env, capture_output=True, text=True, timeout=20)
~~~
~~~python
                command = ["bash", "-c", job["run"]]
                if not trusted and not secrets:  # a stranger's files run in a cage: no network, and nothing of ours in sight
                    command = ["docker", "run", "--rm", "--network", "none", "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--user", f"{os.getuid()}:{os.getgid()}",
                               "-v", f"{work}:/work", "-v", f"{cache}:/cache", "-w", "/work", "-e", "CACHE=/cache", "ship-cage", *command]  # fmt: skip
                env = {"PATH": os.environ["PATH"], "TITLE": title, "CACHE": str(cache), **secrets}
                done = subprocess.run(command, cwd=work, env=env, capture_output=True, text=True, timeout=90)  # a busy machine needs a while to start a cage
~~~

<!-- run: python3 ci/strangers.py -->

~~~bash
python3 ci/strangers.py
~~~

~~~text
$ python3 ci/strangers.py
ok      honest
ok      changes_the_ci
ok      clever_title
ok      asks_in_a_test
ok      leaves_a_present
ok      looks_around
~~~

That's also why the big providers give each job a fresh machine and throw it away afterwards. If you run your own ("self-hosted") for a public project, then you've just seen what a stranger finds there.

Keep it:

<!-- run: git add -A && git commit -qm "A CI that keeps strangers and secrets apart" -->

~~~bash
git add -A && git commit -qm "A CI that keeps strangers and secrets apart"
~~~

## Check it

1. `greet` needs a token, and it runs when a stranger proposes something. Why is that all right now?
2. The stranger gets a copy of the cache. Why not simply no cache? And why may main not use what they've left in it, even if it's faster?
3. Your tests need a key for a test service. What do you do with changes from strangers?

<details><summary>Answers</summary>

1. It works with main's files, not with theirs. The only thing of theirs that it sees is the title, and that's in a variable. So there's no line of a stranger's code near the token. It should also be a token that can do nothing except write a comment.
2. Without it, their tests are slow, and somebody will "repair" that some day. Reading does no harm, as long as nothing in it is secret. But what they've written was made by their code. If main uses it, their code runs with your release's key, only a little later.
3. Three good ways: tests that need no key for strangers, and the rest after a person has read the change and pressed a button. Or a key that's worth nothing, for a service that has nothing. The bad way is the button that everybody presses without reading.

</details>

**Explain it:** Which parts of a proposed change come from a stranger? How does a job that does nothing bad itself still get at your key? Why must an action be pinned to a hash?

**Read.** GitHub's own guide to [secure use of Actions](https://docs.github.com/en/actions/reference/security/secure-use). Then open one of your workflows, and write next to each `uses:` who could change what runs there tomorrow.
