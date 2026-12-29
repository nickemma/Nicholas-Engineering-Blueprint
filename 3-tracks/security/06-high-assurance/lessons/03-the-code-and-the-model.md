# 03 The code and the model

## The problem

You have a drawing that's right, and code that somebody has written while looking at it. Who says that they're the same? Somebody forgot one line, `n.drops++`. The drawing is still right. TLC still says that all is well. And your key isn't dead.

Many teams stop here. They have a beautiful model in a directory called `docs`, and it describes a program that doesn't exist any more.

## The mental model

- **The model is an answer sheet.** For each position, it says what may happen next, and what the position looks like then.
- **You need a translator.** It makes real objects out of a position, and says in the words of the model what they look like. That's the only new code.
- **One step from everywhere is enough.** If the start is the same, and each step from each position leads to the same place, then every game is the same. You don't have to play them all.
- **Three places are still dark:** what's between the steps, what isn't in the drawing, and the translator itself.

## The pattern

Let the model checker write down its whole graph. Take each arrow, put the real code into the position where it begins, take the step, and compare. Then break the code on purpose, to see where you're blind.

## Build it

### Step 1. All positions, as a file

<!-- run: python3 tlc.py --graph && grep -c 'label="\(Ask\|Answer\|Keep\|Mark\|Drop\|Done\|Tick\)"' model/keys.dot && grep -m1 'label="Mark"' model/keys.dot -->

~~~bash
python3 tlc.py --graph
grep -c 'label="\(Ask\|Answer\|Keep\|Mark\|Drop\|Done\|Tick\)"' model/keys.dot
grep -m1 'label="Mark"' model/keys.dot
~~~

~~~text
$ python3 tlc.py --graph
15560 states, 49704 steps. Every one of them keeps the promise
$ grep -c 'label="\(Ask\|Answer\|Keep\|Mark\|Drop\|Done\|Tick\)"' model/keys.dot
49703
$ grep -m1 'label="Mark"' model/keys.dot
-2185427915497406665 -> 8318191438935945156 [label="Mark",color="black",fontcolor="black"];
~~~

These are all the arrows of the game: from which position, to which one, with which move.

### Step 2. The translator

<!-- file: keys/model_test.go -->
~~~go
package keys

import (
	"bufio"
	"math/rand/v2"
	"os"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// A state as the model writes it down. What only the model needs ("late") isn't here.
type state struct {
	now, marked  int
	valid        bool
	revoke       string
	until        map[string]int
	check        map[string]flight
	droppedNodes map[string]bool
}

type flight struct {
	at           string
	yes, spoiled bool
	since        int
}

type step struct {
	action   string
	from, to *state
}

const lease = 2

var (
	node   = regexp.MustCompile(`^(-?\d+) \[label="(.*)"(,style.*)?\];?$`)
	edge   = regexp.MustCompile(`^(-?\d+) -> (-?\d+) \[label="(\w+)"`)
	value  = regexp.MustCompile(`(now|marked|valid|revoke) = "?(\w+)`)
	until  = regexp.MustCompile(`(\w+) :> (\d+)`)
	flying = regexp.MustCompile(`(\w+) :>\s*\[\s*at \|-> "(\w+)",\s*late \|-> \w+,\s*yes \|-> (\w+),\s*since \|-> (\d+),\s*spoiled \|-> (\w+)`)
	gones  = regexp.MustCompile(`dropped = \{(.*?)\}`)
)

func number(s string) int { n, _ := strconv.Atoi(s); return n }

func read(label string) *state {
	text := strings.NewReplacer(`\n`, " ", `\"`, `"`, `\\`, `\`).Replace(label)
	s := &state{until: map[string]int{}, check: map[string]flight{}, droppedNodes: map[string]bool{}}
	v := map[string]string{}
	for _, m := range value.FindAllStringSubmatch(text, -1) {
		v[m[1]] = m[2]
	}
	s.now, s.marked, s.valid, s.revoke = number(v["now"]), number(v["marked"]), v["valid"] == "TRUE", v["revoke"]
	for _, m := range until.FindAllStringSubmatch(text, -1) {
		s.until[m[1]] = number(m[2])
	}
	for _, m := range flying.FindAllStringSubmatch(text, -1) {
		s.check[m[1]] = flight{at: m[2], yes: m[3] == "TRUE", since: number(m[4]), spoiled: m[5] == "TRUE"}
	}
	for _, name := range strings.Split(gones.FindStringSubmatch(text)[1], ", ") {
		if name != "" {
			s.droppedNodes[name] = true
		}
	}
	return s
}

// graph reads all states and steps that TLC has found.
func graph(t *testing.T) (first *state, steps map[*state][]step) {
	file, err := os.Open("../model/keys.dot")
	if err != nil {
		t.Fatal("run model/tlc.sh first: ", err)
	}
	defer file.Close()
	states, steps := map[string]*state{}, map[*state][]step{}
	type arrow struct{ from, to, action string }
	var arrows []arrow
	lines := bufio.NewScanner(file)
	lines.Buffer(nil, 1<<20)
	for lines.Scan() {
		if m := edge.FindStringSubmatch(lines.Text()); m != nil {
			arrows = append(arrows, arrow{m[1], m[2], m[3]})
		} else if m := node.FindStringSubmatch(lines.Text()); m != nil && states[m[1]] == nil {
			states[m[1]] = read(m[2])
			if first == nil {
				first = states[m[1]]
			}
		}
	}
	for _, a := range arrows {
		from, to := states[a.from], states[a.to]
		steps[from] = append(steps[from], step{a.action, from, to})
	}
	return first, steps
}

// world is the real code, held still between two steps.
type world struct {
	clock  int
	store  *Store
	nodes  map[string]*Node
	asking map[string]asking
	at     map[string]string
	yes    map[string]bool
	r      *revocation
	done   bool
}

var bo, zero = NameOf("bo"), time.Unix(1_000_000, 0)

func when(clock int) time.Time { return zero.Add(time.Duration(clock) * time.Second) }

// build makes the real code look like a state of the model.
func build(s *state) *world {
	w := &world{clock: s.now, store: NewStore(), nodes: map[string]*Node{}, asking: map[string]asking{}, at: map[string]string{}, yes: map[string]bool{}, done: s.revoke == "done"}
	if s.valid {
		w.store = NewStore("bo")
	}
	if s.revoke != "no" {
		w.r = &revocation{k: bo, marked: when(s.marked)}
	}
	for name, c := range s.check {
		n := NewNode(w.store, lease*time.Second, func() time.Time { return when(w.clock) })
		n.drops = 5
		if s.until[name] > 0 {
			n.until[bo] = when(s.until[name])
		}
		w.nodes[name], w.at[name], w.yes[name] = n, c.at, c.yes
		if c.at != "idle" {
			w.asking[name] = asking{bo, when(c.since), n.drops}
		}
		if c.spoiled {
			n.drops++
		}
		if w.r != nil && !s.droppedNodes[name] {
			w.r.left = append(w.r.left, n)
		}
	}
	return w
}

// look says what the real code looks like, in the words of the model.
func (w *world) look() *state {
	s := &state{now: w.clock, valid: w.store.Valid(bo), revoke: "no", until: map[string]int{}, check: map[string]flight{}, droppedNodes: map[string]bool{}}
	if w.r != nil {
		s.revoke, s.marked = "marked", int(w.r.marked.Sub(zero).Seconds())
	}
	if w.done {
		s.revoke = "done"
	}
	for name, n := range w.nodes {
		s.until[name] = 0
		if u, ok := n.until[bo]; ok {
			s.until[name] = int(u.Sub(zero).Seconds())
		}
		f := flight{at: w.at[name], yes: w.yes[name]}
		if f.at != "idle" {
			f.since, f.spoiled = int(w.asking[name].since.Sub(zero).Seconds()), w.asking[name].drops != n.drops
		}
		s.check[name] = f
		if w.r != nil {
			s.droppedNodes[name] = true
			for _, p := range w.r.left {
				if p == Peer(n) {
					delete(s.droppedNodes, name)
				}
			}
		}
	}
	return s
}

// do takes one step with the real code. false: the real code doesn't want to.
func (w *world) do(s step) bool {
	name := ""
	for n := range s.from.check {
		if s.from.check[n] != s.to.check[n] || s.from.droppedNodes[n] != s.to.droppedNodes[n] {
			name = n
		}
	}
	n := w.nodes[name]
	switch s.action {
	case "Tick":
		w.clock++
	case "Ask":
		if n.remembers(bo) {
			return false
		}
		w.asking[name], w.at[name] = n.ask(bo), "asked"
	case "Answer":
		w.yes[name], w.at[name] = n.store.Valid(bo), "answered"
	case "Keep":
		if w.yes[name] {
			n.keep(w.asking[name])
		}
		w.at[name], w.yes[name] = "idle", false
	case "Mark":
		var peers []Peer
		for _, n := range w.nodes {
			peers = append(peers, n)
		}
		w.r = mark(bo, w.store, func() time.Time { return when(w.clock) }, peers)
	case "Drop":
		w.r.drop(n)
	case "Done":
		w.done = w.r.done(when(w.clock), lease*time.Second)
		return w.done
	}
	return true
}

func try(t *testing.T, w *world, s step) {
	t.Helper()
	if did := w.do(s); !did || !reflect.DeepEqual(w.look(), s.to) {
		t.Fatalf("%s: from\n  %+v\nthe model goes to\n  %+v\nand the code to\n  %+v", s.action, *s.from, *s.to, *w.look())
	}
}

// Every step from every state, each one on its own.
func TestEachStep(t *testing.T) {
	_, steps := graph(t)
	count := map[string]int{}
	for from, all := range steps {
		for _, s := range all {
			try(t, build(from), s)
			count[s.action]++
		}
		// And where the model may not return yet, the code mustn't either.
		if w := build(from); from.revoke == "marked" {
			_, may := find(all, "Done")
			if w.r.done(when(w.clock), lease*time.Second) != may {
				t.Fatalf("done: the model says %v in %+v", may, *from)
			}
		}
	}
	t.Log(len(steps), "states with a way on, steps:", count)
}

func find(all []step, action string) (step, bool) {
	for _, s := range all {
		if s.action == action {
			return s, true
		}
	}
	return step{}, false
}

// Long ways through the graph, on the same nodes all the time.
func TestLongWays(t *testing.T) {
	first, steps := graph(t)
	random := rand.New(rand.NewPCG(1, 2))
	seen := map[*state]bool{}
	for range 5_000 {
		w, s := build(first), first
		for range 40 { // some ways go round in circles for ever
			next := steps[s][random.IntN(len(steps[s]))]
			try(t, w, next)
			s = next.to
			seen[s] = true
		}
	}
	t.Log(len(seen), "states on 5,000 ways")
}
~~~

It's long, but you only need to understand three functions:

- **`build`** makes a store and two nodes that are in exactly this position. (The clock is ours. It only moves when we say so.)
- **`do`** takes one step. Look closely: it calls `ask`, `keep`, `drop` and `done`, the real functions of your program. Now you see why we've cut the code into the same pieces as the drawing.
- **`look`** says what the real objects look like now, in the words of the model.

`TestEachStep` goes over each arrow once. `TestLongWays` plays 5,000 whole games on the same two nodes, in case that something is left over from one step to the next.

<!-- run: set -o pipefail && gofmt -l . && go vet ./... && go test -count=1 -v -run 'Step|Ways' ./keys -->

~~~bash
gofmt -l . && go vet ./... && go test -count=1 -v -run 'Step|Ways' ./keys
~~~

~~~text
$ gofmt -l . && go vet ./... && go test -count=1 -v -run 'Step|Ways' ./keys
=== RUN   TestEachStep
    model_test.go:239: 15560 states with a way on, steps: map[Answer:11720 Ask:2994 Done:4830 Drop:8956 Keep:15714 Mark:570 Tick:4919]
--- PASS: TestEachStep (1.40s)
=== RUN   TestLongWays
    model_test.go:265: 8790 states on 5,000 ways
--- PASS: TestLongWays (1.64s)
PASS
ok  	proof/keys	3.048s
~~~

Nearly 50,000 steps, in about a second. Each one was compared with an answer that no person has written.

### Step 3. Is it awake?

A test that has never been red is only a hope. So here are eleven mistakes that somebody could really make. Each one is put into a copy, and then all tests run:

<!-- file: breaks.py -->
~~~python
"""breaks.py: puts eleven mistakes into copies of keys.go, one in each. Which tests notice?"""
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).parent
TESTS = {"tests": "One|All|Gone|Count|Clock|Store", "each step": "EachStep", "long ways": "LongWays"}
MISTAKES = [
    ("a drop doesn't count", "\tn.drops++\n", ""),
    ("the time counts from the answer", "a.since.Add(n.lease)", "n.now().Add(n.lease)"),
    ("an answer that's too late is kept", "if a.drops == n.drops {", "if true {"),
    ("Revoke comes back a second too early", "r.marked.Add(lease))", "r.marked.Add(lease-time.Second))"),
    ("a node that didn't answer counts as told", "if p.Drop(r.k) == nil {", "if p.Drop(r.k); true {"),
    ("Drop counts, but forgets nothing", "\tdelete(n.until, k)\n\tn.drops++", "\tn.drops++"),
    ("a no is kept, too", "\tif yes {\n\t\tn.keep(a)\n\t}", "\tn.keep(a)"),
    ("Check first asks the store, and then looks at the clock", "\ta := n.ask(k)\n\tyes := n.store.Valid(k)", "\tyes := n.store.Valid(k)\n\ta := n.ask(k)"),
    ("Revoke looks at the clock, and then tells the store", "\tstore.Mark(k)\n\treturn &revocation{k, now(),", "\tmarked := now()\n\tstore.Mark(k)\n\treturn &revocation{k, marked,"),
    ("the store hears of it last", "\tstore.Mark(k)\n", "\tdefer func() { go store.Mark(k) }()\n"),
    ("the count begins again after three", "\tn.drops++", "\tn.drops = (n.drops + 1) % 3"),
]


def noticed(mistake: tuple[str, str, str]) -> list[bool]:
    what, now, then = mistake
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(shutil.copytree(HERE, Path(folder, "lab"), ignore=shutil.ignore_patterns(".git", "*.jar")))
        code = (copy / "keys/keys.go").read_text()
        if code.count(now) != 1:
            sys.exit(f"can't find the line for {what!r}")
        (copy / "keys/keys.go").write_text(code.replace(now, then))
        subprocess.run(["go", "test", "-c", "-o", "t", "./keys"], cwd=copy, check=True)  # it has to compile, or nothing is known
        return [subprocess.run(["../t", "-test.run", names, "-test.timeout", "60s"], cwd=copy / "keys", capture_output=True).returncode != 0 for names in TESTS.values()]


with ThreadPoolExecutor(4) as pool:
    answers = list(pool.map(noticed, MISTAKES))
print(f"{'':<58}{''.join(f'{name:<11}' for name in TESTS)}")
for (what, *_), answer in zip(MISTAKES, answers):
    print(f"{what:<58}{''.join(f'{'noticed' if a else '-':<11}' for a in answer)}{'' if any(answer) else 'NOBODY'}")
sys.exit(not all(map(any, answers)))
~~~

~~~bash
python3 breaks.py || echo "exit $?"
~~~

~~~text
$ python3 breaks.py || echo "exit $?"
                                                          tests      each step  long ways
a drop doesn't count                                      -          noticed    noticed
the time counts from the answer                           -          noticed    noticed
an answer that's too late is kept                         -          noticed    noticed
Revoke comes back a second too early                      noticed    noticed    -
a node that didn't answer counts as told                  noticed    -          -
Drop counts, but forgets nothing                          noticed    noticed    noticed
a no is kept, too                                         noticed    -          -
Check first asks the store, and then looks at the clock   -          -          -          NOBODY
Revoke looks at the clock, and then tells the store       -          -          -          NOBODY
the store hears of it last                                noticed    noticed    noticed
the count begins again after three                        -          -          -          NOBODY
exit 1
~~~

Look at the first three lines. Those are the bugs that you've repaired in the last lesson. **Your ordinary tests don't notice when somebody puts them back in.** The model does, both times.

And look at the lines where it's the other way round: "a no is kept, too". There, the ordinary tests are the only ones that notice. You need both.

## Break it

Three of the eleven are seen by nobody. They're blind spots of two different kinds.

**Between the steps.** "Check first asks the store, and then looks at the clock." The pieces are all right. But `Check` puts them together in the wrong order. Our test never calls `Check`. It takes the pieces and puts them together by itself, in the right order. So it can't notice.

"Revoke looks at the clock, and then tells the store" is the same kind, and it isn't an invention. **It was in our own code,** with all tests green. In the drawing, `Mark` is one move: the store knows it, and the clock is read, in the same moment. In Go, those are two lines, and we had them the wrong way round. So the waiting began a little too early. We only found it because we asked of each line in `Revoke`: what if something happens *here*?

**Not in the drawing.** "The count begins again after three." If a node is told three times to forget something while one check is on its way, then the count looks as if nothing has happened. In our drawing, there's one key, and it's revoked once. There can't be three drops. So the model has nothing to say about it.

None of them needs a cleverer model. Each one needs a small test, made for exactly this:

<!-- edit: keys/keys_test.go -->
~~~go
		t.Fatalf("it took %v", took)
	}
}
~~~
~~~go
		t.Fatalf("it took %v", took)
	}
}

// However many drops there are while a check is on its way, the old answer must not be kept.
func TestCountNeverComesBack(t *testing.T) {
	bo, dee := NameOf("bo"), NameOf("dee")
	for drops := 1; drops <= 300; drops++ {
		n := NewNode(NewStore("bo", "dee"), time.Minute, time.Now)
		a := n.ask(bo)
		for i := range drops {
			n.Drop([]Name{bo, dee}[i%2])
		}
		if n.keep(a); n.remembers(bo) {
			t.Fatalf("after %d drops, the old answer was kept", drops)
		}
	}
}

// Check must look at its clock before it asks the store. So we end the key in the very moment in which it looks.
func TestClockBeforeStore(t *testing.T) {
	store, looks := NewStore("bo"), 0
	n := NewNode(store, time.Minute, func() time.Time {
		if looks++; looks == 2 { // the first look is for what it remembers
			store.Mark(NameOf("bo"))
		}
		return time.Now()
	})
	if n.Check("bo") {
		t.Fatal("the store was asked first")
	}
}

// Revoke waits for one lease, and that must not begin before the store knows. So we ask the store in the moment in which Revoke looks at its clock.
func TestStoreBeforeClock(t *testing.T) {
	store := NewStore("bo")
	Revoke("bo", store, time.Minute, func() time.Time {
		if store.Valid(NameOf("bo")) {
			t.Error("the waiting began too early")
		}
		return time.Now()
	})
}
~~~

<!-- run: gofmt -l . && python3 breaks.py && git add -A && git commit -qm "The code follows the model" -->

~~~bash
gofmt -l . && python3 breaks.py
git add -A && git commit -qm "The code follows the model"
~~~

~~~text
$ gofmt -l . && python3 breaks.py
                                                          tests      each step  long ways
a drop doesn't count                                      noticed    noticed    noticed
the time counts from the answer                           -          noticed    noticed
an answer that's too late is kept                         noticed    noticed    noticed
Revoke comes back a second too early                      noticed    noticed    -
a node that didn't answer counts as told                  noticed    -          -
Drop counts, but forgets nothing                          noticed    noticed    noticed
a no is kept, too                                         noticed    -          -
Check first asks the store, and then looks at the clock   noticed    -          -
Revoke looks at the clock, and then tells the store       noticed    -          -
the store hears of it last                                noticed    noticed    noticed
the count begins again after three                        noticed    -          -
$ git add -A && git commit -qm "The code follows the model"
~~~

The last two use a trick: the clock is given to the code from outside. So we know exactly when somebody looks at it, and in that very moment, we end the key, or ask the store.

## Check it

1. In `TestEachStep`, there's a part after the loop, for `done`. What does it check that the arrows can't?
2. A colleague changes the drawing: `Lease` is counted from the answer again. They don't change the code. Which tests notice?
3. The translator has a bug: `look` always says that the node remembers nothing. What happens?

<details><summary>Answers</summary>

1. An arrow says what *may* happen. If the model may not return yet, there's no arrow, and so there's nothing to test. But the code could return anyway. So for each position, we also ask: is it true that the code doesn't want to where the model may not? That's the dangerous direction.
2. TLC, at once: the promise is broken. And if they also take the promise out, then `TestEachStep`, since code and drawing don't agree any more. It doesn't matter which of the two somebody has changed.
3. Then nearly everything is red, because the model says "remembers until 3" and `look` says "nothing". A translator that's wrong makes noise. It's worse if it leaves something *out*: whatever `look` doesn't mention is never compared. So when you add a field to `Node`, ask yourself at once whether `look` has to know about it.

</details>

**Explain it:** Why is one step from each position enough to know something about all games? What does the ordinary test see that the model doesn't, and the other way round? Why do we break our own code?

**Read.** [Validating traces of distributed programs against TLA+ specifications](https://arxiv.org/abs/2404.16075), the introduction. They do it the other way round: the program runs as it likes, writes a log, and the model says whether that was a legal game.
