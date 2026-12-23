# 06 Rebook stranded passengers with min-cost flow

> Storage engines track: Reservations and inventory · Time: ~6 h · Builds on: 05

## The problem

A storm holds flights into London for two hours. Hundreds of passengers land too late for their connections. Each of them needs a seat on a later flight to the same destination, and the later flights are already partly sold. Some passengers can take any of several flights, others only one, and a few have no option at all within a day.

The obvious approach is to go through the passengers in booking order and give each one the earliest flight that still has room. It's fast and it sounds fair. It's also wrong in a way that strands people: when someone with plenty of options takes the only seat that someone else could have used, the second passenger is left with nothing, though a different choice would have seated both.

This is an **assignment problem**: passengers to flights, each flight with limited room, each choice with a cost. For this shape of problem there's an algorithm that finds the cheapest assignment exactly, **min-cost flow**. This lesson builds it on the shortest-path algorithm you already know, proves it against brute force, and watches it undo a bad choice partway through.

## The mental model

Turn the problem into pipes. Passengers flow from a **source**, through their order and a flight, into a **sink**. Every arc has a **capacity** (how many may pass) and a **cost** (per passenger):

~~~text
                     ┌──▶ F1 (2 spare) ──┐
 source ──▶ order A ─┤                   │
   │   (2)           └──▶ F2 (2 spare) ──┼──▶ sink
   │                                     │
   └────▶ order B ──────▶ F1             │
         (2)    └─────── no seat ────────┘   (a big cost)
~~~

| Arc | Capacity | Cost per passenger |
|---|---|---|
| source → order | its passengers | 0 |
| order → flight | its passengers | minutes late at the destination, weighted by class |
| order → sink ("no seat") | its passengers | a penalty bigger than any delay |
| flight → sink | the flight's spare seats under its booking limit | 0 |

Send every passenger from source to sink at the least total cost, and the flow on the order → flight arcs is the rebooking plan. The "no seat" arc means every passenger always has *somewhere* to go, so the solver never gets stuck. It just pays the penalty when it must.

The algorithm, **successive shortest paths**, repeats one move: find the cheapest path from source to sink that still has room, push as many passengers along it as it can take, and update the room. The key idea is the **residual graph**. When you push flow along an arc, you also add room on a **reverse arc**, at the negative cost. A later path may follow that reverse arc, which means *taking flow back*: undoing part of an earlier choice and getting its cost refunded.

| Term | Meaning here |
|---|---|
| **Capacity** | How many passengers an arc can still carry |
| **Residual graph** | The arcs with room left, including reverse arcs created by earlier pushes |
| **Reverse arc** | Room to undo flow already sent, at the negative of its cost |
| **Augmenting path** | A source-to-sink path in the residual graph. Pushing along it is one step of the algorithm |
| **Bellman-Ford** | A shortest-path algorithm that copes with negative arc costs. Reverse arcs have them |

## The pattern

**Model the choice as a network, solve it exactly, and check the answer independently.** The solver is about a hundred lines, and a subtle bug in it would produce plans that look fine. So the plan goes through a checker that knows nothing about flows (every passenger placed once, every flight a real option, no flight past its spare seats), and the solver's cost is compared with brute force on small problems where brute force can try everything.

## Build it

### Step 1: Work the small case by hand

Two orders are stranded at LHR on their way to Lagos, two passengers each, both in `Q`. There are two later flights:

| Flight | Departs | Arrives | Spare seats |
|---|---|---|---|
| F1 | 20:00 | 02:30 next day | 2 |
| F2 | 20:00 next day | 02:30 the day after | 2 |

Order A booked first. It's ready to board at 20:00, its passengers were due in Lagos at 20:00, and it may take any flight leaving within 24 hours of being ready, so both F1 and F2. Order B is ready at 18:20 and was due at 18:20. F2 leaves 25 hours 40 minutes after B is ready, outside its 24 hours, so B can only take F1.

Do what the obvious approach does: A first, earliest arrival. What happens to B? Then find the assignment that seats everyone.

<details>
<summary>Hint</summary>

A takes F1 and fills it, so B has nowhere to go. The better plan puts B on F1 and A on F2. A arrives a day later than it would have on F1, but nobody is left without a seat.

</details>

### Step 2: Build the flow network

Create `trips/internal/rebook/flow.go`:

<!-- file: trips/internal/rebook/flow.go -->
~~~go
// Package rebook moves passengers who missed a connection onto later
// flights, as cheaply as possible, without going over any flight's limit.
package rebook

import "math"

const inf = math.MaxInt / 4

// edge is one direction of an arc. Every arc is stored with its reverse,
// which starts with no capacity: pushing flow forward gives the reverse room,
// so a later path can take that flow back.
type edge struct {
	to, rev   int
	cap, cost int
}

// Network is a flow network with costs.
type Network struct {
	adj   [][]edge
	Names []string
}

func NewNetwork() *Network { return &Network{} }

func (n *Network) Node(name string) int {
	n.adj = append(n.adj, nil)
	n.Names = append(n.Names, name)
	return len(n.adj) - 1
}

// Arc adds an arc from u to v carrying up to cap units at cost each. It
// returns a handle for Flow.
func (n *Network) Arc(u, v, cap, cost int) [2]int {
	n.adj[u] = append(n.adj[u], edge{to: v, rev: len(n.adj[v]), cap: cap, cost: cost})
	n.adj[v] = append(n.adj[v], edge{to: u, rev: len(n.adj[u]) - 1, cap: 0, cost: -cost})
	return [2]int{u, len(n.adj[u]) - 1}
}

// Flow is how much the arc behind handle carries: the room on its reverse.
func (n *Network) Flow(handle [2]int) int {
	e := n.adj[handle[0]][handle[1]]
	return n.adj[e.to][e.rev].cap
}

// Result says what the solver did.
type Result struct {
	Flow, Cost int
	Paths      int // augmenting paths
}

// MinCostFlow sends up to limit units from s to t at the least total cost,
// by successive shortest paths: find the cheapest path that still has room,
// push as much as it takes, repeat. trace, if set, sees every path.
func (n *Network) MinCostFlow(s, t, limit int, trace func(path []int, push, cost int)) Result {
	var r Result
	for r.Flow < limit {
		dist, prev := n.bellmanFord(s)
		if dist[t] >= inf {
			break // nothing more can reach t
		}
		push := limit - r.Flow
		var path []int
		for v := t; v != s; v = prev[v][0] {
			e := n.adj[prev[v][0]][prev[v][1]]
			push = min(push, e.cap)
			path = append([]int{v}, path...)
		}
		path = append([]int{s}, path...)
		cost := 0
		for v := t; v != s; v = prev[v][0] {
			e := &n.adj[prev[v][0]][prev[v][1]]
			e.cap -= push
			n.adj[v][e.rev].cap += push
			cost += e.cost
		}
		if trace != nil {
			trace(path, push, cost)
		}
		r.Flow += push
		r.Cost += push * cost
		r.Paths++
	}
	return r
}

// bellmanFord relaxes every arc until nothing changes. It handles the
// negative costs on reverse arcs, at O(nodes × arcs) per path.
func (n *Network) bellmanFord(s int) ([]int, [][2]int) {
	dist := make([]int, len(n.adj))
	prev := make([][2]int, len(n.adj))
	for v := range dist {
		dist[v] = inf
	}
	dist[s] = 0
	for range len(n.adj) {
		changed := false
		for u := range n.adj {
			if dist[u] >= inf {
				continue
			}
			for i, e := range n.adj[u] {
				if e.cap > 0 && dist[u]+e.cost < dist[e.to] {
					dist[e.to] = dist[u] + e.cost
					prev[e.to] = [2]int{u, i}
					changed = true
				}
			}
		}
		if !changed {
			break
		}
	}
	return dist, prev
}
~~~

- `Arc` stores **two** edges: the forward one with the capacity you asked for, and a reverse one with no capacity and the negative cost. Each knows the other's index (`rev`), so pushing flow can update both in constant time. The returned handle lets you ask later how much flowed.
- `Flow` reads the flow on an arc as the room on its reverse. Pushing n forward added n to the reverse, so there's no separate counter to keep in step.
- `MinCostFlow` is successive shortest paths. Each round, Bellman-Ford finds the cheapest path with room. If nothing reaches the sink, it stops. Otherwise it walks the path back from the sink through `prev` to find the bottleneck, the smallest capacity on it, then walks it again to subtract that from each forward edge and add it to each reverse edge. The total cost goes up by `push × cost of the path`.
- `bellmanFord` relaxes every arc with room, again and again, until a full pass changes nothing. Unlike Dijkstra, it's correct with negative costs, and the reverse arcs have them. A pass costs O(arcs), and it needs at most one pass per node, often far fewer.

Why does this give the cheapest flow? Because each round pushes along the cheapest path available, the residual graph never contains a cycle with negative total cost, and a flow with no negative cycle in its residual graph is the cheapest flow of its size. Here the size is always every passenger, because the "no seat" arcs guarantee a way to the sink.

### Step 3: Describe the rebooking problem

Create `trips/internal/rebook/rebook.go`:

<!-- file: trips/internal/rebook/rebook.go -->
~~~go
package rebook

import (
	"fmt"

	"switchyard/trips/internal/schedule"
)

// Group is one order's passengers, stranded at a hub after missing their
// connection.
type Group struct {
	Order      string
	Pax        int
	Class      int    // 0..3 for Y, M, B, Q
	At, To     string // where they are, where they're going
	Ready      int    // earliest they can board: late arrival plus the MCT
	PlannedArr int    // when they should have reached To
}

type Problem struct {
	Flights []schedule.Flight
	Spare   map[int]int // flight index -> seats left under its booking limit
	Groups  []Group
	Horizon int // consider flights leaving up to this long after Ready
}

// Move puts Pax passengers of a group on a flight, or leaves them
// unrebooked when Flight is -1.
type Move struct {
	Group, Flight, Pax int
}

type Plan struct {
	Moves    []Move
	Cost     int
	Unserved int // passengers with no seat
}

// weight makes a minute of delay cost more in the dearer classes.
var weight = [4]int{3, 2, 1, 1}

// penalty is the cost of leaving a passenger without a seat: worse than any
// delay inside the horizon.
func (p *Problem) penalty(g Group) int { return (p.Horizon + 1440) * weight[g.Class] }

// Options lists the flights that can carry group g: from the hub straight to
// its destination, after it's ready, inside the horizon.
func (p *Problem) Options(g Group) []int {
	var out []int
	for i, f := range p.Flights {
		if f.From == g.At && f.To == g.To && f.Dep >= g.Ready && f.Dep <= g.Ready+p.Horizon && p.Spare[i] > 0 {
			out = append(out, i)
		}
	}
	return out
}

func (p *Problem) cost(g Group, flight int) int {
	if flight < 0 {
		return p.penalty(g)
	}
	return max(0, p.Flights[flight].Arr-g.PlannedArr) * weight[g.Class]
}

// Solve builds the network and runs min-cost flow over it:
//
//	source -> group      room: its passengers
//	group  -> flight     room: its passengers, cost: weighted delay
//	group  -> sink       room: its passengers, cost: the penalty (no seat)
//	flight -> sink       room: the flight's spare seats
func (p *Problem) Solve(trace func(string)) (Plan, Result) {
	n := NewNetwork()
	src, sink := n.Node("source"), n.Node("sink")
	flightNode := map[int]int{}
	type arc struct {
		group, flight int
		handle        [2]int
	}
	var arcs []arc
	total := 0
	for gi, g := range p.Groups {
		total += g.Pax
		gn := n.Node(fmt.Sprintf("%s(%d)", g.Order, g.Pax))
		n.Arc(src, gn, g.Pax, 0)
		for _, f := range p.Options(g) {
			fn, ok := flightNode[f]
			if !ok {
				fn = n.Node(fmt.Sprintf("%s[%d]", p.Flights[f].ID, p.Spare[f]))
				flightNode[f] = fn
				n.Arc(fn, sink, p.Spare[f], 0)
			}
			arcs = append(arcs, arc{gi, f, n.Arc(gn, fn, g.Pax, p.cost(g, f))})
		}
		arcs = append(arcs, arc{gi, -1, n.Arc(gn, sink, g.Pax, p.penalty(g))})
	}
	var show func([]int, int, int)
	if trace != nil {
		show = func(path []int, push, cost int) {
			s := ""
			for i, v := range path {
				if i > 0 {
					s += " -> "
				}
				s += n.Names[v]
			}
			trace(fmt.Sprintf("push %d at %d each: %s", push, cost, s))
		}
	}
	r := n.MinCostFlow(src, sink, total, show)
	var plan Plan
	for _, a := range arcs {
		if f := n.Flow(a.handle); f > 0 {
			plan.Moves = append(plan.Moves, Move{a.group, a.flight, f})
		}
	}
	plan.Cost, plan.Unserved = p.score(plan)
	return plan, r
}

// Greedy takes the groups in order and gives each passenger the earliest
// arrival that still has a seat.
func (p *Problem) Greedy() Plan {
	spare := map[int]int{}
	for f, s := range p.Spare {
		spare[f] = s
	}
	var plan Plan
	for gi, g := range p.Groups {
		left := g.Pax
		for left > 0 {
			best := -1
			for _, f := range p.Options(g) {
				if spare[f] > 0 && (best < 0 || p.Flights[f].Arr < p.Flights[best].Arr) {
					best = f
				}
			}
			take := left
			if best >= 0 {
				take = min(left, spare[best])
				spare[best] -= take
			}
			plan.Moves = append(plan.Moves, Move{gi, best, take})
			left -= take
		}
	}
	plan.Cost, plan.Unserved = p.score(plan)
	return plan
}

func (p *Problem) score(plan Plan) (cost, unserved int) {
	for _, m := range plan.Moves {
		cost += m.Pax * p.cost(p.Groups[m.Group], m.Flight)
		if m.Flight < 0 {
			unserved += m.Pax
		}
	}
	return cost, unserved
}

// Check verifies a plan without trusting the solver: every passenger is
// placed once, every flight used is a real option, and no flight goes past
// its spare seats.
func (p *Problem) Check(plan Plan) error {
	placed := make([]int, len(p.Groups))
	used := map[int]int{}
	for _, m := range plan.Moves {
		g := p.Groups[m.Group]
		placed[m.Group] += m.Pax
		if m.Flight < 0 {
			continue
		}
		f := p.Flights[m.Flight]
		if f.From != g.At || f.To != g.To || f.Dep < g.Ready || f.Dep > g.Ready+p.Horizon {
			return fmt.Errorf("%s can't take %s", g.Order, f.ID)
		}
		used[m.Flight] += m.Pax
	}
	for gi, g := range p.Groups {
		if placed[gi] != g.Pax {
			return fmt.Errorf("%s: %d of %d passengers placed", g.Order, placed[gi], g.Pax)
		}
	}
	for f, n := range used {
		if n > p.Spare[f] {
			return fmt.Errorf("%s: %d rebooked onto %d spare seats", p.Flights[f].ID, n, p.Spare[f])
		}
	}
	if cost, unserved := p.score(plan); cost != plan.Cost || unserved != plan.Unserved {
		return fmt.Errorf("plan says cost %d, %d unserved; it is %d, %d", plan.Cost, plan.Unserved, cost, unserved)
	}
	return nil
}
~~~

- `Group` is one order's stranded passengers: where they are, where they're going, when they're ready (their late arrival plus the MCT), and when they were due.
- `Options` lists the flights a group can take: from the hub straight to its destination, leaving after it's ready and within the horizon, with spare seats.
- `cost` is minutes late at the destination, times a class weight (`Y` 3, `M` 2, `B` and `Q` 1). Weighting by class is a business choice, made here to show that the costs carry policy. The penalty for no seat is `(horizon + one day) × weight`, so leaving someone behind always costs more than any delay the plan could give them.
- `Solve` builds exactly the network from the mental model, runs the solver, and reads the plan off the order → flight and order → sink arcs. Its `trace` callback, if you pass one, gets each augmenting path as text, with node names that show passengers and spare seats.
- `Greedy` is the obvious approach: groups in order, each passenger to the earliest arrival with room.
- `Check` doesn't trust either of them. It recounts every passenger, rechecks every flight against the group's options, totals each flight's seats against its spare, and recomputes the cost.

### Step 4: Watch flow take back a choice

Create `trips/internal/rebook/rebook_test.go` with the case from Step 1:

<!-- file: trips/internal/rebook/rebook_test.go -->
~~~go
package rebook

import (
	"fmt"
	"testing"

	"switchyard/trips/internal/schedule"
)

// Two orders stranded at LHR on their way to LOS. A arrived later but
// booked first; it can take either flight. B can only make F1: F2 leaves
// after its 24-hour horizon.
func crafted() *Problem {
	return &Problem{
		Flights: []schedule.Flight{
			{ID: "F1", From: "LHR", To: "LOS", Dep: 1200, Arr: 1590, Seats: 180},
			{ID: "F2", From: "LHR", To: "LOS", Dep: 2640, Arr: 3030, Seats: 180},
		},
		Spare: map[int]int{0: 2, 1: 2},
		Groups: []Group{
			{Order: "A", Pax: 2, Class: 3, At: "LHR", To: "LOS", Ready: 1200, PlannedArr: 1200},
			{Order: "B", Pax: 2, Class: 3, At: "LHR", To: "LOS", Ready: 1100, PlannedArr: 1100},
		},
		Horizon: 1440,
	}
}

func describe(p *Problem, plan Plan) string {
	s := fmt.Sprintf("cost %d, unserved %d:", plan.Cost, plan.Unserved)
	for _, m := range plan.Moves {
		to := "no seat"
		if m.Flight >= 0 {
			to = p.Flights[m.Flight].ID
		}
		s += fmt.Sprintf(" %s x%d -> %s;", p.Groups[m.Group].Order, m.Pax, to)
	}
	return s
}

func TestGreedyStrandsWhatFlowPlaces(t *testing.T) {
	p := crafted()
	greedy := p.Greedy()
	t.Log("greedy: ", describe(p, greedy))
	flow, r := p.Solve(func(line string) { t.Log(line) })
	t.Logf("flow:    %s (%d paths)", describe(p, flow), r.Paths)
	for _, plan := range []Plan{greedy, flow} {
		if err := p.Check(plan); err != nil {
			t.Fatal(err)
		}
	}
	if greedy.Unserved != 2 || flow.Unserved != 0 {
		t.Fatalf("greedy left %d without a seat, flow %d; want 2 and 0", greedy.Unserved, flow.Unserved)
	}
}
~~~

~~~bash
go -C trips test -count=1 -v -run TestGreedyStrands ./internal/rebook
~~~

<!-- run: go -C trips test -count=1 -v -run TestGreedyStrands ./internal/rebook -->

~~~text
=== RUN   TestGreedyStrandsWhatFlowPlaces
    rebook_test.go:43: greedy:  cost 6540, unserved 2: A x2 -> F1; B x2 -> no seat;
    rebook_test.go:44: push 2 at 390 each: source -> A(2) -> F1[2] -> sink
    rebook_test.go:44: push 2 at 1930 each: source -> B(2) -> F1[2] -> A(2) -> F2[2] -> sink
    rebook_test.go:45: flow:    cost 4640, unserved 0: A x2 -> F2; B x2 -> F1; (2 paths)
--- PASS: TestGreedyStrandsWhatFlowPlaces (0.00s)
PASS
ok  	switchyard/trips/internal/rebook	0.006s
~~~

Greedy leaves B's two passengers without a seat, at a penalty of 2,880 each. Now read the solver's two paths, because the second one is the whole idea of this lesson:

1. `source → A → F1 → sink` at 390 each: F1 lands 390 minutes after A was due. It's the cheapest path, and it's exactly greedy's choice.
2. `source → B → F1 → A → F2 → sink` at 1,930 each. F1 is full, but the path goes *into* F1 and then **backwards** along A's arc, from F1 to A. That's the reverse arc pushing A's two passengers back out of F1, so B can have it, and A continues to F2. The cost adds up: B on F1 is 490, taking A off F1 refunds 390, and A on F2 is 1,830. 490 − 390 + 1,830 = 1,930, cheaper than B's penalty of 2,880.

Nobody wrote "move A to make room". It falls out of the reverse arcs. The total is 2 × 390 + 2 × 1,930 = 4,640, against greedy's 6,540, and everyone has a seat.

### Step 5: Prove it against brute force

Small problems can be solved by trying everything. Seat the passengers one at a time, each on every flight with room or on no seat, and keep the cheapest total. Add a brute-force solver and 400 random small problems (up to 4 flights and 3 groups) to `trips/internal/rebook/rebook_test.go`:

<!-- edit: trips/internal/rebook/rebook_test.go -->
~~~go
	"fmt"
	"testing"
~~~

Replace it with:

~~~go
	"fmt"
	"math/rand/v2"
	"testing"
~~~

<!-- edit: trips/internal/rebook/rebook_test.go -->
~~~go
		t.Fatalf("greedy left %d without a seat, flow %d; want 2 and 0", greedy.Unserved, flow.Unserved)
	}
}
~~~

Replace it with:

~~~go
		t.Fatalf("greedy left %d without a seat, flow %d; want 2 and 0", greedy.Unserved, flow.Unserved)
	}
}

// best tries every way to seat the passengers, one at a time.
func best(p *Problem) int {
	spare := map[int]int{}
	for f, s := range p.Spare {
		spare[f] = s
	}
	var pax []int // group index per passenger
	for gi, g := range p.Groups {
		for range g.Pax {
			pax = append(pax, gi)
		}
	}
	var try func(i int) int
	try = func(i int) int {
		if i == len(pax) {
			return 0
		}
		g := p.Groups[pax[i]]
		low := p.penalty(g) + try(i+1)
		for _, f := range p.Options(g) {
			if spare[f] > 0 {
				spare[f]--
				low = min(low, p.cost(g, f)+try(i+1))
				spare[f]++
			}
		}
		return low
	}
	return try(0)
}

func random(rng *rand.Rand) *Problem {
	p := &Problem{Spare: map[int]int{}, Horizon: 600}
	for i := range 1 + rng.IntN(4) {
		dep := 100 + rng.IntN(900)
		p.Flights = append(p.Flights, schedule.Flight{ID: fmt.Sprintf("F%d", i), From: "LHR", To: "LOS", Dep: dep, Arr: dep + 390})
		p.Spare[i] = rng.IntN(4)
	}
	for i := range 1 + rng.IntN(3) {
		ready := rng.IntN(900)
		p.Groups = append(p.Groups, Group{Order: fmt.Sprintf("G%d", i), Pax: 1 + rng.IntN(3), Class: rng.IntN(4),
			At: "LHR", To: "LOS", Ready: ready, PlannedArr: ready + 200})
	}
	return p
}

func TestFlowMatchesBruteForce(t *testing.T) {
	rng := rand.New(rand.NewPCG(3, 4))
	worse := 0
	for i := range 400 {
		p := random(rng)
		want := best(p)
		plan, _ := p.Solve(nil)
		if err := p.Check(plan); err != nil {
			t.Fatalf("problem %d: %v", i, err)
		}
		if plan.Cost != want {
			t.Fatalf("problem %d: cost %d, best is %d\n%s", i, plan.Cost, want, describe(p, plan))
		}
		if p.Greedy().Cost > want {
			worse++
		}
	}
	t.Logf("400 problems: min-cost flow found the best cost every time; greedy cost more on %d", worse)
}
~~~

~~~bash
go -C trips test -count=1 -v -run TestFlowMatchesBruteForce ./internal/rebook
~~~

<!-- run: go -C trips test -count=1 -v -run TestFlowMatchesBruteForce ./internal/rebook -->

~~~text
=== RUN   TestFlowMatchesBruteForce
    rebook_test.go:120: 400 problems: min-cost flow found the best cost every time; greedy cost more on 48
--- PASS: TestFlowMatchesBruteForce (0.01s)
PASS
ok  	switchyard/trips/internal/rebook	0.013s
~~~

Every one of the 400 plans passed the checker and cost exactly what brute force found. Greedy cost more on 48 of them, about one problem in eight, and never less, because nothing can beat the optimum.

### Step 6: Break it: forget the reverse arcs

In `MinCostFlow`'s second walk along the path, delete the line that adds room to the reverse edge, `n.adj[v][e.rev].cap += push`. Predict first: does the solver still find the cheapest plan, just without the clever move?

~~~bash
go -C trips test -count=1 ./internal/rebook
~~~

~~~text
--- FAIL: TestGreedyStrandsWhatFlowPlaces (0.00s)
    rebook_test.go:44: greedy:  cost 6540, unserved 2: A x2 -> F1; B x2 -> no seat;
    rebook_test.go:45: push 2 at 390 each: source -> A(2) -> F1[2] -> sink
    rebook_test.go:45: push 2 at 2880 each: source -> B(2) -> sink
    rebook_test.go:46: flow:    cost 0, unserved 0: (2 paths)
    rebook_test.go:49: A: 0 of 2 passengers placed
--- FAIL: TestFlowMatchesBruteForce (0.00s)
    rebook_test.go:111: problem 0: G0: 0 of 3 passengers placed
FAIL
FAIL	switchyard/trips/internal/rebook	0.006s
FAIL
~~~

It's worse than missing the clever move. The trace shows path 2 sending B to "no seat", because with no reverse arc there's no way back out of F1. Then the plan reports nobody placed and a cost of 0, because `Flow` reads flow from the reverse edges and they never got any. The checker catches it straight away: `A: 0 of 2 passengers placed`. A solver bug that produces a confident, empty, free plan is exactly why the checker exists. Put the line back.

### Step 7: Know where this stops being exact

Min-cost flow is exact here because of the shape of the options: each one uses **one** capacity-limited resource, a single flight from the hub to the destination. Two places where that stops being true are worth knowing before you trust it further:

- **Two-leg options.** Suppose the only way on is via a second hub: LHR to CDG, then CDG to Lagos. Now one passenger uses room on *two* flights at once. A network can't express "this unit of flow must use both arcs", because flow splits and merges freely at nodes. The general problem (integer multicommodity flow) is NP-hard. Real rebooking systems use integer programming or heuristics for it. A common approach is to solve the single-flight options exactly, as here, then handle the rest separately.
- **Parties.** Flow may split an order: one passenger of a family on F1, the other on F2, if that's cheaper. The cost model doesn't say families stay together, so the solver doesn't know. Fixing it means changing the model, for example one unit per order with capacity in seats, which is a different problem again.

Neither is a bug in the code. Both are limits of the model, and they belong in a design document.

## Check it

~~~bash
go -C trips test -count=1 -v ./internal/rebook
~~~

The trace shows the second path going back through `F1 → A`, the plan seats everyone at a cost of 4,640, and 400 random problems match brute force.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| Path 2 goes to "no seat" | Reverse edges don't get room when flow is pushed |
| The plan places nobody, at cost 0 | `Flow` reads the reverse edge's capacity, and it was never increased |
| Cost higher than brute force | Path costs are summed over the wrong edges, or Bellman-Ford stops before nothing changes |
| `X rebooked onto N spare seats` | The flight → sink arc's capacity isn't the flight's spare seats |
| The test hangs | An augmenting path with zero bottleneck is pushed forever. Paths must only use edges with `cap > 0` |

Next: [Rebook a closed hub at scale](07-rebook-a-closed-hub.md).
