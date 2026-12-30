# 02 Decide where it goes

> Container orchestrator capstone · Week 1 · Time: ~3 h · Builds on: 01

## The problem

You have three nodes and a replica that asks for a tenth of a processor and 64 MB. Any of them will do. After a hundred such choices it's a different matter: you may have plenty of memory left on one node, plenty of processor time on another, and nowhere to put a replica that needs both.

Or all four replicas of a service ended up on the same node, because there was so much room. Then that node dies.

## The mental model

Every replica **asks** for an amount of processor time and memory. A node has a total of each. The scheduler adds up what was *asked for* on a node, not what's being *used*.

~~~text
  node a   cpu    ████████░░░░░░░░░░░░    40 % asked for
           memory ██████████████████░░    90 % asked for      60 % of the processor is left,
                                                              and hardly anybody can have it
~~~

That sounds wasteful, because many replicas use less than they asked for. But use changes every second, and a request is a promise. If a node is full of promises, it's full.

The choice has two parts. First: on which nodes does it fit? That's a hard rule. Then: which of them is best? That's taste, and it's called a **strategy**.

| Strategy | Takes the node | Hopes that |
|---|---|---|
| `first` | that comes first | it doesn't matter |
| `spread` | that's emptiest afterwards | a dead node takes little with it |
| `pack` | that's fullest afterwards | whole nodes stay free for something big |
| `even` | where processor time and memory run out together | nothing gets stranded, as in the picture |

## The pattern

**Keep the decision apart from the world.** The scheduler is a function: nodes and a size in, a node out. It has no clock, no network and no state. So you can test it with thousands of random clusters in a second, and compare two strategies on *exactly* the same history.

## Build it

### Step 1: The function

<!-- file: control/go.mod -->
~~~text
module switchyard/control

go 1.26
~~~

<!-- file: control/place/place.go -->
~~~go
// Package place decides which node a replica goes to. It looks at numbers and nothing else, so
// the same question always gets the same answer.
package place

import "math"

// Size is what a replica asks for, or what a node has.
type Size struct {
	CPU    int `json:"cpu"`    // thousandths of a processor
	Memory int `json:"memory"` // megabytes
}

func (a Size) Plus(b Size) Size  { return Size{a.CPU + b.CPU, a.Memory + b.Memory} }
func (a Size) Minus(b Size) Size { return Size{a.CPU - b.CPU, a.Memory - b.Memory} }

// Fits says whether a replica of this size goes into the free room.
func (a Size) Fits(free Size) bool { return a.CPU <= free.CPU && a.Memory <= free.Memory }

// Of returns how much of the total this is, for each of the two.
func (a Size) Of(total Size) (cpu, memory float64) {
	return float64(a.CPU) / float64(total.CPU), float64(a.Memory) / float64(total.Memory)
}

// Node is what the choice depends on.
type Node struct {
	Total, Used Size
	// Same counts the replicas of the same service that it has.
	Same int
}

// A Strategy says how good a node would be, if the replica went there and left this much free.
// More is better.
type Strategy func(free, total Size) float64

// FirstFit takes the first node with enough room.
func FirstFit(free, total Size) float64 { return 0 }

// Spread takes the emptiest node.
func Spread(free, total Size) float64 {
	cpu, memory := free.Of(total)
	return min(cpu, memory)
}

// Pack takes the fullest node that has enough room, so that others stay empty.
func Pack(free, total Size) float64 {
	cpu, memory := free.Of(total)
	return -cpu - memory
}

// Even takes the node where processor time and memory run out together. Room for only one of them
// is no room at all.
func Even(free, total Size) float64 {
	cpu, memory := free.Of(total)
	return -math.Abs(cpu - memory)
}

// Strategies are all of them, by name.
var Strategies = map[string]Strategy{
	"first": FirstFit, "spread": Spread, "pack": Pack, "even": Even,
}

// Choose returns the best node, or false if there's no room on any. Replicas of one service go to
// different nodes as long as they can: that's more important than any strategy.
func Choose(nodes []Node, want Size, strategy Strategy) (int, bool) {
	best, bestScore := -1, 0.0
	for i, n := range nodes {
		free := n.Total.Minus(n.Used)
		if !want.Fits(free) {
			continue
		}
		score := strategy(free.Minus(want), n.Total)
		if best == -1 || n.Same < nodes[best].Same || n.Same == nodes[best].Same && score > bestScore {
			best, bestScore = i, score
		}
	}
	return best, best >= 0
}
~~~

Numbers are whole: thousandths of a processor and megabytes. Adding up fractions like 0.1 a few hundred times gives a sum that isn't quite right, and then a replica that fits exactly gets refused.

Each strategy is one line of arithmetic, and `Choose` doesn't know which one it got. What it does know is stronger than any strategy: **replicas of one service keep apart.** Two replicas on one node protect you from a crash, but not from a dead node.

### Step 2: Test it

<!-- file: control/place/place_test.go -->
~~~go
package place

import (
	"math/rand/v2"
	"testing"
)

var total = Size{CPU: 1000, Memory: 1000}

func node(cpu, memory, same int) Node {
	return Node{Total: total, Used: Size{CPU: cpu, Memory: memory}, Same: same}
}

func TestBothHaveToFit(t *testing.T) {
	nodes := []Node{node(950, 0, 0), node(0, 950, 0)}
	if i, ok := Choose(nodes, Size{CPU: 100, Memory: 100}, Spread); ok {
		t.Fatalf("it went to node %d, which is full", i)
	}
	if _, ok := Choose(nodes, Size{CPU: 50, Memory: 50}, Spread); !ok {
		t.Fatal("it fits exactly, and was refused")
	}
}

func TestWhatEachStrategyLikes(t *testing.T) {
	nodes := []Node{node(300, 300, 0), node(0, 0, 0), node(700, 600, 0), node(100, 550, 0)}
	want := map[string]int{"first": 0, "spread": 1, "pack": 2, "even": 3}
	for name, strategy := range Strategies {
		if i, _ := Choose(nodes, Size{CPU: 200, Memory: 50}, strategy); name != "even" && i != want[name] {
			t.Errorf("%s took node %d, want %d", name, i, want[name])
		}
	}
	// Much processor time and little memory: it belongs beside the one that's the other way round.
	if i, _ := Choose(nodes, Size{CPU: 450, Memory: 0}, Even); i != want["even"] {
		t.Errorf("even took node %d, want %d", i, want["even"])
	}
}

func TestReplicasOfOneServiceKeepApart(t *testing.T) {
	nodes := []Node{node(500, 500, 1), node(0, 0, 0)}
	for name, strategy := range Strategies {
		if i, _ := Choose(nodes, Size{CPU: 100, Memory: 100}, strategy); i != 1 {
			t.Errorf("%s put two of them on one node, and another one was free", name)
		}
	}
	nodes[1].Used = total
	if i, ok := Choose(nodes, Size{CPU: 100, Memory: 100}, Pack); !ok || i != 0 {
		t.Error("two on one node are better than one that doesn't run")
	}
}

func TestNeverTooMuchAndNeverANoForNothing(t *testing.T) {
	random := rand.New(rand.NewPCG(1, 2))
	for name, strategy := range Strategies {
		nodes := make([]Node, 10)
		for i := range nodes {
			nodes[i].Total = Size{CPU: 1000 * (1 + i%3), Memory: 1000 * (1 + i%2)}
		}
		for range 5000 {
			want := Size{CPU: 1 + random.IntN(700), Memory: 1 + random.IntN(700)}
			i, ok := Choose(nodes, want, strategy)
			if ok {
				nodes[i].Used = nodes[i].Used.Plus(want)
			}
			for j := range nodes {
				free := nodes[j].Total.Minus(nodes[j].Used)
				if free.CPU < 0 || free.Memory < 0 {
					t.Fatalf("%s: node %d has more than fits: %+v", name, j, nodes[j])
				}
				if !ok && want.Fits(free) {
					t.Fatalf("%s: no place for %+v, but node %d has %+v free", name, want, j, free)
				}
			}
			if !ok { // make room
				nodes[random.IntN(len(nodes))].Used = Size{}
			}
		}
	}
}
~~~

The last test doesn't say which node is right. It says what must be true whatever the strategy: no node ever has too much, and nobody is refused while there's room. Rules like these survive when you change your mind about strategies.

~~~bash
go -C control test ./...
~~~

<!-- run: test -z "$(gofmt -l control)" && go -C control vet ./... && go -C control test ./... -->

### Step 3: Compare the strategies

Which one is best? You can argue about it, or let them play the same 40 games:

<!-- file: control/cmd/placesim/main.go -->
~~~go
// placesim compares the strategies on made-up clusters.
//
//	placesim [CLUSTERS]
package main

import (
	"fmt"
	"math/rand/v2"
	"os"
	"strconv"

	"switchyard/control/place"
)

const (
	gb    = 1024 // Size counts in megabytes
	nodes = 40
)

var (
	node = place.Size{CPU: 4000, Memory: 8 * gb}
	big  = place.Size{CPU: 2000, Memory: 4 * gb} // half a node
	// What people ask for, and how often in a hundred times.
	kinds = []struct {
		size  place.Size
		often int
	}{
		{place.Size{CPU: 100, Memory: gb / 8}, 50}, // a small helper
		{place.Size{CPU: 500, Memory: gb / 2}, 25}, // a web service
		{place.Size{CPU: 2000, Memory: gb}, 12},    // something that computes
		{place.Size{CPU: 250, Memory: 4 * gb}, 13}, // a cache
	}
)

type replica struct {
	service, node int
	size          place.Size
}

type cluster struct {
	nodes    []place.Node
	replicas []replica
	services int
	strategy place.Strategy
	random   *rand.Rand
}

// add places one replica. It returns false if there's no room.
func (c *cluster) add(service int, size place.Size) bool {
	for i := range c.nodes {
		c.nodes[i].Same = 0
	}
	for _, r := range c.replicas {
		if r.service == service {
			c.nodes[r.node].Same++
		}
	}
	i, ok := place.Choose(c.nodes, size, c.strategy)
	if ok {
		c.nodes[i].Used = c.nodes[i].Used.Plus(size)
		c.replicas = append(c.replicas, replica{service, i, size})
	}
	return ok
}

// addService adds one to four replicas of a random size.
func (c *cluster) addService() bool {
	c.services++
	n, kind := c.random.IntN(100), 0
	for n >= kinds[kind].often {
		n -= kinds[kind].often
		kind++
	}
	for range 1 + c.random.IntN(4) {
		if !c.add(c.services, kinds[kind].size) {
			return false
		}
	}
	return true
}

// remove takes away all replicas that the function picks.
func (c *cluster) remove(picks func(replica) bool) (removed []replica) {
	var kept []replica
	for _, r := range c.replicas {
		if picks(r) {
			c.nodes[r.node].Used = c.nodes[r.node].Used.Minus(r.size)
			removed = append(removed, r)
		} else {
			kept = append(kept, r)
		}
	}
	c.replicas = kept
	return removed
}

// full returns how much of the whole cluster is taken, of whichever is scarcer.
func (c *cluster) full() float64 {
	var used, total place.Size
	for _, n := range c.nodes {
		used, total = used.Plus(n.Used), total.Plus(n.Total)
	}
	return max(used.Of(total))
}

// servicesGone counts those with more than one replica that have none left.
func servicesGone(lost, left []replica) int {
	had := map[int]int{}
	for _, r := range lost {
		had[r.service]++
	}
	for _, r := range left {
		delete(had, r.service)
	}
	count := 0
	for _, n := range had {
		if n > 1 {
			count++
		}
	}
	return count
}

func main() {
	clusters := 40
	if len(os.Args) > 1 {
		clusters, _ = strconv.Atoi(os.Args[1])
	}
	fmt.Println("strategy  full at first no  big ones fit  on worst node  no new place  services gone")
	for _, name := range []string{"first", "spread", "pack", "even"} {
		var full, room, lost, homeless, gone float64
		for seed := range clusters {
			c := &cluster{strategy: place.Strategies[name], random: rand.New(rand.NewPCG(uint64(seed), 0))}
			for range nodes {
				c.nodes = append(c.nodes, place.Node{Total: node})
			}
			// Services come and go for a while, and the cluster stays about three quarters full.
			for range 2000 {
				if c.full() < 0.75 {
					c.addService()
				} else {
					gone := c.replicas[c.random.IntN(len(c.replicas))].service
					c.remove(func(r replica) bool { return r.service == gone })
				}
			}
			// How many replicas of half a node would fit now?
			for _, n := range c.nodes {
				for free := n.Total.Minus(n.Used); big.Fits(free); free = free.Minus(big) {
					room++
				}
			}
			// The node with the most replicas dies. Where do they go?
			count, worst := make([]int, nodes), 0
			for _, r := range c.replicas {
				count[r.node]++
				if count[r.node] > count[worst] {
					worst = r.node
				}
			}
			lost += float64(count[worst])
			moving := c.remove(func(r replica) bool { return r.node == worst })
			c.nodes[worst].Total = place.Size{}
			gone += float64(servicesGone(moving, c.replicas))
			for _, r := range moving {
				if !c.add(r.service, r.size) {
					homeless++
				}
			}
			// It comes back, and services are added until one doesn't fit.
			c.nodes[worst].Total = node
			for c.addService() {
			}
			full += c.full()
		}
		n := float64(clusters)
		fmt.Printf("%-8s %14.1f %% %13.1f %14.1f %13.2f %14.2f\n", name, 100*full/n, room/n, lost/n, homeless/n, gone/n)
	}
}
~~~

Each game is a cluster of 40 nodes where services come and go 2,000 times. Then it asks five questions:

- How full was the cluster when a service first didn't fit?
- How many replicas of half a node would still fit, at three quarters full?
- The node with the most replicas dies. How many were on it?
- How many of those find no new place?
- How many services had all their replicas on it?

~~~bash
go -C control run ./cmd/placesim
~~~

<!-- run: go -C control run ./cmd/placesim 3 -->

~~~text
strategy  full at first no  big ones fit  on worst node  no new place  services gone
first              80.8 %           2.5           29.9          0.03           0.00
spread             77.7 %           0.1           14.7          0.28           0.00
pack               86.1 %           5.1           20.7          0.10           0.00
even               85.3 %           2.5           15.3          0.12           0.00
~~~

The random numbers have a fixed seed, so you should see the same.

- **`spread` leaves crumbs.** Every node has a little room, and none has much: a replica of half a node fits in one game out of ten. It also was the first to say no.
- **`pack` keeps room for big ones,** and gets the cluster fullest. The price is in the third column: its fullest node had 21 replicas, and `spread`'s had 15.
- **`even` surprised us.** It's almost as full as `pack`, and its nodes are almost as mixed as `spread`'s. It only loses at keeping big holes.
- **`first` isn't a neutral choice.** Everything piles up on the first nodes.

There's no winner. Whoever pays for the nodes wants `pack`, and whoever gets called at night wants `spread`. The rest of the capstone uses `pack`, and you can choose another one with a flag.

These numbers hold for these made-up services. With others, the order can change. That's a reason to keep the simulator, and feed it with your own.

## Break it

Take the rule about keeping apart out of `Choose`, so that only the score counts:

~~~go
if best == -1 || score > bestScore {
~~~

The test notices:

~~~text
    place_test.go:42: even put two of them on one node, and another one was free
    place_test.go:42: first put two of them on one node, and another one was free
    place_test.go:42: pack put two of them on one node, and another one was free
FAIL
FAIL
~~~

What would it have cost? Run the simulator again:

~~~text
strategy  full at first no  big ones fit  on worst node  no new place  services gone
first              76.9 %           1.4           28.5          8.32           5.62
spread             77.6 %           0.0           15.8          0.35           1.82
pack               82.6 %           4.2           21.9          8.90           3.92
even               84.8 %           2.2           14.5          0.15           1.07
~~~

Look at the last column. When one node died, `first` lost more than five services completely, each of them with two or more replicas. Even `spread` lost nearly two, though spreading is its whole purpose: it looks at how full a node is, and not at who is on it. None of this shows on an ordinary day.

Put the rule back.

## Check it

- `go -C control test ./...` passes, and the simulator prints the table above.
- You've chosen a strategy for a cluster that you'd have to pay for yourself, and can say what it costs you.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `go: cannot find main module` | `-C control` is missing, or `go.mod` isn't in `control/` |
| Other numbers than above | A strategy or the order of the checks in `Choose` differs. The seeds are fixed, so the table is exact |
| `it fits exactly, and was refused` | `<` instead of `<=` in `Fits` |

Next: [Keep what was asked for](03-keep-what-was-asked-for.md).
