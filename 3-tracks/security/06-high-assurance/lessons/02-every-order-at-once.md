# 02 Every order at once

## The problem

`Check` has three steps, and `Revoke` has a few. Two machines, some customers, a clock. In how many orders can that happen? Thousands. Your test tries whatever the computer happens to do, and that's nearly always the same ones. The bad order is rare. But an attacker who has found it can make it happen: they send ten thousand requests in the right second.

You can't try all orders with the real program. But you can with a drawing of it.

## The mental model

- **A model is a board game.** There's a start, there are a few kinds of moves, and there's a rule for when you may make each one.
- **The computer plays all games.** Not many, *all*. It writes down each position that can be reached, and looks at whether the promise holds there.
- **If it finds a bad position, it shows you the shortest way there.** That's a story with eight sentences, and not a red test.
- **It only knows what you've drawn.** Whatever isn't on the board can't go wrong there. In reality, it can.

## The pattern

Draw as little as possible. Each move is something that nothing can interrupt. Write down the promise. Let it search. Then ask the most important question: did the interesting things happen at all?

## Build it

### Step 1. The board

The language is TLA+. You can read it if you know three signs: `/\` is "and", `\/` is "or", and `x'` with the little line is "x after this move". `EXCEPT ![n] = 0` means: like before, only the place `n` is now 0.

<!-- file: model/Keys.tla -->
~~~text
------------------------------- MODULE Keys -------------------------------
(* One key, some nodes that remember a yes for a while, and one           *)
(* revocation. Each action is one step that nothing can interrupt.        *)
EXTENDS Naturals, FiniteSets

CONSTANTS Nodes, Lease, Latest  \* Latest: the clock stops here, so that there's an end

VARIABLES
    now,      \* the clock
    valid,    \* what the store says about the key
    until,    \* until when does each node remember a yes? 0 is: not at all
    check,    \* the check that each node is just working on
    revoke,   \* "no", "marked" (the store knows), or "done" (Revoke has returned)
    marked,   \* when the store learned it
    dropped   \* which nodes have forgotten the key

vars == <<now, valid, until, check, revoke, marked, dropped>>

Idle == [at |-> "idle", late |-> FALSE, yes |-> FALSE]

Init ==
    /\ now = 1 /\ valid = TRUE
    /\ until = [n \in Nodes |-> 0]
    /\ check = [n \in Nodes |-> Idle]
    /\ revoke = "no" /\ marked = 0 /\ dropped = {}

Remembers(n) == now < until[n]

---------------------------------------------------------------------------
\* A check: ask the store, get an answer, keep it.

Ask(n) ==
    /\ check[n].at = "idle" /\ ~Remembers(n)
    /\ check' = [check EXCEPT ![n] = [at |-> "asked", late |-> revoke = "done", yes |-> FALSE]]
    /\ UNCHANGED <<now, valid, until, revoke, marked, dropped>>

Answer(n) ==
    /\ check[n].at = "asked"
    /\ check' = [check EXCEPT ![n].at = "answered", ![n].yes = valid]
    /\ UNCHANGED <<now, valid, until, revoke, marked, dropped>>

Keep(n) ==
    /\ check[n].at = "answered"
    /\ until' = [until EXCEPT ![n] = IF check[n].yes THEN now + Lease ELSE @]
    /\ check' = [check EXCEPT ![n] = Idle]
    /\ UNCHANGED <<now, valid, revoke, marked, dropped>>

---------------------------------------------------------------------------
\* The revocation: tell the store, tell each node, return.

Mark ==
    /\ revoke = "no"
    /\ revoke' = "marked" /\ valid' = FALSE /\ marked' = now
    /\ UNCHANGED <<now, until, check, dropped>>

Drop(n) ==
    /\ revoke = "marked" /\ n \notin dropped
    /\ until' = [until EXCEPT ![n] = 0]
    /\ dropped' = dropped \cup {n}
    /\ UNCHANGED <<now, valid, check, revoke, marked>>

Done ==
    /\ revoke = "marked" /\ dropped = Nodes
    /\ revoke' = "done"
    /\ UNCHANGED <<now, valid, until, check, marked, dropped>>

Tick ==
    /\ now < Latest
    /\ now' = now + 1
    /\ UNCHANGED <<valid, until, check, revoke, marked, dropped>>

Next == Tick \/ Mark \/ Done \/ \E n \in Nodes : Ask(n) \/ Answer(n) \/ Keep(n) \/ Drop(n)

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
\* The promise: once Revoke has returned, no check that begins then says yes.
\* Neither from memory, nor from the store.
DeadIsDead ==
    /\ revoke = "done" => \A n \in Nodes : ~Remembers(n)
    /\ \A n \in Nodes : ~(check[n].late /\ check[n].yes)

\* And a good key isn't refused.
GoodIsGood == revoke = "no" => \A n \in Nodes : check[n].at = "answered" => check[n].yes
=============================================================================
~~~

<!-- file: model/Keys.cfg -->
~~~text
CONSTANTS
    Nodes = {a, b}
    Lease = 2
    Latest = 4
SPECIFICATION Spec
INVARIANTS DeadIsDead GoodIsGood
CHECK_DEADLOCK FALSE
~~~

Put it next to `keys.go`. `Ask`, `Answer` and `Keep` are the three steps of `Check`. Why three? Because something else can happen between them. That's all there is to the art: **one move for everything that can't be interrupted, and no bigger.**

Much isn't in there: no names of keys, no hashes, no network, only two machines, and a clock that goes to 4. Nothing of that seems to matter for our promise. "Seems" is a word that we'll come back to.

### Step 2. Let it search

~~~bash
python3 tlc.py || echo "exit $?"
~~~

~~~text
$ python3 tlc.py || echo "exit $?"
  1  (the start)
  2  Ask          check[a].at = "asked"
  3  Answer       check[a].at = "answered", check[a].yes = TRUE
  4  Mark         revoke = "marked", marked = 1, valid = FALSE
  5  Drop         dropped = {a}
  6  Keep         until[a] = 3, check[a].at = "idle", check[a].yes = FALSE
  7  Drop         dropped = {a, b}
  8  Done         revoke = "done"
INVARIANT DEADISDEAD IS VIOLATED
739 states, 1683 steps
exit 12
~~~

It took two seconds. Read it aloud, line by line:

Machine *a* asks the store, and the store says yes. The answer is on its way. *Now* somebody revokes the key. The store knows it, and *a* is told to forget it. It does, though there's nothing yet to forget. And then the old yes arrives, and *a* remembers it.

Was that the order that you found on paper?

### Step 3. Repair the drawing first

The answer was too old when it arrived. How could *a* know? If somebody has told it to forget something since it asked, then it can't trust this answer enough to keep it. (It may still pass it on, this once. The check began before.)

<!-- edit: model/Keys.tla -->
~~~text
Idle == [at |-> "idle", late |-> FALSE, yes |-> FALSE]
~~~
~~~text
Idle == [at |-> "idle", late |-> FALSE, yes |-> FALSE, spoiled |-> FALSE]
~~~

<!-- edit: model/Keys.tla -->
~~~text
    /\ check' = [check EXCEPT ![n] = [at |-> "asked", late |-> revoke = "done", yes |-> FALSE]]
~~~
~~~text
    /\ check' = [check EXCEPT ![n] = [at |-> "asked", late |-> revoke = "done", yes |-> FALSE, spoiled |-> FALSE]]
~~~

<!-- edit: model/Keys.tla -->
~~~text
    /\ until' = [until EXCEPT ![n] = IF check[n].yes THEN now + Lease ELSE @]
~~~
~~~text
    /\ until' = [until EXCEPT ![n] = IF check[n].yes /\ ~check[n].spoiled THEN now + Lease ELSE @]
~~~

<!-- edit: model/Keys.tla -->
~~~text
    /\ dropped' = dropped \cup {n}
    /\ UNCHANGED <<now, valid, check, revoke, marked>>
~~~
~~~text
    /\ check' = [check EXCEPT ![n].spoiled = check[n].at # "idle"]  \* whatever is on its way is too old
    /\ dropped' = dropped \cup {n}
    /\ UNCHANGED <<now, valid, revoke, marked>>
~~~

~~~bash
python3 tlc.py
~~~

~~~text
$ python3 tlc.py
3390 states, 11441 steps. Every one of them keeps the promise
~~~

All of them. Not a million lucky tries, but each order that there is in this drawing.

### Step 4. A machine that doesn't answer

Now `Done` waits until *every* machine has forgotten the key. And if one of them is broken? Then nobody can revoke anything any more. That isn't good either.

But we know something: a machine only remembers a yes for `Lease` seconds. So if one doesn't answer, we wait that long, and then it can't remember it any more. Right?

<!-- edit: model/Keys.tla -->
~~~text
    /\ revoke = "marked" /\ dropped = Nodes
~~~
~~~text
    /\ revoke = "marked"
    /\ dropped = Nodes \/ now >= marked + Lease  \* a node that doesn't answer can't remember it any longer than that
~~~

~~~bash
python3 tlc.py || echo "exit $?"
~~~

~~~text
$ python3 tlc.py || echo "exit $?"
  1  (the start)
  2  Ask          check[a].at = "asked"
  3  Answer       check[a].at = "answered", check[a].yes = TRUE
  4  Mark         revoke = "marked", marked = 1, valid = FALSE
  5  Tick         now = 2
  6  Tick         now = 3
  7  Done         revoke = "done"
  8  Keep         until[a] = 5, check[a].at = "idle", check[a].yes = FALSE
INVARIANT DEADISDEAD IS VIOLATED
1021 states, 2178 steps
exit 12
~~~

Wrong. The answer was slow. *a* asked at 1, and the key was revoked at 1, too. At 3, we've waited long enough and say "done". And then the answer arrives, and *a* counts its two seconds **from the moment when it arrives**.

When does a yes begin to get old? Not when you hear it. When it was true. You don't know exactly when that was, but you know when you *asked*, and it can't have been earlier than that. So count from there:

<!-- edit: model/Keys.tla -->
~~~text
Idle == [at |-> "idle", late |-> FALSE, yes |-> FALSE, spoiled |-> FALSE]
~~~
~~~text
Idle == [at |-> "idle", late |-> FALSE, yes |-> FALSE, since |-> 0, spoiled |-> FALSE]
~~~

<!-- edit: model/Keys.tla -->
~~~text
    /\ check' = [check EXCEPT ![n] = [at |-> "asked", late |-> revoke = "done", yes |-> FALSE, spoiled |-> FALSE]]
~~~
~~~text
    /\ check' = [check EXCEPT ![n] = [at |-> "asked", late |-> revoke = "done", yes |-> FALSE, since |-> now, spoiled |-> FALSE]]
~~~

<!-- edit: model/Keys.tla -->
~~~text
    /\ until' = [until EXCEPT ![n] = IF check[n].yes /\ ~check[n].spoiled THEN now + Lease ELSE @]
~~~
~~~text
    /\ until' = [until EXCEPT ![n] = IF check[n].yes /\ ~check[n].spoiled THEN check[n].since + Lease ELSE @]
~~~

~~~bash
python3 tlc.py
~~~

~~~text
$ python3 tlc.py
15560 states, 49704 steps. Every one of them keeps the promise
~~~

That was the second bug, and it was found before the first line of it had been written in Go. Nobody has debugged anything. We've changed three lines of a drawing.

### Step 5. Now the code

<!-- edit: keys/keys.go -->
~~~go
	"crypto/sha256"
~~~
~~~go
	"crypto/sha256"
	"slices"
~~~

<!-- edit: keys/keys.go -->
~~~go
	until map[Name]time.Time
~~~
~~~go
	until map[Name]time.Time
	drops int // how often somebody has told us to forget something
~~~

<!-- edit: keys/keys.go -->
~~~go
func (n *Node) keep(k Name) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.until[k] = n.now().Add(n.lease)
}

// Drop makes the node forget a key.
func (n *Node) Drop(k Name) {
	n.mu.Lock()
	defer n.mu.Unlock()
	delete(n.until, k)
~~~
~~~go
// asking is a check that's on its way: when it began, and how many drops there had been by then.
type asking struct {
	k     Name
	since time.Time
	drops int
}

func (n *Node) ask(k Name) asking {
	n.mu.Lock()
	defer n.mu.Unlock()
	return asking{k, n.now(), n.drops}
}

// keep remembers a yes. It counts from the question, because the store may have changed its mind while the answer was on its way.
// And if somebody has told us to forget something in the meantime, the answer may be too old to be kept.
func (n *Node) keep(a asking) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if a.drops == n.drops {
		n.until[a.k] = a.since.Add(n.lease)
	}
}

// Drop makes the node forget a key.
func (n *Node) Drop(k Name) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	delete(n.until, k)
	n.drops++
	return nil
~~~

<!-- edit: keys/keys.go -->
~~~go
	if !n.store.Valid(k) {
		return false
	}
	n.keep(k)
	return true
}

// Revoke ends a key, everywhere.
func Revoke(key string, store *Store, nodes ...*Node) {
	k := NameOf(key)
	store.Mark(k)
	for _, n := range nodes {
		n.Drop(k)
	}
}
~~~
~~~go
	a := n.ask(k)
	yes := n.store.Valid(k)
	if yes {
		n.keep(a)
	}
	return yes
}

// Peer is a node as others see it. It may not answer.
type Peer interface{ Drop(k Name) error }

// revocation is one that's on its way.
type revocation struct {
	k      Name
	marked time.Time
	left   []Peer // they may still remember
}

func mark(k Name, store *Store, now func() time.Time, peers []Peer) *revocation {
	store.Mark(k)
	return &revocation{k, now(), slices.Clone(peers)}
}

func (r *revocation) drop(p Peer) {
	if p.Drop(r.k) == nil {
		r.left = slices.DeleteFunc(r.left, func(q Peer) bool { return q == p })
	}
}

// done: either everybody has forgotten the key, or enough time has gone by that nobody can remember it any more.
func (r *revocation) done(now time.Time, lease time.Duration) bool {
	return len(r.left) == 0 || !now.Before(r.marked.Add(lease))
}

// Revoke ends a key, everywhere. When it returns, no check that begins afterwards says yes.
func Revoke(key string, store *Store, lease time.Duration, now func() time.Time, peers ...Peer) {
	r := mark(NameOf(key), store, now, peers)
	for {
		for _, p := range slices.Clone(r.left) {
			r.drop(p)
		}
		if r.done(now(), lease) {
			return
		}
		time.Sleep(lease / 100)
	}
}
~~~

<!-- edit: keys/keys_test.go -->
~~~go
import (
~~~
~~~go
import (
	"errors"
~~~

<!-- edit: keys/keys_test.go -->
~~~go
	Revoke("bo", store, a, b)
~~~
~~~go
	Revoke("bo", store, 20*time.Second, time.Now, a, b)
~~~

<!-- edit: keys/keys_test.go -->
~~~go
		h.call("revoke", "bo", func() bool { Revoke("bo", store, a, b); return true })
~~~
~~~go
		h.call("revoke", "bo", func() bool { Revoke("bo", store, 20*time.Second, time.Now, a, b); return true })
~~~

<!-- edit: keys/keys_test.go -->
~~~go
		t.Fatalf("%d of %d: %s", broken, tries, last)
	}
}
~~~
~~~go
		t.Fatalf("%d of %d: %s", broken, tries, last)
	}
}

// gone is a node that nobody can reach any more.
type gone struct{}

func (gone) Drop(Name) error { return errors.New("no answer") }

func TestNodeThatIsGone(t *testing.T) {
	const lease = 300 * time.Millisecond
	store := NewStore("bo")
	lost := NewNode(store, lease, time.Now)
	lost.Check("bo")
	begin := time.Now()
	Revoke("bo", store, lease, time.Now, gone{})
	if lost.Check("bo") {
		t.Fatal("a dead key was accepted")
	}
	if took := time.Since(begin); took < lease || took > 2*lease {
		t.Fatalf("it took %v", took)
	}
}
~~~

The code now has the same small steps as the drawing: `ask`, `keep`, `mark`, `drop`, `done`. That's on purpose, and you'll need it in the next lesson.

<!-- run: gofmt -l . && go vet ./... && go test -count=1 -race ./keys -->

~~~bash
gofmt -l . && go vet ./... && go test -count=1 -race ./keys
~~~

~~~bash
TRIES=1000000 go test -count=1 -run AllAtOnce ./keys
~~~

~~~text
$ TRIES=1000000 go test -count=1 -run AllAtOnce ./keys
ok  	proof/keys	33.365s
~~~

## Break it

A colleague has an idea: after a key is revoked, why should anybody still ask for it? They put that into the drawing, and it gets smaller and faster:

<!-- edit: model/Keys.tla -->
~~~text
    /\ check[n].at = "idle" /\ ~Remembers(n)
~~~
~~~text
    /\ check[n].at = "idle" /\ ~Remembers(n)
    /\ revoke # "done"  \* there's nothing to ask any more
~~~

~~~bash
python3 tlc.py
~~~

~~~text
$ python3 tlc.py
12920 states, 42890 steps. Every one of them keeps the promise
~~~

"Every one of them keeps the promise." Do you believe it?

The promise is about checks that begin after Revoke has returned. In this drawing, **there are none**. It's like a lock that has passed all tests because nobody tried the door. And TLC has no way of telling you. It has answered your question correctly.

So ask the other question, too. Name the situations that make the promise hard, and claim that they never happen. TLC has to prove you wrong each time:

<!-- file: seen.py -->
~~~python
"""seen.py: a promise is easy to keep if nothing ever happens. Does the model really get into these situations?"""
import sys

from tlc import HERE, run

HAPPENS = {
    "a node remembers a yes": r"\E n \in Nodes : Remembers(n)",
    "a node remembers it while Revoke is on its way": r'\E n \in Nodes : Remembers(n) /\ revoke = "marked"',
    "Revoke returns, and one node never answered": r'revoke = "done" /\ dropped # Nodes',
    "an answer comes too late to be kept": r'\E n \in Nodes : check[n].at = "answered" /\ check[n].yes /\ check[n].spoiled',
    "somebody asks after Revoke has returned": r"\E n \in Nodes : check[n].late",
    "and is told no": r'\E n \in Nodes : check[n].late /\ check[n].at = "answered" /\ ~check[n].yes',
}

missing = 0
settings = (HERE / "model/Keys.cfg").read_text().split("INVARIANTS")[0]
for what, how in HAPPENS.items():
    (HERE / "model/Seen.tla").write_text(f"---- MODULE Seen ----\nEXTENDS Keys\nNever == ~({how})\n====\n")
    (HERE / "model/Seen.cfg").write_text(f"{settings}INVARIANTS Never\nCHECK_DEADLOCK FALSE\n")
    _, said = run("Seen")
    # We claim that it never happens, and want TLC to prove us wrong.
    happens = "Invariant Never is violated" in said
    missing += not happens
    print(f"{'ok     ' if happens else 'NEVER  '} {what}")
for end in ("tla", "cfg"):
    (HERE / f"model/Seen.{end}").unlink()
sys.exit(missing > 0)
~~~

~~~bash
python3 seen.py || echo "exit $?"
~~~

~~~text
$ python3 seen.py || echo "exit $?"
ok      a node remembers a yes
ok      a node remembers it while Revoke is on its way
ok      Revoke returns, and one node never answered
ok      an answer comes too late to be kept
NEVER   somebody asks after Revoke has returned
NEVER   and is told no
exit 1
~~~

There it is. Take the colleague's line out again:

<!-- edit: model/Keys.tla -->
~~~text
    /\ revoke # "done"  \* there's nothing to ask any more
    /\ check' = [check EXCEPT ![n] = [at |-> "asked", late |-> revoke = "done", yes |-> FALSE, since |-> now, spoiled |-> FALSE]]
~~~
~~~text
    /\ check' = [check EXCEPT ![n] = [at |-> "asked", late |-> revoke = "done", yes |-> FALSE, since |-> now, spoiled |-> FALSE]]
~~~

<!-- run: python3 tlc.py && python3 seen.py && git add -A && git commit -qm "A model, and code with the same steps" -->

~~~bash
python3 tlc.py && python3 seen.py
git add -A && git commit -qm "A model, and code with the same steps"
~~~

~~~text
$ python3 tlc.py && python3 seen.py
15560 states, 49704 steps. Every one of them keeps the promise
ok      a node remembers a yes
ok      a node remembers it while Revoke is on its way
ok      Revoke returns, and one node never answered
ok      an answer comes too late to be kept
ok      somebody asks after Revoke has returned
ok      and is told no
$ git add -A && git commit -qm "A model, and code with the same steps"
~~~

Remember this one for all tests. "Green" has two reasons: it's right, or nothing was tested.

## Check it

1. Why is `Check` three moves in the drawing, and not one? What would TLC say if it were one?
2. The clock goes to 4, and there are two machines. How do you know that there's no bug which needs three?
3. TLC says that all is well. Your code still has a bug. Name two places where it could be.

<details><summary>Answers</summary>

1. Since something can come in between. With one move, asking and remembering would happen in the same moment, and the bug couldn't occur. TLC would say that all is well. A drawing that's too coarse hides exactly those bugs for which you've made it.
2. You don't *know* it. Experience says that nearly all bugs of this kind show themselves with two or three of everything. Set it to three once and let it run. (It takes longer: each machine multiplies the number of positions.) If you need to be sure for any number, then you need a proof, and that's another trade.
3. The code does something else than the drawing. That's lesson 03. Or the drawing leaves something out that matters: a machine that's added in the middle, a clock that stands still. That's lesson 04.

</details>

**Explain it:** Tell the story of the first bug without looking. Why must the time be counted from the question? What does `seen.py` tell you that TLC alone doesn't?

**Read.** The first lessons of [Learn TLA+](https://learntla.com/). It explains the language from the beginning, and has many small examples.
