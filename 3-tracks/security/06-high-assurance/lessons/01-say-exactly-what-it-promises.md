# 01 Say exactly what it promises

## The problem

"A revoked key stops working." Everybody in the room nods. Then one of them thinks: at once. Another one: within a minute. The third: on our machine, at least. And what about a request that's just on its way? They'll only find out that they meant different things when somebody asks after the incident: "So was that a bug?"

You can't check a sentence like that. No test can fail it, and no tool can prove it. It isn't wrong. It's only not a promise yet.

## The mental model

- **A promise is a line.** Each thing that can happen is on one side of it: allowed, or not. If you have to think about on which side something is, then the line isn't finished.
- **There are always two halves.** "Nothing bad happens" is one. A program that refuses everybody keeps it perfectly. So you also need "something good happens".
- **Things take time.** A call has a beginning and an end. In between, other calls begin and end. Most promises are vague exactly there.
- **You promise what somebody can see from outside.** Not how it works inside.

## The pattern

Write the sentence. Find five situations about which two colleagues would disagree. Decide them. Then write the promise again, as a program that looks at what has happened and says yes or no.

## Build it

### Step 1. Five questions

The sentence: "A revoked key stops working." Decide these before you read on:

1. The database says "revoked", but the program that revokes is still running. Somebody uses the key. Is a yes allowed?
2. A check began before the revocation, and was slow. It comes back afterwards, and says yes. Allowed?
3. One of five machines can't be reached. May "revoke" come back and say "done"?
4. A check says no, although nobody has revoked anything. Is that a broken promise?
5. The key was never there at all. What then?

There's no single right answer. A bank would answer differently from a weather service. Here's what we decide:

> **When Revoke has returned, no check that begins afterwards says yes.** (On no machine. So 3 is a no: it must wait, or say that it isn't done.)
>
> **A key that nobody has begun to revoke isn't refused.**
>
> While a Revoke is on its way, both answers are right. That settles 1 and 2.

See what the word "begins" does. If a check has begun before, then its yes may already be in the wire when you press the button. Nobody can call it back.

### Step 2. A promise that runs

<!-- file: keys/promise.go -->
~~~go
package keys

import (
	"fmt"
	"time"
)

// Event is one call: who did what, when it began, and when it came back.
type Event struct {
	What       string // "check" or "revoke"
	Key        string
	Begin, End time.Time
	Yes        bool
}

// Broken says what's wrong with a history, or nothing if it's fine.
//
//	The promise: once Revoke has returned, no check that begins afterwards says yes.
//	The other half: a key that nobody has begun to revoke isn't refused.
//	In between, while a Revoke is on its way, both answers are right.
func Broken(history []Event) string {
	for _, c := range history {
		if c.What != "check" {
			continue
		}
		dead, dying := false, false
		for _, r := range history {
			if r.What == "revoke" && r.Key == c.Key {
				dead = dead || r.End.Before(c.Begin)
				dying = dying || r.Begin.Before(c.End)
			}
		}
		if dead && c.Yes {
			return fmt.Sprintf("%s was dead, and a check said yes", c.Key)
		}
		if !dying && !c.Yes {
			return fmt.Sprintf("%s was fine, and a check said no", c.Key)
		}
	}
	return ""
}
~~~

It knows nothing about caches or databases. It only looks at a history: who asked what, when it began, when it ended. So it will still be right when you've thrown the whole implementation away.

But is it what we *meant*? Try it on eight tiny histories. Say your own answer to each one first:

<!-- file: keys/promise_test.go -->
~~~go
package keys

import (
	"testing"
	"time"
)

func TestWhatThePromiseSays(t *testing.T) {
	at := func(second int) time.Time { return time.Unix(int64(second), 0) }
	revoke := func(begin, end int) Event { return Event{"revoke", "bo", at(begin), at(end), true} }
	check := func(begin, end int, yes bool) Event { return Event{"check", "bo", at(begin), at(end), yes} }
	for _, c := range []struct {
		what    string
		history []Event
		fine    bool
	}{
		{"a yes before anything happens", []Event{check(1, 2, true), revoke(3, 4)}, true},
		{"a yes after the end", []Event{revoke(1, 2), check(3, 4, true)}, false},
		{"a no after the end", []Event{revoke(1, 2), check(3, 4, false)}, true},
		{"a yes while Revoke is on its way", []Event{revoke(1, 4), check(2, 3, true)}, true},
		{"a no while Revoke is on its way", []Event{revoke(1, 4), check(2, 3, false)}, true},
		{"a slow yes: it began before, and ended after", []Event{revoke(2, 3), check(1, 4, true)}, true},
		{"a no, and nobody has revoked anything", []Event{check(1, 2, false)}, false},
		{"a no before the revocation", []Event{check(1, 2, false), revoke(3, 4)}, false},
	} {
		if wrong := Broken(c.history); (wrong == "") != c.fine {
			t.Errorf("%s: we say %q", c.what, wrong)
		}
	}
}
~~~

<!-- run: go test -v -run Promise ./keys -->

~~~bash
go test -v -run Promise ./keys
~~~

~~~text
$ go test -v -run Promise ./keys
=== RUN   TestWhatThePromiseSays
--- PASS: TestWhatThePromiseSays (0.00s)
PASS
ok  	proof/keys	(cached)
~~~

### Step 3. The obvious code

Each machine remembers a yes for 20 seconds. Whoever revokes a key tells the store, and then tells each machine to forget it:

<!-- file: keys/keys.go -->
~~~go
// Package keys answers one question on many machines: may this key still be used?
package keys

import (
	"crypto/sha256"
	"sync"
	"time"
)

// Name is what we keep of a key. Whoever reads our memory doesn't get the key.
type Name [32]byte

func NameOf(key string) Name { return sha256.Sum256([]byte(key)) }

// Store is the one place that knows. All nodes ask it.
type Store struct {
	mu    sync.Mutex
	valid map[Name]bool
}

func NewStore(keys ...string) *Store {
	s := &Store{valid: map[Name]bool{}}
	for _, key := range keys {
		s.valid[NameOf(key)] = true
	}
	return s
}

func (s *Store) Valid(k Name) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.valid[k]
}

func (s *Store) Mark(k Name) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.valid, k)
}

// Node is one of the machines that customers talk to. It remembers a yes for a while, so that it needn't ask each time.
type Node struct {
	store *Store
	lease time.Duration
	now   func() time.Time

	mu    sync.Mutex
	until map[Name]time.Time
}

func NewNode(store *Store, lease time.Duration, now func() time.Time) *Node {
	return &Node{store: store, lease: lease, now: now, until: map[Name]time.Time{}}
}

func (n *Node) remembers(k Name) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.now().Before(n.until[k])
}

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
}

// Check says whether the key may be used.
func (n *Node) Check(key string) bool {
	k := NameOf(key)
	if n.remembers(k) {
		return true
	}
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

Read `Check` and `Revoke` slowly. Would you let this through in a review? Most people do.

And the tests. The first one does one thing after the other. The second one does everything at once, writes the history down, and asks our promise:

<!-- file: keys/keys_test.go -->
~~~go
package keys

import (
	"os"
	"strconv"
	"sync"
	"testing"
	"time"
)

// history writes down what happens, from as many places at once as you like.
type history struct {
	mu     sync.Mutex
	events []Event
}

func (h *history) call(what, key string, do func() bool) {
	begin := time.Now()
	yes := do()
	end := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	h.events = append(h.events, Event{what, key, begin, end, yes})
}

func TestOneAfterTheOther(t *testing.T) {
	store := NewStore("bo", "dee")
	a, b := NewNode(store, 20*time.Second, time.Now), NewNode(store, 20*time.Second, time.Now)
	for _, n := range []*Node{a, b} {
		if !n.Check("bo") || !n.Check("dee") || n.Check("eve") {
			t.Fatal("wrong before the revocation")
		}
	}
	Revoke("bo", store, a, b)
	for _, n := range []*Node{a, b} {
		if n.Check("bo") || !n.Check("dee") {
			t.Fatal("wrong after the revocation")
		}
	}
}

// Two nodes, customers on both of them, and a revocation in the middle. TRIES says how often.
func TestAllAtOnce(t *testing.T) {
	tries, _ := strconv.Atoi(os.Getenv("TRIES"))
	tries = max(tries, 20_000)
	broken, last := 0, ""
	for range tries {
		store := NewStore("bo", "dee")
		a, b := NewNode(store, 20*time.Second, time.Now), NewNode(store, 20*time.Second, time.Now)
		var h history
		var busy sync.WaitGroup
		for _, n := range []*Node{a, a, b, b} {
			busy.Go(func() { h.call("check", "bo", func() bool { return n.Check("bo") }) })
		}
		h.call("revoke", "bo", func() bool { Revoke("bo", store, a, b); return true })
		busy.Wait()
		for _, n := range []*Node{a, b} {
			h.call("check", "bo", func() bool { return n.Check("bo") })
			h.call("check", "dee", func() bool { return n.Check("dee") })
		}
		if wrong := Broken(h.events); wrong != "" {
			broken, last = broken+1, wrong
		}
	}
	if broken > 0 {
		t.Fatalf("%d of %d: %s", broken, tries, last)
	}
}
~~~

<!-- run: set -o pipefail && go vet ./... && go test -count=1 -run 'Promise|After' ./keys -->

~~~bash
go vet ./... && go test -count=1 -run 'Promise|After' ./keys
~~~

~~~bash
for i in 1 2 3 4 5 6 7 8 9 10; do go test -count=1 ./keys; done
~~~

~~~text
$ for i in 1 2 3 4 5 6 7 8 9 10; do go test -count=1 ./keys; done
ok  	proof/keys	0.586s
ok  	proof/keys	0.553s
ok  	proof/keys	0.563s
ok  	proof/keys	0.561s
ok  	proof/keys	0.585s
ok  	proof/keys	0.604s
ok  	proof/keys	0.607s
ok  	proof/keys	0.602s
ok  	proof/keys	0.587s
ok  	proof/keys	0.611s
~~~

(If one of yours is red: remember that feeling, and what you wanted to do next.)

## Break it

Each of these runs has tried 20,000 times. Give it more:

~~~bash
TRIES=1000000 go test -count=1 -run AllAtOnce ./keys || echo "exit $?"
~~~

~~~text
$ TRIES=1000000 go test -count=1 -run AllAtOnce ./keys || echo "exit $?"
--- FAIL: TestAllAtOnce (29.93s)
    keys_test.go:66: 3 of 1000000: bo was dead, and a check said yes
FAIL
FAIL	proof/keys	29.931s
FAIL
exit 1
~~~

Once in a million. (On other days, we've seen three.) There's a hole in this code, and it's a real one: the key is dead, Revoke has returned, and a machine says yes. For the next 20 seconds.

Think about what would happen with this in a team. One day in a few weeks, the build is red. Somebody presses "run again". Green. "That test is flaky," they say, and in the end somebody deletes it. **It was the only one that told the truth.**

And you know nearly nothing. Not in which order it happened, and not whether it's the only hole. If you change something now, and the million is green: is it repaired, or only rarer?

Can you find it by thinking? Try for ten minutes, with paper. Write down each step of `Check` and each step of `Revoke`, and look for a bad order. Then go on.

Keep what you have:

<!-- run: git add -A && git commit -qm "A promise, and code that nearly keeps it" -->

~~~bash
git add -A && git commit -qm "A promise, and code that nearly keeps it"
~~~

## Check it

1. Somebody writes: "A check that *ends* after Revoke has returned must not say yes." What's wrong with this promise?
2. Why does the history have a beginning *and* an end for each call, and not just one time?
3. "The service is fast and safe." Make a promise out of one of the two words.

<details><summary>Answers</summary>

1. Nobody can keep it. The machine has said yes, the answer is on its way, and in that moment Revoke returns. The check ends a millisecond later. To keep it, each check would have to stop all revocations until its answer has arrived. A promise that nobody can keep is worse than none: soon, nobody takes the others seriously either.
2. With one time each, you'd have to say which of two calls was first, even if they overlapped. That's a question without an answer, and your checker would invent one. Then it reports bugs that aren't there, or misses real ones.
3. For example: "Of all requests in a week, 99 of 100 are answered within 200 milliseconds, measured at the customer's side." Now somebody can be wrong about it.

</details>

**Explain it:** Why does a promise need two halves? Which answers are allowed while a Revoke is on its way, and why not only one? Why is a test that fails once in a million tries worth more than one that never fails?

**Read.** The first two sections of [Jepsen's page on consistency models](https://jepsen.io/consistency). They're about histories like yours, for whole databases.
