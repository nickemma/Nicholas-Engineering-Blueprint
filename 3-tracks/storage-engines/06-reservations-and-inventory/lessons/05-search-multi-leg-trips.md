# 05 Search multi-leg trips and measure them

> Storage engines track: Reservations and inventory · Time: ~7 h · Builds on: 04

## The problem

A search page has to answer "Lagos to New York, leaving after 06:00, two passengers in `M`" in well under a second, and every trip it shows must be bookable: the connections must work (the graph guarantees that now), and every leg must have two seats left in `M` or above. Getting the first part right is a graph search. Getting the second part fast means asking the inventory about seats without paying for it on every leg of every candidate.

There's a third, quieter problem in this lesson, and it isn't in the search at all. You'll find it the way you find most real performance problems: by measuring something, noticing a number that grows faster than it should, and looking underneath until you find which part is responsible.

## The mental model

A trip is a path through the time-expanded graph: board a departure at the origin, fly, transfer, walk the wait chain to a later departure, fly again, and stop at an arrival at the destination.

~~~text
 FirstDeparture(LOS, 06:00) ··wait··▶ ··wait··▶ LOS dep F0064 ──fly──▶ LHR arr ──transfer──▶ LHR dep ··wait··▶ LHR dep F0081 ──fly──▶ JFK arr  ✓
                                                                          (walk the wait chain up to MaxConnect)
~~~

Not every path is worth showing. One trip **dominates** another if it leaves no earlier, arrives no later and has no more legs. The answer to a search is the set of trips nothing dominates, the **Pareto set**, sorted by departure.

| Term | Meaning here |
|---|---|
| **Query** | Origin, destination, earliest departure, a departure window, the most legs, the longest connection |
| **Pareto set** | Trips that no other trip beats on departure, arrival and legs all at once |
| **Round trip** | One request to the `inv` child and its reply |
| **Floor** | The least a round trip to *any* child process costs on this machine, measured with `cat` |
| **p50, p99** | The latency that half, and 99%, of queries finish within |

## The pattern

**Measure each layer on its own, against a floor.** A number like "300 µs per request" means nothing by itself. Compare it with the least the same work could cost (a round trip to `cat`) and with the same code run without the layer around it (the state machine in-process). The gaps tell you where the time goes. Then fix the biggest gap, and check the fix the same way.

## Build it

### Step 1: Search the graph

Create `trips/internal/search/search.go`:

<!-- file: trips/internal/search/search.go -->
~~~go
// Package search finds multi-leg trips through a time-expanded schedule.
package search

import (
	"sort"

	"switchyard/trips/internal/schedule"
)

type Query struct {
	From, To   string
	After      int // earliest departure, minutes
	Window     int // depart no later than After+Window
	MaxLegs    int // 3 legs = 2 stops
	MaxConnect int // longest a passenger waits between flights
}

// Itinerary is a list of flights, as indexes into the schedule.
type Itinerary struct {
	Flights  []int
	Dep, Arr int
}

// Stats counts the work one search did.
type Stats struct {
	Arcs int // arcs followed
}

type searcher struct {
	g     *schedule.Graph
	q     Query
	path  []int
	seen  map[string]bool // airports already on the path
	found []Itinerary
	stats Stats
}

// Find returns every trip that no other trip beats: none leaves later,
// arrives no later and has no more legs. Results are sorted by departure.
func Find(g *schedule.Graph, q Query) ([]Itinerary, Stats) {
	s := &searcher{g: g, q: q, seen: map[string]bool{q.From: true}}
	if first, ok := g.FirstDeparture(q.From, q.After); ok {
		s.board(first, q.After+q.Window)
	}
	return pareto(s.found), s.stats
}

// board walks the wait chain from departure node n and tries every flight
// that leaves no later than limit.
func (s *searcher) board(n, limit int) {
	for n >= 0 && s.g.Nodes[n].Time <= limit {
		next := -1
		for _, a := range s.g.Out[n] {
			s.stats.Arcs++
			switch a.Kind {
			case schedule.Fly:
				s.fly(n, a.To)
			case schedule.Wait:
				next = a.To
			}
		}
		n = next
	}
}

func (s *searcher) fly(dep, arr int) {
	to := s.g.Nodes[arr]
	if s.seen[to.Airport] {
		return // no trip visits an airport twice
	}
	s.path = append(s.path, s.g.Nodes[dep].Flight)
	defer func() { s.path = s.path[:len(s.path)-1] }()
	if to.Airport == s.q.To {
		s.found = append(s.found, Itinerary{
			Flights: append([]int(nil), s.path...),
			Dep:     s.g.Flights[s.path[0]].Dep,
			Arr:     to.Time,
		})
		return
	}
	if len(s.path) == s.q.MaxLegs {
		return
	}
	s.seen[to.Airport] = true
	defer delete(s.seen, to.Airport)
	for _, a := range s.g.Out[arr] {
		s.stats.Arcs++
		if a.Kind == schedule.Transfer {
			s.board(a.To, to.Time+s.q.MaxConnect)
		}
	}
}

func pareto(all []Itinerary) []Itinerary {
	var keep []Itinerary
	for i, a := range all {
		beaten := false
		for j, b := range all {
			better := b.Dep >= a.Dep && b.Arr <= a.Arr && len(b.Flights) <= len(a.Flights)
			same := b.Dep == a.Dep && b.Arr == a.Arr && len(b.Flights) == len(a.Flights)
			if i != j && better && (!same || j < i) {
				beaten = true
				break
			}
		}
		if !beaten {
			keep = append(keep, a)
		}
	}
	sort.Slice(keep, func(i, j int) bool { return keep[i].Dep < keep[j].Dep })
	return keep
}
~~~

The search is a depth-first walk that uses all three arc kinds:

- `Find` boards at `FirstDeparture(From, After)`, the same binary search the transfer arcs use, with a limit of `After + Window`.
- `board` walks the wait chain from a departure node, and for every departure it passes before `limit` it follows the fly arc. It doesn't need a list of departures: the wait arcs *are* the list.
- `fly` adds the flight to the path. Reaching the destination records a trip. Otherwise, if there are legs to spare, it follows the arrival's transfer arc and boards again, with the limit now `arrival + MaxConnect`, so nobody waits more than six hours at a hub.
- `seen` holds the airports already on the path, so no trip goes LOS → LHR → LOS → …
- `pareto` compares every pair of trips and drops the dominated ones. Two identical trips keep only the first. That's O(k²) for k trips, fine for the few dozen a query finds.
- `Stats.Arcs` counts every arc the search looks at, so you can see how much of the graph a query touches.

Create `trips/internal/search/search_test.go`:

<!-- file: trips/internal/search/search_test.go -->
~~~go
package search

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"switchyard/trips/internal/schedule"
)

func load(t testing.TB, path string) []schedule.Flight {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	flights, err := schedule.Parse(f)
	if err != nil {
		t.Fatal(err)
	}
	return flights
}

func show(g *schedule.Graph, its []Itinerary) string {
	var b strings.Builder
	for _, it := range its {
		fmt.Fprintf(&b, "\n  %s -> %s:", schedule.Clock(it.Dep), schedule.Clock(it.Arr))
		for _, f := range it.Flights {
			fl := g.Flights[f]
			fmt.Fprintf(&b, " %s %s-%s", fl.ID, fl.From, fl.To)
		}
	}
	return b.String()
}

func TestSmallSchedule(t *testing.T) {
	g := schedule.Build(load(t, "../schedule/testdata/small.csv"), schedule.MCTs())
	q := Query{From: "LOS", To: "JFK", After: 0, Window: 1440, MaxLegs: 3, MaxConnect: 360}
	its, stats := Find(g, q)
	t.Logf("LOS-JFK, %d arcs followed:%s", stats.Arcs, show(g, its))
	if len(its) != 1 || g.Flights[its[0].Flights[1]].ID != "F3" {
		t.Fatal("want exactly LOS-LHR on F1 then F3")
	}
}
~~~

~~~bash
go -C trips test -count=1 -v -run TestSmallSchedule ./internal/search
~~~

<!-- run: go -C trips test -count=1 -v -run TestSmallSchedule ./internal/search -->

~~~text
=== RUN   TestSmallSchedule
    search_test.go:42: LOS-JFK, 7 arcs followed:
          0+08:00 -> 1+00:00: F1 LOS-LHR F3 LHR-JFK
--- PASS: TestSmallSchedule (0.00s)
PASS
ok  	switchyard/trips/internal/search	0.007s
~~~

On the six-flight schedule, Lagos to New York has exactly one answer, F1 then F3, found by looking at 7 arcs.

### Step 2: Check the search against brute force

A search can be wrong in quiet ways: it misses a trip and nobody notices, because nobody knew it existed. So build the same answer a second way that doesn't use the graph at all: start from every flight leaving the origin in the window, and extend each path with every flight in the list that leaves the right airport inside the connection window. It's slow and obvious, which is what a check should be.

Add it to `trips/internal/search/search_test.go`:

<!-- edit: trips/internal/search/search_test.go -->
~~~go
	"fmt"
	"os"
	"strings"
~~~

Replace it with:

~~~go
	"fmt"
	"math/rand/v2"
	"os"
	"reflect"
	"strings"
~~~

<!-- edit: trips/internal/search/search_test.go -->
~~~go
	}
}
~~~

Replace it with:

~~~go
	}
}

// brute builds trips straight from the flight list, without the graph.
func brute(flights []schedule.Flight, mct map[string]int, q Query) []Itinerary {
	var found []Itinerary
	var extend func(path []int, seen map[string]bool)
	extend = func(path []int, seen map[string]bool) {
		last := flights[path[len(path)-1]]
		if last.To == q.To {
			found = append(found, Itinerary{append([]int(nil), path...), flights[path[0]].Dep, last.Arr})
			return
		}
		if len(path) == q.MaxLegs || seen[last.To] {
			return
		}
		seen[last.To] = true
		defer delete(seen, last.To)
		for i, f := range flights {
			gap := f.Dep - last.Arr
			if f.From == last.To && gap >= mct[last.To] && gap <= q.MaxConnect && !seen[f.To] {
				extend(append(path, i), seen)
			}
		}
	}
	for i, f := range flights {
		if f.From == q.From && f.Dep >= q.After && f.Dep <= q.After+q.Window {
			extend([]int{i}, map[string]bool{q.From: true})
		}
	}
	return pareto(found)
}

func TestMatchesBruteForce(t *testing.T) {
	flights := schedule.Generate(7, 3)
	mct := schedule.MCTs()
	g := schedule.Build(flights, mct)
	rng := rand.New(rand.NewPCG(1, 2))
	codes := schedule.Airports
	total := 0
	for range 200 {
		from, to := codes[rng.IntN(len(codes))].Code, codes[rng.IntN(len(codes))].Code
		if from == to {
			continue
		}
		q := Query{From: from, To: to, After: rng.IntN(1440), Window: 360, MaxLegs: 3, MaxConnect: 360}
		got, _ := Find(g, q)
		want := brute(flights, mct, q)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%+v\ngraph:%s\nbrute force:%s", q, show(g, got), show(g, want))
		}
		total += len(got)
	}
	t.Logf("200 queries agreed with brute force, %d itineraries in all", total)
}
~~~

~~~bash
go -C trips test -count=1 -v -run TestMatchesBruteForce ./internal/search
~~~

<!-- run: go -C trips test -count=1 -v -run TestMatchesBruteForce ./internal/search -->

~~~text
=== RUN   TestMatchesBruteForce
    search_test.go:100: 200 queries agreed with brute force, 266 itineraries in all
--- PASS: TestMatchesBruteForce (0.08s)
PASS
ok  	switchyard/trips/internal/search	0.084s
~~~

200 random queries over the three-day schedule, and the graph search and brute force agree on every trip, down to the order.

### Step 3: Ask the inventory about seats

Now the search has to check seats. The simple way asks `inv` about each leg of each trip, one round trip at a time. The obvious improvement is to collect every leg the search found and ask once. You'll build both, so you can measure the difference.

Give `inv` a request that reads many legs at once. In `inventory/src/bin/inv.rs`:

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
//! line on stdout, in order. A request either applies a command at a time
//! the caller chose, or reads a leg's availability.
~~~

Replace it with:

~~~rust
//! line on stdout, in order. A request either applies a command at a time
//! the caller chose, or reads availability for one leg or many.
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust

/// A request carries `now` and `cmd` to apply a command, or `avail` to read.
/// Fields it doesn't use are left out.
#[derive(Deserialize)]
~~~

Replace it with:

~~~rust

/// A request carries `now` and `cmd` to apply a command, or `avail` or
/// `avail_many` to read. Fields it doesn't use are left out.
#[derive(Deserialize)]
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
    avail: Option<String>,
}
~~~

Replace it with:

~~~rust
    avail: Option<String>,
    avail_many: Option<Vec<String>>,
}
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
                avail: None,
            }) => json!(inv.apply(now, &cmd)),
~~~

Replace it with:

~~~rust
                avail: None,
                avail_many: None,
            }) => json!(inv.apply(now, &cmd)),
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
                avail: Some(leg),
            }) => match inv.available(&leg) {
~~~

Replace it with:

~~~rust
                avail: Some(leg),
                avail_many: None,
            }) => match inv.available(&leg) {
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
            },
            Ok(_) => json!(Outcome::Refused {
                reason: "send now and cmd, or avail".into()
            }),
~~~

Replace it with:

~~~rust
            },
            // One round trip for every leg a search needs.
            Ok(Request {
                now: None,
                cmd: None,
                avail: None,
                avail_many: Some(legs),
            }) => {
                let found: serde_json::Map<String, serde_json::Value> = legs
                    .into_iter()
                    .filter_map(|leg| Some((leg.clone(), json!(inv.available(&leg)?))))
                    .collect();
                json!({ "legs": found })
            }
            Ok(_) => json!(Outcome::Refused {
                reason: "send now and cmd, avail, or avail_many".into()
            }),
~~~

Unknown legs are simply left out of the reply. In `trips/internal/inv/client.go`, count round trips and add the batched read:

<!-- edit: trips/internal/inv/client.go -->
~~~go
	"sync"
)
~~~

Replace it with:

~~~go
	"sync"
	"sync/atomic"
)
~~~

<!-- edit: trips/internal/inv/client.go -->
~~~go
	out   *bufio.Scanner
}
~~~

Replace it with:

~~~go
	out   *bufio.Scanner
	calls atomic.Int64
}

// Calls counts the round trips made so far.
func (c *Client) Calls() int64 { return c.calls.Load() }
~~~

<!-- edit: trips/internal/inv/client.go -->
~~~go
	defer c.mu.Unlock()
	if _, err := c.stdin.Write(append(line, '\n')); err != nil {
~~~

Replace it with:

~~~go
	defer c.mu.Unlock()
	c.calls.Add(1)
	if _, err := c.stdin.Write(append(line, '\n')); err != nil {
~~~

<!-- edit: trips/internal/inv/client.go -->
~~~go
	return c.child.Wait()
}
~~~

Replace it with:

~~~go
	return c.child.Wait()
}

// AvailMany reads availability for many legs in one round trip. Unknown legs
// are left out of the result.
func (c *Client) AvailMany(legs []string) (map[string][4]uint32, error) {
	var reply struct {
		Legs map[string][4]uint32 `json:"legs"`
	}
	err := c.call(map[string][]string{"avail_many": legs}, &reply)
	return reply.Legs, err
}
~~~

`calls` is an `atomic.Int64`, so reading it never needs the lock. Now create `trips/internal/search/bookable.go`:

<!-- file: trips/internal/search/bookable.go -->
~~~go
package search

import (
	"math/rand/v2"

	"switchyard/trips/internal/inv"
	"switchyard/trips/internal/schedule"
)

// LoadLegs adds every flight to the inventory as a leg named by its flight
// ID: 5% overbooking, and M, B and Q capped at 80%, 50% and 20% of the limit.
func LoadLegs(c *inv.Client, flights []schedule.Flight, now int64) error {
	for _, f := range flights {
		seats := uint32(f.Seats)
		limit := seats + seats*5/100
		lower := [3]uint32{limit * 80 / 100, limit * 50 / 100, limit * 20 / 100}
		if _, err := c.Apply(now, inv.Command{
			Op: "add_leg", Leg: f.ID, Seats: seats, Allowance: limit - seats, Lower: &lower,
		}); err != nil {
			return err
		}
	}
	return nil
}

// Mode says how Bookable asks the inventory.
type Mode int

const (
	PerLeg  Mode = iota // one round trip per leg of every itinerary
	Batched             // one round trip per search
)

// Bookable keeps the itineraries with room for pax in class on every leg.
// It returns how many round trips it made to the inventory.
func Bookable(c *inv.Client, g *schedule.Graph, its []Itinerary, class int, pax uint32, mode Mode) ([]Itinerary, int, error) {
	avail := map[string][4]uint32{}
	trips := 0
	if mode == Batched {
		var legs []string
		for _, it := range its {
			for _, f := range it.Flights {
				legs = append(legs, g.Flights[f].ID)
			}
		}
		if len(legs) > 0 {
			got, err := c.AvailMany(legs)
			if err != nil {
				return nil, trips, err
			}
			avail, trips = got, 1
		}
	}
	var keep []Itinerary
	for _, it := range its {
		ok := true
		for _, f := range it.Flights {
			id := g.Flights[f].ID
			if mode == PerLeg {
				a, err := c.Avail(id)
				if err != nil {
					return nil, trips, err
				}
				trips++
				avail[id] = a
			}
			if avail[id][class] < pax {
				ok = false
				break
			}
		}
		if ok {
			keep = append(keep, it)
		}
	}
	return keep, trips, nil
}

// Fill sells a seeded share of every leg, from empty up to full, so some
// classes are closed when the searches run.
func Fill(c *inv.Client, flights []schedule.Flight, seed uint64, now int64) error {
	rng := rand.New(rand.NewPCG(seed, seed))
	for _, f := range flights {
		target := rng.IntN(f.Seats + 1)
		for sold := 0; sold < target; {
			n := uint32(1 + rng.IntN(6))
			k := rng.IntN(4)
			class := "YMBQ"[k : k+1]
			held, err := c.Apply(now, inv.Command{Op: "hold", Leg: f.ID, Class: class, Seats: n, TTL: 60_000})
			if err != nil {
				return err
			}
			if held.Result != "held" {
				// That class is closed. Try another next time round.
				sold++
				continue
			}
			if _, err := c.Apply(now, inv.Command{Op: "confirm", Hold: held.Hold}); err != nil {
				return err
			}
			sold += int(n)
		}
	}
	return nil
}
~~~

- `LoadLegs` adds every flight as a leg named by its flight ID, with 5% overbooking and nested limits at 80%, 50% and 20%.
- `Fill` sells a seeded share of each flight, anywhere from empty to full, through holds that are confirmed straight away. When a class is closed it moves on. Without it every class would be open and the filter would have nothing to filter.
- `Bookable` keeps the trips with `pax` seats in `class` on every leg. In `PerLeg` mode it reads each leg as it checks it. In `Batched` mode it reads every leg in one `AvailMany` call first. It returns how many round trips it made.

Two commands use them. Create `trips/cmd/search/main.go`, which answers one query and prints each trip with the seats left on every leg:

<!-- file: trips/cmd/search/main.go -->
~~~go
// Command search answers one query against a generated schedule and a
// partly sold inventory.
//
//	INV_BIN=... search FROM TO DAY+HH:MM CLASS PAX
package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"

	"switchyard/trips/internal/inv"
	"switchyard/trips/internal/schedule"
	"switchyard/trips/internal/search"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "search:", err)
		os.Exit(2)
	}
}

// minutes parses day+HH:MM.
func minutes(s string) (int, error) {
	var d, h, m int
	if _, err := fmt.Sscanf(s, "%d+%d:%d", &d, &h, &m); err != nil {
		return 0, fmt.Errorf("time %q: want DAY+HH:MM", s)
	}
	return d*1440 + h*60 + m, nil
}

func run(args []string) error {
	if len(args) != 5 {
		return fmt.Errorf("usage: search FROM TO DAY+HH:MM CLASS PAX")
	}
	after, err := minutes(args[2])
	if err != nil {
		return err
	}
	class := strings.Index("YMBQ", args[3])
	pax, err := strconv.Atoi(args[4])
	if class < 0 || len(args[3]) != 1 || err != nil || pax < 1 {
		return fmt.Errorf("class is one of Y M B Q, pax is a positive number")
	}
	flights := schedule.Generate(7, 3)
	g := schedule.Build(flights, schedule.MCTs())
	c, err := inv.Start(os.Getenv("INV_BIN"))
	if err != nil {
		return err
	}
	defer c.Close()
	if err := search.LoadLegs(c, flights, 0); err != nil {
		return err
	}
	if err := search.Fill(c, flights, 7, 0); err != nil {
		return err
	}
	q := search.Query{From: args[0], To: args[1], After: after, Window: 360, MaxLegs: 3, MaxConnect: 360}
	all, stats := search.Find(g, q)
	ok, trips, err := search.Bookable(c, g, all, class, uint32(pax), search.Batched)
	if err != nil {
		return err
	}
	bookable := map[int]bool{}
	for _, it := range ok {
		bookable[it.Dep*100000+it.Arr] = true
	}
	fmt.Printf("%d itineraries, %d bookable in %s for %d, %d arcs followed, %d inventory round trip(s)\n",
		len(all), len(ok), args[3], pax, stats.Arcs, trips)
	for _, it := range all {
		mark := "full"
		if bookable[it.Dep*100000+it.Arr] {
			mark = "ok  "
		}
		fmt.Printf("%s  %s -> %s ", mark, schedule.Clock(it.Dep), schedule.Clock(it.Arr))
		for _, f := range it.Flights {
			fl := flights[f]
			a, _ := c.Avail(fl.ID)
			fmt.Printf(" %s %s-%s %s:%d", fl.ID, fl.From, fl.To, args[3], a[class])
		}
		fmt.Println()
	}
	return nil
}
~~~

And `trips/cmd/searchbench/main.go`, which measures:

<!-- file: trips/cmd/searchbench/main.go -->
~~~go
// Command searchbench loads DAYS of schedule into the inventory, then runs
// the same seeded queries three ways: search only, availability one leg at a
// time, and availability in one batch. QUERIES 0 stops after the load.
//
//	INV_BIN=... searchbench DAYS QUERIES
package main

import (
	"bufio"
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"reflect"
	"slices"
	"strconv"
	"time"

	"switchyard/trips/internal/inv"
	"switchyard/trips/internal/schedule"
	"switchyard/trips/internal/search"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "searchbench:", err)
		os.Exit(2)
	}
}

func run(args []string) error {
	if len(args) != 2 {
		return fmt.Errorf("usage: searchbench DAYS QUERIES")
	}
	days, err1 := strconv.Atoi(args[0])
	n, err2 := strconv.Atoi(args[1])
	if err1 != nil || err2 != nil || days < 1 || n < 0 {
		return fmt.Errorf("DAYS and QUERIES are whole numbers")
	}
	floor, err := pingPong()
	if err != nil {
		return err
	}
	fmt.Printf("floor: %.1f µs per round trip to cat\n", floor)
	flights := schedule.Generate(7, days)
	g := schedule.Build(flights, schedule.MCTs())
	c, err := inv.Start(os.Getenv("INV_BIN"))
	if err != nil {
		return err
	}
	defer c.Close()
	start := time.Now()
	if err := search.LoadLegs(c, flights, 0); err != nil {
		return err
	}
	if err := search.Fill(c, flights, 7, 0); err != nil {
		return err
	}
	load := time.Since(start)
	fmt.Printf("load: %d flights, %d round trips in %v (%.1f µs each)\n",
		len(flights), c.Calls(), load.Round(time.Millisecond),
		float64(load.Microseconds())/float64(c.Calls()))
	if n == 0 {
		return nil
	}

	rng := rand.New(rand.NewPCG(11, 12))
	var queries []search.Query
	for len(queries) < n {
		a, b := schedule.Airports[rng.IntN(20)].Code, schedule.Airports[rng.IntN(20)].Code
		if a != b {
			queries = append(queries, search.Query{From: a, To: b, After: rng.IntN(days * 1440),
				Window: 360, MaxLegs: 3, MaxConnect: 360})
		}
	}
	var results [3][][]search.Itinerary
	for m, name := range []string{"search only", "per leg", "batched"} {
		lat := make([]time.Duration, 0, n)
		before := c.Calls()
		found := 0
		t0 := time.Now()
		for _, q := range queries {
			t := time.Now()
			its, _ := search.Find(g, q)
			if m > 0 {
				its, _, err = search.Bookable(c, g, its, 1, 2, search.Mode(m-1))
				if err != nil {
					return err
				}
			}
			lat = append(lat, time.Since(t))
			found += len(its)
			results[m] = append(results[m], its)
		}
		total := time.Since(t0)
		slices.Sort(lat)
		fmt.Printf("%-11s  %5.0f queries/s  p50 %7.1f µs  p99 %7.1f µs  max %7.1f µs  %.1f round trips/query  %d itineraries\n",
			name, float64(n)/total.Seconds(), us(lat[n/2]), us(lat[n*99/100]), us(lat[n-1]),
			float64(c.Calls()-before)/float64(n), found)
	}
	if !reflect.DeepEqual(results[1], results[2]) {
		return fmt.Errorf("per-leg and batched answers differ")
	}
	fmt.Println("per-leg and batched kept the same itineraries")
	return nil
}

// pingPong times a line sent to cat and read back: the least a round trip
// to any child process can cost on this machine.
func pingPong() (float64, error) {
	cat := exec.Command("cat")
	in, err := cat.StdinPipe()
	if err != nil {
		return 0, err
	}
	out, err := cat.StdoutPipe()
	if err != nil {
		return 0, err
	}
	if err := cat.Start(); err != nil {
		return 0, err
	}
	defer cat.Wait()
	defer in.Close()
	scan := bufio.NewScanner(out)
	line := []byte(`{"avail":"F0001"}` + "\n")
	const rounds = 5000
	t := time.Now()
	for range rounds {
		if _, err := in.Write(line); err != nil {
			return 0, err
		}
		scan.Scan()
	}
	return us(time.Since(t)) / rounds, nil
}

func us(d time.Duration) float64 { return float64(d.Nanoseconds()) / 1000 }
~~~

`searchbench` first times 5,000 round trips to `cat`, the floor. Then it loads `DAYS` of schedule and reports the load's round trips and time. Then, unless `QUERIES` is 0, it runs the same seeded queries three ways (search only, per leg, batched), records each query's latency, and prints throughput and percentiles. It also checks that both seat filters kept exactly the same trips, because a faster wrong answer isn't an improvement.

Timing a debug build measures the debug build, so build everything optimised, into `bin/`:

~~~bash
cargo build --locked --quiet --release --manifest-path inventory/Cargo.toml
go -C trips build -o ../bin/ ./cmd/...
export INV_BIN="$PWD/inventory/target/release/inv"
time bin/search LOS JFK 0+06:00 M 2
~~~

<!-- run: cargo build --locked --quiet --release --manifest-path inventory/Cargo.toml && go -C trips build -o ../bin/ ./cmd/... && INV_BIN="$PWD/inventory/target/release/inv" bin/search LOS JFK 0+06:00 M 2 -->

~~~text
1 itineraries, 1 bookable in M for 2, 395 arcs followed, 1 inventory round trip(s)
ok    0+10:32 -> 1+02:36  F0064 LOS-LHR M:29 F0081 LHR-JFK M:84

real	0m19.482s
user	0m9.401s
sys	0m11.368s
~~~

`go build -o ../bin/ ./cmd/...` builds every command under `trips/cmd` into `bin/` in the workspace. One trip, two seats left on each leg, found by looking at 395 arcs, with one round trip to check its seats. And it took **19 seconds**. Nearly all of that is the load: setting up 868 legs and selling into them before the query runs. That's a fixed cost of this tool, not of searching. But 19 seconds is a lot for a few tens of thousands of small requests, so look at it.

### Step 4: Look underneath the load

Load one, two and three days, and compare each load's cost per round trip with the floor:

~~~bash
for d in 1 2 3; do bin/searchbench $d 0; done
~~~

<!-- run: INV_BIN="$PWD/inventory/target/release/inv" bin/searchbench 1 0 -->

~~~text
floor: 197.0 µs per round trip to cat
load: 274 flights, 15553 round trips in 5.299s (340.7 µs each)
floor: 206.3 µs per round trip to cat
load: 568 flights, 31368 round trips in 12.11s (386.1 µs each)
floor: 206.6 µs per round trip to cat
load: 868 flights, 48476 round trips in 20.135s (415.4 µs each)
~~~

Your numbers will be different. Process wake-ups cost more on some machines than others, and even on one machine the floor moves between runs, so always read a round trip against the floor measured in the same run. Two things stand out here:

1. Even the floor is about 200 µs. A round trip through a pipe means the writer's process goes to sleep and the reader's is woken up, twice. Waking a sleeping process is the expensive part, far more than copying 100 bytes.
2. The round trips cost more as the load grows: about 140 µs above the floor for one day, 180 for two, 210 for three. Each request is the same size. Something is doing more work per request as the state gets bigger.

To see the round trips as the kernel does, count the system calls. If you have `strace` (`sudo apt install strace` on Debian and Ubuntu), run the one-day load under it. `-f` follows child processes, `-c` prints a summary instead of every call, and `-e trace=read,write` keeps only those two:

~~~bash
strace -f -c -S calls -e trace=read,write -o strace.txt bin/searchbench 1 0 > /dev/null
cat strace.txt
~~~

~~~text
% time     seconds  usecs/call     calls    errors syscall
------ ----------- ----------- --------- --------- ----------------
 44.83    2.256835          42     53005     11882 read
 55.17    2.777905          67     41109           write
------ ----------- ----------- --------- --------- ----------------
100.00    5.034740          53     94114     11882 total
~~~

Check the arithmetic: 15,553 round trips to `inv` and 5,000 to `cat`, each one a write and a read on each side, make 2 × (15,553 + 5,000) = 41,106 writes. strace counted 41,109: the protocol's 41,106 plus three writes outside it, two of which are the lines `searchbench` prints. The reads include about 11,900 "errors". Those are `EAGAIN`: Go sets pipes to non-blocking mode, tries a read, and when the reply isn't there yet, parks the goroutine and waits for the kernel to say the pipe is readable. Nothing is wrong. You're watching Go's scheduler at work. So the protocol is exactly what it should be, one write and one read per request. The extra time must be inside `inv`.

### Step 5: Measure the state machine on its own

Take the pipe out of the picture. Create `inventory/examples/applycost.rs`, which applies holds and confirms to an `Inventory` directly, in-process, and times them:

<!-- file: inventory/examples/applycost.rs -->
~~~rust
//! Times the state machine alone, with no process in between: N holds, each
//! one confirmed straight away, spread over N / 50 legs.
//!
//!     cargo run --release --example applycost

use std::time::Instant;

use inventory::{Command, Inventory, Outcome};

fn main() {
    for n in [10_000u64, 20_000, 40_000] {
        let mut inv = Inventory::default();
        let legs = n / 50;
        for l in 0..legs {
            inv.apply(
                0,
                &Command::AddLeg {
                    leg: format!("L{l}"),
                    seats: 200,
                    allowance: 0,
                    lower: [200, 200, 200],
                },
            );
        }
        let start = Instant::now();
        for i in 0..n {
            let hold = Command::Hold {
                leg: format!("L{}", i % legs),
                class: 'Y',
                seats: 1,
                ttl: 900_000,
            };
            if let Outcome::Held { hold, .. } = inv.apply(i, &hold) {
                inv.apply(i, &Command::Confirm { hold });
            }
        }
        let took = start.elapsed();
        println!(
            "{n:>6} holds: {:>9.1} ms  {:>7.2} µs per command",
            took.as_secs_f64() * 1e3,
            took.as_secs_f64() * 1e6 / (2 * n) as f64
        );
    }
}
~~~

Cargo builds files in `examples/` as programs that use the library, and `cargo run --example applycost` runs one.

~~~bash
cargo run --quiet --release --manifest-path inventory/Cargo.toml --example applycost
~~~

<!-- run: cargo run --quiet --release --manifest-path inventory/Cargo.toml --example applycost -->

~~~text
 10000 holds:     648.0 ms    32.40 µs per command
 20000 holds:    2644.7 ms    66.12 µs per command
 40000 holds:   10523.4 ms   131.54 µs per command
~~~

Twice the holds, four times the time: the cost per command doubles every time the holds double. That's quadratic, and the culprit is the line from lesson 02 you were asked to remember: `expire` walks **every hold ever made**, on every command, to find the few whose deadline has passed. Ticketed and released holds stay in the map (they answer retries), so the walk only gets longer. 40,000 holds is a modest day on one route. In the capstone, every replica runs `apply` for every command, so this cost would be paid three times over, inside Raft's apply loop.

The fix is to keep the **active** holds in a second structure ordered by deadline, so `expire` looks at the earliest deadline and stops at the first one still in the future. A `BTreeSet<(Millis, u64)>` does exactly that: tuples sort by their first field, the deadline, and then by the hold ID, which keeps entries unique and the order deterministic. Make these changes to `inventory/src/state.rs`:

<!-- edit: inventory/src/state.rs -->
~~~rust
use std::collections::BTreeMap;
~~~

Replace it with:

~~~rust
use std::collections::{BTreeMap, BTreeSet};
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
    next_hold: u64,
}
~~~

Replace it with:

~~~rust
    next_hold: u64,
    /// Active holds by deadline, so expiry looks only at the ones due.
    due: BTreeSet<(Millis, u64)>,
}
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
                );
                Outcome::Held {
~~~

Replace it with:

~~~rust
                );
                self.due.insert((deadline, self.next_hold));
                Outcome::Held {
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
            Status::Active => {
                hold.status = Status::Ticketed;
~~~

Replace it with:

~~~rust
            Status::Active => {
                self.due.remove(&(hold.deadline, id));
                hold.status = Status::Ticketed;
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
            Status::Active => {
                hold.status = Status::Released;
~~~

Replace it with:

~~~rust
            Status::Active => {
                self.due.remove(&(hold.deadline, id));
                hold.status = Status::Released;
~~~

<!-- edit: inventory/src/state.rs -->
~~~rust
    fn expire(&mut self) {
        for hold in self.holds.values_mut() {
            if hold.status == Status::Active && hold.deadline <= self.clock {
                hold.status = Status::Expired;
                self.legs
                    .get_mut(&hold.leg)
                    .unwrap()
                    .release(hold.class, hold.seats);
            }
        }
~~~

Replace it with:

~~~rust
    fn expire(&mut self) {
        while let Some(&(deadline, id)) = self.due.first() {
            if deadline > self.clock {
                break;
            }
            self.due.pop_first();
            let hold = self.holds.get_mut(&id).unwrap();
            hold.status = Status::Expired;
            self.legs
                .get_mut(&hold.leg)
                .unwrap()
                .release(hold.class, hold.seats);
        }
~~~

- `due` holds `(deadline, id)` for every active hold.
- `Hold` adds an entry. `confirm` and `release` remove it when an active hold ends.
- `expire` now takes entries from the front with `first` and `pop_first`, and stops at the first deadline still in the future. It does work only for holds that actually expire.

~~~bash
cargo test --locked --quiet --manifest-path inventory/Cargo.toml
cargo run --quiet --release --manifest-path inventory/Cargo.toml --example applycost
~~~

<!-- run: cargo test --locked --quiet --manifest-path inventory/Cargo.toml -->

<!-- run: cargo run --quiet --release --manifest-path inventory/Cargo.toml --example applycost -->

~~~text
 10000 holds:       9.6 ms     0.48 µs per command
 20000 holds:      19.0 ms     0.47 µs per command
 40000 holds:      37.1 ms     0.46 µs per command
~~~

Under half a microsecond per command, whatever the size: linear. At 40,000 holds that's 37 ms instead of 10.5 seconds, about 280 times faster. The lesson 02 tests still pass, including the seat equation over 90,000 random entries, which checks that the new index never disagrees with the holds' statuses. Rebuild and repeat the load measurement:

~~~bash
cargo build --locked --quiet --release --manifest-path inventory/Cargo.toml
for d in 1 2 3; do bin/searchbench $d 0; done
time bin/search LOS JFK 0+06:00 M 2
~~~

<!-- run: cargo build --locked --quiet --release --manifest-path inventory/Cargo.toml -->

~~~text
floor: 198.4 µs per round trip to cat
load: 274 flights, 15553 round trips in 4.649s (298.9 µs each)
floor: 187.9 µs per round trip to cat
load: 568 flights, 31368 round trips in 9.288s (296.1 µs each)
floor: 183.3 µs per round trip to cat
load: 868 flights, 48476 round trips in 13.939s (287.6 µs each)
1 itineraries, 1 bookable in M for 2, 395 arcs followed, 1 inventory round trip(s)
ok    0+10:32 -> 1+02:36  F0064 LOS-LHR M:29 F0081 LHR-JFK M:84

real	0m14.058s
user	0m4.472s
sys	0m10.946s
~~~

The cost per round trip is flat now, about 290 µs whatever the size, and what's left above the floor is JSON and the work of the command itself. The one-query load dropped from 19 to 14 seconds. It's still slow, because 48,000 separate round trips at 300 µs each is about 14 seconds: the remaining cost is the process boundary itself. Lesson 02's state machine was correct all along. It just did far more work than it needed to, and the pipe hid it. Without measuring each layer separately you'd have blamed the pipe for all of it.

### Step 6: Compare the seat filters

Now the question the lesson started with. Run 2,000 queries the three ways:

~~~bash
bin/searchbench 3 2000
~~~

<!-- run: INV_BIN="$PWD/inventory/target/release/inv" bin/searchbench 3 2000 -->

~~~text
floor: 200.0 µs per round trip to cat
load: 868 flights, 48476 round trips in 14.829s (305.9 µs each)
search only  85009 queries/s  p50     7.9 µs  p99    77.7 µs  max   514.0 µs  0.0 round trips/query  2384 itineraries
per leg       1371 queries/s  p50   621.5 µs  p99  2791.7 µs  max  3956.1 µs  2.4 round trips/query  2364 itineraries
batched       4024 queries/s  p50   301.9 µs  p99   591.9 µs  max  1041.2 µs  0.7 round trips/query  2364 itineraries
per-leg and batched kept the same itineraries
~~~

Read it row by row:

- **Search only:** around 85,000 queries a second, with half under 8 µs. Walking the graph is cheap.
- **Per leg:** 2.4 round trips per query on average, each about the floor or more, so the median query costs about 620 µs and the slow ones nearly 3 ms. Over 98% of each query's time is waiting on the pipe.
- **Batched:** 0.7 round trips per query (queries with no trips skip the call entirely), about three times the throughput, and a p99 nearly five times lower. Same trips kept, as the last line checks.

Run it twice and compare: throughput moves by a few percent between runs, and p99 and max move more. That's why a performance claim needs its own variance next to it, not one lucky run. The capstone sets its search targets from numbers like these, measured first.

### Step 7: Break it: wait only at the origin

A tempting simplification is "at a hub, take the first connecting flight". In `board`, keep following wait arcs only while the path is empty:

~~~go
			case schedule.Wait:
				if len(s.path) == 0 {
					next = a.To // keep waiting only at the origin
				}
~~~

~~~bash
go -C trips test -count=1 ./internal/search
~~~

~~~text
--- FAIL: TestMatchesBruteForce (0.00s)
    search_test.go:96: {From:JFK To:CDG After:1129 Window:360 MaxLegs:3 MaxConnect:360}
        graph:
        brute force:
          0+19:03 -> 1+18:47: F0509 JFK-ADD F0506 ADD-CDG
          0+22:43 -> 1+22:12: F0539 JFK-ADD F0536 ADD-CDG
FAIL
FAIL	switchyard/trips/internal/search	0.010s
FAIL
~~~

The first connection after the MCT from JFK at Addis Ababa wasn't one to Paris, so the broken search found nothing. Brute force found two trips. The small-schedule test still passed, because F3 happened to be the first connection there: one example is not a check. Put the wait arc back.

## Check it

~~~bash
go -C trips test -count=1 ./...
INV_BIN="$PWD/inventory/target/release/inv" go -C trips test -count=1 ./internal/orders
cargo run --quiet --release --manifest-path inventory/Cargo.toml --example applycost
~~~

The searches agree with brute force, `applycost` shows a flat cost per command, and in your `searchbench` run, batched beats per-leg on throughput and p99 while keeping the same trips.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| The graph finds fewer trips than brute force | The wait chain stops early, or `seen` isn't cleared when the walk backs out |
| The graph finds more trips | The transfer limit or `MaxLegs` differs between the two, or `seen` doesn't include the origin |
| `per-leg and batched answers differ` | `AvailMany` drops a leg it should return, or the class index differs between modes |
| `applycost` still grows 4× per doubling | `expire` still walks `holds`, or `confirm` and `release` don't remove the `due` entry |
| `attempt to subtract with overflow` after the fix | A hold expired twice: its `due` entry wasn't removed when it was ticketed or released |
| Every round trip is several milliseconds | You're timing a debug build. Build with `--release` |

Next: [Rebook stranded passengers with min-cost flow](06-rebook-with-min-cost-flow.md).
