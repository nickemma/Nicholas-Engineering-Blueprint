# 04 Break it under load

> Reservation engine capstone · Week 2 · Builds on: lesson 03

## The problem

Every lab so far tested one thing at a time: one cut-off follower, one slow payment, one dead leader. Real failures don't take turns. A flash sale puts hundreds of buyers on the same three small flights; while they're mid-checkout the leader's machine dies; the next leader loses its network; a tenth of payments come back slowly and some lose their replies. Each piece passed its own test. Do they still hold together when everything happens at once?

You can't answer that by checking replies one by one. A buyer whose hold timed out doesn't know if it was applied. A buyer that read from a follower may see an older state. What you *can* check is the end: once everything has settled, the state must satisfy rules that no interleaving of failures may break.

## The mental model

**Record what every client saw, wait for the system to settle, then check invariants over the whole history.** This is the idea behind Jepsen, the tool that has found consistency bugs in most well-known databases: run real clients against a real cluster, inject faults, and judge the result by what the clients were told against what the system finally holds.

These are the rules a booking system must never break:

| Invariant | Stated as a check | What breaks it |
|---|---|---|
| **No oversale** | On each leg, ticketed passengers + seats still available = the booking limit | Two leaders both selling, or a hold applied on one peer but not another |
| **No lost ticket** | Every buyer told `ticketed` holds an order that is ticketed | A write acknowledged before it was committed, then lost when the leader died |
| **No leaked hold** | Nothing is still held, and no payment is still open | Expiry that needs a request to come along; a payment no leader drives |
| **Money matches** | The provider's status = ours for every payment; captured if and only if ticketed; total captured = total fares of ticketed orders | A charge made twice, a refund never sent, a result applied twice |
| **Replicas agree** | One digest on all three peers | Anything non-deterministic in apply |

And one rule about the partition itself: **a cut-off minority never acknowledges a write.** It may keep answering reads, from the state it had, but every read says which index it reflects, so a client can tell it's stale.

## The pattern

**A history-checking chaos test.** A load generator runs many concurrent clients and writes one line per order: what it asked for, what it was told, and how long it took. A fault schedule kills and partitions peers while the load runs. When the load ends, a checker waits for quiet and then tests every invariant against the history and the final state.

## Build it

### Step 1: Share one client between the tools

`resctl`'s client code, finding the leader, following redirects, retrying with the same ID, is about to be needed by a second program. Move it into a package. `Group.Send` tries up to 40 times, several seconds in all, and returns `ErrNoLeader` if nobody answers: the request may or may not have been applied, and a retry with the same ID finds out which. `Order` reads one order from the peer you name.

<details>
<summary>Implementation</summary>

Create `internal/resclient/client.go`:

<!-- file: internal/resclient/client.go -->
~~~go
// Package resclient talks to a reservation group over its peers' Unix
// sockets: writes find the leader, reads go to a peer you choose.
package resclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/resv"
)

type Group struct {
	clients []*http.Client
	leader  atomic.Int64 // a guess, corrected by redirects
}

// Connect makes a client for each peer's socket, in peer ID order.
func Connect(paths []string) *Group {
	g := &Group{}
	for _, path := range paths {
		g.clients = append(g.clients, &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", path)
			},
		}})
	}
	return g
}

func (g *Group) Peers() int { return len(g.clients) }

// Do sends one HTTP request to one peer.
func (g *Group) Do(peer int, method, path string, body []byte) (int, []byte, error) {
	req, err := http.NewRequest(method, "http://peer"+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	resp, err := g.clients[peer-1].Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	return resp.StatusCode, out, err
}

// ErrNoLeader means no peer accepted the request in time. It may still
// have been applied: retry with the same ID to find out.
var ErrNoLeader = errors.New("no leader answered")

// Send proposes r until some leader answers. A timeout or a lost leader
// means the request may or may not have been applied, so it retries with
// the same ID: the group answers a retry with the first outcome.
func (g *Group) Send(r resv.Request) (resv.Reply, error) {
	body, _ := json.Marshal(r)
	peer := int(max(g.leader.Load(), 1))
	for attempt := range 40 {
		code, out, err := g.Do(peer, "POST", "/res", body)
		switch {
		case err == nil && code == http.StatusOK:
			g.leader.Store(int64(peer))
			var reply resv.Reply
			return reply, json.Unmarshal(out, &reply)
		case err == nil && code == http.StatusBadRequest:
			return resv.Reply{}, fmt.Errorf("refused: %s", strings.TrimSpace(string(out)))
		case err == nil && code == http.StatusConflict:
			var hint struct{ Leader int }
			json.Unmarshal(out, &hint)
			if hint.Leader >= 1 && hint.Leader <= len(g.clients) {
				peer = hint.Leader
				continue
			}
		}
		// No leader known, a timeout, or the peer is down: try the next one.
		peer = peer%len(g.clients) + 1
		time.Sleep(time.Duration(min(attempt, 8)) * 25 * time.Millisecond)
	}
	return resv.Reply{}, ErrNoLeader
}

// OrderView is a peer's answer to GET /orders/{id}.
type OrderView struct {
	Applied int           `json:"applied"`
	Order   orders.Order  `json:"order"`
	Payment *resv.Payment `json:"payment"`
}

// Order reads an order from one peer.
func (g *Group) Order(peer int, id string) (OrderView, error) {
	var v OrderView
	code, out, err := g.Do(peer, "GET", "/orders/"+id, nil)
	if err != nil {
		return v, err
	}
	if code != http.StatusOK {
		return v, fmt.Errorf("peer %d answered %d", peer, code)
	}
	return v, json.Unmarshal(out, &v)
}

// Leader is the peer that last accepted a write.
func (g *Group) Leader() int { return int(max(g.leader.Load(), 1)) }
~~~

In `cmd/resctl/main.go`, use it:

<!-- edit: cmd/resctl/main.go -->
~~~go
import (
	"bytes"
	"context"
	"encoding/json"
~~~

Replace it with:

~~~go
import (
	"encoding/json"
~~~

<!-- edit: cmd/resctl/main.go -->
~~~go
	"fmt"
	"io"
	"net"
	"net/http"
~~~

Replace it with:

~~~go
	"fmt"
	"net/http"
~~~

<!-- edit: cmd/resctl/main.go -->
~~~go
	"strings"
	"time"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/rebook"
	"switchyard/metad/internal/resv"
~~~

Replace it with:

~~~go
	"strings"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/rebook"
	"switchyard/metad/internal/resclient"
	"switchyard/metad/internal/resv"
~~~

<!-- edit: cmd/resctl/main.go -->
~~~go

type group struct {
	clients []*http.Client
	leader  int // a guess, corrected by redirects
}

func connect(paths []string) *group {
	g := &group{}
	for _, path := range paths {
		g.clients = append(g.clients, &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", path)
			},
		}})
	}
	return g
}

func (g *group) do(peer int, method, path string, body []byte) (int, []byte, error) {
	req, err := http.NewRequest(method, "http://peer"+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	resp, err := g.clients[peer-1].Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, out, err
}

// send proposes r until some leader answers. A timeout or a lost leader
// means the request may or may not have been applied, so it retries with
// the same ID: the group answers a retry with the first reply.
func (g *group) send(r resv.Request) (resv.Reply, error) {
	body, _ := json.Marshal(r)
	peer := max(g.leader, 1)
	for attempt := range 40 {
		code, out, err := g.do(peer, "POST", "/res", body)
		switch {
		case err == nil && code == http.StatusOK:
			g.leader = peer
			var reply resv.Reply
			return reply, json.Unmarshal(out, &reply)
		case err == nil && code == http.StatusBadRequest:
			return resv.Reply{}, fmt.Errorf("refused: %s", strings.TrimSpace(string(out)))
		case err == nil && code == http.StatusConflict:
			var hint struct{ Leader int }
			json.Unmarshal(out, &hint)
			if hint.Leader >= 1 && hint.Leader <= len(g.clients) {
				peer = hint.Leader
				continue
			}
		}
		// No leader known, a timeout, or the peer is down: try the next one.
		peer = peer%len(g.clients) + 1
		time.Sleep(time.Duration(min(attempt, 8)) * 25 * time.Millisecond)
	}
	return resv.Reply{}, errors.New("no leader answered")
}

func (g *group) read(peer int, path string) error {
	code, out, err := g.do(peer, "GET", path, nil)
	if err != nil {
~~~

Replace it with:

~~~go

func read(g *resclient.Group, peer int, path string) error {
	code, out, err := g.Do(peer, "GET", path, nil)
	if err != nil {
~~~

<!-- edit: cmd/resctl/main.go -->
~~~go
	args := flag.Args()
	g := connect(strings.Split(*paths, ","))
	if *paths == "" || len(args) == 0 || *peer < 1 || *peer > len(g.clients) {
		return errors.New("usage: resctl -peers A,B,C COMMAND ...")
~~~

Replace it with:

~~~go
	args := flag.Args()
	g := resclient.Connect(strings.Split(*paths, ","))
	if *paths == "" || len(args) == 0 || *peer < 1 || *peer > g.Peers() {
		return errors.New("usage: resctl -peers A,B,C COMMAND ...")
~~~

<!-- edit: cmd/resctl/main.go -->
~~~go
		}
		return show(g.send(resv.Request{Kind: "offer", ID: rest[0], Segments: segs, Pax: uint32(pax)}))
	case strings.Contains(" hold ticket check_in board cancel pay ", " "+cmd+" ") && len(rest) == 2:
		return show(g.send(resv.Request{Kind: cmd, ID: rest[0], Order: rest[1]}))
	case cmd == "get" && len(rest) == 1:
		return g.read(*peer, "/orders/"+url.PathEscape(rest[0]))
	case cmd == "search" && (len(rest) == 2 || len(rest) == 6):
~~~

Replace it with:

~~~go
		}
		return show(g.Send(resv.Request{Kind: "offer", ID: rest[0], Segments: segs, Pax: uint32(pax)}))
	case strings.Contains(" hold ticket check_in board cancel pay ", " "+cmd+" ") && len(rest) == 2:
		return show(g.Send(resv.Request{Kind: cmd, ID: rest[0], Order: rest[1]}))
	case cmd == "get" && len(rest) == 1:
		return read(g, *peer, "/orders/"+url.PathEscape(rest[0]))
	case cmd == "search" && (len(rest) == 2 || len(rest) == 6):
~~~

<!-- edit: cmd/resctl/main.go -->
~~~go
		}
		return g.read(*peer, "/search?"+q.Encode())
	case cmd == "digest" && len(rest) == 0:
		var failed error
		for p := 1; p <= len(g.clients); p++ {
			if err := g.read(p, "/digest"); err != nil {
				fmt.Printf("peer %d: %v\n", p, err)
~~~

Replace it with:

~~~go
		}
		return read(g, *peer, "/search?"+q.Encode())
	case cmd == "digest" && len(rest) == 0:
		var failed error
		for p := 1; p <= g.Peers(); p++ {
			if err := read(g, p, "/digest"); err != nil {
				fmt.Printf("peer %d: %v\n", p, err)
~~~

<!-- edit: cmd/resctl/main.go -->
~~~go
// limits. Request IDs come from the flight IDs, so running it twice is safe.
func load(g *group, path string) error {
	file, err := os.Open(path)
~~~

Replace it with:

~~~go
// limits. Request IDs come from the flight IDs, so running it twice is safe.
func load(g *resclient.Group, path string) error {
	file, err := os.Open(path)
~~~

<!-- edit: cmd/resctl/main.go -->
~~~go
		limit := uint32(rebook.Limit(f))
		reply, err := g.send(resv.Request{
			Kind: "add_leg", ID: "leg-" + f.ID, Leg: f.ID, Seats: uint32(f.Seats), Allowance: limit - uint32(f.Seats),
~~~

Replace it with:

~~~go
		limit := uint32(rebook.Limit(f))
		reply, err := g.Send(resv.Request{
			Kind: "add_leg", ID: "leg-" + f.ID, Leg: f.ID, Seats: uint32(f.Seats), Allowance: limit - uint32(f.Seats),
~~~

</details>

### Step 2: Make the provider fail at random, repeatably

Scripting each key by hand doesn't scale to hundreds of orders. `paysim` gets rates: `-decline`, `-drop` and `-slow`, each a share of unscripted keys. Which keys fail isn't drawn from a random stream, because buyers arrive in a different order every run. It's a hash of the seed and the key, so `b3-7`'s order fails the same way every time with the same seed, however the calls interleave.

<details>
<summary>Implementation</summary>

In `cmd/paysim/main.go`:

<!-- edit: cmd/paysim/main.go -->
~~~go
// gets the same answer. A script makes chosen keys decline, answer late, or
// capture and then drop the reply.
//
//	paysim -listen PATH
package main
~~~

Replace it with:

~~~go
// gets the same answer. A script makes chosen keys decline, answer late, or
// capture and then drop the reply. Keys nobody scripted can be given the same
// faults at random rates, decided by a seeded hash of the key, so a run can
// be repeated whatever order the calls come in.
//
//	paysim -listen PATH [-seed N -decline 0.1 -drop 0.1 -slow 0.1 -slow-ms 3000]
package main
~~~

<!-- edit: cmd/paysim/main.go -->
~~~go
	"flag"
	"log"
~~~

Replace it with:

~~~go
	"flag"
	"fmt"
	"hash/fnv"
	"log"
~~~

<!-- edit: cmd/paysim/main.go -->
~~~go
	charges map[string]*charge
}
~~~

Replace it with:

~~~go
	charges map[string]*charge
	// random faults for keys with no script
	seed                uint64
	decline, drop, slow float64
	slowMS              int
}

// behaviourFor is the script's entry for key, or a seeded random one.
func (p *provider) behaviourFor(key string) behaviour {
	if b, ok := p.script[key]; ok {
		return b
	}
	h := fnv.New64a()
	fmt.Fprintf(h, "%d/%s", p.seed, key)
	u := float64(h.Sum64()>>11) / (1 << 53)
	switch {
	case u < p.decline:
		return behaviour{Decline: true}
	case u < p.decline+p.drop:
		return behaviour{DropReply: true}
	case u < p.decline+p.drop+p.slow:
		return behaviour{DelayMS: p.slowMS}
	}
	return behaviour{}
}
~~~

<!-- edit: cmd/paysim/main.go -->
~~~go
	c := p.charges[req.Key]
	b := p.script[req.Key]
	if c == nil {
~~~

Replace it with:

~~~go
	c := p.charges[req.Key]
	b := p.behaviourFor(req.Key)
	if c == nil {
~~~

<!-- edit: cmd/paysim/main.go -->
~~~go
	listen := flag.String("listen", "", "Unix socket path")
	flag.Parse()
~~~

Replace it with:

~~~go
	listen := flag.String("listen", "", "Unix socket path")
	seed := flag.Uint64("seed", 1, "seed for the random faults")
	decline := flag.Float64("decline", 0, "share of unscripted keys declined")
	drop := flag.Float64("drop", 0, "share captured with the reply dropped")
	slow := flag.Float64("slow", 0, "share answered only after -slow-ms")
	slowMS := flag.Int("slow-ms", 3000, "how late a slow answer comes")
	flag.Parse()
~~~

<!-- edit: cmd/paysim/main.go -->
~~~go
	}
	p := &provider{script: map[string]behaviour{}, charges: map[string]*charge{}}
	mux := http.NewServeMux()
~~~

Replace it with:

~~~go
	}
	p := &provider{script: map[string]behaviour{}, charges: map[string]*charge{},
		seed: *seed, decline: *decline, drop: *drop, slow: *slow, slowMS: *slowMS}
	mux := http.NewServeMux()
~~~

</details>

### Step 3: Report every leg's availability

The oversale check needs what's left on each leg, from one consistent read. `Machine.Availability` asks the child for many legs under one read lock, and `GET /legs` returns all of them with the applied index.

<details>
<summary>Implementation</summary>

In `internal/resv/machine.go`:

<!-- edit: internal/resv/machine.go -->
~~~go
	return open, m.applied, err
}
~~~

Replace it with:

~~~go
	return open, m.applied, err
}

// Availability reads what each class can still sell on every leg named.
func (m *Machine) Availability(legs []string) (map[string][4]uint32, int, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	got, err := m.child.AvailMany(legs)
	return got, m.applied, err
}
~~~

In `internal/metad/res_api.go`:

<!-- edit: internal/metad/res_api.go -->
~~~go
	mux.HandleFunc("GET /digest", r.digest)
}
~~~

Replace it with:

~~~go
	mux.HandleFunc("GET /digest", r.digest)
	mux.HandleFunc("GET /legs", r.legs)
}
~~~

<!-- edit: internal/metad/res_api.go -->
~~~go
	reply(w, http.StatusOK, map[string]any{"applied": applied, "digest": d})
}
~~~

Replace it with:

~~~go
	reply(w, http.StatusOK, map[string]any{"applied": applied, "digest": d})
}

// legs reports every leg's availability, from this peer's copy.
func (r *Runtime) legs(w http.ResponseWriter, req *http.Request) {
	if r.res == nil {
		http.NotFound(w, req)
		return
	}
	var ids []string
	for _, f := range r.graph.Flights {
		ids = append(ids, f.ID)
	}
	got, applied, err := r.res.Availability(ids)
	if err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	reply(w, http.StatusOK, map[string]any{"applied": applied, "legs": got})
}
~~~

</details>

### Step 4: Write the load generator

`resload` runs `-buyers` goroutines, each buying `-orders` times. Each buyer picks one or two of the given legs, a class and 1 to 3 passengers from a seeded generator. It offers, holds and pays through `resclient`, then polls the order until the payment settles, moving to the next peer whenever one fails to answer. A buyer that never got an answer records `unknown`; that's an honest outcome, not an error.

It writes one JSON line per order to stdout, the history, and a summary to stderr: outcome counts and hold latency.

<details>
<summary>Implementation</summary>

Create `cmd/resload/main.go`:

<!-- file: cmd/resload/main.go -->
~~~go
// Command resload runs many buyers at once against a few legs: each offers,
// holds and pays, then watches its order until the payment settles. It
// writes what every buyer saw, one JSON line per order, so a checker can
// compare it with the group's final state.
//
//	resload -peers A,B,C -legs F0001,F0002 [-buyers 16 -orders 20 -seed 1] > history.jsonl
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/resclient"
	"switchyard/metad/internal/resv"
)

// Seen is one buyer's view of one order, from first request to last read.
type Seen struct {
	Order   string   `json:"order"` // empty if the offer never got an answer
	Legs    []string `json:"legs"`
	Class   string   `json:"class"`
	Pax     uint32   `json:"pax"`
	Outcome string   `json:"outcome"` // ticketed, refused, declined, expired, unknown, ...
	Detail  string   `json:"detail,omitempty"`
	HoldMS  float64  `json:"hold_ms"` // how long the hold took to answer
	TotalMS float64  `json:"total_ms"`
}

func main() {
	paths := flag.String("peers", "", "comma-separated peer sockets")
	legList := flag.String("legs", "", "comma-separated legs to sell")
	buyers := flag.Int("buyers", 16, "concurrent buyers")
	each := flag.Int("orders", 20, "orders per buyer")
	seed := flag.Uint64("seed", 1, "seed for what each buyer asks for")
	settle := flag.Duration("settle", 15*time.Second, "how long a buyer waits for its payment")
	flag.Parse()
	legs := strings.Split(*legList, ",")
	if *paths == "" || *legList == "" {
		fmt.Fprintln(os.Stderr, "usage: resload -peers A,B,C -legs L1,L2 ...")
		os.Exit(2)
	}
	start := time.Now()
	var mu sync.Mutex
	var seen []Seen
	var wg sync.WaitGroup
	for b := range *buyers {
		wg.Go(func() {
			g := resclient.Connect(strings.Split(*paths, ","))
			rng := rand.New(rand.NewPCG(*seed, uint64(b)))
			for i := range *each {
				s := buy(g, rng, legs, fmt.Sprintf("b%d-%d", b, i), *settle)
				mu.Lock()
				seen = append(seen, s)
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	took := time.Since(start)
	out := json.NewEncoder(os.Stdout)
	counts := map[string]int{}
	var holds []float64
	for _, s := range seen {
		out.Encode(s)
		counts[s.Outcome]++
		holds = append(holds, s.HoldMS)
	}
	slices.Sort(holds)
	fmt.Fprintf(os.Stderr, "%d orders by %d buyers in %s: %v\n", len(seen), *buyers, took.Round(time.Millisecond), counts)
	fmt.Fprintf(os.Stderr, "hold latency p50 %.1f ms, p99 %.1f ms, max %.1f ms\n",
		holds[len(holds)/2], holds[len(holds)*99/100], holds[len(holds)-1])
}

func buy(g *resclient.Group, rng *rand.Rand, legs []string, name string, settle time.Duration) Seen {
	start := time.Now()
	n := 1 + rng.IntN(min(2, len(legs)))
	picked := slices.Clone(legs)
	rng.Shuffle(len(picked), func(i, j int) { picked[i], picked[j] = picked[j], picked[i] })
	s := Seen{Legs: picked[:n], Class: string("YMBQ"[rng.IntN(4)]), Pax: uint32(1 + rng.IntN(3))}
	finish := func(outcome, detail string) Seen {
		s.Outcome, s.Detail = outcome, detail
		s.TotalMS = float64(time.Since(start).Microseconds()) / 1000
		return s
	}
	var segs []orders.Segment
	for _, leg := range s.Legs {
		segs = append(segs, orders.Segment{Leg: leg, Class: s.Class})
	}
	offer, err := g.Send(resv.Request{Kind: "offer", ID: name + "-offer", Segments: segs, Pax: s.Pax})
	if err != nil {
		return finish("unknown", "offer: "+err.Error())
	}
	s.Order = offer.Order.ID
	holdStart := time.Now()
	held, err := g.Send(resv.Request{Kind: "hold", ID: name + "-hold", Order: s.Order})
	s.HoldMS = float64(time.Since(holdStart).Microseconds()) / 1000
	switch {
	case errors.Is(err, resclient.ErrNoLeader):
		return finish("unknown", "hold: "+err.Error())
	case err != nil:
		return finish("error", err.Error())
	case held.Error != "":
		return finish("refused", held.Error)
	}
	if paid, err := g.Send(resv.Request{Kind: "pay", ID: name + "-pay", Order: s.Order}); err != nil {
		return finish("unknown", "pay: "+err.Error())
	} else if paid.Error != "" {
		return finish("error", paid.Error)
	}
	// The payment happens behind the group's back; watch the order.
	// A follower may lag, but it never shows a payment settled that isn't.
	deadline := time.Now().Add(settle)
	for peer := g.Leader(); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		v, err := g.Order(peer, s.Order)
		if err != nil {
			peer = peer%g.Peers() + 1 // that peer is down or hasn't seen the order yet
			continue
		}
		if v.Payment != nil && v.Payment.Status != "pending" && v.Payment.Status != "refunding" {
			return finish(string(v.Order.State), v.Payment.Status)
		}
	}
	return finish("unsettled", "payment still open when the buyer stopped watching")
}
~~~

</details>

### Step 5: Run the flash sale with faults

Mode `chaos` sells flights F0003, F0004 and F0005, 120 seats each and a booking limit of 126 with overbooking, to 24 buyers placing 20 orders each: far more demand than seats. `paysim` declines 15% of charges, drops 10% of replies and delays 10% by 2.5 s, past the 2-second holds. While the load runs:

1. Kill the leader, wait, restart it.
2. Cut off the *new* leader. Send it a write and two searches half a second apart, and check the write is refused and the searches answer from a frozen index. Heal.
3. Kill the leader again and restart it.

Then `check_final` waits until nothing is held and no payment is open, and checks every invariant in the table.

<details>
<summary>Implementation</summary>

In `lab/reservations.py`:

<!-- edit: lab/reservations.py -->
~~~python

    def __init__(self, root):
        self.sock = root / "pay.sock"
        self.log = (root / "paysim.log").open("wb")
        self.process = subprocess.Popen([os.environ["PAYSIM"], "-listen", str(self.sock)],
                                        stdout=self.log, stderr=subprocess.STDOUT)
~~~

Replace it with:

~~~python

    def __init__(self, root, *flags):
        self.sock = root / "pay.sock"
        self.log = (root / "paysim.log").open("wb")
        self.process = subprocess.Popen([os.environ["PAYSIM"], "-listen", str(self.sock), *flags],
                                        stdout=self.log, stderr=subprocess.STDOUT)
~~~

<!-- edit: lab/reservations.py -->
~~~python

def main(mode, metad, writer, inv, timetable):
    with tempfile.TemporaryDirectory(prefix="res-", dir="/tmp") as temporary:
        root = Path(temporary)
        provider = Provider(root) if mode == "payments" else None
        try:
~~~

Replace it with:

~~~python

HOT = ["F0003", "F0004", "F0005"]


def limits(cluster):
    """Each leg's booking limit, from the timetable: seats plus 5%."""
    out = {}
    for line in Path(cluster.timetable).read_text().splitlines():
        fid, *_, seats = line.split(",")
        out[fid] = int(seats) + int(seats) * 5 // 100
    return out


def partition_check(cluster, isolated):
    """The cut-off side never acknowledges a write, even while it still
    thinks it leads, and keeps answering searches from what it had."""
    offer = json.dumps({"kind": "offer", "id": f"cut-off-{isolated}", "pax": 1,
                        "segments": [{"Leg": HOT[0], "Class": "Y"}]}).encode()
    code, body = request(cluster.sock(isolated), "POST", "/res", offer, timeout=3)
    assert code != 200, f"the cut-off peer acknowledged a write: {body}"
    searches = []
    for _ in range(2):
        found, answer = request(cluster.sock(isolated), "GET", "/search?from=LHR&to=ABV")
        assert found == 200, (found, answer)
        searches.append(json.loads(answer)["applied"])
        time.sleep(0.5)
    print(f"partition: cut-off peer {isolated} answered the write with {code} "
          f"and searched at applied {searches[0]}, then {searches[1]}")


def chaos(cluster, provider, root):
    """A flash sale on three small legs while leaders die and one is cut off."""
    socks = ",".join(str(cluster.sock(p)) for p in cluster.ids)
    history = root / "history.jsonl"
    with history.open("w") as out, (root / "resload.log").open("w") as err:
        load = subprocess.Popen([os.environ["RESLOAD"], "-peers", socks, "-legs", ",".join(HOT),
                                 "-buyers", "24", "-orders", "20", "-seed", "7"], stdout=out, stderr=err)
        time.sleep(1.5)
        for round in range(2):
            leader = cluster.leader()["ID"]
            cluster.stop(leader, force=True)
            print(f"killed leader {leader}")
            time.sleep(1.5)
            cluster.start(leader)
            until(lambda: cluster.status(leader), "restart")
            if round == 0:
                cut = cluster.leader()["ID"]
                cluster.isolate(cut, True)
                print(f"cut off leader {cut}")
                partition_check(cluster, cut)
                time.sleep(1.5)
                cluster.isolate(cut, False)
            time.sleep(1.5)
        assert load.wait(timeout=180) == 0, (root / "resload.log").read_text()
    print((root / "resload.log").read_text().strip())
    check_final(cluster, provider, [json.loads(line) for line in history.read_text().splitlines()])


def check_final(cluster, provider, seen):
    """After everything settles: no leaked hold, no lost ticket, no seat past
    its limit, and money that matches the tickets."""
    leader = cluster.leader()["ID"]
    ids = [s["order"] for s in seen if s["order"]]

    def quiet():
        views = {i: order(cluster, i, peer=leader) for i in ids}
        busy = [i for i, v in views.items() if v["order"]["State"] == "held"
                or v.get("payment", {}).get("status") in ("pending", "refunding")]
        return not busy and views
    views = until(quiet, "every hold and payment to settle", timeout=30)
    d = agree(cluster)
    code, body = request(cluster.sock(leader), "GET", "/legs")
    available = json.loads(body)["legs"]
    limit = limits(cluster)
    for leg in HOT:
        sold = sum(v["order"]["Pax"] for v in views.values()
                   if v["order"]["State"] == "ticketed" and any(s["Leg"] == leg for s in v["order"]["Segments"]))
        assert sold + available[leg][0] == limit[leg], (leg, sold, available[leg], limit[leg])
        print(f"{leg}: {sold} ticketed + {available[leg][0]} available = booking limit {limit[leg]}")
    lost = [s["order"] for s in seen if s["outcome"] == "ticketed" and views[s["order"]]["order"]["State"] != "ticketed"]
    assert not lost, f"buyers were told ticketed but the order isn't: {lost}"
    ledger = provider.ledger()
    for i, v in views.items():
        p = v.get("payment")
        if p:
            assert ledger[p["key"]]["status"] == p["status"], (i, p, ledger[p["key"]])
            assert (p["status"] == "captured") == (v["order"]["State"] == "ticketed"), (i, v)
    captured = sum(c["amount"] for c in ledger.values() if c["status"] == "captured")
    owed = sum(v["payment"]["amount"] for v in views.values() if v["order"]["State"] == "ticketed")
    assert captured == owed, (captured, owed)
    states = {}
    for v in views.values():
        key = (v["order"]["State"], (v.get("payment") or {}).get("status", "none"))
        states[key] = states.get(key, 0) + 1
    print("final orders:", ", ".join(f"{n} {s}/{p}" for (s, p), n in sorted(states.items())))
    print(f"no held orders, no open payments; captured {captured / 100:.2f} = owed by tickets; "
          f"all three peers at applied {d[1]['applied']}")


def main(mode, metad, writer, inv, timetable):
    with tempfile.TemporaryDirectory(prefix="res-", dir="/tmp") as temporary:
        root = Path(temporary)
        provider = Provider(root, *(["-seed", "7", "-decline", "0.15", "-drop", "0.1", "-slow", "0.1",
                                     "-slow-ms", "2500"] if mode == "chaos" else [])) \
            if mode in ("payments", "chaos") else None
        try:
~~~

<!-- edit: lab/reservations.py -->
~~~python
                    payments(cluster, provider)
        finally:
~~~

Replace it with:

~~~python
                    payments(cluster, provider)
                if mode == "chaos":
                    chaos(cluster, provider, root)
        finally:
~~~

</details>

~~~bash
go build -race -o bin/metad ./cmd/metad
go build -o bin/paysim ./cmd/paysim
go build -o bin/resctl ./cmd/resctl
go build -o bin/resload ./cmd/resload
export RESLOAD=$PWD/bin/resload
python3 -B lab/reservations.py chaos bin/metad "$METAD_WAL_WRITER" "$INV_BIN" day.csv
~~~

<!-- run: go build -race -o bin/metad ./cmd/metad && go build -o bin/paysim ./cmd/paysim && go build -o bin/resctl ./cmd/resctl && go build -o bin/resload ./cmd/resload && RESLOAD=$PWD/bin/resload PAYSIM=$PWD/bin/paysim RESCTL=$PWD/bin/resctl python3 -B lab/reservations.py chaos bin/metad $PWD/klog/target/debug/metad-wal $PWD/inventory/target/debug/inv day.csv -->

~~~text
loaded 274 legs
booked o1 through leader 3; the retried hold answered ticketed
peer 1: applied 279, digest 8e18e5952c69f98c-b58ebaeb88beada5
peer 2: applied 279, digest 8e18e5952c69f98c-b58ebaeb88beada5
peer 3: applied 279, digest 8e18e5952c69f98c-b58ebaeb88beada5
peer 1: {"applied":279,"order":{"ID":"o1","Segments":[{"Leg":"F0001","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1],"Seats":null,"Deadline":1798135083063}}
killed leader 3
cut off leader 2
partition: cut-off peer 2 answered the write with 409 and searched at applied 467, then 467
killed leader 1
480 orders by 24 buyers in 23.002s: map[cancelled:29 expired:15 refused:302 ticketed:134]
hold latency p50 337.9 ms, p99 1351.4 ms, max 1374.5 ms
F0003: 126 ticketed + 0 available = booking limit 126
F0004: 126 ticketed + 0 available = booking limit 126
F0005: 126 ticketed + 0 available = booking limit 126
final orders: 29 cancelled/declined, 15 expired/refunded, 302 offered/none, 134 ticketed/captured
no held orders, no open payments; captured 212250.00 = owed by tickets; all three peers at applied 1651
~~~

Read it against the table:

- **The partition.** The cut-off leader answered the write with 409: within 12 ticks, 300 ms, of hearing from no majority it stepped down (Storage 02's check-quorum), and the waiting write was told to find the new leader. A 504 would be just as correct; a 200 never is. Its searches kept working, at a frozen applied index.
- **The sale.** 480 orders: 134 ticketed, 302 refused because the flights were full (those stay `offered`, with no payment), 29 declined and cancelled, 15 paid too late and refunded.
- **No oversale.** Each leg's 126 seats went exactly: tickets plus availability equal the limit.
- **Money.** The captured total equals the fares of the ticketed orders, to the cent.

The hold p99 above a second is the cost of the kills: buyers mid-request waited for an election, on a race-detector build. Lesson 06 measures latency properly. Your counts will differ from these; every check must still pass. Run it two or three times.

## Break it

The strongest guarantee in the table rests on one line of Raft: an entry is committed when a *majority* has it. In `internal/raft/commit.go`, `tryCommit` sorts the peers' match indexes and takes the middle one. Take the highest instead, which is the leader's own:

~~~go
index := matches[len(matches)-1] // BROKEN: the leader alone is a majority
~~~

Build it as `bin/metad-brk` and run `chaos` with it:

~~~text
killed leader 3
cut off leader 2
AssertionError: the cut-off peer acknowledged a write: b'{"order":{"ID":"o92","Segments":[{"Leg":"F0003","Class":"Y"}],"Pax":1,"State":"offered","Holds":null,"Seats":null,"Deadline":0}}\n'
~~~

The cut-off leader committed an offer on its own and told the client it worked. Nobody else has that entry. When the partition heals, the real leader's log overwrites it, and a buyer holds a reply for an order the system has never heard of. Here it was an offer; the next one could have been a ticket. Restore the middle index.

## Check it

- [ ] `resctl` still works through `internal/resclient`
- [ ] `chaos` passes two or three runs in a row
- [ ] You can point to the line of output that proves each invariant in the table
- [ ] With the leader alone as a majority, the partition check fails
- [ ] You can say why a refused hold leaves its order `offered` and why that isn't a leak

## If it goes wrong

| Symptom | Likely cause | Fix |
|---|---|---|
| `timed out waiting for every hold and payment to settle` | A held order no tick expires, or a payment no driver settles after a leader change | Check `Work` reports due holds; check the new leader's driver runs |
| `buyers were told ticketed but the order isn't` | A reply sent before commit, or a ticket undone by a later entry | A reply must come from the leader's apply of a committed entry |
| Sold plus available is less than the limit | A hold never released: a declined or expired order kept its seats | Check `Cancel` and `ExpireIfDue` release every hold |
| `captured` ≠ `owed` | A refund that never reached the provider, or a capture applied after expiry without one | Every `refunding` payment must appear in `Work` until refunded |
| `resload` exits non-zero | A buyer got an error the generator doesn't expect, such as a 400 | Read `resload.log` in the lab's temporary directory; the lab prints it |
