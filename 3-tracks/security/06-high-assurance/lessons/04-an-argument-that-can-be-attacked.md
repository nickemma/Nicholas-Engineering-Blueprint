# 04 An argument that can be attacked

## The problem

You have a model, a million tries, and fifty thousand steps. And now somebody asks who has to decide: an auditor, a customer from a hospital, your own boss. "Is it safe?"

You could say yes. You could send them all the files. Neither helps them. They can't check a "yes", and they can't read TLA+. What they need is the **argument**: what you claim, why you believe it, what it rests on, and what you *don't* know. In a form in which they can put a finger on it and say: "This here, I don't believe."

In places where people die from mistakes, that's called an **assurance case**. Trains, aircraft and pacemakers have one. It's also the best way to find out what you've forgotten.

## The mental model

- **It's a tree.** On top is the promise. Below each sentence is what it rests on. At the bottom are things that you can run.
- **Evidence must be able to fail.** If nobody can say what would make it red, it isn't evidence. It's decoration.
- **What you assume belongs in there, too.** An assumption that's written down is a job for somebody. One that isn't is next year's incident.
- **Doubts are the most valuable part.** Whoever writes a case without doubts hasn't looked, or doesn't tell.

## The pattern

Write the promise on top. Ask "why?" until you get to something that can run. For each piece of evidence, name the mistake that it would notice, and make that mistake. Then look for doubts, and either answer each one or put your name under it.

## Build it

### Step 1. The tree

<!-- file: case.json -->
~~~json
{
  "claims": {
    "dead": {
      "says": "When Revoke has returned, no check that begins afterwards says yes.",
      "because": "The plan keeps this promise in every order. The code does what the plan says. What the plan leaves out is tested on its own, or it's written down as an assumption.",
      "rests on": ["plan", "code", "glue", "names"]
    },
    "plan": {
      "says": "The plan in model/Keys.tla keeps the promise in every order, with two nodes and one revocation.",
      "because": "TLC has visited every position. And the situations that make the promise hard do occur among them.",
      "evidence": ["search", "seen"]
    },
    "code": {
      "says": "Each step of the code does what the same step of the plan does.",
      "because": "From every position, each step was taken with the real functions, and the result was compared.",
      "evidence": ["steps"]
    },
    "glue": {
      "says": "Check and Revoke put the steps together in the right order, also when many call them at once.",
      "because": "The plan can't see this. So there's a test for each mistake that we could think of, and we've made each of these mistakes once.",
      "evidence": ["tests", "breaks"]
    },
    "names": {
      "says": "What the nodes remember isn't the key. It's a hash from a crypto module that NIST has certified.",
      "because": "In strict mode, Go refuses everything that isn't approved. Our tests run in this mode.",
      "evidence": ["approved"]
    }
  },
  "evidence": {
    "search": {"run": "python3 tlc.py", "red if": [["model/Keys.tla", " /\\ ~check[n].spoiled", ""]]},
    "seen": {"run": "python3 seen.py", "red if": [["model/Keys.tla", "/\\ check[n].at = \"idle\" /\\ ~Remembers(n)", "/\\ check[n].at = \"idle\" /\\ ~Remembers(n) /\\ revoke # \"done\""]]},
    "steps": {"run": "python3 tlc.py --graph && go test -count=1 -run 'EachStep|LongWays' ./keys", "red if": [["keys/keys.go", "a.since.Add(n.lease)", "n.now().Add(n.lease)"]]},
    "tests": {"run": "go test -race -count=1 -run 'Promise|One|All|Gone|Count|Clock|Store' ./keys", "red if": [["keys/keys.go", "\tif yes {\n\t\tn.keep(a)\n\t}", "\tn.keep(a)"]]},
    "breaks": {"run": "python3 tlc.py --graph && python3 breaks.py", "red if": [["keys/keys_test.go", "drops <= 300", "drops <= 2"]]},
    "approved": {"run": "GOFIPS140=certified GODEBUG=fips140=only go test -count=1 -run One ./keys", "red if": [["keys/keys.go", "\"crypto/sha256\"", "\"crypto/md5\""], ["keys/keys.go", "return sha256.Sum256([]byte(key))", "s := md5.Sum([]byte(key)); return Name(append(s[:], s[:]...))"]]}
  },
  "assumes": [
    {"says": "Revoke gets a list of all nodes.", "if not": "A node that isn't on the list says yes for up to one lease more.", "who looks": "Whoever changes how nodes are started.", "until": "IN HALF A YEAR"},
    {"says": "All clocks run at nearly the same speed.", "if not": "If one runs 5 percent slow, it remembers a yes one second longer than 20.", "who looks": "The alarm on clock drift, on each machine.", "until": "IN HALF A YEAR"}
  ],
  "doubts": [
    {"what": "Two nodes in the plan, and forty in real life.", "answer": "accepted", "by": "Ada", "because": "Nodes never talk to each other. With three, TLC found nothing either.", "until": "IN HALF A YEAR"},
    {"what": "A test may be green because it tests nothing.", "answer": "breaks"},
    {"what": "The store itself could forget a revocation.", "answer": "accepted", "by": "Ada", "because": "It's a database with its own tests. This case ends where it begins.", "until": "IN HALF A YEAR"}
  ],
  "controls": {
    "AC-3(8)": {"title": "Revocation of Access Authorizations", "shown by": ["dead"]},
    "IA-5(13)": {"title": "Expiration of Cached Authenticators", "shown by": ["plan", "code"]},
    "SA-11": {"title": "Developer Testing and Evaluation", "shown by": ["glue"]},
    "SA-17(1)": {"title": "Formal Policy Model", "shown by": ["plan"]},
    "SC-13": {"title": "Cryptographic Protection", "shown by": ["names"]}
  }
}
~~~

<!-- file: case.py -->
~~~python
"""case.py [--read]: is our argument complete, and does its evidence still hold? Each piece has to be green, and red as soon as we break what it's about."""
import datetime
import json
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).parent


def holes(case: dict, today: datetime.date) -> list[str]:
    """What's missing in the argument itself. For this, nothing has to run."""
    claims, evidence, found = case["claims"], case["evidence"], []
    used: set[str] = set()

    def walk(name: str, above: tuple[str, ...]) -> None:
        if name in above:
            found.append(f"{name} rests on itself: {' -> '.join((*above, name))}")
            return
        if name not in claims:
            found.append(f"{above[-1]} rests on {name}, and there's no such claim")
            return
        used.add(name)
        below, shown = claims[name].get("rests on", []), claims[name].get("evidence", [])
        if not below and not shown:
            found.append(f"nothing holds up {name}")
        if not claims[name].get("because"):
            found.append(f"{name} doesn't say why")
        for e in shown:
            used.add(e)
            if e not in evidence:
                found.append(f"{name} needs {e}, and there's no such evidence")
        for b in below:
            walk(b, (*above, name))

    walk(next(iter(claims)), ())
    found += [f"nobody needs {name}" for name in [*claims, *evidence] if name not in used]
    found += [f"{name} has never been red" for name, e in evidence.items() if not e.get("red if")]
    for a in case["assumes"]:
        if not all(a.get(field) for field in ("if not", "who looks", "until")):
            found.append(f"half an assumption: {a['says']}")
    for d in case["doubts"]:
        if d["answer"] == "accepted" and not all(d.get(field) for field in ("by", "because", "until")):
            found.append(f"nobody stands behind this: {d['what']}")
        elif d["answer"] != "accepted" and d["answer"] not in used:
            found.append(f"no answer: {d['what']}")
    for x in [*case["assumes"], *case["doubts"]]:
        try:
            if "until" in x and datetime.date.fromisoformat(x["until"]) < today:
                found.append(f"too old, look at it again: {x.get('says') or x.get('what')}")
        except ValueError:
            found.append(f"{x['until']!r} isn't a date")
    found += [f"{number} is shown by {name}, and there's no such claim" for number, c in case["controls"].items() for name in c["shown by"] if name not in claims]
    return found


def green(command: str, folder: Path) -> bool:
    return subprocess.run(["bash", "-c", command], cwd=folder, capture_output=True, timeout=300).returncode == 0


def holds(evidence: dict) -> str:
    """Runs it twice in copies: as it is, and with the mistake that it's there for."""
    with tempfile.TemporaryDirectory() as folder:
        for name in ("right", "wrong"):
            shutil.copytree(HERE, Path(folder, name), ignore=shutil.ignore_patterns(".git", "keys.dot"))
        for file, now, then in evidence["red if"]:
            path = Path(folder, "wrong", file)
            text = path.read_text()
            if text.count(now) != 1:
                return f"can't break {file}: this line has changed: {now!r}"
            path.write_text(text.replace(now, then))
        if not green("go vet ./...", Path(folder, "wrong")):
            return "the broken copy doesn't compile, so its red means nothing"
        if not green(evidence["run"], Path(folder, "right")):
            return "RED"
        return "it's green even if it's broken" if green(evidence["run"], Path(folder, "wrong")) else ""


def show(case: dict, name: str, depth: int = 0) -> None:
    c = case["claims"][name]
    print(f"{'   ' * depth}{name.upper()}: {c['says']}\n{'   ' * depth}   Why? {c['because']}")
    for e in c.get("evidence", []):
        print(f"{'   ' * depth}   - {case['evidence'][e]['run']}")
    for b in c.get("rests on", []):
        show(case, b, depth + 1)


def main() -> int:
    case = json.loads((HERE / "case.json").read_text())
    if "--read" in sys.argv:
        show(case, next(iter(case["claims"])))
        return 0
    found = holes(case, datetime.date.today())
    for hole in found:
        print(f"HOLE  {hole}")
    with ThreadPoolExecutor(3) as pool:
        answers = dict(zip(case["evidence"], pool.map(holds, case["evidence"].values())))
    for name, wrong in answers.items():
        print(f"{'HOLE' if wrong else 'ok  '}  {name:<10} {wrong or 'green, and red when it has to be'}")
    print(f"assumptions: {len(case['assumes'])}, doubts that somebody has accepted: {sum(d['answer'] == 'accepted' for d in case['doubts'])}")
    return bool(found) or any(answers.values())


if __name__ == "__main__":
    sys.exit(main())
~~~

Nobody may believe an assumption for ever. So each one has a date on which somebody has to look at it again. Yours are half a year from today:

<!-- run: sed -i "s/IN HALF A YEAR/$(date -d '+180 days' +%F)/" case.json && python3 case.py --read -->

~~~bash
sed -i "s/IN HALF A YEAR/$(date -d '+180 days' +%F)/" case.json
python3 case.py --read
~~~

~~~text
$ sed -i "s/IN HALF A YEAR/$(date -d '+180 days' +%F)/" case.json
$ python3 case.py --read
DEAD: When Revoke has returned, no check that begins afterwards says yes.
   Why? The plan keeps this promise in every order. The code does what the plan says. What the plan leaves out is tested on its own, or it's written down as an assumption.
   PLAN: The plan in model/Keys.tla keeps the promise in every order, with two nodes and one revocation.
      Why? TLC has visited every position. And the situations that make the promise hard do occur among them.
      - python3 tlc.py
      - python3 seen.py
   CODE: Each step of the code does what the same step of the plan does.
      Why? From every position, each step was taken with the real functions, and the result was compared.
      - python3 tlc.py --graph && go test -count=1 -run 'EachStep|LongWays' ./keys
   GLUE: Check and Revoke put the steps together in the right order, also when many call them at once.
      Why? The plan can't see this. So there's a test for each mistake that we could think of, and we've made each of these mistakes once.
      - go test -race -count=1 -run 'Promise|One|All|Gone|Count|Clock|Store' ./keys
      - python3 tlc.py --graph && python3 breaks.py
   NAMES: What the nodes remember isn't the key. It's a hash from a crypto module that NIST has certified.
      Why? In strict mode, Go refuses everything that isn't approved. Our tests run in this mode.
      - GOFIPS140=certified GODEBUG=fips140=only go test -count=1 -run One ./keys
~~~

Read it from the top, and ask "why?" after each line. That's what an auditor does. You can give this page to somebody who has never seen Go.

### Step 2. Does it hold?

There are two questions, and `case.py` asks both. **Is the argument complete?** Each claim has to rest on something. Nothing rests on itself. No doubt is open, and no assumption is older than its date. And **does the evidence still hold?** Each piece runs twice: once as it is, and once with the mistake for which it's there. The second time, it must be red.

~~~bash
python3 case.py
~~~

~~~text
$ python3 case.py
ok    search     green, and red when it has to be
ok    seen       green, and red when it has to be
ok    steps      green, and red when it has to be
ok    tests      green, and red when it has to be
ok    breaks     green, and red when it has to be
ok    approved   green, and red when it has to be
assumptions: 2, doubts that somebody has accepted: 2
~~~

It takes a minute, so it can run each night. That's the difference to a case in a folder: this one notices when it isn't true any more. If somebody "simplifies" `keep` next spring, then a claim turns red, with its name.

One doubt says that there are only two nodes in the plan. That's easy to try once:

~~~bash
sed -i 's/{a, b}/{a, b, c}/' model/Keys.cfg
python3 tlc.py
sed -i 's/{a, b, c}/{a, b}/' model/Keys.cfg
~~~

~~~text
$ sed -i 's/{a, b}/{a, b, c}/' model/Keys.cfg
$ python3 tlc.py
507734 states, 2192044 steps. Every one of them keeps the promise
$ sed -i 's/{a, b, c}/{a, b}/' model/Keys.cfg
~~~

Thirty times as many positions, and nothing found. It's still not a proof for forty. So the doubt stays in the list, with a name under it.

### Step 3. In the auditor's words

Whoever works for a government, a bank or a hospital gets a list of **controls**: things that have to be in place. The best known one is NIST's SP 800-53, with more than a thousand of them. At first, that looks like paper for its own sake. But read these two:

> **AC-3(8) Revocation of Access Authorizations.** Enforce the revocation of access authorizations resulting from changes to the security attributes of subjects and objects based on [the rules that you've set].
>
> **IA-5(13) Expiration of Cached Authenticators.** Prohibit the use of cached authenticators after [the time that you've set].

That's your promise, and your lease! Somebody had these problems long before you. In `case.json`, under `controls`, each number leads to the claims that show it.

Two rules for such a table. **Only write down what you can show.** Most controls are about people, buildings and processes, and a piece of Go can't fulfil them. And **"we have a tool for that" isn't an answer.** The answer is a claim with evidence that can be red.

### Step 4. "Do you use certified crypto?"

You'll get this question, too. It's about FIPS 140-3: a standard for the part of a program that does the crypto. Laboratories test such a module, and NIST puts it on a list. Go has one built in:

<!-- file: fips/main.go -->
~~~go
// Which crypto is in this program, and what does it do in strict mode?
package main

import (
	"crypto/fips140"
	"crypto/md5"
	"crypto/sha256"
	"fmt"
)

func main() {
	fmt.Println("module", fips140.Version(), "- approved mode:", fips140.Enabled())
	sum := sha256.Sum256([]byte("a key"))
	fmt.Printf("sha256 works: %x...\n", sum[:4])
	defer func() { fmt.Println("md5:", recover()) }()
	fmt.Printf("%x\n", md5.Sum([]byte("a key")))
}
~~~

<!-- run: go run ./fips && GOFIPS140=certified GODEBUG=fips140=only go run ./fips -->

~~~bash
go run ./fips
GOFIPS140=certified GODEBUG=fips140=only go run ./fips
~~~

~~~text
$ go run ./fips
module latest - approved mode: false
sha256 works: 8fa3aab2...
af0711eb7dab2d53c1a580c4705d7cb7
md5: <nil>
$ GOFIPS140=certified GODEBUG=fips140=only go run ./fips
module v1.0.0 - approved mode: true
sha256 works: 8fa3aab2...
md5: crypto/md5: use of MD5 is not allowed in FIPS 140-only mode
~~~

The same program, twice. In the strict mode, MD5 is refused, because it isn't approved. Our tests run in this mode, and that's the evidence for the claim `names`.

Be exact here, since much nonsense is told about it:

- Certified is **one version of one module**, tested on certain machines. Not Go, and not your program. "Our product is FIPS certified" is nearly always wrong. "Our product uses the module with certificate 5247, in approved mode" can be right.
- `certified` means what your version of Go knew when it was made. The real list is at NIST. When we wrote this, Go 1.27.4 thought that only v1.0.0 was certified. But a second certificate, 5581, had been given in November 2026. [Look it up yourself.](https://csrc.nist.gov/projects/cryptographic-module-validation-program/validated-modules/search)
- It says nothing about whether you use the crypto *well*. You can encrypt with a certified module and write the key next to it.

## Break it

The case is green. Now attack it. Not the code: the **argument**. Go through the assumptions, and ask of each one, "when isn't that true?"

*"All clocks run at nearly the same speed."* Hm. Close your laptop. Go to lunch. Open it again. How fast did its clock run?

The documentation of Go's `time` says it clearly: "On some systems the monotonic clock will stop if the computer goes to sleep." And that's the clock that `Before` looks at. The same happens to a virtual machine that somebody holds and starts again, as clouds do when they move one.

So a thief has a stolen key and a laptop with a node on it. They use the key once, close the lid, and wait. You revoke the key. The laptop doesn't answer, so Revoke waits for 20 seconds and says "done". An hour later, the thief opens the lid. For the laptop, no time has gone by.

<!-- edit: keys/keys_test.go -->
~~~go
	"time"
~~~
~~~go
	"time"
	"unsafe"
~~~

<!-- edit: keys/keys_test.go -->
~~~go
	})
}
~~~
~~~go
	})
}

// asleep is what a machine sees when it wakes up: the clock on the wall has gone on, and the one that Go counts with hasn't.
// Nobody can ask for such a time, so we reach into it. Don't do this outside of a test.
func asleep(t time.Time, slept time.Duration) time.Time {
	t = t.Add(slept)
	(*struct {
		wall uint64
		ext  int64
		loc  *time.Location
	})(unsafe.Pointer(&t)).ext -= int64(slept)
	return t
}

func TestMachineThatSleeps(t *testing.T) {
	now, store := time.Now(), NewStore("bo")
	laptop := NewNode(store, 20*time.Second, func() time.Time { return now })
	laptop.Check("bo")
	// It sleeps for an hour. In the meantime, somebody revokes the key, gets no answer from it, and waits 20 seconds.
	store.Mark(NameOf("bo"))
	now = asleep(now, time.Hour)
	if laptop.Check("bo") {
		t.Fatal("a key that has been dead for an hour was accepted")
	}
}
~~~

~~~bash
go test -count=1 -run Sleeps ./keys || echo "exit $?"
~~~

~~~text
$ go test -count=1 -run Sleeps ./keys || echo "exit $?"
--- FAIL: TestMachineThatSleeps (0.00s)
    keys_test.go:152: a key that has been dead for an hour was accepted
FAIL
FAIL	proof/keys	0.005s
FAIL
exit 1
~~~

The model didn't find this, and it couldn't. **It has only one clock, `now`, and all share it.** The code follows the model exactly, the million tries were green, and the promise was broken all the same. We found it because the assumption was *written down*, and somebody read it.

A time in Go carries two clocks: the one that counts, and the one on the wall. One of them may stand still, and the other one may be wrong. So a yes only counts if *both* say that it's still young enough:

<!-- edit: keys/keys.go -->
~~~go
	return n.now().Before(n.until[k])
~~~
~~~go
	// Before asks the clock that may stand still while the machine sleeps. Round(0) takes that one away, and what's left is the clock on the wall.
	now, until := n.now(), n.until[k]
	return now.Before(until) && now.Round(0).Before(until.Round(0))
~~~

And now the case. The doubt gets an answer, and a new, smaller doubt gets a name:

<!-- edit: case.json -->
~~~json
    "tests": {"run": "go test -race -count=1 -run 'Promise|One|All|Gone|Count|Clock|Store' ./keys", "red if": [["keys/keys.go", "\tif yes {\n\t\tn.keep(a)\n\t}", "\tn.keep(a)"]]},
~~~
~~~json
    "tests": {"run": "go test -race -count=1 -run 'Promise|One|All|Gone|Count|Clock|Store|Sleeps' ./keys", "red if": [["keys/keys.go", "\tif yes {\n\t\tn.keep(a)\n\t}", "\tn.keep(a)"]]},
~~~

<!-- edit: case.json -->
~~~json
    {"what": "A test may be green because it tests nothing.", "answer": "breaks"},
~~~
~~~json
    {"what": "A test may be green because it tests nothing.", "answer": "breaks"},
    {"what": "A machine sleeps, or somebody holds it, and its clock stands still.", "answer": "tests"},
    {"what": "It has slept, and its clock on the wall is wrong, too.", "answer": "accepted", "by": "Ada", "because": "Two clocks would have to be wrong in the same minute. Then the key lives for one lease more.", "until": "IN HALF A YEAR"},
~~~

<!-- run: sed -i "s/IN HALF A YEAR/$(date -d '+180 days' +%F)/" case.json && gofmt -l . && go vet ./... && python3 case.py && git add -A && git commit -qm "A case for the promise, with its doubts" -->

~~~bash
sed -i "s/IN HALF A YEAR/$(date -d '+180 days' +%F)/" case.json
gofmt -l . && go vet ./... && python3 case.py
git add -A && git commit -qm "A case for the promise, with its doubts"
~~~

~~~text
$ sed -i "s/IN HALF A YEAR/$(date -d '+180 days' +%F)/" case.json
$ gofmt -l . && go vet ./... && python3 case.py
ok    search     green, and red when it has to be
ok    seen       green, and red when it has to be
ok    steps      green, and red when it has to be
ok    tests      green, and red when it has to be
ok    breaks     green, and red when it has to be
ok    approved   green, and red when it has to be
assumptions: 2, doubts that somebody has accepted: 3
$ git add -A && git commit -qm "A case for the promise, with its doubts"
~~~

Count the doubts. There are more than before. The case is *better* now.

## Check it

1. Why does each piece of evidence run a second time, with a mistake in it?
2. The boss says: "Take the accepted doubts out before the customer sees them." What do you answer?
3. Which hundred lines in a normal company deserve all this work? And which don't?

<details><summary>Answers</summary>

1. Evidence gets old quietly. A test's name changes, and `-run` finds nothing any more. It's green: zero tests have failed. With the mistake in it, it's still green, and *that* is what gives it away.
2. That they're the part that makes the rest believable. A customer who finds a doubt that you knew and didn't mention won't believe the other pages, either. And often, they know more than you: "All our machines are laptops" is a sentence that you want to hear *before* the contract.
3. Those where one mistake is enough, and nobody notices it in time: who may do what, turning keys off, moving money, deleting data, whatever steers a machine. Not the page with the opening hours. For most code, good tests and a fast repair are the better deal. If somebody wants a case for everything, they get a lot of paper and no safety.

</details>

**Explain it:** What's the difference between evidence and decoration? Why didn't the model find the sleeping machine? What does a FIPS certificate say, and what doesn't it say?

**Read.** [NIST SP 800-53](https://csrc.nist.gov/pubs/sp/800/53/r5/upd1/final). Not all of it, please. Search it for "revocation" and "cached", and see how the controls around them are written. For the art of the argument, the [GSN Community Standard](https://scsc.uk/gsn) shows how people who build trains and aircraft draw these trees.
