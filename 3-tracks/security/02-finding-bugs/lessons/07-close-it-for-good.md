# 07 Close it for good

## The problem

You've found about fifteen holes in this module, and repaired them. In half a year, somebody tidies up `labels.rs`. They don't know why there's a strange line in it, and they take it out. All tests pass, because the one that would've noticed was never written.

Many holes that are found in the wild are old ones: the same mistake is back, or its brother two files further on was never repaired. Finding a bug is the exciting part. This lesson is about the part that counts.

## The mental model

- **A hole has a cause, and causes have families.** If somebody ignored an error in one place, they did it elsewhere, too. So one find is a search term.
- **A report is for somebody who has no time.** What can happen, to whom, and how do I see it in one minute? The story of how clever you were comes last, or not at all.
- **A test that has never failed is a guess.** You only know that it guards something once you've seen it fail, *for the right reason*.
- **Closed means:** the cause is repaired, its relatives are found, a test notices if it comes back, and you've seen it do that.

## The pattern

Report it. Look for relatives. Repair the cause. Then put the mistake back, and see who shouts.

## Build it

### Step 1. Write it down

This is a report that nobody will read to the end:

> *I was playing with the results endpoint and noticed that filepath.Join is not secure!! With some tricks one can probably read arbitrary files. Critical! Please fix ASAP.*

Here's one that somebody can work with:

<!-- file: reports/way-out.md -->
~~~markdown
# Any customer can read files of all other customers

**Who and what.** Anybody with a key for the desk can read every file that the server can read. That includes the results of other customers. They can't change anything.

**See it.** Start the lab, and ask as Bob for one of Ada's files:

    curl -H 'Key: key-of-bob' 'localhost:9100/results?file=../ada/letter.txt'

It prints `Dear bank`. It should say `no such result`.

**Since when.** Since `/results` exists. The log doesn't keep the names of files, so we don't know whether anybody has used it.

**Cause.** `result` in `desk/server.go` joins the name from the request to the customer's directory. `filepath.Join` works out the `..` and leaves the directory.

**Repair.** Open the file through `os.Root`, which also refuses links that lead out. Until then, switch `/results` off: customers get the same files by e-mail.

**How we'll know.** `TestResultsStayInside` asks for 20,000 names, and fails if one of the answers has somebody else's text in it.
~~~

Count what's in it: who can do it, what they get, one command that shows it, the cause, the repair, and how we'll know. There's no "critical!!". The second sentence does that.

And notice what it says about who has used it. "We don't know" is an honest answer, "nobody" would be a guess.

### Step 2. Look for the family

In the last lesson, the mistake behind `credits=-1000` was that somebody threw an error away, and a word became a zero. Who else does that? In C, there's a function that does nothing else: `atoi`.

<!-- run: grep -nE ', _ :?= |atoi\(' desk/server.go gateway/main.go recent/recent.c && printf '+mail\n+invoice\n-oops\n?\n' | recent/bin/guarded -->

~~~bash
grep -nE ', _ :?= |atoi\(' desk/server.go gateway/main.go recent/recent.c
printf '+mail\n+invoice\n-oops\n?\n' | recent/bin/guarded
~~~

~~~text
$ grep -nE ', _ :?= |atoi\(' desk/server.go gateway/main.go recent/recent.c
desk/server.go:59:	id, _ := strconv.Atoi(r.PathValue("id"))
recent/recent.c:72:        return recent_remove(r, atoi(line + 1));
recent/recent.c:74:        return recent_pin(r, atoi(line + 1));
recent/recent.c:76:        return recent_fail(r, atoi(line + 1));
$ printf '+mail\n+invoice\n-oops\n?\n' | recent/bin/guarded
  invoice
~~~

Two more places. In the first one, `/jobs/abc` asks for job 0. There's no job 0 today, so nothing happens *today*. In the second one, somebody makes a typing error, and the first job is gone. No tool of this module has complained: the memory is fine, nothing panics. You had to know what to look for.

<!-- edit: desk/server.go -->
~~~go
	id, _ := strconv.Atoi(r.PathValue("id"))
~~~
~~~go
	id, err := strconv.Atoi(r.PathValue("id"))
~~~

<!-- edit: desk/server.go -->
~~~go
	if !ok || found.owner != who {
~~~
~~~go
	if err != nil || !ok || found.owner != who {
~~~

<!-- edit: recent/recent.c -->
~~~c
// "+name" adds a job, "-2" removes one, "!2" pins one, "x2" failed, "?" shows them all.
~~~
~~~c
// place reads a number and nothing else. Whatever isn't one is no place in the list.
static int place(const char *text) {
    char *end;
    long at = strtol(text, &end, 10);
    return end == text || *end != '\0' || at < 0 || at >= MOST ? -1 : (int)at;
}

// "+name" adds a job, "-2" removes one, "!2" pins one, "x2" failed, "?" shows them all.
~~~

<!-- edit: recent/recent.c -->
~~~c
        return recent_remove(r, atoi(line + 1));
~~~
~~~c
        return recent_remove(r, place(line + 1));
~~~

<!-- edit: recent/recent.c -->
~~~c
        return recent_pin(r, atoi(line + 1));
~~~
~~~c
        return recent_pin(r, place(line + 1));
~~~

<!-- edit: recent/recent.c -->
~~~c
        return recent_fail(r, atoi(line + 1));
~~~
~~~c
        return recent_fail(r, place(line + 1));
~~~

<!-- run: printf '+mail\n+invoice\n-oops\n!\nx1x\n?\n' > recent/in/not-a-number && printf 'refused: -oops\nrefused: !\nrefused: x1x\n  mail\n  invoice\n' > recent/want/not-a-number && recent/test.sh -->

~~~bash
printf '+mail\n+invoice\n-oops\n!\nx1x\n?\n' > recent/in/not-a-number
printf 'refused: -oops\nrefused: !\nrefused: x1x\n  mail\n  invoice\n' > recent/want/not-a-number
recent/test.sh
~~~

~~~text
$ printf '+mail\n+invoice\n-oops\n!\nx1x\n?\n' > recent/in/not-a-number
$ printf 'refused: -oops\nrefused: !\nrefused: x1x\n  mail\n  invoice\n' > recent/want/not-a-number
$ recent/test.sh
200000 runs, nothing found
~~~

### Step 3. One command for everything

You have five kinds of checks by now, in three languages. If they need five commands, then nobody runs all of them. So make it one, and let the parts run at the same time:

<!-- file: check.sh -->
~~~bash
#!/usr/bin/env bash
# check.sh [PART...]: everything that has to stay true, all parts at once. The output of a part is in logs/PART.
cd "$(dirname "$0")" || exit 1
mkdir -p logs bin
# Each part first builds (or returns 2), and then tests.
rust() { cargo test -q -p intake -p pins --lib --no-run || return 2; cargo test -q -p intake -p pins --lib; }
gateway() { (cd gateway && go vet . && go build -o ../bin/gateway .) || return 2; cargo run -q --release -p versus; }
fuzzing() { cargo check -q -p fuzzer || return 2; ./fuzz.sh --seed="${SEED:-1}" --runs=3000000 && ! [[ -e crash ]]; }
recent() { recent/build.sh || return 2; recent/test.sh "${SEED:-1}"; }
desk() { (cd desk && go vet .) || return 2; (cd desk && go test -race -count=1 .); }

parts=("$@") failed=0 running=()
[[ $# -gt 0 ]] || parts=(rust gateway fuzzing recent desk)
rm -f crash
for part in "${parts[@]}"; do "$part" > "logs/$part" 2>&1 & running+=($!); done
for i in "${!parts[@]}"; do
    wait "${running[i]}"
    case $? in
    0) echo "ok       ${parts[i]}" ;;
    2) echo "NO BUILD ${parts[i]}, see logs/${parts[i]}"; failed=2 ;;
    *) echo "FAILED   ${parts[i]}, see logs/${parts[i]}"; failed=$((failed > 1 ? failed : 1)) ;;
    esac
done
exit $failed
~~~

<!-- run: chmod +x check.sh && echo logs/ >> .gitignore && time ./check.sh -->

~~~bash
chmod +x check.sh
echo logs/ >> .gitignore
time ./check.sh
~~~

~~~text
$ chmod +x check.sh
$ echo logs/ >> .gitignore
$ time ./check.sh
ok       rust
ok       gateway
ok       fuzzing
ok       recent
ok       desk

real	0m4.333s
user	0m9.896s
sys	0m2.895s
~~~

That's fast enough to run before each commit. The fuzzer gets only three million tries here. That isn't for finding new bugs, it's for noticing old ones. For new ones, let it run at night with another seed: `SEED=$RANDOM ./check.sh fuzzing`.

### Step 4. Put the mistakes back

Now the question that matters: if one of the mistakes comes back, does anybody notice? Don't think about it. Try it. Here's the list of what you've repaired, with the line as it is and the line as it was:

<!-- file: finds.json -->
~~~json
[
  {"name": "endless-number", "part": "rust", "file": "intake/src/lib.rs",
   "repaired": "shift > 56", "mistake": "shift > 560"},
  {"name": "empty-priority", "part": "rust", "file": "intake/src/lib.rs",
   "repaired": "if let [priority] = bytes { *priority } else { return Err(Refused::NoPriority) }", "mistake": "bytes[0]"},
  {"name": "bomb", "part": "rust", "file": "intake/src/lib.rs",
   "repaired": "count > LARGEST - out.len()", "mistake": "count > usize::MAX - out.len()"},
  {"name": "padded-number", "part": "rust", "file": "intake/src/lib.rs",
   "repaired": "byte == 0 && shift > 0", "mistake": "byte == 0 && shift > 99"},
  {"name": "gateway-padded", "part": "gateway", "file": "gateway/main.go",
   "repaired": " || n > 1 && b[n] == 0", "mistake": ""},
  {"name": "label-without-equals", "part": "rust", "file": "intake/src/labels.rs",
   "repaired": "label.find('=').ok_or(Refused::BadLabel)?", "mistake": "label.find('=').unwrap()"},
  {"name": "long-name", "part": "recent", "file": "recent/recent.c",
   "repaired": " || strlen(name) >= sizeof((struct job *)0)->name", "mistake": ""},
  {"name": "ninth-job", "part": "recent", "file": "recent/recent.c",
   "repaired": "r->count >= MOST", "mistake": "r->count > MOST"},
  {"name": "pinned-and-gone", "part": "recent", "file": "recent/recent.c",
   "repaired": "r->pinned == r->jobs[at]", "mistake": "0"},
  {"name": "not-a-number", "part": "recent", "file": "recent/recent.c",
   "repaired": "end == text || *end != '\\0' || ", "mistake": ""},
  {"name": "moved-pin", "part": "rust", "file": "pins/src/lib.rs",
   "repaired": "if pin > at { pin - 1 } else { pin }", "mistake": "pin"},
  {"name": "somebody-elses-job", "part": "desk", "file": "desk/server.go",
   "repaired": " || found.owner != who", "mistake": ""},
  {"name": "way-out", "part": "desk", "file": "desk/server.go",
   "repaired": "own.ReadFile(r.FormValue(\"file\"))", "mistake": "os.ReadFile(filepath.Join(own.Name(), r.FormValue(\"file\")))"},
  {"name": "own-doors", "part": "desk", "file": "desk/client.go",
   "repaired": "!public(to.Addr())", "mistake": "false"},
  {"name": "minus-a-thousand", "part": "desk", "file": "desk/server.go",
   "repaired": " || price < 1", "mistake": ""},
  {"name": "job-that-is-no-number", "part": "desk", "file": "desk/server.go",
   "repaired": "err != nil || !ok", "mistake": "!ok"},
  {"name": "private-networks", "part": "desk", "file": "desk/client.go",
   "repaired": " && !ip.IsPrivate()", "mistake": ""}
]
~~~

And a tool that puts them back, each in a copy of its own:

<!-- file: undo.py -->
~~~python
#!/usr/bin/env python3
"""undo.py [NAME...]: puts each mistake from finds.json back, in a copy, and wants check.sh to notice it."""
import json
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

LAB = Path(__file__).resolve().parent
SKIP = shutil.ignore_patterns("target", "bin", "logs", "klog", "fuzz", "crashes", ".git", "crash")


def undo(find: dict) -> str:
    """What the check says when the mistake is back: "noticed", or why not."""
    with tempfile.TemporaryDirectory() as directory:
        copy = Path(directory) / "lab"
        shutil.copytree(LAB, copy, ignore=SKIP)
        path = copy / find["file"]
        text = path.read_text()
        if text.count(find["repaired"]) != 1:
            return f"NOT FOUND in {find['file']}: {find['repaired']}"
        path.write_text(text.replace(find["repaired"], find["mistake"]))
        done = subprocess.run(["./check.sh", find["part"]], cwd=copy, capture_output=True, text=True, timeout=300)
        return {0: "NOT NOTICED", 1: "noticed"}.get(done.returncode, "DOESN'T COMPILE, so this says nothing")


finds = [f for f in json.loads((LAB / "finds.json").read_text()) if not sys.argv[1:] or f["name"] in sys.argv[1:]]
with ThreadPoolExecutor(4) as pool:
    answers = list(pool.map(undo, finds))
for find, answer in zip(finds, answers):
    print(f"{find['name']:<24}{find['part']:<10}{answer}")
sys.exit(any(answer != "noticed" for answer in answers))
~~~

~~~bash
python3 undo.py
~~~

~~~text
$ python3 undo.py
endless-number          rust      noticed
empty-priority          rust      noticed
bomb                    rust      noticed
padded-number           rust      noticed
gateway-padded          gateway   noticed
label-without-equals    rust      noticed
long-name               recent    noticed
ninth-job               recent    noticed
pinned-and-gone         recent    noticed
not-a-number            recent    noticed
moved-pin               rust      noticed
somebody-elses-job      desk      noticed
way-out                 desk      noticed
own-doors               desk      DOESN'T COMPILE, so this says nothing
minus-a-thousand        desk      noticed
job-that-is-no-number   desk      DOESN'T COMPILE, so this says nothing
private-networks        desk      NOT NOTICED
exit 1
~~~

Three answers that aren't "noticed":

- **`private-networks`**: if somebody takes that condition out, your server calls `10.0.0.1` for any stranger, and all tests are happy. Rule 3 only knows `127.0.0.1`, because that's the only private address that a test can knock at. You've repaired it, and nobody was guarding the repair.
- **`own-doors`** and **`job-that-is-no-number`**: here, the undone code doesn't even compile, because a name is no longer used. The first version of this tool called that "noticed". It looked wonderful, and it was worth nothing. That's why `check.sh` says 2 for "no build", and 1 for "a test has failed".

Write those two mistakes so that they compile:

<!-- edit: finds.json -->
~~~json
   "repaired": "!public(to.Addr())", "mistake": "false"},
~~~
~~~json
   "repaired": "!public(to.Addr())", "mistake": "false && !public(to.Addr())"},
~~~

<!-- edit: finds.json -->
~~~json
   "repaired": "err != nil || !ok", "mistake": "!ok"},
~~~
~~~json
   "repaired": "err != nil || !ok", "mistake": "false && err != nil || !ok"},
~~~

~~~bash
python3 undo.py own-doors job-that-is-no-number private-networks
~~~

~~~text
$ python3 undo.py own-doors job-that-is-no-number private-networks
own-doors               desk      noticed
job-that-is-no-number   desk      NOT NOTICED
private-networks        desk      NOT NOTICED
exit 1
~~~

So there are two holes in your tests, and one of them was hidden behind the compiler. Write what's missing:

<!-- file: desk/client_test.go -->
~~~go
package main

import (
	"net/netip"
	"testing"
)

func TestPublic(t *testing.T) {
	for _, ip := range []string{"1.1.1.1", "203.0.114.7", "2606:4700::1111", "::ffff:1.1.1.1"} {
		if !public(netip.MustParseAddr(ip)) {
			t.Errorf("%s is refused", ip)
		}
	}
	for _, ip := range []string{
		"127.0.0.1", "::1", "0.0.0.0", "::", // this machine
		"10.0.0.1", "172.16.5.4", "192.168.1.1", "fd00::1", // our own networks
		"169.254.169.254", "fe80::1", "100.64.0.1", // the cloud's own services, and neighbours
		"224.0.0.1", "255.255.255.255", // everybody
		"::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", // 10.0.0.1, written in other ways
	} {
		if public(netip.MustParseAddr(ip)) {
			t.Errorf("%s is called public", ip)
		}
	}
}

func TestOnlyNumbersAreJobs(t *testing.T) {
	d, h := lab(t)
	d.jobs[0] = job{"bob", "the very first"}
	for _, id := range []string{"abc", "0x0", "1e0", "%20"} {
		if code, body := ask(h, "key-of-bob", "GET", "/jobs/"+id); code != 404 {
			t.Errorf("job %q: %d %q", id, code, body)
		}
	}
}
~~~

<!-- run: (cd desk && go vet . && go test -race .) && python3 undo.py -->

~~~bash
(cd desk && go vet . && go test -race .)
python3 undo.py
~~~

~~~text
$ (cd desk && go vet . && go test -race .)
ok  	desk	1.905s
$ python3 undo.py
endless-number          rust      noticed
empty-priority          rust      noticed
bomb                    rust      noticed
padded-number           rust      noticed
gateway-padded          gateway   noticed
label-without-equals    rust      noticed
long-name               recent    noticed
ninth-job               recent    noticed
pinned-and-gone         recent    noticed
not-a-number            recent    noticed
moved-pin               rust      noticed
somebody-elses-job      desk      noticed
way-out                 desk      noticed
own-doors               desk      noticed
minus-a-thousand        desk      noticed
job-that-is-no-number   desk      noticed
private-networks        desk      noticed
~~~

Now it's closed. From here on, the list is part of your lab: whoever repairs a hole adds a line to it. The idea has a name, *mutation testing*, and there are tools that invent the mistakes for you, such as `cargo mutants`. Yours only knows the ones that have really happened. That's a good place to begin.

### Step 5. When it isn't yours

One day, you'll find a hole in somebody else's software, perhaps in a library that you use. Then this is the custom:

1. **Don't try it out on anybody's server.** Show it on a copy on your own machine. Everything else may be a crime, whatever you meant by it.
2. **Tell them in private.** Look for `SECURITY.md` in the repository, or for `/.well-known/security.txt` on the website. Don't open a public issue.
3. **Send the report from step 1**, and say how you'd like to be named.
4. **Agree on a date.** 90 days are common. After that, you publish it, so that everybody else can protect themselves.
5. **Don't ask for money** if they haven't offered any. "Pay me, or I'll publish it" is blackmail.

And the other way round: put a `SECURITY.md` into your own project. If somebody finds a hole in it, they should know where to go.

## Break it

What does `undo.py` say if your lab is already broken? Try it in a copy:

<!-- run: rm -rf /tmp/sick && mkdir /tmp/sick && cp -r Cargo.toml Cargo.lock check.sh undo.py finds.json fuzz.sh intake fuzzer versus triage pins gateway recent desk /tmp/sick && sed -i 's/letters to the bank/letters to my bank/' /tmp/sick/desk/server.go && python3 /tmp/sick/undo.py private-networks minus-a-thousand -->

~~~bash
rm -rf /tmp/sick && mkdir /tmp/sick && cp -r Cargo.toml Cargo.lock check.sh undo.py finds.json fuzz.sh intake fuzzer versus triage pins gateway recent desk /tmp/sick
sed -i 's/letters to the bank/letters to my bank/' /tmp/sick/desk/server.go
python3 /tmp/sick/undo.py private-networks minus-a-thousand
~~~

~~~text
$ rm -rf /tmp/sick && mkdir /tmp/sick && cp -r Cargo.toml Cargo.lock check.sh undo.py finds.json fuzz.sh intake fuzzer versus triage pins gateway recent desk /tmp/sick
$ sed -i 's/letters to the bank/letters to my bank/' /tmp/sick/desk/server.go
$ python3 /tmp/sick/undo.py private-networks minus-a-thousand
minus-a-thousand        desk      noticed
private-networks        desk      noticed
~~~

"Noticed", twice. But the check fails there with or without the mistake, so it has noticed nothing at all. A thermometer that always says 40° has never missed a fever. So first make sure that the patient is healthy:

<!-- edit: undo.py -->
~~~python
finds = [f for f in
~~~
~~~python
if subprocess.run(["./check.sh"], cwd=LAB, stdout=subprocess.DEVNULL).returncode:
    sys.exit("check.sh fails already, so undoing something shows nothing")
finds = [f for f in
~~~

<!-- run: python3 undo.py private-networks && cp undo.py /tmp/sick/ && { python3 /tmp/sick/undo.py private-networks || echo "exit $?"; } -->

~~~bash
python3 undo.py private-networks
cp undo.py /tmp/sick/
python3 /tmp/sick/undo.py private-networks || echo "exit $?"
~~~

~~~text
$ python3 undo.py private-networks
private-networks        desk      noticed
$ cp undo.py /tmp/sick/
$ python3 /tmp/sick/undo.py private-networks || echo "exit $?"
check.sh fails already, so undoing something shows nothing
exit 1
~~~

## Check it

1. Your test fails when you put the mistake back. Give two reasons why that still might mean nothing.
2. In step 2, `/jobs/abc` did no harm. Why repair it?
3. Somebody sends you a report about your project, in an angry tone, and half of it is wrong. What do you do?

<details><summary>Answers</summary>

1. It fails for another reason: the code doesn't compile, or the test was failing before. You've seen both. A third one: it fails only sometimes, because it depends on time or on chance.
2. Because "there's no job 0" is a fact about today's data, and not about the code. It costs one line now. On the day when somebody counts from 0, nobody will think of it.
3. Say thank you, and try out the half that's right. A person who reports a hole to you could've sold it. If you're unkind, the next one won't write.

</details>

**Explain it:** What are the four things that make a hole closed? Why is a build that fails not a test that fails? What's in a good report, and in what order?

**Read.** Google Project Zero, [*Déjà vu-lnerability*](https://projectzero.google/2021/02/deja-vu-lnerability.html), about the holes that were used in 2020: one in four was a relative of one that was already known. What would your list have changed about that?

Next: [the gate](../gate/README.md), and then the [review lab](../review-lab.md).
