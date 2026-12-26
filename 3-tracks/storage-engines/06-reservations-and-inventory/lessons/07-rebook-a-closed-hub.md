# 07 Rebook a closed hub at scale

> Storage engines track: Reservations and inventory · Time: ~6 h · Builds on: 06

## The problem

Lesson 06's solver is right. Now it has to be right in time. When a hub closes for a morning, thousands of passengers are stranded at once, and they're standing in queues at transfer desks while the plan is made. The capstone benchmarks exactly this, the time to rebook N passengers after a hub closes, so you need to know how the solver behaves as N grows, and which of its parts costs what.

Every algorithms course gives the same advice for this solver: replace Bellman-Ford with Dijkstra, using **potentials** so Dijkstra still works when reverse arcs have negative costs. It's faster on paper. This lesson does that, measures it, finds the advice doesn't hold as written, and uses Go's profiler to find out why. Counting the work an algorithm does and timing it are different measurements, and you need both.

## The mental model

**Potentials** make negative arcs safe for Dijkstra. Give every node a number p(v), and use the **reduced cost** `cost(u→v) + p(u) − p(v)` instead of the real one. Along any path from s to t, the potentials cancel except at the ends, so every path's reduced cost is its real cost plus the same constant p(s) − p(t). The cheapest path is the same under both. If p(v) is the true shortest distance to v from the last round, every arc with room has a reduced cost of zero or more, which is exactly what Dijkstra needs.

~~~text
 round 1:  all costs ≥ 0, p = 0 everywhere         → Dijkstra finds dist
 after:    p(v) += dist(v)                          → reduced costs of arcs with room ≥ 0 again
 round 2:  Dijkstra on reduced costs                → push, update p, repeat
~~~

| Term | Meaning here |
|---|---|
| **Potential p(v)** | A number per node, carried between rounds: the cost of the cheapest path to v found so far |
| **Reduced cost** | `cost + p(u) − p(v)`. Never negative on an arc with room, if p is kept up to date |
| **Arcs scanned** | How many arcs the solver looked at: the algorithm's work, independent of the machine |
| **Allocation** | Asking Go's runtime for heap memory. Each one costs time now and garbage-collection time later |
| **Boxing** | Putting a value into an interface (`any`), which usually copies it to the heap |

## The pattern

**Count the work, time the work, and profile the gap.** Arcs scanned tells you how much the algorithm does. Wall-clock time tells you what it costs. When the counts say one version should win and the clock disagrees, the difference is in constant factors (memory allocation, indirection, cache misses), and a profiler shows you which.

## Build it

### Step 1: Strand a realistic crowd

You need a disruption with real numbers in it: bookings spread over the schedule, a hub that closes, and the passengers who miss connections because of it. Create `trips/internal/rebook/scenario.go`:

<!-- file: trips/internal/rebook/scenario.go -->
~~~go
package rebook

import (
	"fmt"
	"math/rand/v2"

	"switchyard/trips/internal/schedule"
	"switchyard/trips/internal/search"
)

// Booking is a ticketed order on a two-leg trip.
type Booking struct {
	Order   string
	Pax     int
	Class   int
	Flights []int
}

// Limit is a flight's booking limit: seats plus 5% overbooking.
func Limit(f schedule.Flight) int { return f.Seats + f.Seats*5/100 }

// Book sells up to orders seeded two-leg trips between non-hub airports,
// never past a flight's booking limit. It returns the bookings and the
// seats left on each flight.
func Book(flights []schedule.Flight, g *schedule.Graph, seed uint64, orders int) ([]Booking, map[int]int) {
	rng := rand.New(rand.NewPCG(seed, seed))
	spare := map[int]int{}
	for i, f := range flights {
		spare[i] = Limit(f)
	}
	spokes := schedule.Airports[3:]
	days := flights[len(flights)-1].Dep/1440 + 1
	var out []Booking
	for tries := 0; len(out) < orders && tries < orders*20; tries++ {
		a, b := spokes[rng.IntN(len(spokes))].Code, spokes[rng.IntN(len(spokes))].Code
		if a == b {
			continue
		}
		its, _ := search.Find(g, search.Query{From: a, To: b, After: rng.IntN(days * 1440), Window: 720, MaxLegs: 2, MaxConnect: 360})
		var two []search.Itinerary
		for _, it := range its {
			if len(it.Flights) == 2 {
				two = append(two, it)
			}
		}
		if len(two) == 0 {
			continue
		}
		it := two[rng.IntN(len(two))]
		pax := 1 + rng.IntN(4)
		if spare[it.Flights[0]] < pax || spare[it.Flights[1]] < pax {
			continue
		}
		for _, f := range it.Flights {
			spare[f] -= pax
		}
		out = append(out, Booking{fmt.Sprintf("o%d", len(out)+1), pax, rng.IntN(4), it.Flights})
	}
	return out, spare
}

// Close delays every flight that lands at hub between from and to (minutes)
// until to plus late: the hub reopens and the queue clears.
func Close(flights []schedule.Flight, hub string, from, to, late int) map[int]int {
	delay := map[int]int{}
	for i, f := range flights {
		if f.To == hub && f.Arr >= from && f.Arr <= to {
			delay[i] = to + late - f.Arr
		}
	}
	return delay
}

// Strand finds the bookings whose first flight now lands too late for the
// second, and turns each into a group waiting at the hub.
func Strand(flights []schedule.Flight, bookings []Booking, delay map[int]int, mct map[string]int) []Group {
	var out []Group
	for _, b := range bookings {
		first, second := flights[b.Flights[0]], flights[b.Flights[1]]
		late, ok := delay[b.Flights[0]]
		if !ok {
			continue
		}
		ready := first.Arr + late + mct[first.To]
		if second.Dep >= ready {
			continue // still makes it
		}
		out = append(out, Group{b.Order, b.Pax, b.Class, first.To, second.To, ready, second.Arr})
	}
	return out
}
~~~

- `Book` sells up to 20,000 seeded two-leg trips between spoke airports, using lesson 05's search to find real connections, and never pushes any flight past its booking limit. It returns the bookings and each flight's spare seats.
- `Close` models a hub closing between two times: every flight landing there in that window is held until the hub reopens, then lands `late` minutes after reopening as the queue clears.
- `Strand` finds the bookings whose first flight now lands too late for the second, and turns each into a `Group` waiting at the hub, ready at its new arrival plus the MCT.

Now a benchmark command. Create `trips/cmd/rebookbench/main.go`:

<!-- file: trips/cmd/rebookbench/main.go -->
~~~go
// Command rebookbench closes a hub for longer and longer, then rebooks the
// stranded passengers two ways and checks every plan.
//
//	rebookbench HUB
package main

import (
	"fmt"
	"os"
	"time"

	"switchyard/trips/internal/rebook"
	"switchyard/trips/internal/schedule"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: rebookbench HUB")
		os.Exit(2)
	}
	hub := os.Args[1]
	flights := schedule.Generate(7, 3)
	mct := schedule.MCTs()
	g := schedule.Build(flights, mct)
	bookings, spare := rebook.Book(flights, g, 7, 20000)
	pax := 0
	for _, b := range bookings {
		pax += b.Pax
	}
	fmt.Printf("%d bookings, %d passengers on %d flights\n", len(bookings), pax, len(flights))
	for _, hours := range []int{1, 4, 8} {
		from := 1440 + 9*60 // day 1, 09:00, as the 10:00 wave lands
		p := &rebook.Problem{
			Flights: flights, Spare: spare, Horizon: 1440,
			Groups: rebook.Strand(flights, bookings, rebook.Close(flights, hub, from, from+hours*60, 60), mct),
		}
		stranded := 0
		for _, gr := range p.Groups {
			stranded += gr.Pax
		}
		fmt.Printf("\n%s closed %dh: %d groups, %d passengers stranded\n", hub, hours, len(p.Groups), stranded)
		run := func(name string, solve func() (rebook.Plan, rebook.Result)) {
			t := time.Now()
			plan, r := solve()
			took := time.Since(t)
			if err := p.Check(plan); err != nil {
				fmt.Printf("  %-13s CHECK FAILED: %v\n", name, err)
				os.Exit(1)
			}
			fmt.Printf("  %-13s %8.2f ms  cost %8d  no seat %4d  paths %5d\n",
				name, float64(took.Microseconds())/1000, plan.Cost, plan.Unserved, r.Paths)
		}
		run("greedy", func() (rebook.Plan, rebook.Result) { return p.Greedy(), rebook.Result{} })
		run("min-cost flow", func() (rebook.Plan, rebook.Result) { return p.Solve(nil) })
	}
}
~~~

It books the three-day schedule once, then closes the hub from 09:00 on day 1, just as the 10:00 wave is landing, for 1, 4 and 8 hours. For each closure it solves greedily and with min-cost flow, times both, and runs **every plan through `Check`** before printing it. A benchmark of a wrong answer is worthless.

~~~bash
go -C trips build -o ../bin/ ./cmd/rebookbench
bin/rebookbench LHR
~~~

<!-- run: go -C trips build -o ../bin/ ./cmd/rebookbench && bin/rebookbench LHR -->

~~~text
20000 bookings, 49545 passengers on 868 flights

LHR closed 1h: 541 groups, 1351 passengers stranded
  greedy            4.28 ms  cost  3245981  no seat  381  paths     0
  min-cost flow    31.70 ms  cost  3077807  no seat  381  paths   608

LHR closed 4h: 727 groups, 1806 passengers stranded
  greedy            6.12 ms  cost  5697881  no seat  700  paths     0
  min-cost flow    59.10 ms  cost  5176333  no seat  700  paths   849

LHR closed 8h: 1040 groups, 2615 passengers stranded
  greedy            8.35 ms  cost  9245642  no seat 1196  paths     0
  min-cost flow    98.64 ms  cost  8551820  no seat 1196  paths  1206
~~~

Things to read off it:

- An hour's closure strands 1,351 passengers in 541 orders. Eight hours strands 2,615.
- Both methods leave the same number of people without a seat (381, then 700, then 1,196). Those are passengers whose destination simply has no direct flight with room inside a day, and no assignment can change that. The crafted case in lesson 06 showed greedy stranding people that flow could seat. On this schedule it doesn't happen, and saying so is part of reporting honestly.
- Greedy's plans cost 5 to 10% more: the same people placed, with more total delay, and more of it on the dearer classes.
- Min-cost flow takes about 100 ms for the 8-hour closure, and its time grows a little faster than the number of passengers.

### Step 2: Add Dijkstra with potentials

Make Bellman-Ford one of two methods. In `trips/internal/rebook/flow.go`:

<!-- edit: trips/internal/rebook/flow.go -->
~~~go

import "math"
~~~

Replace it with:

~~~go

import (
	"container/heap"
	"fmt"
	"math"
)
~~~

<!-- edit: trips/internal/rebook/flow.go -->
~~~go

// Result says what the solver did.
~~~

Replace it with:

~~~go

type Method int

const (
	BellmanFord Method = iota
	Dijkstra
)

// Result says what the solver did.
~~~

<!-- edit: trips/internal/rebook/flow.go -->
~~~go
	Paths      int // augmenting paths
}
~~~

Replace it with:

~~~go
	Paths      int // augmenting paths
	Scanned    int // arcs looked at while finding them
}
~~~

<!-- edit: trips/internal/rebook/flow.go -->
~~~go
// push as much as it takes, repeat. trace, if set, sees every path.
func (n *Network) MinCostFlow(s, t, limit int, trace func(path []int, push, cost int)) Result {
	var r Result
	for r.Flow < limit {
		dist, prev := n.bellmanFord(s)
		if dist[t] >= inf {
			break // nothing more can reach t
		}
~~~

Replace it with:

~~~go
// push as much as it takes, repeat. trace, if set, sees every path.
func (n *Network) MinCostFlow(s, t, limit int, method Method, trace func(path []int, push, cost int)) Result {
	var r Result
	potential := make([]int, len(n.adj)) // all arc costs start >= 0
	for r.Flow < limit {
		var dist []int
		var prev [][2]int
		if method == BellmanFord {
			dist, prev = n.bellmanFord(s, &r.Scanned)
		} else {
			dist, prev = n.dijkstra(s, potential, &r.Scanned)
		}
		if dist[t] >= inf {
			break // nothing more can reach t
		}
		if method == Dijkstra {
			// dist is in reduced costs; turn it back into real costs and
			// keep it as the next round's potential.
			for v := range dist {
				if dist[v] < inf {
					potential[v] += dist[v]
				}
			}
		}
~~~

<!-- edit: trips/internal/rebook/flow.go -->
~~~go
// negative costs on reverse arcs, at O(nodes × arcs) per path.
func (n *Network) bellmanFord(s int) ([]int, [][2]int) {
	dist := make([]int, len(n.adj))
~~~

Replace it with:

~~~go
// negative costs on reverse arcs, at O(nodes × arcs) per path.
func (n *Network) bellmanFord(s int, scanned *int) ([]int, [][2]int) {
	dist := make([]int, len(n.adj))
~~~

<!-- edit: trips/internal/rebook/flow.go -->
~~~go
			}
			for i, e := range n.adj[u] {
~~~

Replace it with:

~~~go
			}
			*scanned += len(n.adj[u])
			for i, e := range n.adj[u] {
~~~

<!-- edit: trips/internal/rebook/flow.go -->
~~~go
	return dist, prev
}
~~~

Replace it with:

~~~go
	return dist, prev
}

// dijkstra uses reduced costs, cost + p[u] - p[v], which the potentials keep
// at zero or above, so the faster algorithm still finds the cheapest path.
func (n *Network) dijkstra(s int, p []int, scanned *int) ([]int, [][2]int) {
	dist := make([]int, len(n.adj))
	prev := make([][2]int, len(n.adj))
	for v := range dist {
		dist[v] = inf
	}
	dist[s] = 0
	q := &queue{{s, 0}}
	for q.Len() > 0 {
		top := heap.Pop(q).(item)
		u := top.node
		if top.dist > dist[u] {
			continue // a stale entry
		}
		*scanned += len(n.adj[u])
		for i, e := range n.adj[u] {
			if e.cap == 0 {
				continue
			}
			reduced := e.cost + p[u] - p[e.to]
			if reduced < 0 {
				panic(fmt.Sprintf("negative reduced cost %d on %s -> %s", reduced, n.Names[u], n.Names[e.to]))
			}
			if d := dist[u] + reduced; d < dist[e.to] {
				dist[e.to] = d
				prev[e.to] = [2]int{u, i}
				heap.Push(q, item{e.to, d})
			}
		}
	}
	return dist, prev
}

type item struct{ node, dist int }
type queue []item

func (q queue) Len() int           { return len(q) }
func (q queue) Less(i, j int) bool { return q[i].dist < q[j].dist }
func (q queue) Swap(i, j int)      { q[i], q[j] = q[j], q[i] }
func (q *queue) Push(x any)        { *q = append(*q, x.(item)) }
func (q *queue) Pop() any {
	old := *q
	x := old[len(old)-1]
	*q = old[:len(old)-1]
	return x
}
~~~

- `Method` picks the shortest-path algorithm, and `Result.Scanned` counts arcs looked at, in both.
- `potential` starts at zero, which is right while every cost is zero or more: before any push there are no reverse arcs with room. After each Dijkstra round, `potential[v] += dist[v]` turns the reduced distances back into real ones and carries them into the next round. Nodes Dijkstra didn't reach keep their old potential.
- `dijkstra` is the textbook algorithm with a priority queue from Go's `container/heap` package. It **panics** if it ever meets a negative reduced cost. That's not error handling for users: it's an assertion that the potentials are doing their job, and Step 6 trips it on purpose.

Pass the method through `Solve` in `trips/internal/rebook/rebook.go`:

<!-- edit: trips/internal/rebook/rebook.go -->
~~~go
//	flight -> sink       room: the flight's spare seats
func (p *Problem) Solve(trace func(string)) (Plan, Result) {
	n := NewNetwork()
~~~

Replace it with:

~~~go
//	flight -> sink       room: the flight's spare seats
func (p *Problem) Solve(method Method, trace func(string)) (Plan, Result) {
	n := NewNetwork()
~~~

<!-- edit: trips/internal/rebook/rebook.go -->
~~~go
	}
	r := n.MinCostFlow(src, sink, total, show)
	var plan Plan
~~~

Replace it with:

~~~go
	}
	r := n.MinCostFlow(src, sink, total, method, show)
	var plan Plan
~~~

Make the tests use the new signature and try both methods against brute force, in `trips/internal/rebook/rebook_test.go`:

<!-- edit: trips/internal/rebook/rebook_test.go -->
~~~go
	t.Log("greedy: ", describe(p, greedy))
	flow, r := p.Solve(func(line string) { t.Log(line) })
	t.Logf("flow:    %s (%d paths)", describe(p, flow), r.Paths)
~~~

Replace it with:

~~~go
	t.Log("greedy: ", describe(p, greedy))
	flow, r := p.Solve(BellmanFord, func(line string) { t.Log(line) })
	t.Logf("flow:    %s (%d paths)", describe(p, flow), r.Paths)
~~~

<!-- edit: trips/internal/rebook/rebook_test.go -->
~~~go
		want := best(p)
		plan, _ := p.Solve(nil)
		if err := p.Check(plan); err != nil {
			t.Fatalf("problem %d: %v", i, err)
		}
		if plan.Cost != want {
			t.Fatalf("problem %d: cost %d, best is %d\n%s", i, plan.Cost, want, describe(p, plan))
		}
~~~

Replace it with:

~~~go
		want := best(p)
		for _, m := range []Method{BellmanFord, Dijkstra} {
			plan, _ := p.Solve(m, nil)
			if err := p.Check(plan); err != nil {
				t.Fatalf("problem %d: %v", i, err)
			}
			if plan.Cost != want {
				t.Fatalf("problem %d, method %d: cost %d, best is %d\n%s", i, m, plan.Cost, want, describe(p, plan))
			}
		}
~~~

<!-- edit: trips/internal/rebook/rebook_test.go -->
~~~go
	}
	t.Logf("400 problems: min-cost flow found the best cost every time; greedy cost more on %d", worse)
}
~~~

Replace it with:

~~~go
	}
	t.Logf("400 problems: both methods found the best cost; greedy cost more on %d", worse)
}
~~~

And have the benchmark run both, with the arc counts, in `trips/cmd/rebookbench/main.go`:

<!-- edit: trips/cmd/rebookbench/main.go -->
~~~go
// Command rebookbench closes a hub for longer and longer, then rebooks the
// stranded passengers two ways and checks every plan.
//
~~~

Replace it with:

~~~go
// Command rebookbench closes a hub for longer and longer, then rebooks the
// stranded passengers three ways and checks every plan.
//
~~~

<!-- edit: trips/cmd/rebookbench/main.go -->
~~~go
			}
			fmt.Printf("  %-13s %8.2f ms  cost %8d  no seat %4d  paths %5d\n",
				name, float64(took.Microseconds())/1000, plan.Cost, plan.Unserved, r.Paths)
		}
		run("greedy", func() (rebook.Plan, rebook.Result) { return p.Greedy(), rebook.Result{} })
		run("min-cost flow", func() (rebook.Plan, rebook.Result) { return p.Solve(nil) })
	}
~~~

Replace it with:

~~~go
			}
			fmt.Printf("  %-13s %8.2f ms  cost %8d  no seat %4d  paths %5d  arcs scanned %9d\n",
				name, float64(took.Microseconds())/1000, plan.Cost, plan.Unserved, r.Paths, r.Scanned)
		}
		run("greedy", func() (rebook.Plan, rebook.Result) { return p.Greedy(), rebook.Result{} })
		run("bellman-ford", func() (rebook.Plan, rebook.Result) { return p.Solve(rebook.BellmanFord, nil) })
		run("dijkstra", func() (rebook.Plan, rebook.Result) { return p.Solve(rebook.Dijkstra, nil) })
	}
~~~

~~~bash
go -C trips test -count=1 ./internal/rebook
~~~

<!-- run: go -C trips test -count=1 ./internal/rebook -->

Both methods still match brute force on all 400 problems.

### Step 3: Measure it

~~~bash
go -C trips build -o ../bin/ ./cmd/rebookbench
bin/rebookbench LHR
bin/rebookbench DXB | tail -4
~~~

<!-- run: go -C trips build -o ../bin/ ./cmd/rebookbench && bin/rebookbench DXB -->

~~~text
20000 bookings, 49545 passengers on 868 flights

LHR closed 1h: 541 groups, 1351 passengers stranded
  greedy            4.81 ms  cost  3245981  no seat  381  paths     0  arcs scanned         0
  bellman-ford     34.83 ms  cost  3077807  no seat  381  paths   608  arcs scanned   9890623
  dijkstra         66.97 ms  cost  3077807  no seat  381  paths   593  arcs scanned   2347094

LHR closed 4h: 727 groups, 1806 passengers stranded
  greedy            6.24 ms  cost  5697881  no seat  700  paths     0  arcs scanned         0
  bellman-ford     62.83 ms  cost  5176333  no seat  700  paths   849  arcs scanned  20036270
  dijkstra        144.71 ms  cost  5176333  no seat  700  paths   857  arcs scanned   4427262

LHR closed 8h: 1040 groups, 2615 passengers stranded
  greedy            8.58 ms  cost  9245642  no seat 1196  paths     0  arcs scanned         0
  bellman-ford    113.00 ms  cost  8551820  no seat 1196  paths  1206  arcs scanned  34802675
  dijkstra        246.71 ms  cost  8551820  no seat 1196  paths  1203  arcs scanned   8242956
DXB closed 8h: 1498 groups, 3736 passengers stranded
  greedy           14.28 ms  cost 11024119  no seat 1137  paths     0  arcs scanned         0
  bellman-ford    311.15 ms  cost  9932707  no seat 1137  paths  1811  arcs scanned  98594952
  dijkstra        514.61 ms  cost  9932707  no seat 1137  paths  1809  arcs scanned  21035052
~~~

The counts went exactly as promised: Dijkstra scans about four times fewer arcs (21 million against 99 million for Dubai). Same costs, same plans. And it takes **longer**: 1.6 times as long for Dubai, over twice as long for London's 8-hour closure. If you'd been told "Dijkstra is faster here" and checked only the counts, you'd have agreed. The clock says otherwise. So something in the Dijkstra version costs about eight times as much per arc. Time to look.

### Step 4: Profile it

Go's test tool can run benchmarks and record a CPU profile. Create `trips/internal/rebook/bench_test.go`:

<!-- file: trips/internal/rebook/bench_test.go -->
~~~go
package rebook

import (
	"testing"

	"switchyard/trips/internal/schedule"
)

// BenchmarkClosedHub rebooks everyone stranded when DXB closes for 8 hours.
func BenchmarkClosedHub(b *testing.B) {
	flights := schedule.Generate(7, 3)
	mct := schedule.MCTs()
	bookings, spare := Book(flights, schedule.Build(flights, mct), 7, 20000)
	from := 1440 + 9*60
	p := &Problem{Flights: flights, Spare: spare, Horizon: 1440,
		Groups: Strand(flights, bookings, Close(flights, "DXB", from, from+8*60, 60), mct)}
	for _, m := range []struct {
		name   string
		method Method
	}{{"bellman-ford", BellmanFord}, {"dijkstra", Dijkstra}} {
		b.Run(m.name, func(b *testing.B) {
			for b.Loop() {
				p.Solve(m.method, nil)
			}
		})
	}
}
~~~

`b.Loop()` runs the body as many times as it needs for a stable timing, and leaves the setup above it out of the measurement. `-benchmem` adds bytes and allocations per operation. `-run '^$'` matches no test, so only benchmarks run:

~~~bash
go -C trips test -run '^$' -bench ClosedHub -benchmem -cpuprofile cpu.prof ./internal/rebook
~~~

<!-- run: go -C trips test -run '^$' -bench ClosedHub -benchmem -benchtime 1x ./internal/rebook -->

~~~text
goos: linux
goarch: amd64
pkg: switchyard/trips/internal/rebook
cpu: AMD Ryzen 7 PRO 5850U with Radeon Graphics     
BenchmarkClosedHub/bellman-ford-16         	       4	 321884717 ns/op	68947972 B/op	   29432 allocs/op
BenchmarkClosedHub/dijkstra-16             	       2	 520755340 ns/op	232261500 B/op	 5742247 allocs/op
PASS
ok  	switchyard/trips/internal/rebook	2.564s
~~~

There it is: Dijkstra makes **5.7 million allocations** per solve, Bellman-Ford 29 thousand. Bellman-Ford allocates two slices per path and that's all. Dijkstra allocates something for nearly every arc it relaxes. Ask the profile where the time goes. `-cpuprofile` wrote `trips/cpu.prof`, and left the compiled test binary `trips/rebook.test` beside it, which pprof reads for function names. Delete both when you're done. Meanwhile, `go tool pprof -top` lists functions by the time spent in them:

~~~bash
go tool pprof -top -nodecount 12 trips/cpu.prof
~~~

~~~text
      flat  flat%   sum%        cum   cum%
    1160ms 37.79% 37.79%     1250ms 40.72%  switchyard/trips/internal/rebook.(*Network).bellmanFord
     370ms 12.05% 49.84%     1040ms 33.88%  switchyard/trips/internal/rebook.(*Network).dijkstra
     190ms  6.19% 56.03%      190ms  6.19%  runtime.futex
      90ms  2.93% 58.96%      100ms  3.26%  container/heap.down
      90ms  2.93% 61.89%      130ms  4.23%  runtime.mallocgcSmallNoScanSC2
      70ms  2.28% 64.17%      210ms  6.84%  container/heap.Push
      60ms  1.95% 66.12%      280ms  9.12%  runtime.convTnoptr
      60ms  1.95% 68.08%      110ms  3.58%  switchyard/trips/internal/rebook.(*queue).Push
      60ms  1.95% 70.03%      180ms  5.86%  switchyard/trips/internal/search.(*searcher).fly
      50ms  1.63% 71.66%       50ms  1.63%  runtime.memclrNoHeapPointers
      50ms  1.63% 73.29%       50ms  1.63%  runtime.memmove
      50ms  1.63% 74.92%      180ms  5.86%  switchyard/trips/internal/search.(*searcher).board
~~~

`flat` is time in the function itself, and `cum` includes everything it called. The profile covers both benchmarks, so `bellmanFord` is at the top: it really does scan four times as many arcs, cheaply. Below `dijkstra`, look for what doesn't belong in a shortest-path algorithm: `runtime.convTnoptr` (280 ms) is Go converting a value to an interface, `container/heap.Push` and `Pop` with their own overhead, `mallocgc` allocating, and `typePointers` and friends, which are the garbage collector scanning memory.

The cause is `container/heap`'s design. It works on any type through an interface, so `heap.Push(q, item{…})` turns each `item` into an `any`, and that copies it to the heap. That's one allocation per push, then garbage-collection work to clean up after it. The algorithm is fine. The general-purpose queue costs more than the algorithm saves.

### Step 5: Write a queue that doesn't allocate

A binary heap is about thirty lines. Written for `item` directly, it stores values in a slice and allocates nothing once the slice has grown. Replace the queue in `trips/internal/rebook/flow.go`:

<!-- edit: trips/internal/rebook/flow.go -->
~~~go
import (
	"container/heap"
	"fmt"
~~~

Replace it with:

~~~go
import (
	"fmt"
~~~

<!-- edit: trips/internal/rebook/flow.go -->
~~~go
	dist[s] = 0
	q := &queue{{s, 0}}
	for q.Len() > 0 {
		top := heap.Pop(q).(item)
		u := top.node
~~~

Replace it with:

~~~go
	dist[s] = 0
	q := queue{{s, 0}}
	for len(q) > 0 {
		top := q.pop()
		u := top.node
~~~

<!-- edit: trips/internal/rebook/flow.go -->
~~~go
				prev[e.to] = [2]int{u, i}
				heap.Push(q, item{e.to, d})
			}
~~~

Replace it with:

~~~go
				prev[e.to] = [2]int{u, i}
				q.push(item{e.to, d})
			}
~~~

<!-- edit: trips/internal/rebook/flow.go -->
~~~go
type item struct{ node, dist int }
type queue []item

func (q queue) Len() int           { return len(q) }
func (q queue) Less(i, j int) bool { return q[i].dist < q[j].dist }
func (q queue) Swap(i, j int)      { q[i], q[j] = q[j], q[i] }
func (q *queue) Push(x any)        { *q = append(*q, x.(item)) }
func (q *queue) Pop() any {
	old := *q
	x := old[len(old)-1]
	*q = old[:len(old)-1]
	return x
}
~~~

Replace it with:

~~~go
type item struct{ node, dist int }

// queue is a binary min-heap on dist. It stores items by value, so a push
// allocates nothing once the slice has grown.
type queue []item

func (q *queue) push(x item) {
	*q = append(*q, x)
	h := *q
	for i := len(h) - 1; i > 0; {
		parent := (i - 1) / 2
		if h[parent].dist <= h[i].dist {
			break
		}
		h[parent], h[i] = h[i], h[parent]
		i = parent
	}
}

func (q *queue) pop() item {
	h := *q
	top := h[0]
	last := len(h) - 1
	h[0] = h[last]
	h = h[:last]
	for i := 0; ; {
		small, l, r := i, 2*i+1, 2*i+2
		if l < len(h) && h[l].dist < h[small].dist {
			small = l
		}
		if r < len(h) && h[r].dist < h[small].dist {
			small = r
		}
		if small == i {
			break
		}
		h[i], h[small] = h[small], h[i]
		i = small
	}
	*q = h
	return top
}
~~~

`push` appends and then swaps the new item up while it's smaller than its parent at `(i−1)/2`. `pop` takes the root, moves the last item to the root, and swaps it down past its smaller child, at `2i+1` or `2i+2`, until neither child is smaller. Same algorithm, no interface.

~~~bash
go -C trips test -count=1 ./internal/rebook
go -C trips test -run '^$' -bench ClosedHub -benchmem ./internal/rebook
go -C trips build -o ../bin/ ./cmd/rebookbench
bin/rebookbench LHR
bin/rebookbench DXB | tail -4
~~~

<!-- run: go -C trips test -count=1 ./internal/rebook -->

<!-- run: go -C trips build -o ../bin/ ./cmd/rebookbench && bin/rebookbench DXB -->

~~~text
goos: linux
goarch: amd64
pkg: switchyard/trips/internal/rebook
cpu: AMD Ryzen 7 PRO 5850U with Radeon Graphics     
BenchmarkClosedHub/bellman-ford-16         	       5	 243559982 ns/op	68946395 B/op	   29435 allocs/op
BenchmarkClosedHub/dijkstra-16             	       6	 193335209 ns/op	141172969 B/op	   50035 allocs/op
PASS
ok  	switchyard/trips/internal/rebook	2.607s
~~~

~~~text
20000 bookings, 49545 passengers on 868 flights

LHR closed 1h: 541 groups, 1351 passengers stranded
  greedy            4.46 ms  cost  3245981  no seat  381  paths     0  arcs scanned         0
  bellman-ford     32.02 ms  cost  3077807  no seat  381  paths   608  arcs scanned   9890623
  dijkstra         34.00 ms  cost  3077807  no seat  381  paths   593  arcs scanned   2347094

LHR closed 4h: 727 groups, 1806 passengers stranded
  greedy            5.86 ms  cost  5697881  no seat  700  paths     0  arcs scanned         0
  bellman-ford     73.05 ms  cost  5176333  no seat  700  paths   849  arcs scanned  20036270
  dijkstra         60.16 ms  cost  5176333  no seat  700  paths   857  arcs scanned   4427262

LHR closed 8h: 1040 groups, 2615 passengers stranded
  greedy            8.21 ms  cost  9245642  no seat 1196  paths     0  arcs scanned         0
  bellman-ford    114.81 ms  cost  8551820  no seat 1196  paths  1206  arcs scanned  34802675
  dijkstra        106.94 ms  cost  8551820  no seat 1196  paths  1203  arcs scanned   8242956
DXB closed 8h: 1498 groups, 3736 passengers stranded
  greedy           17.92 ms  cost 11024119  no seat 1137  paths     0  arcs scanned         0
  bellman-ford    312.99 ms  cost  9932707  no seat 1137  paths  1811  arcs scanned  98594952
  dijkstra        255.20 ms  cost  9932707  no seat 1137  paths  1809  arcs scanned  21035052
~~~

Allocations fell from 5.7 million to 50 thousand per solve, and Dijkstra's time from about 520 ms to about 190 ms. Now it beats Bellman-Ford, by about 20% on Dubai's 3,736 passengers. That's real but modest, far from the "four times fewer arcs" the counts suggested. The reason is the shape of this network: source → order → flight → sink, plus a few reverse arcs. Paths are short, so Bellman-Ford settles in a handful of passes, while Dijkstra pays for a priority queue on every node it visits. On a deeper network, with long chains of reverse arcs, the gap would grow. The 141 MB per solve that's left is the queue, which grows from empty on every path, and the `dist` and `prev` slices, allocated afresh for every path. A memory profile puts the queue slightly ahead. That's the next target if you need one, and the exercises take it.

### Step 6: Break it: skip the potentials

In `MinCostFlow`, change the potential update `potential[v] += dist[v]` to `_ = dist[v]`, so the potentials stay at zero.

~~~bash
go -C trips test -count=1 ./internal/rebook
~~~

~~~text
--- FAIL: TestFlowMatchesBruteForce (0.00s)
panic: negative reduced cost -1578 on F2[1] -> G0(3) [recovered, repanicked]
testing.tRunner.func1.2({0x6cba08, 0xfd316198510})
testing.tRunner.func1()
panic({0x6cba08?, 0xfd316198510?})
switchyard/trips/internal/rebook.(*Network).dijkstra(0xfd316138db0, 0x0, {0xfd3161c83c0, 0x5, 0x80?}, 0xfd3161388f8)
switchyard/trips/internal/rebook.(*Network).MinCostFlow(0xfd3161e5db0, 0x0, 0x1, 0x3, 0x1, 0x0)
switchyard/trips/internal/rebook.(*Problem).Solve(0xfd31618aa80, 0x1, 0x0)
~~~

On the very first random problem, Dijkstra meets a reverse arc with a reduced cost of −1,578, the refund for taking passengers off a flight, and the assertion stops it. Without the panic, Dijkstra would silently settle nodes too early and return a plan that costs more than it should, and only the brute-force comparison would notice. Put the update back.

## Check it

~~~bash
go -C trips test -count=1 ./...
go -C trips test -run '^$' -bench ClosedHub -benchmem ./internal/rebook
~~~

Both methods match brute force. In the benchmark, Dijkstra makes tens of thousands of allocations per solve, not millions, and runs faster than Bellman-Ford.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `negative reduced cost` panic | Potentials aren't updated after each round, or are updated with the wrong sign |
| Dijkstra's cost differs from Bellman-Ford's | A stale queue entry was processed. Skip entries whose `dist` is larger than the node's current one |
| Dijkstra still makes millions of allocations | The queue still goes through `container/heap` or stores `any` |
| `pprof: no such file` | `-cpuprofile` writes the file in the package's module directory, here `trips/cpu.prof` |
| Benchmark times jump between runs | Close other programs, run it twice, and compare. Report the spread, not the best run |
| `rebookbench` prints `CHECK FAILED` | The solver returned an invalid plan. Fix that before reading any timing |

Next: [Run the reservations gate](08-run-the-reservations-gate.md).
