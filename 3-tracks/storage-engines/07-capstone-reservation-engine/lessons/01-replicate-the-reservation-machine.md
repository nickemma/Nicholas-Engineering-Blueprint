# 01 Replicate the reservation machine

> Reservation engine capstone · Week 1 · Builds on: lesson 00

## The problem

In Storage 06 one Go process owned the seats. If it died, nobody could book, and if its disk died, every ticket went with it. Your Raft group from Storage 02 solves both for a key-value store: three peers, a log they agree on, and a leader that can be replaced. This lesson puts the seat inventory, the orders and the request receipts behind that log.

It isn't as simple as storing JSON in a key. A hold isn't a value you write; it's a *decision*: "is there room in class M on both legs, and if so take two seats until 14:05". Three peers each make that decision for themselves, when they apply the entry. They must all make the same one, or one peer sells a seat another thinks is free.

## The mental model

**Replicate the request, not the result. Make applying it a pure function of the log.** Each peer holds a state machine: the Rust inventory child plus the Go order service. The leader puts a client's request in the log; once it commits, every peer applies it to its own machine, in log order. If applying depends only on the state so far and the entry itself, three peers that applied the same entries hold the same state. You can check that with one number: a **digest** of the state, equal on all three.

Two things try to sneak outside the log:

| Input | Why it breaks agreement | Where it has to come from |
|---|---|---|
| **The time** | A follower applies an entry a few milliseconds, or after a restart, minutes after the leader did. A hold that "expires at now + 15 min" expires at a different moment on each peer | The leader reads its clock once, when it proposes, and writes it into the entry. Every peer applies that time. A new leader's clock may be behind the old one's, so the machine keeps `now = max(now, entry time)` |
| **The request ID's history** | A client whose reply was lost retries. If the retry runs again, it holds a second set of seats | The machine keeps a **receipt** per request ID, in replicated state. A retry gets the first answer back |

Storage 06 lesson 02 built the inventory to take `now` as an argument for exactly this reason. Storage 02 stamped the leader's time on lease entries. Here the two meet.

## The pattern

**A deterministic state machine behind consensus.** The leader stamps each request with its clock and proposes it. Every peer applies committed entries in order, under one lock per entry, and remembers each request ID's outcome. The client's reply comes from the leader's own apply, after commit. Reads answer from whichever peer you ask, and say how far that peer has got: the log index it has applied.

## Build it

### Step 1: Let the child report a digest, and fail loudly

Two small changes to Storage 06's code. The `inv` child learns a `{"digest": true}` request, which returns its state fingerprint. And the Go client remembers the first failed round trip: after one, nobody knows whether the child applied the command, so every later call must fail too. A peer whose child might have half-applied an entry can't keep serving.

<details>
<summary>Implementation</summary>

In `inventory/src/bin/inv.rs`, add the request field and its case:

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust

/// A request carries `now` and `cmd` to apply a command, or `avail` or
/// `avail_many` to read. Fields it doesn't use are left out.
#[derive(Deserialize)]
~~~

Replace it with:

~~~rust

/// A request carries `now` and `cmd` to apply a command, or `avail`,
/// `avail_many` or `digest` to read. Fields it doesn't use are left out.
#[derive(Deserialize)]
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
    avail_many: Option<Vec<String>>,
}
~~~

Replace it with:

~~~rust
    avail_many: Option<Vec<String>>,
    digest: Option<bool>,
}
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
                avail_many: None,
            }) => json!(inv.apply(now, &cmd)),
~~~

Replace it with:

~~~rust
                avail_many: None,
                digest: None,
            }) => json!(inv.apply(now, &cmd)),
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
                avail_many: None,
            }) => match inv.available(&leg) {
~~~

Replace it with:

~~~rust
                avail_many: None,
                digest: None,
            }) => match inv.available(&leg) {
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
                avail_many: Some(legs),
            }) => {
~~~

Replace it with:

~~~rust
                avail_many: Some(legs),
                digest: None,
            }) => {
~~~

<!-- edit: inventory/src/bin/inv.rs -->
~~~rust
            }
            Ok(_) => json!(Outcome::Refused {
                reason: "send now and cmd, avail, or avail_many".into()
            }),
~~~

Replace it with:

~~~rust
            }
            // A fingerprint of the whole state, to compare replicas.
            Ok(Request {
                now: None,
                cmd: None,
                avail: None,
                avail_many: None,
                digest: Some(true),
            }) => json!({ "digest": format!("{:016x}", inv.digest()) }),
            Ok(_) => json!(Outcome::Refused {
                reason: "send now and cmd, avail, avail_many, or digest".into()
            }),
~~~

In `internal/inv/client.go`, keep the first error and add `Err` and `Digest`:

<!-- edit: internal/inv/client.go -->
~~~go
type Client struct {
	mu    sync.Mutex
	child *exec.Cmd
	stdin io.WriteCloser
	out   *bufio.Scanner
	calls atomic.Int64
}
~~~

Replace it with:

~~~go
type Client struct {
	mu     sync.Mutex
	child  *exec.Cmd
	stdin  io.WriteCloser
	out    *bufio.Scanner
	calls  atomic.Int64
	broken error // the first failed round trip; every call after it fails too
}
~~~

<!-- edit: internal/inv/client.go -->
~~~go
	defer c.mu.Unlock()
	c.calls.Add(1)
	if _, err := c.stdin.Write(append(line, '\n')); err != nil {
		return err
	}
	if !c.out.Scan() {
		return fmt.Errorf("inventory child stopped: %v", c.out.Err())
	}
	return json.Unmarshal(c.out.Bytes(), reply)
}
~~~

Replace it with:

~~~go
	defer c.mu.Unlock()
	if c.broken != nil {
		return c.broken
	}
	c.calls.Add(1)
	if _, err := c.stdin.Write(append(line, '\n')); err != nil {
		c.broken = fmt.Errorf("inventory child: %w", err)
		return c.broken
	}
	if !c.out.Scan() {
		c.broken = fmt.Errorf("inventory child stopped: %v", c.out.Err())
		return c.broken
	}
	if err := json.Unmarshal(c.out.Bytes(), reply); err != nil {
		c.broken = fmt.Errorf("inventory child reply: %w", err)
		return c.broken
	}
	return nil
}

// Err reports whether a round trip has failed. After that, the child's
// state is unknown: it may or may not have applied the last command.
func (c *Client) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.broken
}

// Digest returns the inventory's state fingerprint.
func (c *Client) Digest() (string, error) {
	var reply struct {
		Digest string `json:"digest"`
		Reason string `json:"reason"`
	}
	if err := c.call(map[string]bool{"digest": true}, &reply); err != nil {
		return "", err
	}
	if reply.Reason != "" {
		return "", fmt.Errorf("%s", reply.Reason)
	}
	return reply.Digest, nil
}
~~~

The order service needs a lookup that doesn't panic on an unknown ID, since a client can ask for any. In `internal/orders/service.go`:

<!-- edit: internal/orders/service.go -->
~~~go
	return *s.orders[id]
}
~~~

Replace it with:

~~~go
	return *s.orders[id]
}

// Lookup returns a copy of the order, if there is one.
func (s *Service) Lookup(id string) (Order, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.orders[id]
	if !ok {
		return Order{}, false
	}
	return *o, true
}
~~~

</details>

### Step 2: Write the machine that every peer runs

Create package `resv`. A `Request` is everything a client may ask in one log entry: add a leg, offer a trip, hold, ticket, check in, board, cancel. `Machine.Apply(index, at, request)` takes the log index and the leader's time from the entry:

- If the request ID has a receipt, it returns that, and changes nothing.
- Otherwise it moves the clock forward to `at` (never back), runs the request through the order service, which talks to the inventory child, and stores the reply as the receipt.
- If the child failed, it returns an error, not a reply. The runtime will stop the peer.

`Apply` holds a write lock for the whole entry. A two-leg hold is two inventory commands; a search running between them would see one leg held and the other not. Reads take the read lock, and each returns the index applied so far, so a caller knows how current the answer is.

Think about what goes in the receipt before you look. Lesson 02 will make you change your mind.

<details>
<summary>Implementation</summary>

Create `internal/resv/machine.go`:

<!-- file: internal/resv/machine.go -->
~~~go
// Package resv applies reservation requests, in log order, on every peer.
package resv

import (
	"errors"
	"fmt"
	"sync"

	"switchyard/metad/internal/inv"
	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/schedule"
	"switchyard/metad/internal/search"
)

// Request is one client request, carried in a single log entry. The leader's
// clock travels beside it, in the entry, never inside it.
type Request struct {
	Kind     string           `json:"kind"`
	ID       string           `json:"id"` // chosen by the client; a retry reuses it
	Order    string           `json:"order,omitempty"`
	Segments []orders.Segment `json:"segments,omitempty"`
	Pax      uint32           `json:"pax,omitempty"`
	// add_leg only
	Leg       string    `json:"leg,omitempty"`
	Seats     uint32    `json:"seats,omitempty"`
	Allowance uint32    `json:"allowance,omitempty"`
	Lower     [3]uint32 `json:"lower,omitempty"`
}

// Reply is what the client is told. A retry gets the same Reply.
type Reply struct {
	Order *orders.Order `json:"order,omitempty"`
	Error string        `json:"error,omitempty"`
}

type Machine struct {
	// Apply holds mu for a whole entry, so readers never see half of a
	// two-leg hold.
	mu       sync.RWMutex
	now      int64
	child    *inv.Client
	svc      *orders.Service
	receipts map[string]Reply // request ID -> the first reply
	applied  int              // the last log index applied
}

// New wraps a fresh inventory child. Every peer builds its Machine the same
// way and feeds it the same entries, so they all reach the same state.
func New(child *inv.Client, ttl int64) *Machine {
	m := &Machine{child: child, receipts: map[string]Reply{}}
	m.svc = orders.NewService(child, func() int64 { return m.now }, ttl)
	return m
}

// Apply runs the request committed at index, at the leader's time at. The
// error is not the client's: it means the child failed and this peer's
// state is unknown.
func (m *Machine) Apply(index int, at int64, r Request) (Reply, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.applied = index
	if previous, seen := m.receipts[r.ID]; seen {
		return previous, nil
	}
	m.now = max(m.now, at) // a new leader's clock can be behind the old one's
	var err error
	var id string
	switch r.Kind {
	case "add_leg":
		err = m.svc.AddLeg(r.Leg, r.Seats, r.Allowance, r.Lower)
	case "offer":
		id = m.svc.Offer(r.Segments, r.Pax).ID
	case "hold":
		err = m.svc.Hold(r.ID, r.Order)
	case "ticket":
		err = m.svc.Ticket(r.ID, r.Order)
	case "check_in":
		err = m.svc.CheckIn(r.ID, r.Order)
	case "board":
		err = m.svc.Board(r.ID, r.Order)
	case "cancel":
		err = m.svc.Cancel(r.ID, r.Order)
	default:
		err = fmt.Errorf("unknown request kind %q", r.Kind)
	}
	if broken := m.child.Err(); broken != nil {
		return Reply{}, broken
	}
	reply := Reply{}
	if err != nil {
		reply.Error = err.Error()
	}
	if id == "" {
		id = r.Order
	}
	if o, ok := m.svc.Lookup(id); ok {
		reply.Order = &o
	}
	m.receipts[r.ID] = reply
	return reply, nil
}

// The reads below answer from this peer's state, which can be behind the
// leader. Each says how far: the last log index it has applied.

// Digest fingerprints the inventory. Two peers that applied the same
// entries must print the same digest.
func (m *Machine) Digest() (string, int, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	d, err := m.child.Digest()
	return d, m.applied, err
}

// ErrNotFound is returned by Get for an order this peer hasn't applied yet.
var ErrNotFound = errors.New("no such order on this peer")

func (m *Machine) Get(id string) (orders.Order, int, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if o, ok := m.svc.Lookup(id); ok {
		return o, m.applied, nil
	}
	return orders.Order{}, m.applied, ErrNotFound
}

// Search finds trips in g with room for pax in class on every flight.
func (m *Machine) Search(g *schedule.Graph, q search.Query, class int, pax uint32) ([]search.Itinerary, int, error) {
	its, _ := search.Find(g, q) // the timetable never changes, so no lock
	m.mu.RLock()
	defer m.mu.RUnlock()
	open, _, err := search.Bookable(m.child, g, its, class, pax, search.Batched)
	return open, m.applied, err
}
~~~

</details>

### Step 3: Prove two replicas agree

Before any networking, feed the same committed history to two machines and compare. The history is chosen to hit every rule from the mental model: two legs and two orders, a leader change whose clock is 400 ms *behind* the last entry, a retry of an earlier hold, and a ticket that arrives after the hold's 15-minute TTL. Machine B applies the history 20 ms after machine A, the way a follower would.

<details>
<summary>Implementation</summary>

Create `internal/resv/machine_test.go`:

<!-- file: internal/resv/machine_test.go -->
~~~go
package resv

import (
	"os"
	"reflect"
	"testing"
	"time"

	"switchyard/metad/internal/inv"
	"switchyard/metad/internal/orders"
)

type entry struct {
	at  int64
	req Request
}

// log is a committed history: two legs, two orders, a leader change whose
// clock is 400 ms behind, a retry, and a hold that runs out.
var log = []entry{
	{1_000, Request{Kind: "add_leg", ID: "l1", Leg: "LOS-LHR", Seats: 10, Allowance: 0, Lower: [3]uint32{10, 10, 10}}},
	{1_000, Request{Kind: "add_leg", ID: "l2", Leg: "LHR-JFK", Seats: 3, Allowance: 1, Lower: [3]uint32{4, 4, 4}}},
	{1_010, Request{Kind: "offer", ID: "r1", Segments: []orders.Segment{{"LOS-LHR", "M"}, {"LHR-JFK", "M"}}, Pax: 2}},
	{1_020, Request{Kind: "hold", ID: "r2", Order: "o1"}},
	{1_030, Request{Kind: "offer", ID: "r3", Segments: []orders.Segment{{"LHR-JFK", "Y"}}, Pax: 2}},
	{630, Request{Kind: "hold", ID: "r4", Order: "o2"}}, // new leader, clock behind
	{640, Request{Kind: "hold", ID: "r2", Order: "o1"}}, // a retry of r2
	{2_000, Request{Kind: "ticket", ID: "r5", Order: "o1"}},
	{1_000_000, Request{Kind: "ticket", ID: "r6", Order: "o2"}}, // after the TTL
}

func machine(t *testing.T) *Machine {
	t.Helper()
	child, err := inv.Start(os.Getenv("INV_BIN"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { child.Close() })
	return New(child, 15*60*1000)
}

func replay(t *testing.T, m *Machine) ([]Reply, string) {
	t.Helper()
	var replies []Reply
	for i, e := range log {
		r, err := m.Apply(i+1, e.at, e.req)
		if err != nil {
			t.Fatal(err)
		}
		replies = append(replies, r)
	}
	d, _, err := m.Digest()
	if err != nil {
		t.Fatal(err)
	}
	return replies, d
}

func TestReplicasAgree(t *testing.T) {
	a, b := machine(t), machine(t)
	repliesA, digestA := replay(t, a)
	time.Sleep(20 * time.Millisecond) // B applies the same log later, as a follower would
	repliesB, digestB := replay(t, b)
	for i, r := range repliesA {
		t.Logf("%-8s %-3s -> %s", log[i].req.Kind, log[i].req.ID, describe(r))
	}
	t.Logf("digest A %s, B %s", digestA, digestB)
	if digestA != digestB || !reflect.DeepEqual(repliesA, repliesB) {
		t.Fatal("two replicas applied the same log and disagree")
	}
	if !reflect.DeepEqual(repliesA[3], repliesA[6]) {
		t.Fatal("the retry of r2 got a different answer")
	}
	if repliesA[5].Error != "" || repliesA[8].Error == "" {
		t.Fatal("o2 should hold behind the clock and then fail to ticket after its TTL")
	}
}

func describe(r Reply) string {
	if r.Order == nil && r.Error == "" {
		return "ok"
	}
	if r.Order == nil {
		return "error " + r.Error
	}
	s := r.Order.ID + " " + string(r.Order.State)
	if r.Error != "" {
		s += ", error " + r.Error
	}
	return s
}
~~~

</details>

Step 1 changed the child, so rebuild it first:

~~~bash
cargo build --quiet --manifest-path inventory/Cargo.toml --bin inv
go test -race -count=1 -run TestReplicasAgree -v ./internal/resv
~~~

<!-- run: cargo build --quiet --manifest-path inventory/Cargo.toml --bin inv && INV_BIN=$PWD/inventory/target/debug/inv go test -race -count=1 -run TestReplicasAgree ./internal/resv -->

~~~text
=== RUN   TestReplicasAgree
    machine_test.go:65: add_leg  l1  -> ok
    machine_test.go:65: add_leg  l2  -> ok
    machine_test.go:65: offer    r1  -> o1 offered
    machine_test.go:65: hold     r2  -> o1 held
    machine_test.go:65: offer    r3  -> o2 offered
    machine_test.go:65: hold     r4  -> o2 held
    machine_test.go:65: hold     r2  -> o1 held
    machine_test.go:65: ticket   r5  -> o1 ticketed
    machine_test.go:65: ticket   r6  -> o2 expired, error ticket o2: hold 3 is Expired
    machine_test.go:67: digest A fcabbfb07b6da2ce, B fcabbfb07b6da2ce
--- PASS: TestReplicasAgree (…)
PASS
ok  	switchyard/metad/internal/resv
~~~

Read it against the history. `r4`, the hold from the new leader with the slow clock, still works: the machine's clock stayed at 1,030 ms, not 630. The retried `r2` answered `o1 held` without holding again. And `r6` came 1,000 seconds after the hold, past the 900-second TTL, so `o2` expired, and the error says which hold ran out. Your timings differ; the digests must match each other.

### Step 4: Put the machine behind Raft

Now the runtime. A reservation request becomes a Raft command with `Op: "res"` and the request JSON as its value. Three changes in `internal/metad/runtime.go`:

1. When the leader accepts a proposal for `res`, it stamps `At` with its clock, the way it already does for lease operations.
2. When an entry with `Op: "res"` is applied, it goes to the machine instead of the key-value store. A request that doesn't parse is refused, the same way on every peer.
3. If the machine returns an error, `Run` returns it and the peer stops. Its state is unknown; a restart rebuilds it from the log.

`Result` gains a field for the reply, `http.go` mounts the new routes, and `cmd/metad` gets three flags: `-inv` (the child to start), `-schedule` (the timetable searches run over) and `-hold-ttl`.

<details>
<summary>Implementation</summary>

In `internal/metad/runtime.go`:

<!-- edit: internal/metad/runtime.go -->
~~~go
	"switchyard/metad/internal/raft"
)
~~~

Replace it with:

~~~go
	"switchyard/metad/internal/raft"
	"switchyard/metad/internal/resv"
	"switchyard/metad/internal/schedule"
)
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
	status   chan chan Status
}
~~~

Replace it with:

~~~go
	status   chan chan Status
	res      *resv.Machine   // nil unless reservations are enabled
	graph    *schedule.Graph // the timetable searches run over
}
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
func (r *Runtime) EnableRangeLab() { r.rangeLab = true }
~~~

Replace it with:

~~~go
func (r *Runtime) EnableRangeLab() { r.rangeLab = true }

// EnableReservations applies "res" entries to m, and serves searches over g.
func (r *Runtime) EnableReservations(m *resv.Machine, g *schedule.Graph) {
	r.res, r.graph = m, g
}
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
			default:
				if leaseOperation(p.command.Op) {
					p.command.At = time.Now().UnixMilli()
~~~

Replace it with:

~~~go
			default:
				if leaseOperation(p.command.Op) || p.command.Op == "res" {
					// The leader's clock goes into the entry. Every peer
					// applies this time, never its own.
					p.command.At = time.Now().UnixMilli()
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
		for _, entry := range ready.Applied {
			value := store.apply(entry)
			status.Applied = entry.Index
~~~

Replace it with:

~~~go
		for _, entry := range ready.Applied {
			var value Result
			if entry.Command.Op == "res" && r.res != nil {
				reply, err := r.applyReservation(entry)
				if err != nil {
					return fmt.Errorf("apply index %d: %w", entry.Index, err)
				}
				value = Result{Found: true, Res: &reply}
			} else {
				value = store.apply(entry)
			}
			status.Applied = entry.Index
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
		}
	}
}
~~~

Replace it with:

~~~go
		}
	}
}

// applyReservation runs one committed request. An error stops the peer: its
// child may have applied part of the entry, so its state is unknown.
func (r *Runtime) applyReservation(entry raft.Applied) (resv.Reply, error) {
	var req resv.Request
	if err := json.Unmarshal([]byte(entry.Command.Value), &req); err != nil {
		return resv.Reply{Error: "malformed request"}, nil // refused the same way everywhere
	}
	return r.res.Apply(entry.Index, entry.Command.At, req)
}
~~~

In `internal/metad/state.go`:

<!-- edit: internal/metad/state.go -->
~~~go

import "switchyard/metad/internal/raft"

type Result struct {
	Swapped bool   `json:"swapped,omitempty"`
	Error   string `json:"error,omitempty"`
	Found   bool   `json:"found"`
	Value   string `json:"value,omitempty"`
	Granted bool   `json:"granted,omitempty"`
	Token   int    `json:"token,omitempty"`
	Expires int64  `json:"expires,omitempty"`
}
~~~

Replace it with:

~~~go

import (
	"switchyard/metad/internal/raft"
	"switchyard/metad/internal/resv"
)

type Result struct {
	Swapped bool        `json:"swapped,omitempty"`
	Error   string      `json:"error,omitempty"`
	Found   bool        `json:"found"`
	Value   string      `json:"value,omitempty"`
	Granted bool        `json:"granted,omitempty"`
	Token   int         `json:"token,omitempty"`
	Expires int64       `json:"expires,omitempty"`
	Res     *resv.Reply `json:"res,omitempty"`
}
~~~

In `internal/metad/http.go`:

<!-- edit: internal/metad/http.go -->
~~~go
	mux.HandleFunc("GET /status", r.getStatus)
	return mux
~~~

Replace it with:

~~~go
	mux.HandleFunc("GET /status", r.getStatus)
	r.reservationRoutes(mux)
	return mux
~~~

In `cmd/metad/main.go`:

<!-- edit: cmd/metad/main.go -->
~~~go

	"switchyard/metad/internal/metad"
	"switchyard/metad/internal/wal"
~~~

Replace it with:

~~~go

	"switchyard/metad/internal/inv"
	"switchyard/metad/internal/metad"
	"switchyard/metad/internal/resv"
	"switchyard/metad/internal/schedule"
	"switchyard/metad/internal/wal"
~~~

<!-- edit: cmd/metad/main.go -->
~~~go
	rangeLab := flag.Bool("range-lab", false, "enable the local range-movement exercise")
	flag.Parse()
~~~

Replace it with:

~~~go
	rangeLab := flag.Bool("range-lab", false, "enable the local range-movement exercise")
	invPath := flag.String("inv", "", "path to the inv executable; enables reservations")
	timetable := flag.String("schedule", "", "flight schedule CSV, needed with -inv")
	holdTTL := flag.Duration("hold-ttl", 15*time.Minute, "how long a hold lasts before it expires")
	flag.Parse()
~~~

<!-- edit: cmd/metad/main.go -->
~~~go
	}
	server := &http.Server{
~~~

Replace it with:

~~~go
	}
	if *invPath != "" {
		child, graph, err := startReservations(*invPath, *timetable)
		if err != nil {
			return err
		}
		defer child.Close()
		node.EnableReservations(resv.New(child, holdTTL.Milliseconds()), graph)
	}
	server := &http.Server{
~~~

<!-- edit: cmd/metad/main.go -->
~~~go

func main() {
~~~

Replace it with:

~~~go

// startReservations starts this peer's inventory child and loads the
// timetable searches run over. The child starts empty: the log fills it.
func startReservations(invPath, timetable string) (*inv.Client, *schedule.Graph, error) {
	if timetable == "" {
		return nil, nil, errors.New("-inv needs -schedule")
	}
	file, err := os.Open(timetable)
	if err != nil {
		return nil, nil, err
	}
	defer file.Close()
	flights, err := schedule.Parse(file)
	if err != nil {
		return nil, nil, fmt.Errorf("schedule: %w", err)
	}
	child, err := inv.Start(invPath)
	if err != nil {
		return nil, nil, err
	}
	return child, schedule.Build(flights, schedule.MCTs()), nil
}

func main() {
~~~

</details>

### Step 5: Give clients an API

Four routes, in a new file `internal/metad/res_api.go`:

| Route | Goes where | Answers |
|---|---|---|
| `POST /res` | Proposed through the leader | The reply from the leader's own apply, after commit. 409 with a leader hint from a follower. 504 if it timed out, which means *maybe applied*: retry with the same ID |
| `GET /search` | This peer's copy | Trips with seats, and the applied index |
| `GET /orders/{id}` | This peer's copy | The order, or 404 if this peer hasn't applied it yet |
| `GET /digest` | This peer's copy | The state fingerprint and the applied index |

`validRequest` checks a request *before* it's proposed: ID format, seat counts, fare class letters, which fields each kind may carry. Anything in the log must be something every peer can apply; garbage in the log is garbage forever.

<details>
<summary>Implementation</summary>

Create `internal/metad/res_api.go`:

<!-- file: internal/metad/res_api.go -->
~~~go
package metad

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"switchyard/metad/internal/raft"
	"switchyard/metad/internal/resv"
	"switchyard/metad/internal/schedule"
	"switchyard/metad/internal/search"
)

var requestID = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)

func (r *Runtime) reservationRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /res", r.reserve)
	mux.HandleFunc("GET /search", r.search)
	mux.HandleFunc("GET /orders/{id}", r.order)
	mux.HandleFunc("GET /digest", r.digest)
}

// validRequest refuses anything that can't be applied, before it's
// proposed, so the log holds only requests every peer can run.
func (r *Runtime) validRequest(req resv.Request) bool {
	if !requestID.MatchString(req.ID) {
		return false
	}
	switch req.Kind {
	case "add_leg":
		return req.Leg != "" && len(req.Leg) <= 32 && req.Seats > 0 && req.Seats <= 1000 &&
			req.Order == "" && req.Segments == nil && req.Pax == 0
	case "offer":
		if len(req.Segments) < 1 || len(req.Segments) > 4 || req.Pax < 1 || req.Pax > 9 || req.Order != "" {
			return false
		}
		for _, seg := range req.Segments {
			if len(seg.Class) != 1 || strings.IndexByte("YMBQ", seg.Class[0]) < 0 || len(seg.Leg) > 32 || seg.Leg == "" {
				return false
			}
		}
		return req.Leg == "" && req.Seats == 0
	case "hold", "ticket", "check_in", "board", "cancel":
		return requestID.MatchString(req.Order) && req.Segments == nil && req.Pax == 0 && req.Leg == ""
	}
	return false
}

// reserve proposes one request and answers after it's committed and applied.
func (r *Runtime) reserve(w http.ResponseWriter, req *http.Request) {
	var body resv.Request
	if r.res == nil || !decode(w, req, 4<<10, &body) || !r.validRequest(body) {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	value, _ := json.Marshal(body)
	ctx, cancel := context.WithTimeout(req.Context(), 900*time.Millisecond)
	defer cancel()
	p := proposal{ctx: ctx, command: raft.Command{Op: "res", Value: string(value)}, reply: make(chan outcome, 1)}
	select {
	case r.propose <- p:
	case <-ctx.Done():
		w.WriteHeader(http.StatusGatewayTimeout)
		return
	}
	select {
	case result := <-p.reply:
		if result.code == http.StatusOK {
			reply(w, result.code, result.result.Res)
		} else {
			reply(w, result.code, map[string]int{"leader": result.leader})
		}
	case <-ctx.Done():
		// Maybe committed, maybe not. Retry with the same ID to find out.
		w.WriteHeader(http.StatusGatewayTimeout)
	}
}

type trip struct {
	Flights  []string `json:"flights"`
	Dep, Arr string
}

// search answers from this peer's own copy, even on a follower cut off from
// the leader. The applied index says how current the answer is.
func (r *Runtime) search(w http.ResponseWriter, req *http.Request) {
	q := req.URL.Query()
	num := func(name string, fallback, limit int) (int, bool) {
		if q.Get(name) == "" {
			return fallback, true
		}
		n, err := strconv.Atoi(q.Get(name))
		return n, err == nil && n >= 0 && n <= limit
	}
	after, ok1 := num("after", 0, 7*1440)
	window, ok2 := num("window", 1440, 7*1440)
	pax, ok3 := num("pax", 1, 9)
	class := q.Get("class")
	if class == "" {
		class = "Y"
	}
	if r.res == nil || !ok1 || !ok2 || !ok3 || pax == 0 || len(class) != 1 || strings.IndexByte("YMBQ", class[0]) < 0 ||
		q.Get("from") == "" || q.Get("to") == "" {
		http.Error(w, "invalid search", http.StatusBadRequest)
		return
	}
	its, applied, err := r.res.Search(r.graph, search.Query{
		From: q.Get("from"), To: q.Get("to"), After: after, Window: window, MaxLegs: 3, MaxConnect: 360,
	}, strings.IndexByte("YMBQ", class[0]), uint32(pax))
	if err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	trips := []trip{}
	for _, it := range its {
		t := trip{Dep: schedule.Clock(it.Dep), Arr: schedule.Clock(it.Arr)}
		for _, f := range it.Flights {
			t.Flights = append(t.Flights, r.graph.Flights[f].ID)
		}
		trips = append(trips, t)
	}
	reply(w, http.StatusOK, map[string]any{"applied": applied, "trips": trips})
}

func (r *Runtime) order(w http.ResponseWriter, req *http.Request) {
	if r.res == nil {
		http.NotFound(w, req)
		return
	}
	o, applied, err := r.res.Get(req.PathValue("id"))
	if errors.Is(err, resv.ErrNotFound) {
		reply(w, http.StatusNotFound, map[string]any{"applied": applied, "error": err.Error()})
		return
	}
	reply(w, http.StatusOK, map[string]any{"applied": applied, "order": o})
}

func (r *Runtime) digest(w http.ResponseWriter, req *http.Request) {
	if r.res == nil {
		http.NotFound(w, req)
		return
	}
	d, applied, err := r.res.Digest()
	if err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	reply(w, http.StatusOK, map[string]any{"applied": applied, "digest": d})
}
~~~

</details>

### Step 6: A command-line client

`cmd/resctl` sends one request and prints the reply as JSON. Writes start at its guess of the leader, follow a 409's hint, and retry with the *same request ID* on a timeout or a dead peer, so a retry can't double-book. Reads go to the peer you name with `-peer`. `load` adds every flight in a schedule as a leg, with Storage 06's booking limits. Request IDs come from the flight IDs, so loading twice is safe.

<details>
<summary>Implementation</summary>

Create `cmd/resctl/main.go`:

<!-- file: cmd/resctl/main.go -->
~~~go
// Command resctl talks to a three-peer reservation group over its Unix
// sockets. Writes go to the leader, found by following redirects; reads go
// to the peer you name, which may be behind.
//
//	resctl -peers A,B,C load SCHEDULE.csv
//	resctl -peers A,B,C offer REQUEST PAX LEG/CLASS [LEG/CLASS...]
//	resctl -peers A,B,C hold|ticket|check_in|board|cancel REQUEST ORDER
//	resctl -peers A,B,C [-peer N] get ORDER
//	resctl -peers A,B,C [-peer N] search FROM TO [AFTER WINDOW CLASS PAX]
//	resctl -peers A,B,C digest
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/rebook"
	"switchyard/metad/internal/resv"
	"switchyard/metad/internal/schedule"
)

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
		return err
	}
	fmt.Printf("peer %d: %s", peer, out)
	if code != http.StatusOK {
		return fmt.Errorf("peer %d answered %d", peer, code)
	}
	return nil
}

func show(r resv.Reply, err error) error {
	if err != nil {
		return err
	}
	out, _ := json.Marshal(r)
	fmt.Println(string(out))
	return nil
}

func run() error {
	paths := flag.String("peers", "", "comma-separated Unix socket paths, in peer ID order")
	peer := flag.Int("peer", 1, "the peer to read from")
	flag.Parse()
	args := flag.Args()
	g := connect(strings.Split(*paths, ","))
	if *paths == "" || len(args) == 0 || *peer < 1 || *peer > len(g.clients) {
		return errors.New("usage: resctl -peers A,B,C COMMAND ...")
	}
	switch cmd, rest := args[0], args[1:]; {
	case cmd == "load" && len(rest) == 1:
		return load(g, rest[0])
	case cmd == "offer" && len(rest) >= 3:
		pax, err := strconv.Atoi(rest[1])
		if err != nil {
			return err
		}
		var segs []orders.Segment
		for _, s := range rest[2:] {
			leg, class, ok := strings.Cut(s, "/")
			if !ok {
				return fmt.Errorf("segment %q: want LEG/CLASS", s)
			}
			segs = append(segs, orders.Segment{Leg: leg, Class: class})
		}
		return show(g.send(resv.Request{Kind: "offer", ID: rest[0], Segments: segs, Pax: uint32(pax)}))
	case strings.Contains(" hold ticket check_in board cancel ", " "+cmd+" ") && len(rest) == 2:
		return show(g.send(resv.Request{Kind: cmd, ID: rest[0], Order: rest[1]}))
	case cmd == "get" && len(rest) == 1:
		return g.read(*peer, "/orders/"+url.PathEscape(rest[0]))
	case cmd == "search" && (len(rest) == 2 || len(rest) == 6):
		q := url.Values{"from": {rest[0]}, "to": {rest[1]}}
		if len(rest) == 6 {
			q.Set("after", rest[2])
			q.Set("window", rest[3])
			q.Set("class", rest[4])
			q.Set("pax", rest[5])
		}
		return g.read(*peer, "/search?"+q.Encode())
	case cmd == "digest" && len(rest) == 0:
		var failed error
		for p := 1; p <= len(g.clients); p++ {
			if err := g.read(p, "/digest"); err != nil {
				fmt.Printf("peer %d: %v\n", p, err)
				failed = err
			}
		}
		return failed
	}
	return fmt.Errorf("unknown command %q", strings.Join(args, " "))
}

// load adds every flight in the schedule as a leg, with lesson 05's booking
// limits. Request IDs come from the flight IDs, so running it twice is safe.
func load(g *group, path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	flights, err := schedule.Parse(file)
	if err != nil {
		return err
	}
	for _, f := range flights {
		limit := uint32(rebook.Limit(f))
		reply, err := g.send(resv.Request{
			Kind: "add_leg", ID: "leg-" + f.ID, Leg: f.ID, Seats: uint32(f.Seats), Allowance: limit - uint32(f.Seats),
			Lower: [3]uint32{limit * 80 / 100, limit * 50 / 100, limit * 20 / 100},
		})
		if err != nil {
			return err
		}
		if reply.Error != "" {
			return fmt.Errorf("%s: %s", f.ID, reply.Error)
		}
	}
	fmt.Printf("loaded %d legs\n", len(flights))
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "resctl:", err)
		os.Exit(1)
	}
}
~~~

</details>

### Step 7: Run three peers

The lab reuses Core 07's `Cluster`: three `metad` processes on Unix sockets, each peer's Raft traffic passing through a small proxy the lab can cut. `ReservationCluster` adds this lesson's flags, and `resctl` for requests. Mode `replicate` loads the timetable, books one order through the leader, retries its hold, and compares digests.

<details>
<summary>Implementation</summary>

Create `lab/reservations.py`:

<!-- file: lab/reservations.py -->
~~~python
"""Run three reservation peers and check that they agree."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

core_gate = Path(os.environ["BLUEPRINT_ROOT"]) / "2-core/07-distributed-systems-fundamentals/gate"
sys.path.insert(0, str(core_gate))
from verify import Cluster, until  # noqa: E402


class ReservationCluster(Cluster):
    """The Core 07 cluster, with an inventory child and a timetable per peer."""

    def __init__(self, root, metad, writer, inv, timetable, hold_ttl="15m"):
        super().__init__(root, metad, writer)
        self.inv, self.timetable, self.hold_ttl = inv, timetable, hold_ttl

    def args(self, peer, wal=None):
        return [*super().args(peer, wal), "-inv", str(self.inv),
                "-schedule", str(self.timetable), "-hold-ttl", self.hold_ttl]

    def ctl(self, *args, peer=1):
        socks = ",".join(str(self.sock(p)) for p in self.ids)
        done = subprocess.run([os.environ["RESCTL"], "-peers", socks, "-peer", str(peer), *args],
                              capture_output=True, text=True, timeout=30)
        if done.returncode != 0:
            raise AssertionError(f"resctl {' '.join(args)}: {done.stderr}")
        return done.stdout

    def send(self, *args):
        return json.loads(self.ctl(*args))

    def digests(self):
        out = {}
        for line in self.ctl("digest").splitlines():
            peer, _, body = line.partition(": ")
            out[int(peer.split()[1])] = json.loads(body)
        return out


def agree(cluster):
    """Every peer has applied the same entries and holds the same inventory."""
    def settled():
        d = cluster.digests()
        return len({(v["applied"], v["digest"]) for v in d.values()}) == 1 and d
    return until(settled, "all three peers to reach the same digest")


def book(cluster, prefix, legs, pax=1):
    order = cluster.send("offer", f"{prefix}-offer", str(pax), *legs)["order"]["ID"]
    held = cluster.send("hold", f"{prefix}-hold", order)
    assert held.get("error") is None, held
    ticketed = cluster.send("ticket", f"{prefix}-ticket", order)
    assert ticketed["order"]["State"] == "ticketed", ticketed
    return order


def replicate(cluster):
    print(cluster.ctl("load", str(cluster.timetable)), end="")
    leader = cluster.leader()["ID"]
    first = book(cluster, "a", ["F0001/M"], pax=2)
    retry = cluster.send("hold", "a-hold", first)
    print(f"booked {first} through leader {leader}; the retried hold answered {retry['order']['State']}")
    d = agree(cluster)
    for peer in cluster.ids:
        print(f"peer {peer}: applied {d[peer]['applied']}, digest {d[peer]['digest']}")
    follower = leader % 3 + 1
    print(cluster.ctl("get", first, peer=follower), end="")


def gap(cluster):
    """A follower cut off past a snapshot misses entries its child never sees."""
    leader = cluster.leader()["ID"]
    lagging = leader % 3 + 1
    cluster.isolate(lagging, True)
    for i in range(10):
        book(cluster, f"gap{i}", ["F0002/Y"])
    snap = until(lambda: (s := cluster.status(leader))["Snapshot"] > cluster.status(lagging)["Applied"] and s,
                 "a leader snapshot past the cut-off follower")
    cluster.isolate(lagging, False)
    until(lambda: f"installed peer={lagging}" in cluster.log(lagging), "snapshot installation")
    until(lambda: cluster.status(lagging)["Applied"] == cluster.status(leader)["Applied"], "catch up")
    d = cluster.digests()
    for peer in cluster.ids:
        print(f"peer {peer}: applied {d[peer]['applied']}, digest {d[peer]['digest']}")
    return snap, d


def main(mode, metad, writer, inv, timetable):
    with tempfile.TemporaryDirectory(prefix="res-", dir="/tmp") as temporary:
        with ReservationCluster(Path(temporary), metad, writer, inv, timetable) as cluster:
            replicate(cluster)
            if mode == "gap":
                gap(cluster)


if __name__ == "__main__":
    mode, metad, writer, inv, timetable = sys.argv[1:]
    main(mode, *map(Path, (metad, writer, inv, timetable)))
~~~

</details>

Build the peer and the client, generate the timetable from Storage 06 (seed 7, one day, 274 flights), and run it:

~~~bash
mkdir -p bin
go build -race -o bin/metad ./cmd/metad
go build -o bin/resctl ./cmd/resctl
go run ./cmd/schedule gen 7 1 > day.csv
export RESCTL=$PWD/bin/resctl
python3 -B lab/reservations.py replicate bin/metad "$METAD_WAL_WRITER" "$INV_BIN" day.csv
~~~

<!-- run: mkdir -p bin && go build -race -o bin/metad ./cmd/metad && go build -o bin/resctl ./cmd/resctl && go run ./cmd/schedule gen 7 1 > day.csv && RESCTL=$PWD/bin/resctl python3 -B lab/reservations.py replicate bin/metad $PWD/klog/target/debug/metad-wal $PWD/inventory/target/debug/inv day.csv -->

~~~text
loaded 274 legs
booked o1 through leader 3; the retried hold answered held
peer 1: applied 279, digest 49da3ed747dca341
peer 2: applied 279, digest 49da3ed747dca341
peer 3: applied 279, digest 49da3ed747dca341
peer 1: {"applied":279,"order":{"ID":"o1","Segments":[{"Leg":"F0001","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1],"Seats":null,"Deadline":1798134740358}}
~~~

274 `add_leg` entries, then offer, hold, ticket, and the retried hold: index 279 on every peer, one digest. The retried hold answered `held`, the reply its first attempt got, even though the order has since been ticketed. The last line reads the order from a follower. Your leader and digest will differ from these.

## Break it

Make the machine use the peer's own clock instead of the entry's: in `Apply`, replace the `max` line with `m.now = time.Now().UnixMilli()` (and import `time`). Run the test again:

~~~text
=== RUN   TestReplicasAgree
    machine_test.go:65: add_leg  l1  -> ok
    machine_test.go:65: add_leg  l2  -> ok
    machine_test.go:65: offer    r1  -> o1 offered
    machine_test.go:65: hold     r2  -> o1 held
    machine_test.go:65: offer    r3  -> o2 offered
    machine_test.go:65: hold     r4  -> o2 held
    machine_test.go:65: hold     r2  -> o1 held
    machine_test.go:65: ticket   r5  -> o1 ticketed
    machine_test.go:65: ticket   r6  -> o2 ticketed
    machine_test.go:67: digest A deb9b38c6ea397ba, B 6bf25abe8e3688d0
    machine_test.go:69: two replicas applied the same log and disagree
--- FAIL: TestReplicasAgree (…)
FAIL
FAIL	switchyard/metad/internal/resv
FAIL
~~~

Two failures in one. The digests differ, because each machine stamped its holds with the moment *it* applied them, 20 ms apart. And `r6` ticketed: by the wall clock the hold was seconds old, not 1,000 seconds. On a real cluster, a follower restarted after an hour would expire holds the leader is still selling. Put the line back.

## Check it

The digest proves the peers agree when they applied the same entries. Now cut a follower off long enough for the leader to compact its log, then let it back. Mode `gap` does that:

~~~bash
python3 -B lab/reservations.py gap bin/metad "$METAD_WAL_WRITER" "$INV_BIN" day.csv
~~~

~~~text
loaded 274 legs
booked o1 through leader 2; the retried hold answered held
peer 1: applied 279, digest 2358ee7a54aefee9
peer 2: applied 279, digest 2358ee7a54aefee9
peer 3: applied 279, digest 2358ee7a54aefee9
peer 3: {"applied":279,"order":{"ID":"o1","Segments":[{"Leg":"F0001","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1],"Seats":null,"Deadline":1798134754713}}
peer 1: applied 309, digest 35280b3ccd927bb5
peer 2: applied 309, digest 35280b3ccd927bb5
peer 3: applied 309, digest 2358ee7a54aefee9
~~~

The cut-off peer caught up to index 309, the same as the others, and its digest is still the one from 279. It never applied entries 280 to 309. It *installed a snapshot* instead, and the snapshot holds Storage 02's key-value state, not the seats. Its child is still back at index 279, and nothing says so. That peer would now sell seats that are gone. Lesson 02 fixes it.

- [ ] `TestReplicasAgree` passes, and fails with the wall-clock break
- [ ] `replicate` shows three equal digests at the same index
- [ ] You can explain why the retried hold answered `held` when the order was already ticketed
- [ ] `gap` shows one peer at the same index with a different digest, and you can say why

## If it goes wrong

| Symptom | Likely cause | Fix |
|---|---|---|
| `set INV_BIN to the built inv binary`, or `exec: no command` | `INV_BIN` isn't exported in this shell | Export it again, from lesson 00 |
| `resctl load: ... no such file` | `RESCTL` isn't set, or `bin/resctl` wasn't built | Build it and export `RESCTL` |
| Digests differ in `replicate` | Something in apply reads the time, a map's iteration order, or anything else not in the entry | Look for `time.Now` and `range` over maps in the apply path |
| A peer exits with `apply index N: inventory child stopped` | The child crashed or was killed | Read the child's error above it in the peer's log; the peer refuses to guess its state |
| `invalid request` from `POST /res` | `validRequest` refused it before proposing | Check the kind, the ID format, and the fields that kind may carry |
