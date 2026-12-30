# 05 Rebook from a stream of disruptions

> Reservation engine capstone · Week 2 · Builds on: lesson 04 and Storage 06 lesson 07

## The problem

Storage 06 ended with a solver: given a closed hub and the passengers it strands, min-cost flow finds them seats on later flights. It ran on a scenario in memory. Now the passengers are real orders in a replicated machine, still being sold to and paid for, and the news that a hub has closed arrives from somewhere else: an operations system that knows nothing about your Raft group.

Three things make this harder than calling `Solve`:

- **The service will die mid-job.** A closure strands sixty orders. If the process moving them crashes after ten, the restarted one has to finish the other fifty, without moving the first ten a second time.
- **The seats move while you plan.** Between reading which flights have room and asking the group to rebook, buyers keep buying. A plan that was valid when made can be wrong by the time it arrives.
- **Moving a ticket is a powerful request.** Whoever can send one can put any passenger on any flight. It can't go through the door every client uses.

## The mental model

**A message is handled at least once; every step of handling it is safe to repeat.** Kafka keeps the operations events in order, per key, and remembers how far each consumer group got, its committed **offset**. The service commits an event's offset only after the work for it is done. A crash before that point means Kafka delivers the event again. That's the [Event streams](../../../shared-units/event-streams/README.md) rule, and it turns "the process died" into "the event comes back".

Coming back is only safe if handling it twice gives the same result as handling it once. So nothing in the handler says "do this"; everything says "make it so":

| Step | What it sends | Why a repeat is harmless |
|---|---|---|
| Record the delays | `disrupt`, ID = the event's ID, the *absolute* new delay per flight | The receipt answers a repeat with the first outcome; "F0166 is 60 minutes late" applied twice is still 60 |
| Find who's stranded | Nothing: it reads the manifest and every leg's seats from the group | Worked out from the current state each time, so orders already moved aren't stranded any more |
| Move an order | `rebook`, ID = event.order.flight, naming the leg it replaces | The receipt catches a retry; if the order is no longer on that leg, the group refuses and nothing moves |

The last row is also the answer to seats moving under you. A `rebook` is **conditional**: it holds the new seats, and if it can't, or the order isn't where the plan thought, it changes nothing and says why. The service reads the state again and plans again.

## The pattern

**An idempotent consumer with conditional writes.** A consumer that commits after handling, a handler built only from idempotent steps, and writes that check their assumptions at the moment they're applied, in the replicated machine, under its lock. It's the same shape as optimistic concurrency in a database: read, decide, write if nothing changed, otherwise retry.

## Build it

### Step 1: Move an order, all or nothing

A rebooking replaces an order's segments from index `from` onward with new ones. It holds every new seat first; if any hold fails, it releases the ones it got and changes nothing. Only then does it confirm the new seats and release the old ones. `expect` names the legs the caller saw: if the order has changed since, nothing moves.

The new seats come from class Y. Under nested booking limits, Y can sell every seat left on the flight. The passenger keeps the fare they paid; the airline owes them a seat, not a fare class.

`Ticketed(match)` lists the ticketed orders with a segment `match` accepts, in ID order.

<details>
<summary>Implementation</summary>

In `internal/orders/service.go`:

<!-- edit: internal/orders/service.go -->
~~~go
	return true
}
~~~

Replace it with:

~~~go
	return true
}

// Rebook moves a ticketed order off its segments from index from onward and
// onto new ones, all or nothing. expect names the legs the caller saw there:
// if the order has changed since, nothing moves. The new seats come from the
// top class, which can sell the whole booking limit: the passenger keeps the
// fare they paid, and the airline owes them a seat.
func (s *Service) Rebook(request, id string, from int, expect []string, segments []Segment) error {
	return s.once(request, id, func(o *Order) error {
		if o.State != Ticketed {
			return fmt.Errorf("rebook is not allowed when the order is %s", o.State)
		}
		if from < 0 || from+len(expect) != len(o.Segments) {
			return fmt.Errorf("order %s changed: it has %d segments", o.ID, len(o.Segments))
		}
		for i, leg := range expect {
			if o.Segments[from+i].Leg != leg {
				return fmt.Errorf("order %s changed: segment %d is on %s, not %s", o.ID, from+i, o.Segments[from+i].Leg, leg)
			}
		}
		var holds []uint64
		for _, seg := range segments {
			out, err := s.apply(inv.Command{Op: "hold", Leg: seg.Leg, Class: seg.Class, Seats: o.Pax, TTL: s.ttl})
			if err == nil && out.Result != "held" {
				err = fmt.Errorf("rebook onto %s: %s", seg.Leg, out.Reason)
			}
			if err != nil {
				s.releaseAll(holds)
				return err
			}
			holds = append(holds, out.Hold)
		}
		for _, h := range holds {
			// Held a moment ago at the same time: confirming can't expire.
			if _, err := s.apply(inv.Command{Op: "confirm", Hold: h}); err != nil {
				return err
			}
		}
		s.releaseAll(o.Holds[from:]) // refunds the old seats
		o.Holds = append(o.Holds[:from:from], holds...)
		o.Segments = append(o.Segments[:from:from], segments...)
		return nil
	})
}

// Ticketed lists the ticketed orders with a segment that match accepts, in
// ID order.
func (s *Service) Ticketed(match func(Segment) bool) []Order {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Order
	for _, o := range s.orders {
		if o.State == Ticketed && slices.ContainsFunc(o.Segments, match) {
			out = append(out, *o)
		}
	}
	slices.SortFunc(out, func(a, b Order) int { return strings.Compare(a.ID, b.ID) })
	return out
}
~~~

Create `internal/orders/rebook_test.go`:

<!-- file: internal/orders/rebook_test.go -->
~~~go
package orders

import (
	"strings"
	"testing"
)

func TestRebookIsAllOrNothing(t *testing.T) {
	svc, _, child := start(t)
	addLeg(t, svc, "A", 10, 0, [3]uint32{10, 10, 10})
	addLeg(t, svc, "B", 10, 0, [3]uint32{10, 10, 10})
	addLeg(t, svc, "C", 2, 0, [3]uint32{2, 2, 2})
	addLeg(t, svc, "D", 10, 0, [3]uint32{10, 10, 10})
	o := svc.Offer([]Segment{{"A", "M"}, {"B", "M"}}, 3)
	if err := svc.Hold("h", o.ID); err != nil {
		t.Fatal(err)
	}
	if err := svc.Ticket("t", o.ID); err != nil {
		t.Fatal(err)
	}

	// C has 2 seats; the order has 3 passengers. Nothing moves.
	err := svc.Rebook("r1", o.ID, 1, []string{"B"}, []Segment{{"C", "Y"}})
	if err == nil || !strings.Contains(err.Error(), "rebook onto C") {
		t.Fatalf("got %v, want a refusal for C", err)
	}
	if got := svc.Get(o.ID); got.Segments[1].Leg != "B" || avail(t, child, "C")[0] != 2 {
		t.Fatalf("a refused rebook changed something: %+v, C %v", got.Segments, avail(t, child, "C"))
	}

	// D has room: B's seats come back, D's are sold.
	if err := svc.Rebook("r2", o.ID, 1, []string{"B"}, []Segment{{"D", "Y"}}); err != nil {
		t.Fatal(err)
	}
	if b, d := avail(t, child, "B")[0], avail(t, child, "D")[0]; b != 10 || d != 7 {
		t.Fatalf("after the rebook B has %d, D has %d; want 10 and 7", b, d)
	}

	// A caller with an old view sees the order changed, and nothing moves.
	err = svc.Rebook("r3", o.ID, 1, []string{"B"}, []Segment{{"C", "Y"}})
	if err == nil || !strings.Contains(err.Error(), "changed") {
		t.Fatalf("got %v, want the order changed", err)
	}
	// The same request again gets the same answer, and sells nothing twice.
	if err := svc.Rebook("r2", o.ID, 1, []string{"B"}, []Segment{{"D", "Y"}}); err != nil {
		t.Fatal(err)
	}
	if d := avail(t, child, "D")[0]; d != 7 {
		t.Fatalf("a retried rebook sold D again: %d left", d)
	}
}
~~~

</details>

~~~bash
INV_BIN=$PWD/inventory/target/debug/inv go test -race -count=1 -run TestRebookIsAllOrNothing -v ./internal/orders
~~~

<!-- run: INV_BIN=$PWD/inventory/target/debug/inv go test -race -count=1 -run TestRebookIsAllOrNothing ./internal/orders -->

~~~text
=== RUN   TestRebookIsAllOrNothing
--- PASS: TestRebookIsAllOrNothing (…)
PASS
ok  	switchyard/metad/internal/orders
~~~

`append(o.Holds[:from:from], holds...)` uses a full slice expression. Without the third index, `append` could write the new holds into the old slice's spare capacity, under an `Order` copy someone else is still holding.

### Step 2: Record delays and rebookings in the machine

Two new kinds of request:

- `disrupt` carries `Delays`: how many minutes late each flight now lands. The machine keeps the latest figure per flight. It's absolute, not added on, so applying it twice changes nothing.
- `rebook` carries the order, `From`, `Expect` and the new segments, and calls `Rebook`.

`Manifest()` returns the ticketed orders that touch a delayed flight, every delay so far, and the applied index, under one read lock. The delays go in the checkpoint and the digest.

<details>
<summary>Implementation</summary>

In `internal/resv/machine.go`:

<!-- edit: internal/resv/machine.go -->
~~~go
	Outcome string `json:"outcome,omitempty"`
}
~~~

Replace it with:

~~~go
	Outcome string `json:"outcome,omitempty"`
	// disrupt only: how many minutes late each flight now lands
	Delays map[string]int `json:"delays,omitempty"`
	// rebook only: replace Segments from index From onward, if they are still
	// on the legs in Expect
	From   int      `json:"from,omitempty"`
	Expect []string `json:"expect,omitempty"`
}
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
	payments map[string]*Payment // order ID -> its payment
	applied  int                 // the last log index applied
~~~

Replace it with:

~~~go
	payments map[string]*Payment // order ID -> its payment
	delays   map[string]int      // flight ID -> minutes late
	applied  int                 // the last log index applied
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
func New(child *inv.Client, ttl int64) *Machine {
	m := &Machine{child: child, receipts: map[string]receipt{}, payments: map[string]*Payment{}}
	m.svc = orders.NewService(child, func() int64 { return m.now }, ttl)
~~~

Replace it with:

~~~go
func New(child *inv.Client, ttl int64) *Machine {
	m := &Machine{child: child, receipts: map[string]receipt{}, payments: map[string]*Payment{}, delays: map[string]int{}}
	m.svc = orders.NewService(child, func() int64 { return m.now }, ttl)
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
		m.tick()
	default:
~~~

Replace it with:

~~~go
		m.tick()
	// Disruptions. Both come only from the disruption service.
	case "disrupt":
		for flight, late := range r.Delays {
			m.delays[flight] = late // the latest estimate replaces the last
		}
	case "rebook":
		err = m.svc.Rebook(r.ID, r.Order, r.From, r.Expect, r.Segments)
	default:
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
	}
	data, err := json.Marshal(image{Now: m.now, Receipts: m.receipts, Payments: m.payments, Orders: m.svc.Image()})
	if err != nil {
~~~

Replace it with:

~~~go
	}
	data, err := json.Marshal(image{Now: m.now, Receipts: m.receipts, Payments: m.payments, Delays: m.delays, Orders: m.svc.Image()})
	if err != nil {
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
	return got, m.applied, err
}
~~~

Replace it with:

~~~go
	return got, m.applied, err
}

// Manifest lists the ticketed orders with a segment on a delayed flight,
// and every delay recorded so far.
func (m *Machine) Manifest() ([]orders.Order, map[string]int, int) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	found := m.svc.Ticketed(func(seg orders.Segment) bool { _, late := m.delays[seg.Leg]; return late })
	delays := make(map[string]int, len(m.delays))
	for f, late := range m.delays {
		delays[f] = late
	}
	return found, delays, m.applied
}
~~~

In `internal/resv/checkpoint.go`:

<!-- edit: internal/resv/checkpoint.go -->
~~~go
	Payments map[string]*Payment
	Orders   orders.Image
~~~

Replace it with:

~~~go
	Payments map[string]*Payment
	Delays   map[string]int
	Orders   orders.Image
~~~

<!-- edit: internal/resv/checkpoint.go -->
~~~go
	}
	data, err := json.Marshal(image{Now: m.now, Applied: m.applied, Receipts: m.receipts, Payments: m.payments, Orders: m.svc.Image()})
	if err != nil {
~~~

Replace it with:

~~~go
	}
	data, err := json.Marshal(image{Now: m.now, Applied: m.applied, Receipts: m.receipts, Payments: m.payments, Delays: m.delays, Orders: m.svc.Image()})
	if err != nil {
~~~

<!-- edit: internal/resv/checkpoint.go -->
~~~go
	m.svc.Load(img.Orders)
	m.now, m.applied, m.receipts, m.payments = img.Now, img.Applied, img.Receipts, img.Payments
	if m.receipts == nil {
~~~

Replace it with:

~~~go
	m.svc.Load(img.Orders)
	m.now, m.applied, m.receipts, m.payments, m.delays = img.Now, img.Applied, img.Receipts, img.Payments, img.Delays
	if m.receipts == nil {
~~~

<!-- edit: internal/resv/checkpoint.go -->
~~~go
		m.payments = map[string]*Payment{}
	}
~~~

Replace it with:

~~~go
		m.payments = map[string]*Payment{}
	}
	if m.delays == nil {
		m.delays = map[string]int{}
	}
~~~

</details>

### Step 3: Give operations their own door

`POST /ops` takes only `disrupt` and `rebook`, and only from a caller presenting the operations token as `Authorization: Bearer TOKEN`. The token comes from the environment variable `METAD_OPS_TOKEN`, not a flag: flags show up in `ps` for every user on the machine. It's compared with `subtle.ConstantTimeCompare`, which takes the same time however many leading bytes match, so response times don't leak the token byte by byte. Without a token configured, the route refuses everything.

`validOps` checks the shape: delays between 0 and a week, at most 500 flights, and a rebooking only into class Y. `GET /manifest` answers from this peer's copy.

`POST /res` must refuse both kinds, and refuse any request carrying `Delays`, `From` or `Expect`, so a client can't attach them to an ordinary hold.

<details>
<summary>Implementation</summary>

Create `internal/metad/ops.go`:

<!-- file: internal/metad/ops.go -->
~~~go
package metad

import (
	"context"
	"crypto/subtle"
	"net/http"
	"strings"
	"time"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/resv"
)

// EnableOps lets a client holding token send disruptions and rebookings to
// POST /ops. Without a token the route refuses everything.
func (r *Runtime) EnableOps(token string) { r.opsToken = token }

func (r *Runtime) opsRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /ops", r.ops)
	mux.HandleFunc("GET /manifest", r.manifest)
}

// validOps checks the two requests only the disruption service may send.
// A client that could send rebook could move anyone's ticket.
func validOps(req resv.Request) bool {
	if !requestID.MatchString(req.ID) || req.Outcome != "" || req.Pax != 0 || req.Leg != "" {
		return false
	}
	switch req.Kind {
	case "disrupt":
		if len(req.Delays) == 0 || len(req.Delays) > 500 || req.Order != "" || req.Segments != nil {
			return false
		}
		for flight, late := range req.Delays {
			if flight == "" || len(flight) > 32 || late < 0 || late > 7*1440 {
				return false
			}
		}
		return true
	case "rebook":
		if !requestID.MatchString(req.Order) || req.From < 0 || len(req.Expect) < 1 || len(req.Expect) > 4 ||
			len(req.Segments) < 1 || len(req.Segments) > 4 || req.Delays != nil {
			return false
		}
		for _, seg := range req.Segments {
			if seg.Class != "Y" || seg.Leg == "" || len(seg.Leg) > 32 {
				return false
			}
		}
		return true
	}
	return false
}

func (r *Runtime) ops(w http.ResponseWriter, req *http.Request) {
	given, _ := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	if r.opsToken == "" || subtle.ConstantTimeCompare([]byte(given), []byte(r.opsToken)) != 1 {
		http.Error(w, "not allowed", http.StatusForbidden)
		return
	}
	var body resv.Request
	if r.res == nil || !decode(w, req, 32<<10, &body) || !validOps(body) {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(req.Context(), 900*time.Millisecond)
	defer cancel()
	result, code := r.submit(ctx, body)
	switch code {
	case http.StatusOK:
		reply(w, code, result.result.Res)
	case http.StatusGatewayTimeout:
		w.WriteHeader(code)
	default:
		reply(w, code, map[string]int{"leader": result.leader})
	}
}

// manifest answers from this peer's copy: the ticketed orders on delayed
// flights, and the delays recorded so far.
func (r *Runtime) manifest(w http.ResponseWriter, req *http.Request) {
	if r.res == nil {
		http.NotFound(w, req)
		return
	}
	found, delays, applied := r.res.Manifest()
	if found == nil {
		found = []orders.Order{}
	}
	reply(w, http.StatusOK, map[string]any{"applied": applied, "delays": delays, "orders": found})
}
~~~

In `internal/metad/http.go`:

<!-- edit: internal/metad/http.go -->
~~~go
	r.reservationRoutes(mux)
	return mux
~~~

Replace it with:

~~~go
	r.reservationRoutes(mux)
	r.opsRoutes(mux)
	return mux
~~~

In `internal/metad/runtime.go`:

<!-- edit: internal/metad/runtime.go -->
~~~go
	payments string          // the payment provider's socket, if any
	every    int             // entries between snapshots
~~~

Replace it with:

~~~go
	payments string          // the payment provider's socket, if any
	opsToken string          // what POST /ops must present
	every    int             // entries between snapshots
~~~

In `cmd/metad/main.go`:

<!-- edit: cmd/metad/main.go -->
~~~go
		}
	}
~~~

Replace it with:

~~~go
		}
		// From the environment, not a flag: flags show in ps.
		node.EnableOps(os.Getenv("METAD_OPS_TOKEN"))
	}
~~~

In `internal/metad/res_api.go`:

<!-- edit: internal/metad/res_api.go -->
~~~go
func (r *Runtime) validRequest(req resv.Request) bool {
	if !requestID.MatchString(req.ID) || req.Outcome != "" {
		return false
~~~

Replace it with:

~~~go
func (r *Runtime) validRequest(req resv.Request) bool {
	if !requestID.MatchString(req.ID) || req.Outcome != "" || req.Delays != nil || req.From != 0 || req.Expect != nil {
		return false
~~~

<!-- edit: internal/metad/res_api.go -->
~~~go
	// payment driver. A client that could send them could mark its own
	// order paid.
	return false
~~~

Replace it with:

~~~go
	// payment driver. A client that could send them could mark its own
	// order paid. disrupt and rebook come only through POST /ops.
	return false
~~~

In `internal/metad/res_api_test.go`:

<!-- edit: internal/metad/res_api_test.go -->
~~~go
	}
}
~~~

Replace it with:

~~~go
	}
}

// Only the disruption service may move tickets, and only onto the top class.
func TestOnlyOpsCanRebook(t *testing.T) {
	rebook := resv.Request{Kind: "rebook", ID: "ev1.o1.F9", Order: "o1", From: 1, Expect: []string{"F0002"},
		Segments: []orders.Segment{{Leg: "F0009", Class: "Y"}}}
	r := &Runtime{}
	if r.validRequest(rebook) {
		t.Error("POST /res accepted a rebook")
	}
	if !validOps(rebook) {
		t.Error("POST /ops refused a good rebook")
	}
	cheap := rebook
	cheap.Segments = []orders.Segment{{Leg: "F0009", Class: "Q"}}
	if validOps(cheap) {
		t.Error("POST /ops accepted a rebook outside the top class")
	}
	if r.validRequest(resv.Request{Kind: "hold", ID: "h1", Order: "o1", Delays: map[string]int{"F0001": 60}}) {
		t.Error("POST /res accepted a hold carrying delays")
	}
	if validOps(resv.Request{Kind: "disrupt", ID: "ev2", Delays: map[string]int{"F0001": -5}}) {
		t.Error("POST /ops accepted a negative delay")
	}
}
~~~

</details>

~~~bash
go test -race -count=1 -run TestOnlyOpsCanRebook -v ./internal/metad
~~~

<!-- run: go test -race -count=1 -run TestOnlyOpsCanRebook ./internal/metad -->

~~~text
=== RUN   TestOnlyOpsCanRebook
--- PASS: TestOnlyOpsCanRebook (…)
PASS
ok  	switchyard/metad/internal/metad
~~~

### Step 4: Teach the client the new door

`Group` gets a `Token`, sent only to `/ops`. `SendOps` is `Send` aimed at `/ops`; both share one retry loop, which now treats 403 like 400: a refusal that no retry will change. `Get` reads one JSON answer from the peer you name.

<details>
<summary>Implementation</summary>

In `internal/resclient/client.go`:

<!-- edit: internal/resclient/client.go -->
~~~go
	leader  atomic.Int64 // a guess, corrected by redirects
}
~~~

Replace it with:

~~~go
	leader  atomic.Int64 // a guess, corrected by redirects
	Token   string       // sent to POST /ops
}
~~~

<!-- edit: internal/resclient/client.go -->
~~~go
	}
	resp, err := g.clients[peer-1].Do(req)
~~~

Replace it with:

~~~go
	}
	if path == "/ops" {
		req.Header.Set("Authorization", "Bearer "+g.Token)
	}
	resp, err := g.clients[peer-1].Do(req)
~~~

<!-- edit: internal/resclient/client.go -->
~~~go
// the same ID: the group answers a retry with the first outcome.
func (g *Group) Send(r resv.Request) (resv.Reply, error) {
	body, _ := json.Marshal(r)
	peer := int(max(g.leader.Load(), 1))
	for attempt := range 40 {
		code, out, err := g.Do(peer, "POST", "/res", body)
		switch {
~~~

Replace it with:

~~~go
// the same ID: the group answers a retry with the first outcome.
func (g *Group) Send(r resv.Request) (resv.Reply, error) { return g.send("/res", r) }

// SendOps is Send for the disruption service's requests, through POST /ops.
func (g *Group) SendOps(r resv.Request) (resv.Reply, error) { return g.send("/ops", r) }

func (g *Group) send(path string, r resv.Request) (resv.Reply, error) {
	body, _ := json.Marshal(r)
	peer := int(max(g.leader.Load(), 1))
	for attempt := range 40 {
		code, out, err := g.Do(peer, "POST", path, body)
		switch {
~~~

<!-- edit: internal/resclient/client.go -->
~~~go
			return reply, json.Unmarshal(out, &reply)
		case err == nil && code == http.StatusBadRequest:
			return resv.Reply{}, fmt.Errorf("refused: %s", strings.TrimSpace(string(out)))
~~~

Replace it with:

~~~go
			return reply, json.Unmarshal(out, &reply)
		case err == nil && (code == http.StatusBadRequest || code == http.StatusForbidden):
			return resv.Reply{}, fmt.Errorf("refused: %s", strings.TrimSpace(string(out)))
~~~

<!-- edit: internal/resclient/client.go -->
~~~go
func (g *Group) Leader() int { return int(max(g.leader.Load(), 1)) }
~~~

Replace it with:

~~~go
func (g *Group) Leader() int { return int(max(g.leader.Load(), 1)) }

// Get reads a JSON answer from one peer into v.
func (g *Group) Get(peer int, path string, v any) error {
	code, out, err := g.Do(peer, "GET", path, nil)
	if err != nil {
		return err
	}
	if code != http.StatusOK {
		return fmt.Errorf("peer %d answered %d to %s", peer, code, path)
	}
	return json.Unmarshal(out, v)
}
~~~

</details>

### Step 5: Pin the Kafka client and read the events

The service uses franz-go, the client from Event streams, at the same versions. Replace `go.mod`:

<!-- file: go.mod -->
~~~go
module switchyard/metad

go 1.26.0

require (
	github.com/anishathalye/porcupine v1.3.1
	github.com/twmb/franz-go v1.22.1
	github.com/twmb/franz-go/pkg/kadm v1.19.0
)

require (
	github.com/klauspost/compress v1.20.0 // indirect
	github.com/pierrec/lz4/v4 v4.1.30 // indirect
	github.com/twmb/franz-go/pkg/kmsg v1.14.0 // indirect
)
~~~

And `go.sum`:

<!-- file: go.sum -->
~~~text
github.com/anishathalye/porcupine v1.3.1 h1:fBZ4/NGNPnIDdd6xNtrNk9/GiEQ0L4FO5+scINN+t0E=
github.com/anishathalye/porcupine v1.3.1/go.mod h1:WM0SsFjWNl2Y4BqHr/E/ll2yY1GY1jqn+W7Z/84Zoog=
github.com/klauspost/compress v1.20.0 h1:a3C1ke2ohxFymNlb2HWAHjDeKCI90scRskErZkR0ezA=
github.com/klauspost/compress v1.20.0/go.mod h1:LUdAzn7YLVvxLpc7y3V1m40wESHTgc1422pwwBSKYuI=
github.com/pierrec/lz4/v4 v4.1.30 h1:cchX8N2DVP668WkElI9QMwVyoNabLkq1LofDHFeIrdg=
github.com/pierrec/lz4/v4 v4.1.30/go.mod h1:EoQMVJgeeEOMsCqCzqFm2O0cJvljX2nGZjcRIPL34O4=
github.com/twmb/franz-go v1.22.1 h1:J7Xixbb7k0Itl39eaBot5PIblZh9IL3ZKYgo2yzlf40=
github.com/twmb/franz-go v1.22.1/go.mod h1:b2qISbZgMTJRcIsltVqPz4+Bb2Lw/9bN+/Gd0C07kYw=
github.com/twmb/franz-go/pkg/kadm v1.19.0 h1:5Nx/WWFkpNUi8Z55Skxvn9x5HOCjw+BUntSNB1kLglk=
github.com/twmb/franz-go/pkg/kadm v1.19.0/go.mod h1:emmsx5J7YPU9A7UHcSoz0fBMYVmCcJO2etylJeU0VHU=
github.com/twmb/franz-go/pkg/kmsg v1.14.0 h1:gSxrBEKWl3qnsx3QKWol5OEVujuPmIoDkhMt3didFKM=
github.com/twmb/franz-go/pkg/kmsg v1.14.0/go.mod h1:+DPt4NC8RmI6hqb8G09+3giKObE6uD2Eya6CfqBpeJY=
~~~

An operations event is a **delay**, one flight lands `minutes` late, or a **closure**: a hub shuts from `from` to `to`, in minutes from day 0, and every flight due to land there in that window lands at `to` plus `late`. `Delays` turns either into minutes late per flight; for a closure it reuses `rebook.Close` from Storage 06.

The record's key is the airport where the event strands people. Kafka keeps the records for one key in one partition, in order, so a later estimate for Dubai can never overtake an earlier one. `Decode` checks the event and refuses one published under the wrong key: a Dubai delay filed under London would be ordered against the wrong events.

<details>
<summary>Implementation</summary>

Create `internal/disrupt/event.go`:

<!-- file: internal/disrupt/event.go -->
~~~go
// Package disrupt turns operations events into rebookings.
package disrupt

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"

	"switchyard/metad/internal/rebook"
	"switchyard/metad/internal/schedule"
)

// Event is one message from operations. A delay moves one flight's arrival;
// a closure shuts a hub from From to To (minutes from day 0), and every
// flight due to land there in that window lands at To plus Late.
type Event struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Flight  string `json:"flight,omitempty"`
	Minutes int    `json:"minutes,omitempty"`
	Hub     string `json:"hub,omitempty"`
	From    int    `json:"from,omitempty"`
	To      int    `json:"to,omitempty"`
	Late    int    `json:"late,omitempty"`
}

var eventID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

// Timetable is the schedule the service plans over.
type Timetable struct {
	Flights []schedule.Flight
	Index   map[string]int // flight ID -> position in Flights
	MCT     map[string]int
}

func Load(path string) (*Timetable, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	flights, err := schedule.Parse(file)
	if err != nil {
		return nil, err
	}
	t := &Timetable{Flights: flights, Index: map[string]int{}, MCT: schedule.MCTs()}
	for i, f := range flights {
		t.Index[f.ID] = i
	}
	return t, nil
}

// Key is the airport where the event strands people. Kafka keeps the events
// for one key in order, so a later estimate for a hub never overtakes an
// earlier one.
func (t *Timetable) Key(e Event) string {
	if e.Kind == "delay" {
		return t.Flights[t.Index[e.Flight]].To
	}
	return e.Hub
}

// Check refuses an event the service can't act on.
func (t *Timetable) Check(e Event) error {
	if !eventID.MatchString(e.ID) {
		return fmt.Errorf("bad event ID %q", e.ID)
	}
	switch e.Kind {
	case "delay":
		if _, ok := t.Index[e.Flight]; !ok || e.Minutes < 1 || e.Minutes > 1440 {
			return fmt.Errorf("%s: bad delay", e.ID)
		}
	case "closure":
		if _, ok := t.MCT[e.Hub]; !ok || e.From < 0 || e.To <= e.From || e.Late < 0 || e.Late > 1440 {
			return fmt.Errorf("%s: bad closure", e.ID)
		}
	default:
		return fmt.Errorf("%s: unknown kind %q", e.ID, e.Kind)
	}
	return nil
}

// Decode reads a record and checks it was published under the right key.
func (t *Timetable) Decode(key, value []byte) (Event, error) {
	var e Event
	if err := json.Unmarshal(value, &e); err != nil {
		return e, err
	}
	if err := t.Check(e); err != nil {
		return e, err
	}
	if t.Key(e) != string(key) {
		return e, fmt.Errorf("%s: published under key %q, want %q", e.ID, key, t.Key(e))
	}
	return e, nil
}

// Delays says how many minutes late each affected flight now lands.
func (t *Timetable) Delays(e Event) map[string]int {
	out := map[string]int{}
	if e.Kind == "delay" {
		out[e.Flight] = e.Minutes
		return out
	}
	for i, late := range rebook.Close(t.Flights, e.Hub, e.From, e.To, e.Late) {
		out[t.Flights[i].ID] = late
	}
	return out
}
~~~

</details>

### Step 6: Plan with whole orders

`Plan` takes the delays, the ticketed orders and each flight's spare seats, and decides who moves where. Three rules on top of Storage 06's solver:

1. **Only the last connection moves.** A two-leg order whose first flight lands late may miss its second. The new flight must leave from the connecting airport and reach the order's final one. `rebook.Strand` finds the orders that can no longer make their connection.
2. **The flow is a guide, not the answer.** Min-cost flow places *passengers*, and may put two of an order's three on one flight and the third on another. A family travels together, so each order takes the flight the flow gave most of its passengers, provided it has room for all of them; otherwise the next. A local copy of the spare seats keeps two orders from claiming the same last seat.
3. **Every request is named by what it does.** ID `event.order.flight`, `From` the index of the last segment, `Expect` the leg it replaces.

An order with no flight that takes it whole within the 12-hour horizon is counted as unplaced.

<details>
<summary>Implementation</summary>

Create `internal/disrupt/plan.go`:

<!-- file: internal/disrupt/plan.go -->
~~~go
package disrupt

import (
	"fmt"
	"maps"
	"slices"
	"strings"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/rebook"
	"switchyard/metad/internal/resv"
)

// Horizon is how long after they're ready a passenger may wait for a seat.
const Horizon = 720

// Round is one pass of planning over the state a peer reported.
type Round struct {
	Requests []resv.Request
	Groups   []rebook.Group // everyone stranded, placed or not
	Unplaced int            // passengers with no seat in this plan
}

// Plan finds the orders stranded by delays and decides, for each, one
// flight that takes every passenger in it. spare is each flight's seats
// left under its booking limit.
func (t *Timetable) Plan(event string, delays map[string]int, ticketed []orders.Order, spare map[string]int) Round {
	late := map[int]int{}
	for f, minutes := range delays {
		if i, ok := t.Index[f]; ok {
			late[i] = minutes
		}
	}
	// Only the last connection is replanned: the new flight must reach the
	// order's final airport.
	var bookings []rebook.Booking
	from := map[string]int{}    // order -> index of its last segment
	last := map[string]string{} // order -> the flight that segment is on
	for _, o := range ticketed {
		n := len(o.Segments)
		if n < 2 {
			continue
		}
		a, okA := t.Index[o.Segments[n-2].Leg]
		b, okB := t.Index[o.Segments[n-1].Leg]
		if !okA || !okB {
			continue
		}
		class := strings.IndexByte("YMBQ", o.Segments[0].Class[0]) // the fare they paid
		bookings = append(bookings, rebook.Booking{Order: o.ID, Pax: int(o.Pax), Class: class, Flights: []int{a, b}})
		from[o.ID], last[o.ID] = n-1, o.Segments[n-1].Leg
	}
	groups := rebook.Strand(t.Flights, bookings, late, t.MCT)
	round := Round{Groups: groups}
	if len(groups) == 0 {
		return round
	}
	left := map[int]int{}
	for i, f := range t.Flights {
		left[i] = spare[f.ID]
	}
	p := &rebook.Problem{Flights: t.Flights, Spare: left, Groups: groups, Horizon: Horizon}
	plan, _ := p.Solve(rebook.Dijkstra, nil)

	// The flow may split an order across flights. An order moves whole, so
	// each takes the flight the flow gave most of its passengers that still
	// has room for all of them.
	moves := map[int][]rebook.Move{}
	for _, m := range plan.Moves {
		if m.Flight >= 0 {
			moves[m.Group] = append(moves[m.Group], m)
		}
	}
	room := maps.Clone(left)
	for gi, g := range groups {
		ms := moves[gi]
		slices.SortStableFunc(ms, func(a, b rebook.Move) int { return b.Pax - a.Pax })
		chosen := -1
		for _, m := range ms {
			if room[m.Flight] >= g.Pax {
				chosen = m.Flight
				break
			}
		}
		if chosen < 0 {
			round.Unplaced += g.Pax
			continue
		}
		room[chosen] -= g.Pax
		f := t.Flights[chosen]
		round.Requests = append(round.Requests, resv.Request{
			Kind: "rebook", ID: fmt.Sprintf("%s.%s.%s", event, g.Order, f.ID), Order: g.Order,
			From: from[g.Order], Expect: []string{last[g.Order]}, Segments: []orders.Segment{{Leg: f.ID, Class: "Y"}},
		})
	}
	return round
}
~~~

Create `internal/disrupt/plan_test.go`:

<!-- file: internal/disrupt/plan_test.go -->
~~~go
package disrupt

import (
	"strings"
	"testing"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/schedule"
)

// F1 lands at Dubai at 15:00; o1's three passengers connect to F2 at 16:40.
// F3 at 20:00 has two seats, F4 at 21:40 has plenty.
const crafted = `F1,LOS,DXB,600,900,100
F2,DXB,LHR,1000,1400,100
F3,DXB,LHR,1200,1600,100
F4,DXB,LHR,1300,1700,100
`

func timetable(t *testing.T) *Timetable {
	flights, err := schedule.Parse(strings.NewReader(crafted))
	if err != nil {
		t.Fatal(err)
	}
	tt := &Timetable{Flights: flights, Index: map[string]int{}, MCT: schedule.MCTs()}
	for i, f := range flights {
		tt.Index[f.ID] = i
	}
	return tt
}

func TestAnOrderMovesWhole(t *testing.T) {
	tt := timetable(t)
	ticketed := []orders.Order{
		{ID: "o1", Pax: 3, State: orders.Ticketed, Segments: []orders.Segment{{Leg: "F1", Class: "M"}, {Leg: "F2", Class: "M"}}},
		{ID: "o2", Pax: 1, State: orders.Ticketed, Segments: []orders.Segment{{Leg: "F1", Class: "Q"}, {Leg: "F4", Class: "Q"}}},
	}
	spare := map[string]int{"F1": 0, "F2": 50, "F3": 2, "F4": 50}

	// Two hours late: ready at 17:00 plus Dubai's 75 minutes. o1 misses F2;
	// o2's F4 still works.
	r := tt.Plan("ev1", map[string]int{"F1": 120}, ticketed, spare)
	if len(r.Groups) != 1 || r.Groups[0].Order != "o1" {
		t.Fatalf("stranded %+v, want only o1", r.Groups)
	}
	// The flow puts two on F3 and one on F4. The order can't split, and F3
	// can't take three, so all three go on F4.
	if len(r.Requests) != 1 || r.Unplaced != 0 {
		t.Fatalf("got %+v, %d unplaced", r.Requests, r.Unplaced)
	}
	q := r.Requests[0]
	if q.ID != "ev1.o1.F4" || q.From != 1 || q.Expect[0] != "F2" || q.Segments[0] != (orders.Segment{Leg: "F4", Class: "Y"}) {
		t.Fatalf("got %+v", q)
	}

	// With F4 full too, o1 has nowhere to go.
	spare["F4"] = 2
	if r := tt.Plan("ev1", map[string]int{"F1": 120}, ticketed, spare); len(r.Requests) != 0 || r.Unplaced != 3 {
		t.Fatalf("got %+v, %d unplaced; want none and 3", r.Requests, r.Unplaced)
	}
}

func TestEventsChecked(t *testing.T) {
	tt := timetable(t)
	good := Event{ID: "ev1", Kind: "closure", Hub: "DXB", From: 840, To: 960, Late: 30}
	if d := tt.Delays(good); d["F1"] != 90 || len(d) != 1 {
		t.Fatalf("closure delays %v, want F1 90 minutes", d)
	}
	if _, err := tt.Decode([]byte("LHR"), []byte(`{"id":"ev1","kind":"delay","flight":"F1","minutes":60}`)); err == nil {
		t.Fatal("accepted a delay to Dubai published under LHR")
	}
	if _, err := tt.Decode([]byte("DXB"), []byte(`{"id":"ev 1","kind":"delay","flight":"F1","minutes":60}`)); err == nil {
		t.Fatal("accepted a bad event ID")
	}
}
~~~

</details>

### Step 7: Handle an event, and replan when refused

`Handle` sends the `disrupt` request with the event's ID, then plans and sends the rebookings. It reads the manifest and the legs from the peer that just applied the delays, the one `Leader()` now names: that peer has every entry up to them. Another peer may not have them yet, and planning from it would miss stranded orders.

When the group refuses a rebooking, a seat went or the order changed since the read. `Handle` counts it, reads the state again and plans again, up to three rounds. `CrashAfter` is the lab's fault switch: the process exits with status 71 after that many rebookings.

The stream helpers are Event streams' settings, with one change: a record gets 40 seconds, since one event can move hundreds of orders. `ConsumeOne` polls one record, handles it, and commits its offset only if handling succeeded.

<details>
<summary>Implementation</summary>

Create `internal/disrupt/service.go`:

<!-- file: internal/disrupt/service.go -->
~~~go
package disrupt

import (
	"context"
	"fmt"
	"os"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/resclient"
	"switchyard/metad/internal/resv"
)

// Service handles one event at a time against a reservation group.
type Service struct {
	TT         *Timetable
	Group      *resclient.Group
	CrashAfter int // the lab's fault switch: exit after this many rebookings
	sent       int
}

// Report says what one event did.
type Report struct {
	Event                 string
	Flights               int // flights the event made late
	Stranded, StrandedPax int
	Moved, MovedPax       int
	Refused               int // rebookings the group refused, then replanned
	Left, LeftPax         int // stranded with no flight that takes the whole order
	Rounds                int
}

func (r Report) String() string {
	return fmt.Sprintf("%s: %d flights late, %d orders (%d pax) stranded; moved %d orders (%d pax) in %d rounds, "+
		"%d refused and replanned, %d orders (%d pax) left without a seat",
		r.Event, r.Flights, r.Stranded, r.StrandedPax, r.Moved, r.MovedPax, r.Rounds, r.Refused, r.Left, r.LeftPax)
}

// View is a peer's answer to GET /manifest.
type View struct {
	Applied int            `json:"applied"`
	Delays  map[string]int `json:"delays"`
	Orders  []orders.Order `json:"orders"`
}

// State reads the manifest and every leg's spare seats from one peer.
func State(g *resclient.Group, peer int) (View, map[string]int, error) {
	var v View
	if err := g.Get(peer, "/manifest", &v); err != nil {
		return v, nil, err
	}
	var legs struct {
		Legs map[string][4]uint32 `json:"legs"`
	}
	if err := g.Get(peer, "/legs", &legs); err != nil {
		return v, nil, err
	}
	spare := map[string]int{}
	for leg, avail := range legs.Legs {
		spare[leg] = int(avail[0]) // the top class can sell everything left
	}
	return v, spare, nil
}

// Handle records the event's delays, then rebooks whoever they strand.
// Every step can run twice: the delays are absolute and carry the event's
// ID, a rebooking names the leg it expects to replace, and the stranded are
// worked out again from the group's state each time. So a record handled
// again after a crash finishes the job instead of repeating it.
func (s *Service) Handle(ctx context.Context, e Event) (Report, error) {
	rep := Report{Event: e.ID}
	delays := s.TT.Delays(e)
	rep.Flights = len(delays)
	if len(delays) == 0 {
		return rep, nil
	}
	if _, err := s.Group.SendOps(resv.Request{Kind: "disrupt", ID: e.ID, Delays: delays}); err != nil {
		return rep, err
	}
	// Read from the peer that just applied the delays: it has every entry
	// up to them. Another peer may not, yet.
	peer := s.Group.Leader()
	for round := 1; round <= 3; round++ {
		if err := ctx.Err(); err != nil {
			return rep, err
		}
		view, spare, err := State(s.Group, peer)
		if err != nil {
			return rep, err
		}
		plan := s.TT.Plan(e.ID, view.Delays, view.Orders, spare)
		if round == 1 {
			rep.Stranded = len(plan.Groups)
			for _, g := range plan.Groups {
				rep.StrandedPax += g.Pax
			}
		}
		rep.Rounds = round
		pax := map[string]int{}
		for _, g := range plan.Groups {
			pax[g.Order] = g.Pax
		}
		refused, refusedPax := 0, 0
		for _, q := range plan.Requests {
			reply, err := s.Group.SendOps(q)
			if err != nil {
				return rep, err
			}
			if reply.Error != "" {
				// A seat went, or the order changed, since we read the state.
				refused++
				refusedPax += pax[q.Order]
				continue
			}
			rep.Moved++
			rep.MovedPax += pax[q.Order]
			if s.sent++; s.sent == s.CrashAfter {
				os.Exit(71)
			}
		}
		rep.Refused += refused
		rep.Left, rep.LeftPax = len(plan.Groups)-len(plan.Requests)+refused, plan.Unplaced+refusedPax
		if refused == 0 {
			break
		}
		peer = s.Group.Leader()
	}
	return rep, nil
}
~~~

Create `internal/disrupt/stream.go`:

<!-- file: internal/disrupt/stream.go -->
~~~go
package disrupt

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
)

// The Kafka settings are the Event streams unit's, with one change: the
// consumer has longer to handle a record, since one event can rebook
// hundreds of orders.

func EnsureTopic(ctx context.Context, client *kgo.Client, topic string) error {
	_, err := kadm.NewClient(client).CreateTopic(ctx, 3, 1, nil, topic)
	if err != nil && !errors.Is(err, kerr.TopicAlreadyExists) {
		return fmt.Errorf("create topic: %w", err)
	}
	return nil
}

func Producer(brokers []string) (*kgo.Client, error) {
	return kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.RequiredAcks(kgo.AllISRAcks()),
		kgo.RecordPartitioner(kgo.StickyKeyPartitioner(nil)),
		kgo.RecordDeliveryTimeout(8*time.Second),
	)
}

func Consumer(brokers []string, topic, group string) (*kgo.Client, error) {
	return kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.ConsumerGroup(group),
		kgo.ConsumeTopics(topic),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()),
		kgo.DisableAutoCommit(),
		kgo.BlockRebalanceOnPoll(),
		kgo.SessionTimeout(10*time.Second),
		kgo.RebalanceTimeout(45*time.Second),
	)
}

// ConsumeOne handles one record, then commits its offset. If handle fails,
// or the process dies first, the offset stays where it was and the record
// comes back: the next consumer handles it again.
func ConsumeOne(ctx context.Context, client *kgo.Client, handle func(context.Context, *kgo.Record) error) error {
	var record *kgo.Record
	for record == nil {
		fetches := client.PollRecords(ctx, 1)
		if err := fetches.Err(); err != nil {
			client.AllowRebalance()
			return fmt.Errorf("poll Kafka: %w", err)
		}
		if records := fetches.Records(); len(records) > 0 {
			record = records[0]
		} else {
			client.AllowRebalance()
		}
	}
	defer client.AllowRebalance()
	attempt, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	if err := handle(attempt, record); err != nil {
		return fmt.Errorf("partition %d offset %d: %w", record.Partition, record.Offset, err)
	}
	if err := client.CommitRecords(attempt, record); err != nil {
		return fmt.Errorf("commit offset for partition %d: %w", record.Partition, err)
	}
	return nil
}
~~~

Create `internal/disrupt/service_test.go`. Its fake peer reports room on F3, then sells F3's last seats to someone else the moment the service tries to use them:

<!-- file: internal/disrupt/service_test.go -->
~~~go
package disrupt

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"sync"
	"testing"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/resclient"
	"switchyard/metad/internal/resv"
)

// fakeGroup is one peer that reports F3 with room, then sells F3's last
// seats to someone else before the service's rebooking arrives.
type fakeGroup struct {
	mu   sync.Mutex
	sold bool // F3 went to another buyer
	got  []resv.Request
}

func (f *fakeGroup) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch r.URL.Path {
	case "/manifest":
		json.NewEncoder(w).Encode(View{Applied: 9, Delays: map[string]int{"F1": 120}, Orders: []orders.Order{
			{ID: "o1", Pax: 2, State: orders.Ticketed, Segments: []orders.Segment{{Leg: "F1", Class: "M"}, {Leg: "F2", Class: "M"}}},
		}})
	case "/legs":
		f3 := uint32(5)
		if f.sold {
			f3 = 0
		}
		json.NewEncoder(w).Encode(map[string]any{"legs": map[string][4]uint32{"F2": {50}, "F3": {f3}, "F4": {50}}})
	case "/ops":
		var q resv.Request
		json.NewDecoder(r.Body).Decode(&q)
		f.got = append(f.got, q)
		if q.Kind == "rebook" && q.Segments[0].Leg == "F3" {
			f.sold = true // between our read and our write
			json.NewEncoder(w).Encode(resv.Reply{Error: "rebook onto F3: class Y: wanted 2, available 0"})
			return
		}
		json.NewEncoder(w).Encode(resv.Reply{})
	}
}

func TestARefusedRebookingIsReplanned(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "peer.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	fake := &fakeGroup{}
	go http.Serve(ln, fake)
	defer ln.Close()

	svc := &Service{TT: timetable(t), Group: resclient.Connect([]string{sock})}
	rep, err := svc.Handle(context.Background(), Event{ID: "ev1", Kind: "delay", Flight: "F1", Minutes: 120})
	if err != nil {
		t.Fatal(err)
	}
	var tried []string
	for _, q := range fake.got[1:] { // the first is the disrupt
		tried = append(tried, q.Segments[0].Leg)
	}
	if len(tried) != 2 || tried[0] != "F3" || tried[1] != "F4" {
		t.Fatalf("rebooked onto %v, want F3 (refused) then F4", tried)
	}
	if rep.Moved != 1 || rep.Refused != 1 || rep.Rounds != 2 || rep.Left != 0 {
		t.Fatalf("report %+v", rep)
	}
	t.Log(rep)
}
~~~

</details>

~~~bash
go test -race -count=1 -run 'TestAnOrderMovesWhole|TestEventsChecked|TestARefusedRebookingIsReplanned' -v ./internal/disrupt
~~~

<!-- run: go test -race -count=1 ./internal/disrupt -->

~~~text
=== RUN   TestAnOrderMovesWhole
--- PASS: TestAnOrderMovesWhole (…)
=== RUN   TestEventsChecked
--- PASS: TestEventsChecked (…)
=== RUN   TestARefusedRebookingIsReplanned
    service_test.go:77: ev1: 1 flights late, 1 orders (2 pax) stranded; moved 1 orders (2 pax) in 2 rounds, 1 refused and replanned, 0 orders (0 pax) left without a seat
--- PASS: TestARefusedRebookingIsReplanned (…)
PASS
ok  	switchyard/metad/internal/disrupt
~~~

### Step 8: Wrap it in a command

`disrupt` has five subcommands:

- `seed` sells two-leg trips from Storage 06's `rebook.Book`, eight buyers at a time, with request IDs taken from the seed, so running it twice sells nothing twice.
- `init` creates the topic; `publish JSON` checks an event and publishes it under its key.
- `run` consumes and handles `-limit` records.
- `check` plans against the current state without sending anything, and fails if any stranded order has a flight with room for it. That's the service's own invariant: once an event is handled, nobody it could have moved is left behind.

Flags go before the subcommand. Go's `flag` package stops at the first word that isn't a flag, so `disrupt run -limit 2` would ignore `-limit`.

<details>
<summary>Implementation</summary>

Create `cmd/disrupt/main.go`:

<!-- file: cmd/disrupt/main.go -->
~~~go
// Command disrupt is the disruption service and its tools.
//
//	disrupt -peers A,B,C -schedule day.csv seed [-orders 600]
//	disrupt -peers A,B,C -schedule day.csv init
//	disrupt -peers A,B,C -schedule day.csv publish '{"id":"ev1","kind":"delay","flight":"F0100","minutes":180}'
//	disrupt -peers A,B,C -schedule day.csv run [-limit 1] [-crash-after N]
//	disrupt -peers A,B,C -schedule day.csv check
//
// Kafka comes from DISRUPT_BROKERS and DISRUPT_TOPIC, the ops token from
// METAD_OPS_TOKEN.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"

	"switchyard/metad/internal/disrupt"
	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/rebook"
	"switchyard/metad/internal/resclient"
	"switchyard/metad/internal/resv"
	"switchyard/metad/internal/schedule"
)

func run() error {
	peers := flag.String("peers", "", "comma-separated peer sockets")
	timetable := flag.String("schedule", "", "the flight schedule CSV the peers loaded")
	group := flag.String("group", "disrupt-v1", "Kafka consumer group")
	limit := flag.Int("limit", 1, "run: records to handle before exiting")
	crashAfter := flag.Int("crash-after", 0, "run: exit with status 71 after this many rebookings")
	count := flag.Int("orders", 600, "seed: two-leg orders to sell")
	seed := flag.Uint64("seed", 1, "seed: which trips")
	wait := flag.Duration("wait", 2*time.Minute, "give up after this long")
	flag.Parse()
	ctx, cancel := context.WithTimeout(context.Background(), *wait)
	defer cancel()
	if *peers == "" || *timetable == "" || flag.NArg() < 1 {
		return errors.New("usage: disrupt -peers A,B,C -schedule FILE seed|init|publish JSON|run|check")
	}
	tt, err := disrupt.Load(*timetable)
	if err != nil {
		return err
	}
	g := resclient.Connect(strings.Split(*peers, ","))
	g.Token = os.Getenv("METAD_OPS_TOKEN")

	switch flag.Arg(0) {
	case "seed":
		return sell(g, tt, *seed, *count)
	case "check":
		return check(g, tt)
	}
	brokers, topic := os.Getenv("DISRUPT_BROKERS"), os.Getenv("DISRUPT_TOPIC")
	if brokers == "" || topic == "" {
		return errors.New("DISRUPT_BROKERS and DISRUPT_TOPIC are required")
	}
	seeds := strings.Split(brokers, ",")
	switch flag.Arg(0) {
	case "init", "publish":
		client, err := disrupt.Producer(seeds)
		if err != nil {
			return err
		}
		defer client.Close()
		if flag.Arg(0) == "init" {
			return disrupt.EnsureTopic(ctx, client, topic)
		}
		var e disrupt.Event
		if err := json.Unmarshal([]byte(flag.Arg(1)), &e); err != nil {
			return err
		}
		if err := tt.Check(e); err != nil {
			return err
		}
		record := &kgo.Record{Topic: topic, Key: []byte(tt.Key(e)), Value: []byte(flag.Arg(1))}
		if err := client.ProduceSync(ctx, record).FirstErr(); err != nil {
			return err
		}
		fmt.Printf("published %s key=%s partition=%d offset=%d\n", e.ID, record.Key, record.Partition, record.Offset)
		return nil
	case "run":
		client, err := disrupt.Consumer(seeds, topic, *group)
		if err != nil {
			return err
		}
		defer client.Close()
		svc := &disrupt.Service{TT: tt, Group: g, CrashAfter: *crashAfter}
		for range *limit {
			err := disrupt.ConsumeOne(ctx, client, func(ctx context.Context, record *kgo.Record) error {
				e, err := tt.Decode(record.Key, record.Value)
				if err != nil {
					return err
				}
				start := time.Now()
				rep, err := svc.Handle(ctx, e)
				if err != nil {
					return err
				}
				fmt.Printf("%s; handled in %v, %v after it was published\n", rep,
					time.Since(start).Round(time.Millisecond), time.Since(record.Timestamp).Round(time.Millisecond))
				return nil
			})
			if err != nil {
				return err
			}
		}
		return nil
	}
	return fmt.Errorf("unknown command %q", flag.Arg(0))
}

// sell tickets seeded two-leg trips, eight buyers at a time. Request IDs
// come from the seed, so running it twice sells nothing twice.
func sell(g *resclient.Group, tt *disrupt.Timetable, seed uint64, count int) error {
	graph := schedule.Build(tt.Flights, tt.MCT)
	bookings, _ := rebook.Book(tt.Flights, graph, seed, count)
	var sold, pax, refused atomic.Int64
	var failed atomic.Value
	work := make(chan rebook.Booking)
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for b := range work {
				if err := ticket(g, tt, seed, b); err != nil {
					if errors.Is(err, errRefused) {
						refused.Add(1)
						continue
					}
					failed.Store(err)
					continue
				}
				sold.Add(1)
				pax.Add(int64(b.Pax))
			}
		}()
	}
	for _, b := range bookings {
		work <- b
	}
	close(work)
	wg.Wait()
	if err, _ := failed.Load().(error); err != nil {
		return err
	}
	fmt.Printf("ticketed %d two-leg orders (%d pax); %d refused by a class limit\n", sold.Load(), pax.Load(), refused.Load())
	return nil
}

var errRefused = errors.New("refused")

func ticket(g *resclient.Group, tt *disrupt.Timetable, seed uint64, b rebook.Booking) error {
	class := string("YMBQ"[b.Class])
	var segs []orders.Segment
	for _, f := range b.Flights {
		segs = append(segs, orders.Segment{Leg: tt.Flights[f].ID, Class: class})
	}
	id := fmt.Sprintf("seed%d-%s", seed, b.Order)
	offer, err := g.Send(resv.Request{Kind: "offer", ID: id + "-offer", Segments: segs, Pax: uint32(b.Pax)})
	if err != nil || offer.Order == nil {
		return fmt.Errorf("offer %s: %v %s", id, err, offer.Error)
	}
	for _, kind := range []string{"hold", "ticket"} {
		reply, err := g.Send(resv.Request{Kind: kind, ID: id + "-" + kind, Order: offer.Order.ID})
		if err != nil {
			return err
		}
		if reply.Error != "" {
			return fmt.Errorf("%w: %s", errRefused, reply.Error)
		}
	}
	return nil
}

// check looks for anyone the service should have moved: stranded, with a
// flight that still has room for their whole order.
func check(g *resclient.Group, tt *disrupt.Timetable) error {
	view, spare, err := disrupt.State(g, g.Leader())
	if err != nil {
		return err
	}
	plan := tt.Plan("check", view.Delays, view.Orders, spare)
	pax := 0
	for _, gr := range plan.Groups {
		pax += gr.Pax
	}
	fmt.Printf("applied %d: %d flights late, %d orders (%d pax) still stranded\n", view.Applied, len(view.Delays), len(plan.Groups), pax)
	if len(plan.Requests) > 0 {
		q := plan.Requests[0]
		return fmt.Errorf("%d stranded orders have a flight with room, such as %s on %s",
			len(plan.Requests), q.Order, q.Segments[0].Leg)
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "disrupt:", err)
		os.Exit(1)
	}
}
~~~

</details>

### Step 9: Close Dubai and kill the service halfway

Mode `disrupt` gives the peers a fresh random token, starts a one-broker Kafka in Docker on `127.0.0.1:29092` (or uses `DISRUPT_BROKERS`), and makes a new topic and consumer group for each run so an old run's records don't count. Then:

1. Sell 1,200 two-leg trips over one day's schedule.
2. Send a client's `rebook` to `POST /res` and to `POST /ops` without the token: 400 and 403.
3. Publish a closure: Dubai shut from 09:00 to 13:00, every flight due in that window landing at 14:00.
4. Run the service with `-crash-after 10`. It exits 71 without committing the offset.
5. Run `check` and print what it finds. Restart the service: Kafka delivers the closure again.
6. `check` must pass; every leg's ticketed plus available seats must equal its limit.
7. Publish the same event again, as a new record, and handle it. The digest must not change.

<details>
<summary>Implementation</summary>

In `lab/reservations.py`:

<!-- edit: lab/reservations.py -->
~~~python
from pathlib import Path
import subprocess
~~~

Replace it with:

~~~python
from pathlib import Path
import secrets
import subprocess
~~~

<!-- edit: lab/reservations.py -->
~~~python

def main(mode, metad, writer, inv, timetable):
~~~

Replace it with:

~~~python

class Kafka:
    """A one-broker Kafka for the lab, or the one DISRUPT_BROKERS names."""
    NAME = "res-lab-kafka"

    def __init__(self):
        self.brokers = os.environ.get("DISRUPT_BROKERS")
        self.ours = not self.brokers
        if self.ours:
            subprocess.run(["docker", "rm", "-f", self.NAME], capture_output=True)
            subprocess.run([
                "docker", "run", "-d", "--name", self.NAME, "-p", "127.0.0.1:29092:9092",
                "-e", "KAFKA_NODE_ID=1", "-e", "KAFKA_PROCESS_ROLES=broker,controller",
                "-e", "KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093,INTERNAL://:19092",
                "-e", "KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://127.0.0.1:29092,INTERNAL://localhost:19092",
                "-e", "KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT,INTERNAL:PLAINTEXT",
                "-e", "KAFKA_INTER_BROKER_LISTENER_NAME=INTERNAL", "-e", "KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER",
                "-e", "KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093", "-e", "KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1",
                "-e", "KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0", "-e", "KAFKA_AUTO_CREATE_TOPICS_ENABLE=false",
                "apache/kafka:4.1.0"], check=True, capture_output=True)
            self.brokers = "127.0.0.1:29092"
        # A fresh topic and group per run, so an old run's records don't count.
        self.topic = f"ops-{secrets.token_hex(4)}"

    def close(self):
        if self.ours:
            subprocess.run(["docker", "rm", "-f", self.NAME], capture_output=True)


def service(cluster, kafka, *words, flags=(), wait="60s"):
    """Runs disrupt. Flags go before the command: Go's flag package stops at
    the first word that isn't one."""
    socks = ",".join(str(cluster.sock(p)) for p in cluster.ids)
    env = {**os.environ, "DISRUPT_BROKERS": kafka.brokers, "DISRUPT_TOPIC": kafka.topic}
    return subprocess.run([os.environ["DISRUPT"], "-peers", socks, "-schedule", str(cluster.timetable),
                           "-group", kafka.topic, "-wait", wait, *flags, *words],
                          capture_output=True, text=True, timeout=180, env=env)


def ok(done):
    assert done.returncode == 0, done.stderr
    return done.stdout.strip()


def all_orders(cluster, peer):
    out, n = {}, 1
    while True:
        code, body = request(cluster.sock(peer), "GET", f"/orders/o{n}")
        if code == 404:
            return out
        out[f"o{n}"] = json.loads(body)["order"]
        n += 1


def check_legs(cluster):
    """Every leg: seats ticketed plus seats still for sale is its booking
    limit. A rebooking that sold a seat twice, or forgot to refund one,
    breaks it."""
    leader = cluster.leader()["ID"]
    views = all_orders(cluster, leader)
    code, body = request(cluster.sock(leader), "GET", "/legs")
    available = json.loads(body)["legs"]
    sold = {}
    for o in views.values():
        if o["State"] == "ticketed":
            for s in o["Segments"]:
                sold[s["Leg"]] = sold.get(s["Leg"], 0) + o["Pax"]
    limit = limits(cluster)
    wrong = [(leg, sold.get(leg, 0), available[leg][0], limit[leg]) for leg in limit
             if sold.get(leg, 0) + available[leg][0] != limit[leg]]
    assert not wrong, f"legs where ticketed + available != limit: {wrong[:5]}"
    print(f"all {len(limit)} legs: ticketed + available = booking limit; {len(views)} orders")
    return views


CLOSURE = {"id": "ops-dxb-1", "kind": "closure", "hub": "DXB", "from": 540, "to": 780, "late": 60}


def disruption(cluster, kafka):
    """A morning closure at Dubai, a service that dies halfway, and the same
    event delivered twice."""
    print(ok(service(cluster, kafka, "seed", flags=("-orders", "1200"))))
    leader = cluster.leader()["ID"]
    rebook = json.dumps({"kind": "rebook", "id": "sneaky", "order": "o2", "from": 1, "expect": ["F0001"],
                         "segments": [{"Leg": "F0002", "Class": "Y"}]}).encode()
    code_res, _ = request(cluster.sock(leader), "POST", "/res", rebook)
    code_ops, _ = request(cluster.sock(leader), "POST", "/ops", rebook)
    assert (code_res, code_ops) == (400, 403), (code_res, code_ops)
    print(f"a client's rebook: POST /res answered {code_res}, POST /ops without the token {code_ops}")
    until(lambda: service(cluster, kafka, "init", wait="5s").returncode == 0, "Kafka to create the topic", timeout=60)
    print(ok(service(cluster, kafka, "publish", json.dumps(CLOSURE))))

    crashed = service(cluster, kafka, "run", flags=("-crash-after", "10"))
    assert crashed.returncode == 71, (crashed.returncode, crashed.stdout, crashed.stderr)
    print(f"the service died after 10 rebookings (exit {crashed.returncode}), before committing the offset")
    before = service(cluster, kafka, "check")
    print("before the restart:", before.stdout.strip())
    print("  ", before.stderr.strip().removeprefix("disrupt: "))

    second = service(cluster, kafka, "run", wait="20s")
    after = service(cluster, kafka, "check")
    assert after.returncode == 0, f"after the restart: {after.stdout.strip()}; {after.stderr.strip()}"
    print("restarted:", ok(second))
    print("after the restart:", after.stdout.strip())
    d = agree(cluster)
    check_legs(cluster)

    print(ok(service(cluster, kafka, "publish", json.dumps(CLOSURE))))
    print("the same event again:", ok(service(cluster, kafka, "run", wait="20s")))
    again = agree(cluster)
    assert again[1]["digest"] == d[1]["digest"], (d[1], again[1])
    print(f"digest unchanged by the duplicate: {again[1]['digest']} (applied {d[1]['applied']} -> {again[1]['applied']})")


def main(mode, metad, writer, inv, timetable):
~~~

<!-- edit: lab/reservations.py -->
~~~python
            if mode in ("payments", "chaos") else None
        try:
~~~

Replace it with:

~~~python
            if mode in ("payments", "chaos") else None
        kafka = None
        if mode == "disrupt":
            os.environ["METAD_OPS_TOKEN"] = secrets.token_hex(16)  # the peers inherit it
            kafka = Kafka()
        try:
~~~

<!-- edit: lab/reservations.py -->
~~~python
                    chaos(cluster, provider, root)
        finally:
            if provider:
                provider.close()
~~~

Replace it with:

~~~python
                    chaos(cluster, provider, root)
                if mode == "disrupt":
                    disruption(cluster, kafka)
        finally:
            if provider:
                provider.close()
            if kafka:
                kafka.close()
~~~

</details>

~~~bash
go build -race -o bin/metad ./cmd/metad
go build -o bin/resctl ./cmd/resctl
go build -o bin/disrupt ./cmd/disrupt
export DISRUPT=$PWD/bin/disrupt
python3 -B lab/reservations.py disrupt bin/metad "$METAD_WAL_WRITER" "$INV_BIN" day.csv
~~~

<!-- run: go build -race -o bin/metad ./cmd/metad && go build -o bin/resctl ./cmd/resctl && go build -o bin/disrupt ./cmd/disrupt && DISRUPT=$PWD/bin/disrupt RESCTL=$PWD/bin/resctl python3 -B lab/reservations.py disrupt bin/metad $PWD/klog/target/debug/metad-wal $PWD/inventory/target/debug/inv day.csv -->

~~~text
loaded 274 legs
booked o1 through leader 3; the retried hold answered ticketed
peer 1: applied 279, digest 69ff327c7a74916d-4b7dc9558abe9a1a
peer 2: applied 279, digest 69ff327c7a74916d-4b7dc9558abe9a1a
peer 3: applied 279, digest 69ff327c7a74916d-4b7dc9558abe9a1a
peer 1: {"applied":279,"order":{"ID":"o1","Segments":[{"Leg":"F0001","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1],"Seats":null,"Deadline":1798137681293}}
ticketed 1186 two-leg orders (2936 pax); 14 refused by a class limit
a client's rebook: POST /res answered 400, POST /ops without the token 403
published ops-dxb-1 key=DXB partition=0 offset=0
the service died after 10 rebookings (exit 71), before committing the offset
before the restart: applied 3876: 15 flights late, 51 orders (127 pax) still stranded
   31 stranded orders have a flight with room, such as o1164 on F0166
restarted: ops-dxb-1: 15 flights late, 51 orders (127 pax) stranded; moved 31 orders (73 pax) in 1 rounds, 0 refused and replanned, 20 orders (54 pax) left without a seat; handled in 556ms, 12.806s after it was published
after the restart: applied 3908: 15 flights late, 20 orders (54 pax) still stranded
all 274 legs: ticketed + available = booking limit; 1201 orders
published ops-dxb-1 key=DXB partition=0 offset=1
the same event again: ops-dxb-1: 15 flights late, 20 orders (54 pax) stranded; moved 0 orders (0 pax) in 1 rounds, 0 refused and replanned, 20 orders (54 pax) left without a seat; handled in 27ms, 107ms after it was published
digest unchanged by the duplicate: 8b0b74243ebd14c7-42e421fe4a04873a (applied 3908 -> 3909)
~~~

Follow the closure through:

- **The crash.** 61 orders were stranded. The first service moved 10 and died. `check` found 51 still stranded, 31 of them with a flight that has room: exactly the state a crash leaves.
- **The restart.** Kafka handed the closure to the new consumer because the offset was never committed. It arrived about 13 s after publishing: the broker waited out the dead consumer's 10-second session before giving its partition away. The service read the state fresh, so the 10 already moved weren't stranded any more, and it moved the other 31. 20 orders, 54 passengers, have no flight within 12 hours that takes them whole; a real airline would hand them to an agent.
- **The duplicate.** The same event, published again, moved nobody, and the digest didn't change. The log grew by one entry, from 3908 to 3909: the repeated `disrupt` was proposed and applied, and its receipt answered with the first outcome.

Your order numbers and timings will differ; the checks won't. Run it twice.

## Break it

Commit first, then work. In `ConsumeOne` in `internal/disrupt/stream.go`, move `CommitRecords` above `handle`:

~~~go
// BROKEN: the offset says "done" before the work is.
if err := client.CommitRecords(attempt, record); err != nil {
	return fmt.Errorf("commit offset for partition %d: %w", record.Partition, err)
}
if err := handle(attempt, record); err != nil {
	return fmt.Errorf("partition %d offset %d: %w", record.Partition, record.Offset, err)
}
~~~

Build it as `bin/disrupt-brk` and run the lab with `DISRUPT` pointing at it:

~~~text
loaded 274 legs
booked o1 through leader 1; the retried hold answered ticketed
ticketed 1186 two-leg orders (2936 pax); 14 refused by a class limit
a client's rebook: POST /res answered 400, POST /ops without the token 403
published ops-dxb-1 key=DXB partition=0 offset=0
the service died after 10 rebookings (exit 71), before committing the offset
before the restart: applied 3876: 15 flights late, 51 orders (127 pax) still stranded
   31 stranded orders have a flight with room, such as o1164 on F0166
AssertionError: after the restart: applied 3876: 15 flights late, 51 orders (127 pax) still stranded; disrupt: 31 stranded orders have a flight with room, such as o1164 on F0166
~~~

The crash happened at the same point, but the offset was already committed, so the restarted service found nothing to read. The applied index is still 3876: nothing moved after the crash. Thirty-one orders sit stranded with seats available, and no log line anywhere says so; only `check` does. This is at-most-once delivery, and it fails silently. Put `handle` back first.

## Check it

- [ ] `TestRebookIsAllOrNothing` passes: a refused rebooking changes nothing, a stale one is refused, a retried one sells nothing twice
- [ ] `TestOnlyOpsCanRebook` and the three `disrupt` tests pass
- [ ] `disrupt` passes twice: the restarted service finishes the crashed one's event, and the duplicate changes nothing
- [ ] With the offset committed before handling, the lab fails with stranded orders that have room
- [ ] You can say which of the three requests makes each step safe to repeat, and why the delays are absolute rather than added on

## If it goes wrong

| Symptom | Likely cause | Fix |
|---|---|---|
| `docker: ... port is already allocated` | Something else holds port 29092, perhaps a Kafka left from a killed run | `docker rm -f res-lab-kafka`, or set `DISRUPT_BROKERS` to a broker you run |
| `timed out waiting for Kafka to create the topic` | The broker is still starting, or the image isn't pulled | `docker pull apache/kafka:4.1.0` and run again |
| The restarted service prints `moved 0` and `check` fails | The offset was committed before handling, or the first service exited 0 | Commit only after `handle` returns nil; check the crash exits 71 |
| `check` after the restart finds stranded orders with room | The service planned from a peer that hadn't applied the delays yet | Read the manifest from `Leader()`, right after the `disrupt` reply |
| The duplicate changes the digest | A request ID that isn't fixed by the event, such as one with a timestamp or counter | `disrupt` uses the event's ID; `rebook` uses `event.order.flight` |
| Legs don't balance after rebooking | A refused rebooking kept the holds it got before the failure | `Rebook` must release its new holds before returning an error |
