# 04 Build a time-expanded schedule graph

> Storage engines track: Reservations and inventory · Time: ~5 h · Builds on: 03

## The problem

A traveller wants to go from Lagos to New York. There's no direct flight, so the answer is a pair of flights through a hub. But not any pair: the second flight has to leave after the first one lands, with enough time to get off one aircraft, through the terminal and onto the next. Airports publish that least time as the **minimum connection time (MCT)**. Ninety minutes at a big hub is common. A trip that ignores it looks fine on screen and fails in the terminal, with a passenger running for a gate that's already closed.

The tempting model is a graph with one node per airport and one arc per flight. It's wrong for this job, because it forgets time. "Lagos to London, then London to New York" exists on that graph whether the London flight leaves 3 hours after landing or 30 minutes before. You'd have to check times as a special case on every step of every search.

This lesson builds a graph in which time is part of the structure, so every path through it is a trip a passenger could actually make. Lesson 05 searches it.

## The mental model

Make **one node per event**, not per airport: a flight departing from an airport at a time, or arriving at one. Then connect the events with three kinds of arc:

~~~text
 LOS dep F1 08:00 ──fly──▶ LHR arr F1 14:30
                                │
                          transfer: the first departure at or after 14:30 + 90 min
                                ▼
 LHR dep F2 15:30 ··wait··▶ LHR dep F3 16:15 ··wait··▶ LHR dep F4 16:40 ··wait··▶ LHR dep F6 20:00
       │                         │                          │                          │
      fly                       fly                        fly                        fly
       ▼                         ▼                          ▼                          ▼
 JFK arr F2 23:15          JFK arr F3 00:00+1         AMS arr F4 18:00           LOS arr F6 02:30+1
~~~

| Arc | From → to | Means |
|---|---|---|
| **Fly** | a departure → the same flight's arrival | Being on board |
| **Wait** | a departure → the next departure at the same airport | Staying at the airport a little longer |
| **Transfer** | an arrival → the first departure at least the MCT later | Making a connection |

The trick is the transfer arc. It doesn't point at every departure a passenger could make, only the **first** one. All the later ones are reachable from it by walking the wait chain. So each arrival gets one transfer arc, not dozens, and the MCT is enforced once, when the graph is built, instead of on every search.

Times are minutes after midnight UTC on day 0 of the schedule, shown as `day+HH:MM`. Using one clock for every airport keeps time zones out of the arithmetic. They're a display problem.

## The pattern

**Put the constraint into the structure.** If a rule has to hold for every path, such as "connections respect the MCT" or "time never runs backwards", build the graph so that paths breaking it don't exist. Then check the structure itself with a test that walks every arc. A search over that graph can't produce an illegal trip, however it's written.

## Build it

### Step 1: Draw it by hand first

Here's a six-flight schedule, one flight per line: an ID, from, to, departure and arrival in minutes, and seats.

~~~text
# id,from,to,dep,arr,seats  (times in minutes after midnight UTC, day 0)
F1,LOS,LHR,480,870,180
F2,LHR,JFK,930,1395,280
F3,LHR,JFK,975,1440,280
F4,LHR,AMS,1000,1080,120
F5,ACC,LHR,500,880,180
F6,LHR,LOS,1200,1590,180
~~~

Turn the minutes into times (480 is 08:00). LHR's MCT is 90 minutes. Which LHR departures can a passenger on F1 connect to? And one on F5, from Accra? Sketch the LHR part of the graph: the departure nodes in time order, the wait arcs between them, and one transfer arc from each arrival.

<details>
<summary>Hint</summary>

F1 lands at 14:30, so the earliest connection is at 16:00. F2 leaves at 15:30, too soon, so F1's transfer arc points to F3 at 16:15. From F3, the wait chain also reaches F4 and F6. F5 lands at 14:40, so the earliest it can connect is 16:10. Its transfer arc points to F3 as well.

</details>

### Step 2: Read and generate schedules

Save the schedule above as `trips/internal/schedule/testdata/small.csv`:

<!-- file: trips/internal/schedule/testdata/small.csv -->
~~~text
# id,from,to,dep,arr,seats  (times in minutes after midnight UTC, day 0)
F1,LOS,LHR,480,870,180
F2,LHR,JFK,930,1395,280
F3,LHR,JFK,975,1440,280
F4,LHR,AMS,1000,1080,120
F5,ACC,LHR,500,880,180
F6,LHR,LOS,1200,1590,180
~~~

Go tools ignore directories named `testdata`, so it's the conventional place for files that tests read. Now create `trips/internal/schedule/schedule.go`:

<!-- file: trips/internal/schedule/schedule.go -->
~~~go
// Package schedule reads a flight schedule and turns it into a graph.
package schedule

import (
	"bufio"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"strconv"
	"strings"
)

// Flight is one departure on one date. Times are minutes after midnight UTC
// on day 0 of the schedule.
type Flight struct {
	ID    string
	From  string
	To    string
	Dep   int
	Arr   int
	Seats int
}

// Clock renders minutes as day+HH:MM, e.g. 1+07:05.
func Clock(m int) string {
	return fmt.Sprintf("%d+%02d:%02d", m/1440, m%1440/60, m%60)
}

// Parse reads lines of "id,from,to,dep,arr,seats" with times in minutes.
// Blank lines and lines starting with # are skipped.
func Parse(r io.Reader) ([]Flight, error) {
	var flights []Flight
	scan := bufio.NewScanner(r)
	for n := 1; scan.Scan(); n++ {
		line := strings.TrimSpace(scan.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		f := strings.Split(line, ",")
		if len(f) != 6 {
			return nil, fmt.Errorf("line %d: want 6 fields, got %d", n, len(f))
		}
		var nums [3]int
		for i, s := range f[3:] {
			v, err := strconv.Atoi(s)
			if err != nil {
				return nil, fmt.Errorf("line %d: %v", n, err)
			}
			nums[i] = v
		}
		if nums[1] <= nums[0] {
			return nil, fmt.Errorf("line %d: %s arrives before it departs", n, f[0])
		}
		flights = append(flights, Flight{f[0], f[1], f[2], nums[0], nums[1], nums[2]})
	}
	return flights, scan.Err()
}

// Airport is a code, a position, and its minimum connection time: the least
// time a passenger needs between arriving and departing there.
type Airport struct {
	Code     string
	Lat, Lon float64
	MCT      int
}

// Airports used by the generated schedule. Positions are approximate.
var Airports = []Airport{
	{"LHR", 51.5, -0.5, 90}, {"DXB", 25.3, 55.4, 75}, {"ADD", 9.0, 38.8, 60},
	{"LOS", 6.6, 3.3, 60}, {"ABV", 9.0, 7.3, 45}, {"ACC", 5.6, -0.2, 45},
	{"NBO", -1.3, 36.9, 50}, {"JNB", -26.1, 28.2, 60}, {"CAI", 30.1, 31.4, 60},
	{"CMN", 33.4, -7.6, 50}, {"DSS", 14.7, -17.1, 45}, {"KGL", -1.9, 30.1, 40},
	{"CDG", 49.0, 2.5, 80}, {"AMS", 52.3, 4.8, 50}, {"FRA", 50.0, 8.6, 45},
	{"JFK", 40.6, -73.8, 90}, {"BOM", 19.1, 72.9, 75}, {"SIN", 1.4, 104.0, 60},
	{"IST", 41.3, 28.8, 60}, {"DOH", 25.3, 51.6, 45},
}

func airport(code string) Airport {
	for _, a := range Airports {
		if a.Code == code {
			return a
		}
	}
	panic("unknown airport " + code)
}

// blockMinutes estimates gate-to-gate time: great-circle distance at
// 800 km/h, plus 30 minutes for taxi, climb and approach.
func blockMinutes(a, b Airport) int {
	rad := math.Pi / 180
	cos := math.Sin(a.Lat*rad)*math.Sin(b.Lat*rad) +
		math.Cos(a.Lat*rad)*math.Cos(b.Lat*rad)*math.Cos((a.Lon-b.Lon)*rad)
	km := 6371 * math.Acos(math.Min(1, cos))
	return 30 + int(km/800*60)
}

// Generate builds a hub-and-spoke schedule. Each hub runs waves: spokes fly
// in, then fly out about two hours later, so passengers can connect.
// The same seed always gives the same schedule.
func Generate(seed uint64, days int) []Flight {
	rng := rand.New(rand.NewPCG(seed, seed^0x5eed))
	hubs := Airports[:3]
	var flights []Flight
	n := 0
	add := func(from, to Airport, dep int) {
		if dep < 0 {
			return // would leave before the schedule starts
		}
		n++
		flights = append(flights, Flight{
			ID: fmt.Sprintf("F%04d", n), From: from.Code, To: to.Code,
			Dep: dep, Arr: dep + blockMinutes(from, to),
			Seats: []int{120, 180, 280}[rng.IntN(3)],
		})
	}
	for day := range days {
		for _, hub := range hubs {
			for wave := range 4 {
				bank := day*1440 + 6*60 + wave*4*60 // 06:00, 10:00, 14:00, 18:00 UTC
				for _, spoke := range Airports {
					if spoke.Code == hub.Code || rng.IntN(3) == 0 {
						continue
					}
					block := blockMinutes(spoke, hub)
					// Arrive in the hour before the bank, leave in the hour after.
					add(spoke, hub, bank-block-rng.IntN(60))
					add(hub, spoke, bank+30+rng.IntN(60))
				}
			}
		}
	}
	return flights
}

// Write prints flights in the format Parse reads.
func Write(w io.Writer, flights []Flight) error {
	for _, f := range flights {
		if _, err := fmt.Fprintf(w, "%s,%s,%s,%d,%d,%d\n", f.ID, f.From, f.To, f.Dep, f.Arr, f.Seats); err != nil {
			return err
		}
	}
	return nil
}

// MCTs returns the minimum connection time at each known airport.
func MCTs() map[string]int {
	m := map[string]int{}
	for _, a := range Airports {
		m[a.Code] = a.MCT
	}
	return m
}
~~~

- `Parse` reads the CSV format line by line, skipping comments, and refuses a flight that arrives before it departs. That's the first structural rule, checked at the door.
- `Airports` lists 20 real airports with approximate positions and an MCT each. Real MCTs depend on the terminal and on whether the connection crosses a border. One number per airport is a simplification that keeps the rule visible.
- `blockMinutes` estimates gate-to-gate time from the great-circle distance: the shortest path over the Earth's surface, from the spherical law of cosines. Lagos to London comes out at about 6 hours 45 minutes, close to the real thing.
- `Generate` builds a **hub-and-spoke** schedule. The first three airports are hubs, and each runs four **waves** a day: spokes fly in during the hour before 06:00, 10:00, 14:00 and 18:00 UTC, then fly out 30 to 90 minutes after. That's how real hubs create connections. Each spoke joins each wave two times in three, and every random choice comes from a generator seeded with `seed`, so the same seed always gives the same schedule.
- `Write` prints flights in the format `Parse` reads, so generated schedules can be saved, inspected and fed back.

### Step 3: Build the graph

Create `trips/internal/schedule/graph.go`:

<!-- file: trips/internal/schedule/graph.go -->
~~~go
package schedule

import (
	"fmt"
	"io"
	"sort"
)

type Kind int

const (
	Departure Kind = iota
	Arrival
)

// Node is one event: a flight leaving or reaching an airport at a time.
type Node struct {
	Airport string
	Time    int
	Kind    Kind
	Flight  int // index into Graph.Flights
}

type ArcKind int

const (
	Fly      ArcKind = iota // departure -> arrival of the same flight
	Wait                    // departure -> the next departure at the same airport
	Transfer                // arrival -> first departure that respects the MCT
)

func (k ArcKind) String() string {
	return [...]string{"fly", "wait", "transfer"}[k]
}

type Arc struct {
	To   int
	Kind ArcKind
}

// Graph is time-expanded: a path through it is a trip a passenger can take.
type Graph struct {
	Flights []Flight
	Nodes   []Node
	Out     [][]Arc
	// Departures at each airport, as node indexes sorted by time.
	Departures map[string][]int
}

// Build makes two nodes per flight, then links them with flight, wait and
// transfer arcs. mct gives the minimum connection time at each airport.
func Build(flights []Flight, mct map[string]int) *Graph {
	g := &Graph{Flights: flights, Departures: map[string][]int{}}
	for i, f := range flights {
		dep := len(g.Nodes)
		g.Nodes = append(g.Nodes,
			Node{f.From, f.Dep, Departure, i},
			Node{f.To, f.Arr, Arrival, i})
		g.Departures[f.From] = append(g.Departures[f.From], dep)
	}
	g.Out = make([][]Arc, len(g.Nodes))
	for _, deps := range g.Departures {
		sort.SliceStable(deps, func(a, b int) bool { return g.Nodes[deps[a]].Time < g.Nodes[deps[b]].Time })
		for k := 1; k < len(deps); k++ {
			g.Out[deps[k-1]] = append(g.Out[deps[k-1]], Arc{deps[k], Wait})
		}
	}
	for i := range flights {
		dep, arr := 2*i, 2*i+1
		g.Out[dep] = append(g.Out[dep], Arc{arr, Fly})
		a := g.Nodes[arr]
		if next, ok := g.FirstDeparture(a.Airport, a.Time+mct[a.Airport]); ok {
			g.Out[arr] = append(g.Out[arr], Arc{next, Transfer})
		}
	}
	return g
}

// FirstDeparture finds the earliest departure at airport at or after t.
// Every later departure is reachable from it along wait arcs.
func (g *Graph) FirstDeparture(airport string, t int) (int, bool) {
	deps := g.Departures[airport]
	k := sort.Search(len(deps), func(k int) bool { return g.Nodes[deps[k]].Time >= t })
	if k == len(deps) {
		return 0, false
	}
	return deps[k], true
}

func (g *Graph) Arcs() int {
	n := 0
	for _, out := range g.Out {
		n += len(out)
	}
	return n
}

func (g *Graph) label(i int) string {
	n := g.Nodes[i]
	verb := "dep"
	if n.Kind == Arrival {
		verb = "arr"
	}
	return fmt.Sprintf("%s %s %s %s", n.Airport, verb, g.Flights[n.Flight].ID, Clock(n.Time))
}

// DOT writes the part of the graph at one airport, for Graphviz.
func (g *Graph) DOT(w io.Writer, airport string) {
	style := map[ArcKind]string{Fly: "solid", Wait: "dotted", Transfer: "dashed"}
	fmt.Fprintf(w, "digraph %s {\n  rankdir=LR;\n", airport)
	for i, out := range g.Out {
		for _, a := range out {
			if g.Nodes[i].Airport == airport || g.Nodes[a.To].Airport == airport {
				fmt.Fprintf(w, "  %q -> %q [style=%s];\n", g.label(i), g.label(a.To), style[a.Kind])
			}
		}
	}
	fmt.Fprintln(w, "}")
}
~~~

`Build` works in three passes:

1. Flight i gets two nodes, a departure at index 2i and an arrival at 2i+1, so finding a flight's nodes needs no lookup. Each departure is also added to its airport's list.
2. Each airport's departures are sorted by time, and consecutive ones are joined by wait arcs.
3. Each flight gets its fly arc, and its arrival gets one transfer arc to `FirstDeparture(airport, arrival + MCT)`, or none if nothing leaves that late.

`FirstDeparture` is a binary search over the sorted departures, using `sort.Search`, which finds the first index where a condition becomes true. That's one O(log n) lookup per flight, so building the graph costs O(n log n) for n flights.

`DOT` writes the arcs touching one airport in Graphviz's text format: solid for fly, dotted for wait, dashed for transfer. Even without Graphviz installed, the text is readable.

### Step 4: Test the transfer rule

Create `trips/internal/schedule/graph_test.go`:

<!-- file: trips/internal/schedule/graph_test.go -->
~~~go
package schedule

import (
	"os"
	"strings"
	"testing"
)

func small(t *testing.T) *Graph {
	t.Helper()
	f, err := os.Open("testdata/small.csv")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	flights, err := Parse(f)
	if err != nil {
		t.Fatal(err)
	}
	return Build(flights, MCTs())
}

// transfers lists where a passenger on flight id can connect to.
func transfers(g *Graph, id string) []string {
	var out []string
	for i, n := range g.Nodes {
		if n.Kind != Arrival || g.Flights[n.Flight].ID != id {
			continue
		}
		for _, a := range g.Out[i] {
			if a.Kind == Transfer {
				out = append(out, g.label(a.To))
			}
		}
	}
	return out
}

func TestTransferRespectsMCT(t *testing.T) {
	g := small(t)
	for _, id := range []string{"F1", "F5"} {
		t.Logf("%s connects to %v", id, transfers(g, id))
	}
	// F1 reaches LHR at 14:30. LHR needs 90 minutes, so F2 at 15:30 is too
	// early and the first connection is F3 at 16:15.
	if got := transfers(g, "F1"); len(got) != 1 || !strings.Contains(got[0], "F3") {
		t.Fatalf("F1 connects to %v, want only F3", got)
	}
	var dot strings.Builder
	g.DOT(&dot, "LHR")
	t.Log("\n" + dot.String())
}
~~~

~~~bash
go -C trips test -count=1 -v -run TestTransferRespectsMCT ./internal/schedule
~~~

<!-- run: go -C trips test -count=1 -v -run TestTransferRespectsMCT ./internal/schedule -->

~~~text
=== RUN   TestTransferRespectsMCT
    graph_test.go:42: F1 connects to [LHR dep F3 0+16:15]
    graph_test.go:42: F5 connects to [LHR dep F3 0+16:15]
    graph_test.go:51: 
        digraph LHR {
          rankdir=LR;
          "LOS dep F1 0+08:00" -> "LHR arr F1 0+14:30" [style=solid];
          "LHR arr F1 0+14:30" -> "LHR dep F3 0+16:15" [style=dashed];
          "LHR dep F2 0+15:30" -> "LHR dep F3 0+16:15" [style=dotted];
          "LHR dep F2 0+15:30" -> "JFK arr F2 0+23:15" [style=solid];
          "LHR dep F3 0+16:15" -> "LHR dep F4 0+16:40" [style=dotted];
          "LHR dep F3 0+16:15" -> "JFK arr F3 1+00:00" [style=solid];
          "LHR dep F4 0+16:40" -> "LHR dep F6 0+20:00" [style=dotted];
          "LHR dep F4 0+16:40" -> "AMS arr F4 0+18:00" [style=solid];
          "ACC dep F5 0+08:20" -> "LHR arr F5 0+14:40" [style=solid];
          "LHR arr F5 0+14:40" -> "LHR dep F3 0+16:15" [style=dashed];
          "LHR dep F6 0+20:00" -> "LOS arr F6 1+02:30" [style=solid];
        }
        
--- PASS: TestTransferRespectsMCT (0.00s)
PASS
ok  	switchyard/trips/internal/schedule	0.009s
~~~

Compare it with your sketch. F1 and F5 both transfer to F3, never F2. The DOT text is the whole LHR picture: four departures joined by three dotted wait arcs, two dashed transfers, and the solid fly arcs in and out. If you have Graphviz, pipe it into `dot -Tsvg > lhr.svg` (Step 6 shows the command) and open the picture.

### Step 5: Check every arc of a real-sized schedule

Six flights can be checked by eye. Three days of the generated schedule can't, so check the structure instead. Add a second test to `trips/internal/schedule/graph_test.go`:

<!-- edit: trips/internal/schedule/graph_test.go -->
~~~go
	t.Log("\n" + dot.String())
}
~~~

Replace it with:

~~~go
	t.Log("\n" + dot.String())
}

func TestEveryArcMovesForwardInTime(t *testing.T) {
	flights := Generate(7, 3)
	mct := MCTs()
	g := Build(flights, mct)
	counts := map[ArcKind]int{}
	for i, out := range g.Out {
		from := g.Nodes[i]
		for _, a := range out {
			to := g.Nodes[a.To]
			counts[a.Kind]++
			gap := to.Time - from.Time
			switch {
			case a.Kind == Fly && gap <= 0,
				a.Kind == Wait && gap < 0,
				a.Kind == Transfer && gap < mct[from.Airport]:
				t.Fatalf("%v arc %s -> %s goes back in time or breaks the MCT", a.Kind, g.label(i), g.label(a.To))
			}
		}
	}
	t.Logf("%d flights, %d nodes, %d arcs: fly %d, wait %d, transfer %d",
		len(flights), len(g.Nodes), g.Arcs(), counts[Fly], counts[Wait], counts[Transfer])
	if counts[Fly] != len(flights) || counts[Wait] != len(flights)-len(g.Departures) {
		t.Fatal("arc counts don't add up")
	}
}
~~~

For every arc it checks one rule per kind: a fly arc moves forward in time, a wait arc never moves backwards, and a transfer arc spans at least the airport's MCT. Then it checks the arc counts against what the construction promises: one fly arc per flight, and one wait arc per departure except the first at each airport.

~~~bash
go -C trips test -count=1 -v -run TestEveryArc ./internal/schedule
~~~

<!-- run: go -C trips test -count=1 -v -run TestEveryArc ./internal/schedule -->

~~~text
=== RUN   TestEveryArcMovesForwardInTime
    graph_test.go:73: 868 flights, 1736 nodes, 2455 arcs: fly 868, wait 848, transfer 739
--- PASS: TestEveryArcMovesForwardInTime (0.00s)
PASS
ok  	switchyard/trips/internal/schedule	0.009s
~~~

868 flights over three days. 848 wait arcs = 868 − 20, one fewer than the departures at each of the 20 airports. 739 transfers: the other 129 arrivals land too late for any departure in the schedule, mostly on the last day.

### Step 6: Drive it from the terminal

Tests check the graph, but you'll learn more about this schedule by poking at it. Create `trips/cmd/schedule/main.go`, a small command with three modes:

<!-- file: trips/cmd/schedule/main.go -->
~~~go
// Command schedule generates a schedule, or reads one on stdin and prints
// its graph.
//
//	schedule gen SEED DAYS > schedule.csv
//	schedule stats < schedule.csv
//	schedule dot AIRPORT < schedule.csv > airport.dot
package main

import (
	"fmt"
	"os"
	"strconv"

	"switchyard/trips/internal/schedule"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "schedule:", err)
		os.Exit(2)
	}
}

func run(args []string) error {
	if len(args) == 3 && args[0] == "gen" {
		seed, err1 := strconv.ParseUint(args[1], 10, 64)
		days, err2 := strconv.Atoi(args[2])
		if err1 != nil || err2 != nil {
			return fmt.Errorf("gen wants a seed and a number of days")
		}
		return schedule.Write(os.Stdout, schedule.Generate(seed, days))
	}
	flights, err := schedule.Parse(os.Stdin)
	if err != nil {
		return err
	}
	g := schedule.Build(flights, schedule.MCTs())
	switch {
	case len(args) == 1 && args[0] == "stats":
		fmt.Printf("%d flights, %d airports with departures, %d nodes, %d arcs\n",
			len(flights), len(g.Departures), len(g.Nodes), g.Arcs())
	case len(args) == 2 && args[0] == "dot":
		g.DOT(os.Stdout, args[1])
	default:
		return fmt.Errorf("usage: schedule gen SEED DAYS | stats | dot AIRPORT")
	}
	return nil
}
~~~

Generate the schedule to a file and look at it:

~~~bash
go -C trips run ./cmd/schedule gen 7 3 > schedule.csv
head -4 schedule.csv
wc -l < schedule.csv
~~~

<!-- run: go -C trips run ./cmd/schedule gen 7 3 > schedule.csv && go -C trips run ./cmd/schedule stats < schedule.csv && rm schedule.csv -->

~~~text
F0001,LHR,ADD,424,898,120
F0002,LHR,LOS,428,833,180
F0003,LHR,ABV,446,834,120
F0004,LHR,ACC,435,847,120
868
~~~

`go -C trips run` builds and runs from `trips/`, but your shell opened `schedule.csv` before Go started, so the file lands in the workspace root. The format is plain CSV, so the usual tools work on it. Which airports have the most departures?

~~~bash
cut -d, -f2 schedule.csv | sort | uniq -c | sort -rn | head -5
~~~

~~~text
    170 ADD
    165 LHR
    154 DXB
     27 NBO
     25 IST
~~~

`cut` takes the second field, `sort | uniq -c` counts each value, and `sort -rn` puts the biggest counts first. The three hubs dwarf everything else, which is what hub-and-spoke means. Every Lagos to London flight:

~~~bash
awk -F, '$2=="LOS" && $3=="LHR"' schedule.csv | head -3
~~~

~~~text
F0064,LOS,LHR,632,1037,180
F0277,LOS,LHR,1339,1744,180
F0301,LOS,LHR,1582,1987,180
~~~

F0064 leaves at 632 minutes (10:32) and lands at 1037 (17:17), in time for London's 18:00 wave. Now the graph's own numbers, and the part of it around Kigali:

~~~bash
go -C trips run ./cmd/schedule stats < schedule.csv
go -C trips run ./cmd/schedule dot KGL < schedule.csv | head -6
go -C trips run ./cmd/schedule dot KGL < schedule.csv | grep -c dashed
~~~

~~~text
868 flights, 20 airports with departures, 1736 nodes, 2455 arcs
digraph KGL {
  rankdir=LR;
  "LHR dep F0012 0+06:44" -> "KGL arr F0012 0+15:29" [style=solid];
  "KGL arr F0012 0+15:29" -> "KGL dep F0385 1+00:02" [style=dashed];
  "KGL dep F0031 0+00:46" -> "KGL dep F0051 0+04:20" [style=dotted];
  "KGL dep F0031 0+00:46" -> "LHR arr F0031 0+09:31" [style=solid];
17
~~~

The stats match the test. In the DOT output, a passenger landing in Kigali at 15:29 on F0012 gets a transfer arc to the first departure after the 40-minute MCT, and the next one isn't until just after midnight. The graph doesn't judge whether an 8½-hour wait is reasonable. Lesson 05's search does that, with a limit on connection time. With Graphviz installed, draw it:

~~~bash
go -C trips run ./cmd/schedule dot LHR < trips/internal/schedule/testdata/small.csv | dot -Tsvg > lhr.svg
~~~

Finally, bad input. An empty file is a valid, empty schedule, and a flight that lands before it leaves is refused with its line number:

~~~bash
go -C trips run ./cmd/schedule stats < /dev/null
echo "F1,LOS,LHR,480,470,180" | go -C trips run ./cmd/schedule stats; echo "exit $?"
~~~

~~~text
0 flights, 0 airports with departures, 0 nodes, 0 arcs
schedule: line 1: F1 arrives before it departs
exit status 2
exit 1
~~~

The program exits with status 2. `go run` reports that as `exit status 2` and exits with 1 itself. A built binary would exit with 2 directly.

### Step 7: Break it: forget the MCT

In `Build`, change the transfer lookup to `g.FirstDeparture(a.Airport, a.Time)`, dropping `+mct[a.Airport]`, and run both tests:

~~~bash
go -C trips test -count=1 ./internal/schedule
~~~

~~~text
--- FAIL: TestTransferRespectsMCT (0.00s)
    graph_test.go:42: F1 connects to [LHR dep F2 0+15:30]
    graph_test.go:42: F5 connects to [LHR dep F2 0+15:30]
    graph_test.go:47: F1 connects to [LHR dep F2 0+15:30], want only F3
--- FAIL: TestEveryArcMovesForwardInTime (0.00s)
    graph_test.go:69: transfer arc ADD arr F0001 0+14:58 -> ADD dep F0225 0+14:58 goes back in time or breaks the MCT
FAIL
FAIL	switchyard/trips/internal/schedule	0.009s
FAIL
~~~

On the small schedule, F1 now "connects" to F2, an hour after landing at an airport that needs ninety minutes. The structural test fails on its very first check, and the arc it prints is worse: a passenger landing in Addis Ababa at 14:58 is offered a flight that leaves at 14:58. Every search built on this graph would happily sell that trip. Put the MCT back.

## Check it

~~~bash
go -C trips test -count=1 -v ./internal/schedule
~~~

Both tests pass: F1 and F5 connect only to F3, and the three-day schedule has 868 fly, 848 wait and 739 transfer arcs, none of them breaking a rule.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| F1 connects to F2 | The transfer lookup doesn't add the MCT |
| `arc counts don't add up` | Wait arcs were added between arrival nodes too, or departures weren't sorted before linking |
| A transfer arc points to an earlier departure | `FirstDeparture` searched an unsorted list. Sort before the transfer pass |
| `open testdata/small.csv: no such file` | Tests run in the package directory. The file belongs in `trips/internal/schedule/testdata/` |
| `line 1: want 6 fields` | A stray comma or a missing field in the CSV. Comments must start with `#` |
| `dot: command not found` | Graphviz isn't installed. The DOT text is still readable as it is |

Next: [Search multi-leg trips and measure them](05-search-multi-leg-trips.md).
