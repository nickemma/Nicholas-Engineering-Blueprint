# 07 Search the real code for failing schedules

> Consensus in depth · Week 4 · Builds on lesson 06

## The problem

Lesson 06 checked every order in which three servers can time out, vote and win. TLC searched all of them, but it searched a model you wrote, not the Go code that runs. The model has no disk, no messages in flight, and no driver that saves state and sends replies.

The Go code has tests, and they only run the schedules somebody thought to write. Core 07's crash storm goes further: 100 seeds, 12 crashes each, 1,200 restarts. But every one of those crashes lands *between* two steps of the cluster, never in the middle of one.

So here is a question the existing tests can't answer: if the driver sent a peer's replies *before* saving its state, would anything notice? Core 07 lesson 05 taught that rule as "save before you reply". Today nothing checks that the driver obeys it.

In this lesson you build a search that writes its own schedules from a seed, prints every event of a run, and replays any seed exactly. Then you plant that mistake and watch what it takes to find it.

## The mental model

Think of a whole run as a function of one number.

~~~text
seed ──► random generator ──► schedule: which peer crashes, when, which message is lost
                                   │
                                   ▼
                     cluster: Raft nodes, simulated network, simulated disks
                                   │
                                   ▼
                     checks: one leader per term, one command per index
~~~

Everything that can vary in a run comes from generators seeded from that number: which message is lost, how long one is delayed, when a peer's election timer fires, which peer crashes and when. Nothing reads the clock, and nothing runs in another goroutine. So the same seed produces the same run, event for event, on any machine.

That gives you two tools:

- **Search.** Try seeds 1, 2, 3 and onwards. Each one is a different schedule. Seeds are cheap: a run takes about a millisecond.
- **Replay.** A failing seed is a complete bug report. Run it again with tracing on and read exactly what happened.

The cluster already carries the checks. Core 07 made it panic when two peers lead the same term, or when two peers apply different commands at the same index. Those are Raft's election safety and state machine safety properties. The search just has to drive the cluster into a state where one of them breaks.

One more idea matters as much as the search itself: the **fault model**, the list of things that can go wrong in a run. The simulator can only find failures it can produce. If crashes only happen between steps, no seed can ever crash a peer halfway through one.

## The pattern

This is **deterministic simulation testing**. Databases such as FoundationDB and TigerBeetle are built around it. The whole system runs in one process, with the network, disk and clock replaced by simulated versions that one seed controls. Three rules make it work:

1. **No hidden inputs.** No wall-clock time, no goroutines racing each other, no unseeded random numbers, and no iteration over Go maps where the order matters. Any of these makes the same seed give different runs.
2. **Faults where real systems fail.** Losing a message is easy to simulate. Crashing between two writes, or between a write and a reply, is where real bugs live.
3. **Keep the trace.** A failing seed should come with a readable story of what happened, not just "test failed".

## Build it

You'll work in the same workspace as lesson 06. Run every command from its root.

### Step 1 — Make every event visible

Give the cluster a way to report what happens, one line per event, without changing what it does. Report it when a peer saves its term and vote, saves log entries, changes role, applies a committed entry, or receives a message. Report it when the schedule crashes, restarts, isolates or proposes too.

Split the driver's `flush` into two helpers, `save` and `send`. Nothing changes yet. But in step 4 you'll want to put something *between* them.

<details>
<summary>Hint 1</summary>

A field of type `func(line string)` can be left `nil` to mean "tracing off". Check it in one place, a small `tracef` helper, so no other code needs to care.

</details>

<details>
<summary>Hint 2</summary>

`raft.Node` tells you its current role but not its previous one. Keep a `roles` slice in the cluster and compare after each flush.

</details>

<details>
<summary>Hint 3</summary>

Start each line with the simulated tick, padded to a fixed width (`t=%-4d`). Then the columns line up, and `grep '^t=71 '` finds one tick.

</details>

<details>
<summary>Implementation</summary>

Replace `internal/cluster/cluster.go` with the version below. The checks in `flush` are the ones Core 07 wrote. What's new is `Trace`, the `roles` slice, the `save` and `send` helpers, and a trace line in each method.

<!-- file: internal/cluster/cluster.go -->
~~~go
// Package cluster drives the Raft core without sockets or wall-clock time.
package cluster

import (
	"fmt"

	"switchyard/metad/internal/raft"
	"switchyard/metad/internal/simnet"
)

type Cluster struct {
	Net       *simnet.Network[raft.Message]
	Nodes     []*raft.Node // slot zero is unused
	Leaders   map[uint64]int
	Committed map[int]raft.Entry
	Applied   []int
	disks     []raft.Stable
	roles     []raft.Role

	// Trace, when set, receives one line for each event.
	Trace func(line string)
}

func New(count int, seed int64) *Cluster {
	c := &Cluster{
		Net:       simnet.New[raft.Message](seed),
		Nodes:     make([]*raft.Node, count+1),
		Leaders:   make(map[uint64]int),
		Committed: make(map[int]raft.Entry),
		Applied:   make([]int, count+1),
		disks:     make([]raft.Stable, count+1),
		roles:     make([]raft.Role, count+1),
	}
	for id := 1; id <= count; id++ {
		c.Nodes[id] = raft.New(id, count, seed*31+int64(id))
		c.roles[id] = raft.Follower
	}
	return c
}

func (c *Cluster) tracef(format string, args ...any) {
	if c.Trace != nil {
		c.Trace(fmt.Sprintf("t=%-4d ", c.Net.Now) + fmt.Sprintf(format, args...))
	}
}

func (c *Cluster) save(id int, batch raft.Batch) {
	if batch.Empty() {
		return
	}
	if err := c.disks[id].Apply(batch, len(c.Nodes)-1); err != nil {
		panic(err)
	}
	if hard := batch.Hard; hard != nil {
		c.tracef("save    %d term=%d vote=%d", id, hard.Term, hard.Vote)
	}
	if batch.From != 0 {
		c.tracef("save    %d entries %d..%d", id, batch.From, batch.From+len(batch.Entries)-1)
	}
}

func (c *Cluster) send(messages []raft.Message) {
	for _, m := range messages {
		c.Net.Send(m.From, m.To, m)
	}
}

func (c *Cluster) flush(id int) {
	node := c.Nodes[id]
	ready := node.Take()
	c.save(id, ready.Save)
	c.send(ready.Messages)
	if role := node.Role(); role != c.roles[id] {
		c.tracef("role    %d %s -> %s term=%d", id, c.roles[id], role, node.Term())
		c.roles[id] = role
	}
	if node.Role() == raft.Leader {
		term := node.Term()
		if other := c.Leaders[term]; other != 0 && other != id {
			panic(fmt.Sprintf("term %d elected both %d and %d", term, other, id))
		}
		c.Leaders[term] = id
	}
	if snap := ready.Save.Snapshot; snap != nil {
		c.Applied[id] = max(c.Applied[id], snap.Index)
	}
	for _, applied := range ready.Applied {
		c.tracef("apply   %d index=%d term=%d %s", id, applied.Index, applied.Term, describe(applied.Command))
		if entry, exists := c.Committed[applied.Index]; exists && entry != applied.Entry {
			panic(fmt.Sprintf("different commands applied at index %d", applied.Index))
		}
		c.Committed[applied.Index] = applied.Entry
		c.Applied[id] = applied.Index
	}
}

func describe(command raft.Command) string {
	if command.Op == "" {
		return "no-op"
	}
	return fmt.Sprintf("%s %s=%s", command.Op, command.Key, command.Value)
}

func message(m raft.Message) string {
	switch m.Kind {
	case raft.Append:
		return fmt.Sprintf("append prev=%d entries=%d commit=%d", m.Prev, len(m.Entries), m.Commit)
	case raft.AppendReply:
		return fmt.Sprintf("append_reply ok=%t match=%d", m.OK, m.Match)
	case raft.VoteReply, raft.PreVoteReply:
		return fmt.Sprintf("%s granted=%t", m.Kind, m.OK)
	}
	return string(m.Kind)
}

func (c *Cluster) Run(ticks int) {
	for range ticks {
		for _, d := range c.Net.Advance() {
			if node := c.Nodes[d.To]; node != nil {
				c.tracef("deliver %d->%d term=%d %s", d.From, d.To, d.Value.Term, message(d.Value))
				node.Step(d.Value)
				c.flush(d.To)
			}
		}
		for id, node := range c.Nodes {
			if node != nil {
				node.Tick()
				c.flush(id)
			}
		}
	}
}

func (c *Cluster) Isolate(id int, blocked bool) {
	for peer := 1; peer < len(c.Nodes); peer++ {
		if peer != id {
			c.Net.Block(id, peer, blocked)
			c.Net.Block(peer, id, blocked)
		}
	}
	c.tracef("isolate %d %t", id, blocked)
}

func (c *Cluster) LatestLeader() (uint64, int) {
	var latest uint64
	for term := range c.Leaders {
		latest = max(term, latest)
	}
	return latest, c.Leaders[latest]
}

func (c *Cluster) Propose(id int, command raft.Command) bool {
	index, term, accepted := c.Nodes[id].Propose(command)
	if accepted {
		c.tracef("propose %d index=%d term=%d %s", id, index, term, describe(command))
	}
	c.flush(id)
	return accepted
}

func (c *Cluster) Crash(id int) {
	c.Nodes[id] = nil
	c.Applied[id] = 0
	c.roles[id] = raft.Follower
	c.tracef("down    %d", id)
}

func (c *Cluster) Restart(id int) {
	disk := c.disks[id]
	c.Nodes[id] = raft.Restore(id, len(c.Nodes)-1, int64(c.Net.Now*31+id), disk)
	c.Applied[id] = disk.Snapshot.Index
	c.tracef("restart %d from disk: term=%d vote=%d entries=%d",
		id, disk.Hard.Term, disk.Hard.Vote, disk.Snapshot.Index+len(disk.Entries))
}
~~~

</details>

Nothing calls `Trace` yet, so every existing test should behave exactly as before:

~~~bash
go vet ./... && go test -count=1 ./internal/cluster
~~~

~~~text
ok  	switchyard/metad/internal/cluster	0.295s
~~~

<!-- run: go vet ./... && go test -count=1 ./internal/cluster -->

### Step 2 — Let a seed write the schedule

Now build the search. It has two parts: a package that turns one seed into one run, and a command that runs many seeds or replays one.

A run needs its own random generator, seeded from the seed. Use it to choose this run's message loss (0 to 14 percent) and delay (1 to 4 ticks). Let the cluster elect a leader for 60 ticks, then repeat a schedule step 200 times:

| Roll (0–99) | What happens |
|---|---|
| 0–34 | Every running peer that believes it leads gets one write. |
| 35–54 | A random peer crashes if it's running, or restarts if it's down. |
| 55–69 | A random peer is cut off from the others, or reconnected. |
| 70–99 | Nothing. |

After each step, run the cluster for 0 to 7 ticks. Then give each stopped peer a one-in-four chance to restart.

The writes go to *every* peer that believes it leads, not just the newest leader. A leader that has been cut off doesn't know it has been replaced, and it keeps accepting writes. Real clusters have stale leaders, so the search needs them too.

The cluster reports a broken check by panicking. Turn that panic into a value with `recover`, so a search can record the failure and move on to the next seed.

<details>
<summary>Hint 1</summary>

`defer func() { if r := recover(); r != nil { ... } }()` runs when the function returns, including when it's unwinding from a panic. Give the function a named result so the deferred code can set it.

</details>

<details>
<summary>Hint 2</summary>

Record the tick of the failure as well as the message. A failure at tick 95 is much shorter to read than one at tick 900.

</details>

<details>
<summary>Hint 3</summary>

Make the command exit with status 1 when it finds a failure. Then scripts, and the gate, can use it in an `if`.

</details>

<details>
<summary>Implementation</summary>

Create `internal/sim/sim.go`.

<!-- file: internal/sim/sim.go -->
~~~go
// Package sim searches for schedules that break the Raft core. One seed
// decides everything in a run, so a failing seed replays exactly.
package sim

import (
	"fmt"
	"math/rand"

	"switchyard/metad/internal/cluster"
	"switchyard/metad/internal/raft"
)

type Config struct {
	Nodes, Steps int
	// Trace, when set, receives every event of the run.
	Trace func(line string)
}

// Failure is a run that broke one of the cluster's safety checks.
type Failure struct {
	Seed int64
	Tick int
	Err  string
}

func (f Failure) Error() string {
	return fmt.Sprintf("seed %d failed at tick %d: %s", f.Seed, f.Tick, f.Err)
}

// Run plays the schedule that seed generates. It returns nil if every
// safety check held.
func Run(seed int64, cfg Config) (failure *Failure) {
	c := cluster.New(cfg.Nodes, seed)
	defer func() {
		if r := recover(); r != nil {
			failure = &Failure{Seed: seed, Tick: c.Net.Now, Err: fmt.Sprint(r)}
		}
	}()
	rng := rand.New(rand.NewSource(seed))
	c.Trace = cfg.Trace
	c.Net.Loss, c.Net.Delay = rng.Intn(15), 1+rng.Intn(4)
	c.Run(60)
	for step := range cfg.Steps {
		switch roll := rng.Intn(100); {
		case roll < 35: // every peer that believes it leads gets a write
			for id := 1; id <= cfg.Nodes; id++ {
				if n := c.Nodes[id]; n != nil && n.Role() == raft.Leader {
					value := fmt.Sprintf("s%d-n%d", step, id)
					c.Propose(id, raft.Command{Op: "put", Key: "k", Value: value})
				}
			}
		case roll < 55: // crash a running peer, or restart a stopped one
			id := 1 + rng.Intn(cfg.Nodes)
			if c.Nodes[id] == nil {
				c.Restart(id)
			} else {
				c.Crash(id)
			}
		case roll < 70: // cut a peer off, or reconnect it
			c.Isolate(1+rng.Intn(cfg.Nodes), rng.Intn(2) == 0)
		}
		c.Run(rng.Intn(8))
		for id := 1; id <= cfg.Nodes; id++ { // stopped peers come back
			if c.Nodes[id] == nil && rng.Intn(4) == 0 {
				c.Restart(id)
			}
		}
	}
	return nil
}
~~~

Create `cmd/sim/main.go`.

<!-- file: cmd/sim/main.go -->
~~~go
// Command sim searches seeds for a schedule that breaks the Raft core,
// or replays one seed and prints what happened.
package main

import (
	"flag"
	"fmt"
	"os"
	"time"

	"switchyard/metad/internal/sim"
)

func main() {
	seeds := flag.Int64("seeds", 1000, "search seeds 1 to N")
	seed := flag.Int64("seed", 0, "replay this one seed instead of searching")
	all := flag.Bool("all", false, "keep searching after a failure and list every failing seed")
	trace := flag.Bool("trace", false, "print every event of the replayed seed")
	cfg := sim.Config{Nodes: 3}
	flag.IntVar(&cfg.Steps, "steps", 200, "schedule steps per seed")
	flag.Parse()

	if *seed != 0 {
		if *trace {
			cfg.Trace = func(line string) { fmt.Println(line) }
		}
		if f := sim.Run(*seed, cfg); f != nil {
			fmt.Println(f)
			os.Exit(1)
		}
		fmt.Printf("seed %d: no violation\n", *seed)
		return
	}

	start := time.Now()
	failed := 0
	for s := int64(1); s <= *seeds; s++ {
		if f := sim.Run(s, cfg); f != nil {
			fmt.Println(f)
			failed++
			if !*all {
				fmt.Printf("found after %d seeds (%v)\n", s, time.Since(start).Round(time.Millisecond))
				os.Exit(1)
			}
		}
	}
	took := time.Since(start).Round(time.Millisecond)
	if failed > 0 {
		fmt.Printf("%d of %d seeds failed (%v)\n", failed, *seeds, took)
		os.Exit(1)
	}
	fmt.Printf("searched %d seeds in %v: no violation\n", *seeds, took)
}
~~~

</details>

Search the first 2,000 seeds:

~~~bash
go run ./cmd/sim -seeds 2000
~~~

~~~text
searched 2000 seeds in 3.331s: no violation
~~~

<!-- run: go run ./cmd/sim -seeds 2000 -->

About 600 runs a second, and no safety check broke. Now pick one seed and look inside it. Write the trace to a file, so you can search it as often as you like without running the simulation again:

~~~bash
go run ./cmd/sim -seed 7 -trace > seed7.txt; wc -l seed7.txt; tail -1 seed7.txt
~~~

~~~text
660 seed7.txt
seed 7: no violation
~~~

Every line but the last is one event. The last line is the verdict. Here's how the run starts:

~~~bash
head -16 seed7.txt
~~~

~~~text
t=13   save    2 term=1 vote=2
t=13   role    2 follower -> candidate term=1
t=14   deliver 2->1 term=1 vote
t=14   save    1 term=1 vote=2
t=14   deliver 2->3 term=1 vote
t=14   save    3 term=1 vote=2
t=16   deliver 3->2 term=1 vote_reply granted=true
t=16   save    2 entries 1..1
t=16   role    2 candidate -> leader term=1
t=17   deliver 1->2 term=1 vote_reply granted=true
t=17   deliver 2->1 term=1 append prev=0 entries=1 commit=0
t=17   save    1 entries 1..1
t=18   deliver 2->3 term=1 append prev=0 entries=1 commit=0
t=18   save    3 entries 1..1
t=19   deliver 2->1 term=1 append prev=0 entries=1 commit=0
t=20   deliver 1->2 term=1 append_reply ok=true match=1
~~~

Read it line by line:

- **t=13** Peer 2's election timer fires first. It saves term 1 and a vote for itself (`vote=2`) *before* asking anyone, then becomes a candidate.
- **t=14** The vote requests arrive. Peers 1 and 3 each save their vote for peer 2 before they answer.
- **t=16** Peer 3's grant arrives. Peer 2 now has two votes out of three, so it becomes leader and saves entry 1. That's the no-op a new leader writes in its own term.
- **t=17 to t=20** The leader sends entry 1 to its followers. Each one saves it and replies `ok=true match=1`.

The same story repeats for the rest of the run, with faults mixed in. `grep` pulls them out:

~~~bash
grep -E 'down|restart|isolate' seed7.txt | head -8
~~~

~~~text
t=60   down    1
t=64   restart 1 from disk: term=1 vote=2 entries=1
t=70   down    1
t=76   isolate 3 true
t=84   restart 1 from disk: term=1 vote=2 entries=1
t=97   down    1
t=97   restart 1 from disk: term=1 vote=2 entries=5
t=97   down    2
~~~

Now the property everything else depends on. Run the same seed again, and compare the two traces byte for byte with `cmp`. It prints nothing when the files are the same, and exits 0, so `&& echo` only runs then:

~~~bash
go run ./cmd/sim -seed 7 -trace > again.txt; cmp seed7.txt again.txt && echo identical
~~~

~~~text
identical
~~~

<!-- run: go run ./cmd/sim -seed 7 -trace > seed7.txt && go run ./cmd/sim -seed 7 -trace > again.txt && cmp seed7.txt again.txt -->

Identical: 660 lines, the same twice. You'll use this check again whenever you change the simulator.

### Step 3 — Leak a hidden input, and catch it

Go deliberately randomises the order in which `for ... range` visits a map's keys, and it changes from run to run. That stops programs from depending on an order nobody promised. In a simulator, it's a hidden input.

See it for yourself. Suppose you'd written the restart loop by first collecting the stopped peers into a map. Make that change in `internal/sim/sim.go`:

<!-- edit: internal/sim/sim.go -->
~~~go
		for id := 1; id <= cfg.Nodes; id++ { // stopped peers come back
			if c.Nodes[id] == nil && rng.Intn(4) == 0 {
				c.Restart(id)
			}
		}
~~~
~~~go
		stopped := map[int]bool{}
		for id := 1; id <= cfg.Nodes; id++ {
			if c.Nodes[id] == nil {
				stopped[id] = true
			}
		}
		for id := range stopped { // stopped peers come back
			if rng.Intn(4) == 0 {
				c.Restart(id)
			}
		}
~~~

It looks harmless: the same peers, the same one-in-four chance. Compare seed 7 with the trace you saved before the change:

~~~bash
go run ./cmd/sim -seed 7 -trace > again.txt; cmp seed7.txt again.txt; diff seed7.txt again.txt | head -6
~~~

~~~text
seed7.txt again.txt differ: byte 13842, line 324
324c324
< t=521  restart 2 from disk: term=23 vote=2 entries=8
---
> t=521  restart 3 from disk: term=22 vote=1 entries=1
327c327,328
< t=536  restart 3 from disk: term=22 vote=1 entries=1
~~~

`cmp` reports the first byte that differs, and `diff` shows the lines around it. At tick 521, two peers were down. One run asked about peer 2 first, the other about peer 3, so each random number went to a different peer. From then on, the two runs are different schedules.

Is that just seed 7? A shell loop runs ten seeds twice each and reports the ones whose runs differ. `seq 1 10` prints the numbers 1 to 10, and `cmp -s` compares silently, setting only its exit status:

~~~bash
for s in $(seq 1 10); do go run ./cmd/sim -seed $s -trace > a.txt; go run ./cmd/sim -seed $s -trace > b.txt; cmp -s a.txt b.txt || echo "seed $s: two runs differ"; done
~~~

~~~text
seed 1: two runs differ
seed 3: two runs differ
seed 5: two runs differ
seed 6: two runs differ
seed 7: two runs differ
seed 8: two runs differ
seed 9: two runs differ
seed 10: two runs differ
~~~

<!-- run: differ=0; for s in $(seq 1 10); do go run ./cmd/sim -seed $s -trace > a.txt; go run ./cmd/sim -seed $s -trace > b.txt; cmp -s a.txt b.txt || differ=$((differ+1)); done; test $differ -gt 0 -->

Eight of ten. Your list will differ from this one, because the leak is random. Now the part that makes leaks dangerous. Run the search:

~~~bash
go run ./cmd/sim -seeds 2000
~~~

~~~text
searched 2000 seeds in 3.346s: no violation
~~~

No violation, and nothing to warn you. A leak doesn't make runs fail. It makes failures *unrepeatable*: one day a seed fails, and when you replay it to find out why, it passes. Undo the change. Put the loop back as it was in step 2:

<!-- edit: internal/sim/sim.go -->
~~~go
		stopped := map[int]bool{}
		for id := 1; id <= cfg.Nodes; id++ {
			if c.Nodes[id] == nil {
				stopped[id] = true
			}
		}
		for id := range stopped { // stopped peers come back
			if rng.Intn(4) == 0 {
				c.Restart(id)
			}
		}
~~~
~~~go
		for id := 1; id <= cfg.Nodes; id++ { // stopped peers come back
			if c.Nodes[id] == nil && rng.Intn(4) == 0 {
				c.Restart(id)
			}
		}
~~~

The same loop now finds no differences:

~~~bash
for s in $(seq 1 10); do go run ./cmd/sim -seed $s -trace > a.txt; go run ./cmd/sim -seed $s -trace > b.txt; cmp -s a.txt b.txt || echo "seed $s: two runs differ"; done; echo "loop finished"
~~~

~~~text
loop finished
~~~

<!-- run: for s in $(seq 1 10); do go run ./cmd/sim -seed $s -trace > a.txt; go run ./cmd/sim -seed $s -trace > b.txt; cmp -s a.txt b.txt || exit 1; done -->

This check covers the code under test as well as the simulator. The Raft node keeps its votes in a map. If it ever ranged over that map to decide what to send, the traces would differ here too.

### Step 4 — Plant the mistake, then give the simulator a way to see it

Add a switch to the cluster, `ReplyBeforeSave`, that makes the driver send a peer's messages first and save its state second. That's the mistake this lesson set out to find. Lesson 06 planted a double vote behind a constant for the same reason: a check you've never seen fail might not be checking anything.

Then add a crash point. The cluster asks a function whether this peer crashes *now*, between its two I/O actions. Ask only when the flush has both something to save and something to send. Otherwise the order of the two doesn't matter.

Give the search two matching options: `CrashPoints`, on by default in the command, and `ReplyBeforeSave`, off by default. Draw each run's crash rate from the run's generator, so it's part of the seed too.

<details>
<summary>Hint 1</summary>

With the correct order, a crash after saving and before sending loses the messages. Raft already handles lost messages. With the planted order, a crash after sending and before saving loses the *state*, but the replies are already on their way.

</details>

<details>
<summary>Hint 2</summary>

A crash point is a decision, so it must come from the seed. Give the cluster a `func(id int) bool`, and let the search build it as a closure over the run's random generator.

</details>

<details>
<summary>Hint 3</summary>

When the crash point fires, crash the peer and return from `flush` straight away. The role, leader and apply checks belong to a peer that's still running.

</details>

<details>
<summary>Implementation</summary>

For an existing file, the old fragment comes first and its replacement follows.

In `internal/cluster/cluster.go`, add the two fields:

<!-- edit: internal/cluster/cluster.go -->
~~~go
	// Trace, when set, receives one line for each event.
	Trace func(line string)
}
~~~
~~~go
	// Trace, when set, receives one line for each event.
	Trace func(line string)
	// CrashPoint, when set, is asked whenever a peer has both something
	// to save and something to send. Returning true crashes the peer
	// between the two.
	CrashPoint func(id int) bool
	// ReplyBeforeSave is a deliberate driver mistake: it sends a peer's
	// messages before saving its state.
	ReplyBeforeSave bool
}
~~~

Then put the crash point between the two actions in `flush`:

<!-- edit: internal/cluster/cluster.go -->
~~~go
	ready := node.Take()
	c.save(id, ready.Save)
	c.send(ready.Messages)
~~~
~~~go
	ready := node.Take()
	between := !ready.Save.Empty() && len(ready.Messages) > 0 &&
		c.CrashPoint != nil && c.CrashPoint(id)
	if c.ReplyBeforeSave {
		c.send(ready.Messages)
		if between {
			c.tracef("crash   %d after sending, before saving", id)
			c.Crash(id)
			return
		}
		c.save(id, ready.Save)
	} else {
		c.save(id, ready.Save)
		if between {
			c.tracef("crash   %d after saving, before sending", id)
			c.Crash(id)
			return
		}
		c.send(ready.Messages)
	}
~~~

In `internal/sim/sim.go`, add the options:

<!-- edit: internal/sim/sim.go -->
~~~go
	Nodes, Steps int
~~~
~~~go
	Nodes, Steps int
	// CrashPoints lets a peer crash between saving and sending.
	CrashPoints bool
	// ReplyBeforeSave plants the driver mistake the search should find.
	ReplyBeforeSave bool
~~~

and pass them to the cluster:

<!-- edit: internal/sim/sim.go -->
~~~go
	c.Trace = cfg.Trace
~~~
~~~go
	c.Trace, c.ReplyBeforeSave = cfg.Trace, cfg.ReplyBeforeSave
	crashRate := rng.Intn(20) // per thousand chances
	if cfg.CrashPoints {
		c.CrashPoint = func(int) bool { return rng.Intn(1000) < crashRate }
	}
~~~

In `cmd/sim/main.go`, add the two flags:

<!-- edit: cmd/sim/main.go -->
~~~go
	flag.IntVar(&cfg.Steps, "steps", 200, "schedule steps per seed")
~~~
~~~go
	flag.IntVar(&cfg.Steps, "steps", 200, "schedule steps per seed")
	flag.BoolVar(&cfg.CrashPoints, "crash-points", true, "let a peer crash between saving and sending")
	flag.BoolVar(&cfg.ReplyBeforeSave, "reply-before-save", false, "plant the driver mistake: send before saving")
~~~

</details>

The crash rate is drawn first, so the same seed number now gives a different schedule from step 2. That's expected: compare seeds only within one version of the simulator.

Check the build and the existing tests:

~~~bash
go vet ./... && go test -count=1 ./internal/cluster
~~~

~~~text
ok  	switchyard/metad/internal/cluster	0.316s
~~~

<!-- run: go vet ./... && go test -count=1 ./internal/cluster -->

First, plant the mistake but keep the old fault model, where crashes only land between steps. Search ten times as many seeds as before:

~~~bash
go run ./cmd/sim -seeds 20000 -reply-before-save -crash-points=false
~~~

~~~text
searched 20000 seeds in 25.841s: no violation
~~~

<!-- run: go run ./cmd/sim -seeds 2000 -reply-before-save -crash-points=false -->

Twenty thousand schedules, every one with the mistake in it, and not one violation. The search isn't weak. It just can't produce the failure. A crash in the schedule happens between flushes, and by then the driver has finished saving, so the planted order and the correct order end up in the same state.

Now let crashes land between the two actions:

~~~bash
go run ./cmd/sim -seeds 20000 -reply-before-save
~~~

~~~text
seed 10 failed at tick 309: different commands applied at index 10
found after 10 seeds (16ms)
exit status 1
~~~

<!-- run: ! go run ./cmd/sim -seeds 2000 -reply-before-save -->

Found after ten seeds, in 16 milliseconds. The last line, `exit status 1`, comes from `go run`: it's reporting that the program exited with status 1, as you made it do on a failure.

A fault model that's strong enough must not invent failures in correct code. Run the reference, crash points on, over the same 20,000 seeds:

~~~bash
go run ./cmd/sim -seeds 20000
~~~

~~~text
searched 20000 seeds in 24.388s: no violation
~~~

<!-- run: go run ./cmd/sim -seeds 2000 -->

Crashing after saving and before sending only loses messages, and Raft is built to survive that.

### Step 5 — Find the shortest failing run and read it

Seed 10 fails at tick 309. Other seeds may fail sooner, and a shorter run is a shorter story to read. Keep searching after each failure with `-all`, and save the list:

~~~bash
go run ./cmd/sim -seeds 20000 -reply-before-save -all > failures.txt; tail -1 failures.txt
~~~

~~~text
exit status 1
689 of 20000 seeds failed (24.04s)
~~~

<!-- run: go run ./cmd/sim -seeds 20000 -reply-before-save -all > failures.txt; test "$(tail -1 failures.txt)" != "" && grep -q '^689 of 20000 seeds failed' failures.txt -->

`exit status 1` comes first this time. `go run` writes it to standard error, which you didn't redirect, so it reaches the terminal straight away. The list went into the file.

689 of 20,000 runs failed, about one in 29. Sort them by the tick they failed at. In each line, the sixth space-separated field is the tick, like `95:`. `sort -k6 -n` sorts on that field as a number, ignoring the colon:

~~~bash
grep '^seed' failures.txt | sort -k6 -n | head -3
~~~

~~~text
seed 17218 failed at tick 95: different commands applied at index 2
seed 17357 failed at tick 99: different commands applied at index 4
seed 9560 failed at tick 99: different commands applied at index 3
~~~

There are two kinds of failure in the list:

~~~bash
grep -c 'different commands' failures.txt; grep -c 'elected both' failures.txt
~~~

~~~text
671
18
~~~

The first command counts the runs where two peers applied different commands at one index. The second counts runs where two peers led the same term. One mistake, two symptoms: a lost log entry, and a lost vote.

Trace the shortest run, seed 17218:

~~~bash
go run ./cmd/sim -seed 17218 -reply-before-save -trace > trace.txt; wc -l trace.txt; tail -1 trace.txt
~~~

~~~text
exit status 1
117 trace.txt
seed 17218 failed at tick 95: different commands applied at index 2
~~~

117 lines: 116 events and the verdict. Start with the faults and role changes, to get the shape of the story:

~~~bash
grep -E 'down|restart|isolate|role|crash' trace.txt
~~~

~~~text
t=13   role    3 follower -> candidate term=1
t=15   role    3 candidate -> leader term=1
t=60   isolate 1 true
t=66   isolate 1 true
t=70   down    1
t=70   restart 1 from disk: term=1 vote=3 entries=1
t=71   crash   2 after sending, before saving
t=71   down    2
t=72   down    3
t=85   restart 2 from disk: term=1 vote=3 entries=1
t=87   restart 3 from disk: term=1 vote=3 entries=4
t=89   isolate 2 false
t=91   role    1 follower -> candidate term=2
t=93   role    1 candidate -> leader term=2
~~~

Peer 3 leads term 1. From tick 60, peer 1 is cut off. At tick 71, peer 2 crashes after sending, before saving. At tick 72 the schedule crashes peer 3 too. After everyone restarts, peer 1 wins term 2. Now zoom in on ticks 70 to 72:

~~~bash
grep -E '^t=(70|71|72) ' trace.txt
~~~

~~~text
t=70   deliver 2->3 term=1 append_reply ok=true match=1
t=70   down    1
t=70   restart 1 from disk: term=1 vote=3 entries=1
t=70   propose 3 index=2 term=1 put k=s4-n3
t=70   save    3 entries 2..2
t=70   propose 3 index=3 term=1 put k=s5-n3
t=70   save    3 entries 3..3
t=71   deliver 3->2 term=1 append prev=1 entries=1 commit=1
t=71   crash   2 after sending, before saving
t=71   down    2
t=71   propose 3 index=4 term=1 put k=s6-n3
t=71   save    3 entries 4..4
t=72   deliver 2->3 term=1 append_reply ok=true match=2
t=72   apply   3 index=2 term=1 put k=s4-n3
t=72   down    3
~~~

At tick 70, leader 3 accepts a write and saves it as entry 2. At tick 71 the entry reaches peer 2. With the planted order, peer 2 sends `ok=true match=2` first, then crashes before saving entry 2. At tick 72 the leader receives that reply. It has entry 2, and so (it believes) does peer 2: two out of three. So it commits entry 2 and applies `put k=s4-n3`. A client would now be told its write succeeded.

What did peer 2 actually keep? Every save it made, and what its disk held on restart:

~~~bash
grep -E ' 2 (entries|term)|restart 2' trace.txt
~~~

~~~text
t=14   save    2 term=1 vote=3
t=16   save    2 entries 1..1
t=85   restart 2 from disk: term=1 vote=3 entries=1
t=92   save    2 term=2 vote=1
t=94   save    2 entries 2..2
~~~

It restarted with one entry. Entry 2 was acknowledged but never saved. Now the end of the run:

~~~bash
grep -E '^t=9[0-5] ' trace.txt
~~~

~~~text
t=91   save    1 term=2 vote=1
t=91   role    1 follower -> candidate term=2
t=92   deliver 1->2 term=2 vote
t=92   save    2 term=2 vote=1
t=93   deliver 2->1 term=2 vote_reply granted=true
t=93   save    1 entries 2..2
t=93   role    1 candidate -> leader term=2
t=94   deliver 1->2 term=2 append prev=1 entries=1 commit=0
t=94   save    2 entries 2..2
t=95   deliver 2->1 term=2 append_reply ok=true match=2
t=95   apply   1 index=1 term=1 no-op
t=95   apply   1 index=2 term=2 no-op
~~~

Peer 1 has been cut off since tick 60, so it never had entry 2. At tick 89 the schedule reconnects peer 2, which also unblocks the link between peers 1 and 2. Peer 1 is still cut off from peer 3, the only peer that holds entry 2. Peer 1 times out and asks peer 2 for a vote. Its log is as long as peer 2's, so peer 2 grants it. Peer 1 becomes leader of term 2 and writes its no-op at index 2. Peer 2 saves it, so two of three peers hold it, and peer 1 commits and applies it.

Index 2 now holds `put k=s4-n3` on peer 3 and a no-op on peer 1. The cluster's check fires, and the run ends at tick 95. The write a client was told had succeeded is gone.

Try the other kind yourself. Seed 2313 fails with `term 5 elected both 3 and 2`. Trace it and find the moment one peer votes twice in term 5.

<details>
<summary>Where to look</summary>

`grep -E 'crash|restart 1|save +1 term' trace2313.txt`, then `grep '^t=147 '` for the moment it happens. Peer 1 sends a vote in term 5, then crashes before saving it, so it restarts still in term 4 with its old vote. Later in term 5 it votes again, for the other candidate.

</details>

### Step 6 — Keep the search as tests

A search you remember to run by hand is a search that stops being run. Turn what you just showed into tests:

- The same seed gives the same events twice. That's the determinism check from step 3.
- The reference survives 300 seeds with crash points.
- The search still finds the planted mistake. That's the control: if a later change to the simulator made it blind, this test fails.

<details>
<summary>Hint 1</summary>

Collect a trace into a slice with a closure, `func(line string) { lines = append(lines, line) }`, and compare two slices with `slices.Equal`.

</details>

<details>
<summary>Hint 2</summary>

Keep the seed counts small enough for `go test -race`. The race detector slows the simulator down, and the whole suite runs it.

</details>

<details>
<summary>Implementation</summary>

Create `internal/sim/sim_test.go`.

<!-- file: internal/sim/sim_test.go -->
~~~go
package sim

import (
	"slices"
	"testing"
)

func record(seed int64, cfg Config) ([]string, *Failure) {
	var lines []string
	cfg.Trace = func(line string) { lines = append(lines, line) }
	return lines, Run(seed, cfg)
}

func TestSameSeedSameEvents(t *testing.T) {
	cfg := Config{Nodes: 3, Steps: 200, CrashPoints: true, ReplyBeforeSave: true}
	first, f1 := record(17218, cfg)
	second, f2 := record(17218, cfg)
	if len(first) == 0 || !slices.Equal(first, second) {
		t.Fatalf("seed 17218 gave %d events, then %d different ones", len(first), len(second))
	}
	if f1 == nil || f2 == nil || *f1 != *f2 {
		t.Fatalf("failures differ: %v and %v", f1, f2)
	}
	t.Logf("%d events, identical twice; %v", len(first), f1)
}

func TestReferenceSurvivesTheSearch(t *testing.T) {
	cfg := Config{Nodes: 3, Steps: 200, CrashPoints: true}
	for seed := int64(1); seed <= 300; seed++ {
		if f := Run(seed, cfg); f != nil {
			t.Fatal(f)
		}
	}
	t.Log("300 seeds with crash points: no violation")
}

func TestSearchFindsReplyBeforeSave(t *testing.T) {
	cfg := Config{Nodes: 3, Steps: 200, CrashPoints: true, ReplyBeforeSave: true}
	for seed := int64(1); seed <= 300; seed++ {
		if f := Run(seed, cfg); f != nil {
			t.Logf("found: %v", f)
			return
		}
	}
	t.Fatal("300 seeds missed a driver that replies before saving")
}
~~~

</details>

~~~bash
go test -race -count=1 -v ./internal/sim
~~~

~~~text
=== RUN   TestSameSeedSameEvents
    sim_test.go:24: 116 events, identical twice; seed 17218 failed at tick 95: different commands applied at index 2
--- PASS: TestSameSeedSameEvents (0.00s)
=== RUN   TestReferenceSurvivesTheSearch
    sim_test.go:34: 300 seeds with crash points: no violation
--- PASS: TestReferenceSurvivesTheSearch (1.93s)
=== RUN   TestSearchFindsReplyBeforeSave
    sim_test.go:41: found: seed 10 failed at tick 309: different commands applied at index 10
--- PASS: TestSearchFindsReplyBeforeSave (0.06s)
PASS
ok  	switchyard/metad/internal/sim	3.017s
~~~

<!-- run: go test -race -count=1 ./internal/sim -->

The simulator runs in one goroutine, so `-race` has nothing to report. If someone added a goroutine to it, the race detector would be the first to say so.

### Step 7 — See where the search runs out

The search found the driver mistake in ten seeds. That doesn't make it a proof. Here's a real Raft bug it finds far less easily.

In Raft, a leader may only commit an entry from its *own* term by counting replicas. Older entries become committed when a newer entry after them does. The Raft paper's Figure 8 shows why. An old entry can sit on a majority of peers and still be overwritten by a later leader that never had it. Your `tryCommit` enforces the rule with one condition. Remove it in `internal/raft/commit.go`:

<!-- edit: internal/raft/commit.go -->
~~~go
	if index <= n.commit || n.at(index).Term != n.term {
~~~
~~~go
	if index <= n.commit {
~~~

The unit test written for this exact scenario fails:

~~~bash
go test -count=1 ./internal/raft
~~~

~~~text
--- FAIL: TestFigureEight (0.00s)
    commit_test.go:21: old term-2 entry applied before a current-term majority: [{Index:2 Entry:{Term:2 Command:{Op:put Key:route Value:old Client: Epoch:0 Sequence:0 Expect: Owner: At:0 TTL:0 Token:0}}}]
FAIL
FAIL	switchyard/metad/internal/raft	0.006s
FAIL
~~~

<!-- run: ! go test -count=1 ./internal/raft -->

Every cluster test still passes, including the 1,200-restart crash storm:

~~~bash
go test -count=1 ./internal/cluster
~~~

~~~text
ok  	switchyard/metad/internal/cluster	0.292s
~~~

<!-- run: go test -count=1 ./internal/cluster -->

And the search, as you've been running it:

~~~bash
go run ./cmd/sim -seeds 20000
~~~

~~~text
searched 20000 seeds in 26.797s: no violation
~~~

Nothing in 20,000 seeds. Make each run five times longer:

~~~bash
go run ./cmd/sim -seeds 20000 -steps 1000
~~~

~~~text
seed 3340 failed at tick 1001: different commands applied at index 20
found after 3340 seeds (24.373s)
exit status 1
~~~

<!-- run: ! go run ./cmd/sim -seed 3340 -steps 1000 -->

Found, at seed 3,340. If you search all 20,000 long runs with `-all`, which takes about two and a half minutes, 8 of them fail. That's 0.04 percent, against 3.4 percent for the driver mistake. Look at how seed 3340 breaks:

~~~bash
go run ./cmd/sim -seed 3340 -steps 1000 -trace > fig8.txt; tail -1 fig8.txt; grep -E '^t=830 ' fig8.txt | grep -E 'match=30|index=30 |leader'; grep -E 'apply +[0-9] index=20 ' fig8.txt
~~~

~~~text
exit status 1
seed 3340 failed at tick 1001: different commands applied at index 20
t=830  deliver 2->3 term=32 append_reply ok=true match=30
t=830  apply   3 index=30 term=13 put k=s82-n3
t=830  deliver 2->3 term=32 append_reply ok=true match=30
t=830  role    3 leader -> follower term=33
t=830  apply   3 index=20 term=7 no-op
t=1001 apply   1 index=20 term=28 no-op
~~~

At tick 830, leader 3 is in term 32. Peer 2 replies `match=30`, and entry 30 is from term 13. Without the guard, two copies are enough, so the leader commits everything up to index 30, entries from old terms included. Index 20 holds a term-7 no-op. A later leader never had those entries, and at tick 1001 peer 1 applies a term-28 no-op at index 20.

Why is this so rare? Two things in your Raft hide the bug. A new leader writes a no-op in its own term as soon as it wins. And `replicate` sends up to 16 entries in one message. A follower that's catching up usually receives the old entries and the new no-op together, so its reply already counts as a current-term match. The bug only shows when a follower is more than 16 entries behind, so that a reply stops on an old entry. Short runs rarely build logs that long.

Three things to take from this:

- **A search finds what its schedules reach.** Longer runs build longer logs. A different mix of faults reaches different states.
- **No violation in N seeds is evidence, not proof.** Report it the way the search printed it: how many seeds, how long each run, which faults.
- **Once a search finds a bug, pin it with a test.** `TestFigureEight` builds the exact state by hand and fails in milliseconds every time. TLA+ goes further: it checks every state of a small model.

Put the guard back:

<!-- edit: internal/raft/commit.go -->
~~~go
	if index <= n.commit {
~~~
~~~go
	if index <= n.commit || n.at(index).Term != n.term {
~~~

~~~bash
go test -count=1 ./internal/raft ./internal/cluster ./internal/sim
~~~

~~~text
ok  	switchyard/metad/internal/raft	0.005s
ok  	switchyard/metad/internal/cluster	0.232s
ok  	switchyard/metad/internal/sim	0.418s
~~~

<!-- run: go test -count=1 ./internal/raft ./internal/cluster ./internal/sim -->

The traces and lists you saved are scratch files. Remove them:

~~~bash
rm -f seed7.txt again.txt a.txt b.txt failures.txt trace.txt trace2313.txt fig8.txt
~~~

<!-- run: rm -f seed7.txt again.txt a.txt b.txt failures.txt trace.txt trace2313.txt fig8.txt -->

## Check it

Run the whole suite, then the gate's simulation check:

~~~bash
test -z "$(gofmt -l cmd internal)" && go vet ./... && go test -race -count=1 ./...
bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/02-consensus-in-depth/gate/run.sh" "$PWD" sim
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/storage-engines/02-consensus-in-depth/gate/run.sh" "$PWD" sim -->

The gate builds your explorer and searches 2,000 seeds of the reference. It searches again with the planted mistake and requires a failure. Then it replays the first failing seed twice with tracing on and requires identical traces. Its last lines should read:

~~~text
searched 2000 seeds in 3.294s: no violation
seed 10 failed at tick 309: different commands applied at index 10
found after 10 seeds (22ms)
seed 10 replayed identically: 365 lines
~~~

## If it goes wrong

| Symptom | Check |
|---|---|
| Your seed numbers or counts differ from the lesson's | Every random draw must happen in the same order as the lesson's code. One extra `rng.Intn` call, or two draws swapped, shifts every decision after it. Compare `sim.go` line by line with the implementation drawer. |
| Two runs of the same seed differ | Something is a hidden input: a `range` over a map, `time.Now`, a goroutine, or a generator not seeded from the run's seed. Diff the two traces. The first differing line shows the tick where the runs split. |
| `go run` piped into `head` prints `signal: broken pipe` | `head` stopped reading after its lines and closed the pipe, and `go run` reports the signal that ended the program. Nothing is wrong. Write the trace to a file first, as the lesson does. |
| The planted mistake isn't found | `-crash-points` must default to `true`, and `flush` must ask the crash point only when there's both a save and a send. With `-reply-before-save`, check that `send` really runs before `save`. |
| The reference fails a search | Read the failing seed's trace. Check that the Figure 8 guard is back in `tryCommit` and that `flush` saves before it sends when `ReplyBeforeSave` is false. |
| `TestSearchFindsReplyBeforeSave` fails after you change the schedule | The search lost its reach. Changing the roll thresholds or the crash rate changes which states it visits. Search more seeds by hand to see whether the mistake is still found, and how fast. |
